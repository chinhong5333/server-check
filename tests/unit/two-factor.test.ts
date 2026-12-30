import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/server/config.js";

const state = vi.hoisted(() => ({ execute: vi.fn(), verify: vi.fn() }));
vi.mock("../../src/server/db.js", () => ({ getPool: () => ({ execute: state.execute }),
  withTransaction: async (_config: unknown, operation: (connection: unknown) => Promise<unknown>) => operation({ execute: state.execute }) }));
vi.mock("../../src/server/security/crypto.js", async (original) => ({
  ...await original<typeof import("../../src/server/security/crypto.js")>(), verifyPassword: state.verify
}));
vi.mock("../../src/server/middleware/auth.js", async (original) => ({
  ...await original<typeof import("../../src/server/middleware/auth.js")>(),
  authenticate: () => (req: Request, _res: Response, next: NextFunction) => {
    req.auth = { user: { id: accountId, email: "admin@example.test", role: "admin", permissions: [], must_change_password: false }, userInternalId: "9", sessionInternalId: "70", csrfHash: sha256("csrf") } as unknown as Request["auth"];
    next();
  }
}));
import { errorHandler } from "../../src/server/errors.js";
import { createAdminsRouter } from "../../src/server/routes/admins.js";
import { createTwoFactorRouter } from "../../src/server/routes/two-factor.js";
import { sha256 } from "../../src/server/security/crypto.js";
import { decryptTwoFactorSecret, encryptTwoFactorSecret, matchTotpStep, totpCode } from "../../src/server/security/two-factor.js";

const accountId = "00000000-0000-4000-8000-000000000001";
const memberId = "00000000-0000-4000-8000-000000000002";
const config = { jwt: { secret: "s".repeat(48) } } as AppConfig;
const post = (path: string, body: unknown, router = createTwoFactorRouter(config)) =>
  request(express().use(express.json(), router, errorHandler)).post(path).set("x-csrf-token", "csrf").send(body);
const ran = (part: string) => state.execute.mock.calls.filter(([sql]) => String(sql).includes(part));

beforeEach(() => { state.execute.mockReset(); state.verify.mockReset(); state.verify.mockResolvedValue(true); });

describe("authenticator codes", () => {
  it("matches the RFC 6238 vectors, allows one step of clock drift, and never accepts a code twice", () => {
    const rfcSecret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const vectors: [number, string][] = [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]];
    for (const [seconds, code] of vectors) expect(totpCode(rfcSecret, Math.floor(seconds / 30))).toBe(code);

    const now = 1_788_253_200_000, step = Math.floor(now / 30_000);
    expect(matchTotpStep(rfcSecret, totpCode(rfcSecret, step - 1), null, now)).toBe(step - 1);
    expect(matchTotpStep(rfcSecret, totpCode(rfcSecret, step + 1), null, now)).toBe(step + 1);
    expect(matchTotpStep(rfcSecret, totpCode(rfcSecret, step - 2), null, now)).toBeNull();
    expect(matchTotpStep(rfcSecret, totpCode(rfcSecret, step), step, now)).toBeNull();

    const encrypted = encryptTwoFactorSecret(config.jwt.secret, accountId, rfcSecret);
    expect(encrypted).not.toContain(rfcSecret);
    expect(decryptTwoFactorSecret(config.jwt.secret, accountId, encrypted)).toBe(rfcSecret);
    expect(() => decryptTwoFactorSecret(config.jwt.secret, memberId, encrypted)).toThrow();
  });
});

describe("two-factor setup", () => {
  it("turns on only after a correct code, stores hashed recovery codes, and signs other devices out", async () => {
    let stored: string | null = null;
    state.execute.mockImplementation(async (sql: string, values: unknown[]) => {
      if (sql.startsWith("SELECT id, public_id, password_hash")) return [[{ id: "9", public_id: accountId, password_hash: "hash", two_factor_secret_encrypted: stored, two_factor_enabled_at: null, two_factor_last_step: null }]];
      if (sql.startsWith("UPDATE internal_users SET two_factor_secret_encrypted = ?")) stored = values[0] as string;
      return [{ affectedRows: 1 }];
    });
    const setup = await post("/setup", { current_password: "secret" });
    expect(setup.status).toBe(200);
    expect(setup.body.otpauth_url).toBe(`otpauth://totp/Server%20Monitor:admin%40example.test?secret=${setup.body.secret}&issuer=Server%20Monitor`);
    expect(stored).not.toContain(setup.body.secret);

    const step = Math.floor(Date.now() / 30_000);
    const accepted = [step - 1, step, step + 1, step + 2].map((value) => totpCode(setup.body.secret, value));
    const wrong = ["000000", "111111", "222222", "333333", "444444"].find((code) => !accepted.includes(code))!;
    expect((await post("/enable", { two_factor_code: wrong })).body.error.code).toBe("two_factor_invalid");
    expect(ran("SET two_factor_enabled_at = ?")).toHaveLength(0);

    const enabled = await post("/enable", { two_factor_code: totpCode(setup.body.secret, Math.floor(Date.now() / 30_000)) });
    expect(enabled.status).toBe(200);
    expect(enabled.body.recovery_codes).toHaveLength(10);
    expect(enabled.body.recovery_codes[0]).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
    expect(ran("INSERT INTO user_recovery_codes").map(([, values]) => values[1])).toEqual(
      enabled.body.recovery_codes.map((code: string) => sha256(code.replaceAll("-", ""))));
    expect(ran("UPDATE user_sessions")[0]![1].slice(2)).toEqual(["9", "70"]);
  });
});

describe("two-factor reset by an admin", () => {
  it("needs the acting password, then clears the member's secret and codes and signs them out", async () => {
    state.execute.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT password_hash") ? [[{ password_hash: "acting-hash" }]]
        : sql.startsWith("SELECT id, two_factor_enabled_at") ? [[{ id: "20", two_factor_enabled_at: "1" }]] : [{ affectedRows: 1 }]);
    const path = `/${memberId}/two-factor-reset`;
    state.verify.mockResolvedValueOnce(false);
    expect((await post(path, { current_password: "wrong" }, createAdminsRouter(config))).status).toBe(400);
    expect(ran("UPDATE internal_users")).toHaveLength(0);
    expect((await post(path, { current_password: "acting" }, createAdminsRouter(config))).status).toBe(204);
    expect(ran("two_factor_secret_encrypted = NULL")[0]![1][1]).toBe("20");
    expect(ran("UPDATE user_recovery_codes SET is_delete = 1")[0]![1][1]).toBe("20");
    expect(ran("UPDATE user_sessions")[0]![1][2]).toBe("20");
    expect(ran("'team.two_factor.reset'")).toHaveLength(1);
  });
});
