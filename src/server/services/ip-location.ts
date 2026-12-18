import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { Reader, type Response } from "mmdb-lib";
import type { RowDataPacket } from "mysql2/promise";
import type { AppConfig } from "../config.js";
import { getPool } from "../db.js";

const COUNTRY_CODE = /^[A-Z]{2}$/;

const notPublic = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) notPublic.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32]] as const) {
  notPublic.addSubnet(network, prefix, "ipv6");
}

/** True for an address on the public internet: not private, loopback, link-local, multicast or documentation space. */
export function isPublicIp(ip: string): boolean {
  const version = isIP(ip);
  return version !== 0 && !notPublic.check(ip, version === 4 ? "ipv4" : "ipv6");
}

// ---- Offline file: one free, open country database on this server, so an address it knows is never sent anywhere.
// Three publishers, tried in order until one gives a good file (credits in THIRD_PARTY_NOTICES.md).

interface CountryFile {
  name: string;
  download: () => Promise<Buffer>;
  /** Each publisher has its own record shape. */
  read: (record: unknown) => unknown;
}

async function fetchFile(url: string): Promise<Buffer> {
  // Runs in the background, and 16 MB can take minutes on a slow line.
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Downloads a file and checks it against the SHA-256 that its publisher lists at another address. */
async function fetchVerified(url: string, checksumUrl: string, checksum: RegExp): Promise<Buffer> {
  const expected = checksum.exec((await fetchFile(checksumUrl)).toString("utf8"))?.[1];
  const data = await fetchFile(url);
  if (createHash("sha256").update(data).digest("hex") !== expected) throw new Error("the file does not match its checksum");
  return data;
}

/** DB-IP has no "latest" address, and a new month's file can appear late, so last month's is the second try. */
async function fetchDbIp(): Promise<Buffer> {
  const now = new Date();
  const url = (monthsBack: number) => `https://download.db-ip.com/free/dbip-country-lite-${
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 1)).toISOString().slice(0, 7)}.mmdb.gz`;
  const packed = await fetchFile(url(0)).catch(() => fetchFile(url(1)));
  return promisify(gunzip)(packed, { maxOutputLength: 100_000_000 });
}

const SAPICS = "https://github.com/sapics/ip-location-db/releases/download";
const IPLOCATE = "iplocate/ip-address-databases";
const IPLOCATE_FILE = "ip-to-country/ip-to-country.mmdb";

/**
 * IPLocate is first because it agreed with the others most (Dec 2026, 200,000 random IPs). DB-IP is second because it is
 * the only one not hosted on GitHub.
 */
const COUNTRY_FILES: readonly CountryFile[] = [
  // Stored with Git LFS: the small pointer file in the repository lists the checksum.
  { name: "iplocate",
    download: () => fetchVerified(`https://media.githubusercontent.com/media/${IPLOCATE}/refs/heads/main/${IPLOCATE_FILE}`,
      `https://raw.githubusercontent.com/${IPLOCATE}/main/${IPLOCATE_FILE}`, /^oid sha256:([0-9a-f]{64})$/m),
    read: (record) => (record as { country_code?: unknown }).country_code },
  { name: "db-ip", download: fetchDbIp,
    read: (record) => (record as { country?: { iso_code?: unknown } }).country?.iso_code },
  { name: "user-country",
    download: () => fetchVerified(`${SAPICS}/latest/user-country.mmdb`, `${SAPICS}/checksum/user-country.mmdb.sha256`, /^([0-9a-f]{64})\b/),
    read: (record) => (record as { country_code?: unknown }).country_code }
];

const DATA_DIR = path.resolve(".runtime/ip-country");
const FILE_REFRESH_MS = 7 * 86_400_000;
const FILE_RETRY_MS = 3_600_000;
/** DB-IP publishes monthly, so a working source is never older than this. */
const FILE_STALE_MS = 45 * 86_400_000;

interface OfflineFile { savedAt: number; country: (ip: string) => string | null }
let offline: OfflineFile | null = null;
let offlineLoaded: Promise<void> | null = null;
let nextDownloadAt = 0;
let download: Promise<void> | null = null;

const dataFile = (source: CountryFile) => path.join(DATA_DIR, `${source.name}.mmdb`);

function openFile(source: CountryFile, data: Buffer, savedAt: number): { file: OfflineFile; builtAt: number } {
  const reader = new Reader<Response>(data);
  const country = (ip: string) => {
    const record = reader.get(ip);
    const code = record ? source.read(record) : null;
    return typeof code === "string" && COUNTRY_CODE.test(code) ? code : null;
  };
  return { file: { savedAt, country }, builtAt: reader.metadata.buildEpoch.getTime() };
}

/** Saves the first good file. A missing, broken or outdated one moves on to the next source and never replaces one that works. */
async function downloadCountryFile(): Promise<void> {
  for (const source of COUNTRY_FILES) {
    try {
      const data = await source.download();
      const { file, builtAt } = openFile(source, data, Date.now());
      if (file.country("8.8.8.8") !== "US") throw new Error("the file failed its check: 8.8.8.8 is not US");
      if (Date.now() - builtAt > FILE_STALE_MS) throw new Error(`the file is outdated, built ${new Date(builtAt).toISOString()}`);
      await mkdir(DATA_DIR, { recursive: true });
      await writeFile(`${dataFile(source)}.download`, data);
      await rename(`${dataFile(source)}.download`, dataFile(source));
      offline = file;
      return;
    } catch (error) {
      console.warn(`IP country file from ${source.name} skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  nextDownloadAt = Date.now() + FILE_RETRY_MS;
}

async function loadSavedFile(): Promise<void> {
  for (const source of COUNTRY_FILES) {
    try {
      const [data, info] = await Promise.all([readFile(dataFile(source)), stat(dataFile(source))]);
      if (!offline || info.mtimeMs > offline.savedAt) offline = openFile(source, data, info.mtimeMs).file;
    } catch { /* Not saved yet, or unreadable: the download makes a new one. */ }
  }
}

/** The newest saved file, or null until one exists. Starts a download in the background when it is missing or a week old. */
async function offlineFile(): Promise<OfflineFile | null> {
  await (offlineLoaded ??= loadSavedFile());
  const now = Date.now();
  if (!download && now >= nextDownloadAt && now - (offline?.savedAt ?? 0) >= FILE_REFRESH_MS) {
    download = downloadCountryFile().finally(() => { download = null; });
  }
  return offline;
}

// ---- Online fallback, only for public IPs the offline file does not know. Each one is tried in turn; one that fails is
// skipped for a while so a page does not wait on it again.

interface CountryService {
  name: string;
  url: (ip: string) => string;
  read: (body: unknown) => unknown;
}

export const COUNTRY_SERVICES: readonly CountryService[] = [
  { name: "country.is", url: (ip) => `https://api.country.is/${ip}`, read: (body) => (body as { country?: unknown }).country },
  { name: "ipwho.is", url: (ip) => `https://ipwho.is/${ip}?fields=success,country_code`,
    read: (body) => (body as { country_code?: unknown }).country_code }
];

const SERVICE_TIMEOUT_MS = 3000;
const SERVICE_COOLDOWN_MS = 600_000;
const serviceSkippedUntil = new Map<string, number>();

/** The country from the first service that gives a valid one, or null when none does. */
export async function lookupCountryOnline(ip: string): Promise<{ country_code: string; source: string } | null> {
  for (const service of COUNTRY_SERVICES) {
    if ((serviceSkippedUntil.get(service.name) ?? 0) > Date.now()) continue;
    let code: unknown = null;
    try {
      const response = await fetch(service.url(ip), { signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS) });
      // 404 is how country.is says it does not know the IP: the service works, so it is not skipped.
      if (response.status !== 404) {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        code = service.read(await response.json());
      }
    } catch {
      serviceSkippedUntil.set(service.name, Date.now() + SERVICE_COOLDOWN_MS);
      continue;
    }
    if (typeof code === "string" && COUNTRY_CODE.test(code)) return { country_code: code, source: service.name };
  }
  return null;
}

/** Saved countries are trusted this long; a failed lookup is retried sooner, so an outage does not stick. */
const FOUND_KEEP_MS = 30 * 86_400_000;
const NOT_FOUND_KEEP_MS = 86_400_000;
/** At most this many IPs go to the online services per call, so a page never waits long; the rest come on later loads. */
const ONLINE_LOOKUPS_PER_CALL = 10;

/**
 * Countries of the given (normalized) IPs: the offline file first, then the saved online answers, then the
 * online services. Null for non-public addresses and ones nobody knows.
 */
export async function ipCountryCodes(config: AppConfig, ips: readonly string[]): Promise<Map<string, string | null>> {
  const countries = new Map<string, string | null>();
  const file = await offlineFile();
  const unknown: string[] = [];
  for (const ip of new Set(ips)) {
    const code = isPublicIp(ip) && file ? file.country(ip) : null;
    countries.set(ip, code);
    if (code === null && isPublicIp(ip)) unknown.push(ip);
  }
  if (unknown.length === 0) return countries;

  const now = Date.now();
  const pool = getPool(config);
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT ip_address, country_code FROM ip_countries
     WHERE is_delete = 0 AND ip_address IN (?) AND checked_at >= IF(country_code IS NULL, ?, ?)`,
    [unknown, now - NOT_FOUND_KEEP_MS, now - FOUND_KEEP_MS]);
  const saved = new Set<string>();
  for (const row of rows) {
    countries.set(String(row.ip_address), row.country_code ?? null);
    saved.add(String(row.ip_address));
  }

  // The first file is on its way and will know most of these, so none is sent out; they show on the next load.
  if (!file && download) return countries;
  for (const ip of unknown.filter((value) => !saved.has(value)).slice(0, ONLINE_LOOKUPS_PER_CALL)) {
    const found = await lookupCountryOnline(ip);
    countries.set(ip, found?.country_code ?? null);
    await pool.execute(
      `INSERT INTO ip_countries (ip_address, country_code, lookup_source, checked_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE country_code = VALUES(country_code), lookup_source = VALUES(lookup_source),
         checked_at = VALUES(checked_at), updated_at = VALUES(updated_at), is_delete = 0`,
      [ip, found?.country_code ?? null, found?.source ?? "none", Date.now(), Date.now(), Date.now()]);
  }
  return countries;
}
