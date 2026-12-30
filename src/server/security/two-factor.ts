import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { decryptSecret, encryptSecret } from "./secret-box.js";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_MS = 30_000;
const RECOVERY_CODE_COUNT = 10;

function base32Encode(bytes: Buffer): string {
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  return (bits.match(/.{1,5}/g) ?? []).map((group) => BASE32[parseInt(group.padEnd(5, "0"), 2)]).join("");
}

function base32Decode(text: string): Buffer {
  let bits = "";
  for (const character of text) bits += BASE32.indexOf(character).toString(2).padStart(5, "0");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((group) => parseInt(group, 2)));
}

/** A new 160-bit authenticator secret, in the Base32 form that apps accept when typed by hand. */
export function generateTwoFactorSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The 6-digit TOTP code (RFC 6238, HMAC-SHA1) for one 30-second step. */
export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/**
 * Finds the time step a code belongs to, allowing a phone clock up to one step early or late.
 * @param {string} secret Base32 authenticator secret.
 * @param {string} code Exactly six digits.
 * @param {number|null} lastStep Step of the last accepted code; that step and older ones are refused, so a code works once.
 * @param {number} now Unix milliseconds.
 * @returns {number|null} The matching step to store as the new last step, or null.
 */
export function matchTotpStep(secret: string, code: string, lastStep: number | null, now: number): number | null {
  const current = Math.floor(now / STEP_MS);
  for (const step of [current - 1, current, current + 1]) {
    if (lastStep !== null && step <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

/** Ten 80-bit one-time codes without separators, the form they are hashed in. */
export function generateRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => base32Encode(randomBytes(10)));
}

// The account id is part of the encryption, so a secret copied onto another account's row cannot be read.
export function encryptTwoFactorSecret(applicationSecret: string, userPublicId: string, secret: string): string {
  return encryptSecret(applicationSecret, { keyInfo: "two-factor-secret-v1", owner: userPublicId }, secret);
}

export function decryptTwoFactorSecret(applicationSecret: string, userPublicId: string, encrypted: string): string {
  return decryptSecret(applicationSecret, { keyInfo: "two-factor-secret-v1", owner: userPublicId }, encrypted);
}
