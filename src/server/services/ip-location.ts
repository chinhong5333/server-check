import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { Reader, type Response } from "mmdb-lib";

let reader: Reader<Response> | null = null;

/**
 * Country of an IP address, from a database file on this server; the address is never sent anywhere.
 * Update the data with: npm update @ip-location-db/geo-whois-asn-country-mmdb
 * @returns Two-letter country code, or null for private addresses and ones the database does not know.
 */
export function ipCountryCode(ip: string): string | null {
  if (isIP(ip) === 0) return null;
  // About 8 MB, so it is read once, the first time someone opens an agent's login IPs.
  reader ??= new Reader<Response>(readFileSync(
    createRequire(import.meta.url).resolve("@ip-location-db/geo-whois-asn-country-mmdb/geo-whois-asn-country.mmdb")));
  // This database stores one flat field instead of the nested MaxMind record the library types describe.
  const code = (reader.get(ip) as unknown as { country_code?: string } | null)?.country_code;
  return code && /^[A-Z]{2}$/.test(code) ? code : null;
}
