import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/server/config.js";

const state = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), writeFile: vi.fn(async () => undefined), rename: vi.fn(async () => undefined) }));
vi.mock("../../src/server/db.js", () => ({ getPool: () => ({ query: state.query, execute: state.execute }) }));
// No country file is saved yet, and nothing is written to disk.
vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(),
  readFile: vi.fn(async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); }),
  mkdir: vi.fn(async () => undefined), writeFile: state.writeFile, rename: state.rename
}));
// A country file is JSON here: { built: milliseconds, records: { ip: record } }.
vi.mock("mmdb-lib", () => ({
  Reader: class {
    private readonly file: { built: number; records: Record<string, unknown> };
    constructor(data: Buffer) { this.file = JSON.parse(data.toString("utf8")); }
    get metadata() { return { buildEpoch: new Date(this.file.built) }; }
    get(ip: string) { return this.file.records[ip] ?? null; }
  }
}));

type Answer = { status: number; body?: unknown };
/** Answers by host and the start of the path, such as "github.com/sapics". A Buffer or text body is sent as it is. */
function stubFetch(answers: Record<string, Answer>) {
  const fetchMock = vi.fn(async (url: string) => {
    const answer = Object.entries(answers).find(([start]) => url.startsWith(`https://${start}`))?.[1];
    if (!answer) throw new Error(`unexpected fetch to ${url}`);
    const body = Buffer.isBuffer(answer.body) ? new Uint8Array(answer.body)
      : typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? {});
    return new Response(body, { status: answer.status });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const hosts = (fetchMock: ReturnType<typeof stubFetch>) => fetchMock.mock.calls.map(([url]) => new URL(url).host);
/** Only the services that receive an IP address, not the file downloads. */
const lookups = (fetchMock: ReturnType<typeof stubFetch>) => hosts(fetchMock).filter((host) => ["api.country.is", "ipwho.is"].includes(host));

const DAY_MS = 86_400_000;
const countryFile = (records: Record<string, unknown>, ageDays = 1) =>
  Buffer.from(JSON.stringify({ built: Date.now() - ageDays * DAY_MS, records }));
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// Fresh module per test: the service cooldowns and the open country file are module state.
const load = () => import("../../src/server/services/ip-location.js");
const config = {} as AppConfig;

beforeEach(() => {
  vi.resetModules();
  for (const mock of [state.query, state.execute]) mock.mockReset();
  for (const mock of [state.writeFile, state.rename]) mock.mockClear();
  state.query.mockResolvedValue([[]]);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("isPublicIp", () => {
  it("accepts public addresses and refuses private, loopback, documentation and invalid ones", async () => {
    const { isPublicIp } = await load();
    for (const ip of ["8.8.8.8", "1.1.1.1", "2001:4860:4860::8888"]) expect(isPublicIp(ip), ip).toBe(true);
    for (const ip of ["10.0.0.1", "172.16.5.4", "192.168.1.1", "127.0.0.1", "100.64.0.1", "169.254.1.1", "198.51.100.7",
      "224.0.0.1", "::1", "fd00::1", "fe80::1", "2001:db8::1", "not-an-ip", ""]) expect(isPublicIp(ip), ip).toBe(false);
  });
});

describe("lookupCountryOnline", () => {
  it("rotates past a failing service and skips it on the next lookup", async () => {
    const fetchMock = stubFetch({ "api.country.is": { status: 500 }, "ipwho.is": { status: 200, body: { success: true, country_code: "US" } } });
    const { lookupCountryOnline } = await load();
    expect(await lookupCountryOnline("8.8.8.8")).toEqual({ country_code: "US", source: "ipwho.is" });
    expect(await lookupCountryOnline("1.1.1.1")).toEqual({ country_code: "US", source: "ipwho.is" });
    expect(hosts(fetchMock)).toEqual(["api.country.is", "ipwho.is", "ipwho.is"]);
  });

  it("keeps a service that answered 404, which means it does not know the IP", async () => {
    const fetchMock = stubFetch({ "api.country.is": { status: 404 }, "ipwho.is": { status: 200, body: { success: false } } });
    const { lookupCountryOnline } = await load();
    expect(await lookupCountryOnline("8.8.8.8")).toBeNull();
    expect(await lookupCountryOnline("8.8.8.8")).toBeNull();
    expect(hosts(fetchMock)).toEqual(["api.country.is", "ipwho.is", "api.country.is", "ipwho.is"]);
  });

  it("returns null when every service fails", async () => {
    stubFetch({ "api.country.is": { status: 429 }, "ipwho.is": { status: 503 } });
    const { lookupCountryOnline } = await load();
    expect(await lookupCountryOnline("8.8.8.8")).toBeNull();
  });
});

describe("ipCountryCodes", () => {
  it("moves to the next source when one is down, and sends no IP out while the file downloads", async () => {
    const file = countryFile({ "8.8.8.8": { country: { iso_code: "US" } }, "1.1.1.1": { country: { iso_code: "AU" } } });
    const fetchMock = stubFetch({ "raw.githubusercontent.com/iplocate": { status: 503 }, "download.db-ip.com/free": { status: 200, body: gzipSync(file) } });
    const { ipCountryCodes } = await load();
    expect(await ipCountryCodes(config, ["1.1.1.1"])).toEqual(new Map([["1.1.1.1", null]]));
    await vi.waitFor(() => expect(state.rename).toHaveBeenCalledTimes(1));
    expect(String(state.rename.mock.calls[0]?.at(1))).toMatch(/db-ip\.mmdb$/);
    await vi.waitFor(async () => expect(await ipCountryCodes(config, ["1.1.1.1"])).toEqual(new Map([["1.1.1.1", "AU"]])));
    expect(lookups(fetchMock)).toEqual([]);
    expect(state.execute).not.toHaveBeenCalled();
  });

  it("skips a file with a wrong checksum and an outdated one, then uses the third source", async () => {
    const good = countryFile({ "8.8.8.8": { country_code: "US" }, "1.1.1.1": { country_code: "AU" } });
    const old = countryFile({ "8.8.8.8": { country: { iso_code: "US" } } }, 60);
    stubFetch({
      "raw.githubusercontent.com/iplocate": { status: 200, body: `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 1\n` },
      "media.githubusercontent.com/media/iplocate": { status: 200, body: good },
      "download.db-ip.com/free": { status: 200, body: gzipSync(old) },
      "github.com/sapics/ip-location-db/releases/download/checksum": { status: 200, body: `${sha256(good)}  user-country.mmdb\n` },
      "github.com/sapics/ip-location-db/releases/download/latest": { status: 200, body: good }
    });
    const { ipCountryCodes } = await load();
    await ipCountryCodes(config, ["1.1.1.1"]);
    await vi.waitFor(() => expect(state.rename).toHaveBeenCalledTimes(1));
    expect(String(state.rename.mock.calls[0]?.at(1))).toMatch(/user-country\.mmdb$/);
    await vi.waitFor(async () => expect(await ipCountryCodes(config, ["1.1.1.1"])).toEqual(new Map([["1.1.1.1", "AU"]])));
  });

  it("never sends private addresses out and uses a saved answer instead of a new lookup", async () => {
    const fetchMock = stubFetch({});
    state.query.mockResolvedValue([[{ ip_address: "8.8.8.8", country_code: "US" }]]);
    const { ipCountryCodes } = await load();
    const countries = await ipCountryCodes(config, ["10.0.0.1", "8.8.8.8"]);
    expect(countries).toEqual(new Map([["10.0.0.1", null], ["8.8.8.8", "US"]]));
    expect(state.query.mock.calls[0]?.[1]?.[0]).toEqual(["8.8.8.8"]);
    expect(lookups(fetchMock)).toEqual([]);
    expect(state.execute).not.toHaveBeenCalled();
  });

  it("looks an IP up online when every file source is down, and saves the answer with its source", async () => {
    stubFetch({ "api.country.is": { status: 200, body: { ip: "8.8.8.8", country: "US" } } });
    const { ipCountryCodes } = await load();
    await vi.waitFor(async () => expect(await ipCountryCodes(config, ["8.8.8.8"])).toEqual(new Map([["8.8.8.8", "US"]])));
    expect(state.execute).toHaveBeenCalledTimes(1);
    expect(state.execute.mock.calls[0]?.[1]?.slice(0, 3)).toEqual(["8.8.8.8", "US", "country.is"]);
  });

  it("saves a failed lookup as unknown so it is retried later, not on every page load", async () => {
    stubFetch({ "api.country.is": { status: 500 }, "ipwho.is": { status: 500 } });
    const { ipCountryCodes } = await load();
    await vi.waitFor(async () => {
      await ipCountryCodes(config, ["8.8.8.8"]);
      expect(state.execute).toHaveBeenCalledTimes(1);
    });
    expect(state.execute.mock.calls[0]?.[1]?.slice(0, 3)).toEqual(["8.8.8.8", null, "none"]);
  });
});
