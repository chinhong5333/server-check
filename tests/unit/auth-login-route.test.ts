import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/server/config.js";

const { poolExecuteMock, transactionExecuteMock, withTransactionMock, verifyPasswordMock, telegramMock } = vi.hoisted(() => ({
  verifyPasswordMock: vi.fn(),
  telegramMock: vi.fn(),
  poolExecuteMock: vi.fn(),
  transactionExecuteMock: vi.fn(),
  withTransactionMock: vi.fn()
}));

vi.mock("../../src/server/db.js", () => ({
  getPool: () => ({ execute: poolExecuteMock }),
  withTransaction: withTransactionMock
}));

vi.mock("../../src/server/security/crypto.js", () => ({
  csrfTokenForSession: () => "csrf-token",
  sha256: (value: string) => `hash:${value}`,
  verifyPassword: verifyPasswordMock
}));

vi.mock("../../src/server/services/telegram.js", () => ({ sendTelegramMessage: telegramMock }));

import { errorHandler } from "../../src/server/errors.js";
import { createAuthRouter } from "../../src/server/routes/auth.js";
import { encryptPlatformTelegramBotToken } from "../../src/server/security/telegram-secrets.js";
import { encryptTwoFactorSecret, totpCode } from "../../src/server/security/two-factor.js";

const config: AppConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 3100,
  publicBaseUrl: new URL("http://127.0.0.1:3100"),
  database: {
    host: "127.0.0.1",
    port: 3306,
    name: "server_check_test",
    user: "server_check_test",
    password: "not-used",
    connectionLimit: 1
  },
  jwt: {
    issuer: "server-check-test",
    audience: "server-check-backoffice-test",
    secret: "a".repeat(48),
    ttlSeconds: 300
  },
  sessionIdleTimeoutSeconds: 1800
};

const fixedNow = 1_788_253_200_000;

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(createAuthRouter(config));
  app.use(errorHandler);
  return app;
}

describe("remembered login session", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    poolExecuteMock.mockReset();
    transactionExecuteMock.mockReset();
    withTransactionMock.mockReset();
    telegramMock.mockReset().mockResolvedValue(undefined);
    verifyPasswordMock.mockReset().mockResolvedValue(true);
    poolExecuteMock.mockResolvedValue([[
      {
        id: "9",
        public_id: "user-1",
        email: "admin@example.com",
        password_hash: "stored-hash",
        role: "admin",
        failed_login_count: 0,
        locked_until: null
      }
    ], []]);
    transactionExecuteMock.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT password_hash") ? [[{ password_hash: "stored-hash" }]] : [{ affectedRows: 1 }]
    );
    withTransactionMock.mockImplementation(async (_config, operation) =>
      operation({ execute: transactionExecuteMock })
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("blocks a disabled account before password verification creates a session", async () => {
    poolExecuteMock.mockResolvedValue([[{id:"9",role:"sub_admin",is_disabled:1,password_hash:"stored-hash"}]]);
    const response=await request(createTestApp()).post("/login").send({email:"sub@example.com",password:"secret",remember_session:false});
    expect(response.status).toBe(401);
    expect(transactionExecuteMock.mock.calls.some(([sql])=>sql.includes("INSERT INTO user_sessions"))).toBe(false);
  });
  it("rechecks disabled status under the login lock", async () => {
    transactionExecuteMock.mockResolvedValue([[{password_hash:"stored-hash",is_disabled:1}]]);
    const response=await request(createTestApp()).post("/login").send({email:"admin@example.com",password:"secret",remember_session:false});
    expect(response.status).toBe(401);
    expect(transactionExecuteMock.mock.calls.some(([sql])=>sql.includes("INSERT INTO user_sessions"))).toBe(false);
  });

  it("persists the cookie and server session for seven days when requested", async () => {
    const response = await request(createTestApp())
      .post("/login")
      .set("user-agent", "remember-session-test")
      .send({ email: "admin@example.com", password: "secret", remember_session: true });

    expect(response.status).toBe(200);
    expect(response.headers["set-cookie"]?.[0]).toContain("Max-Age=604800");
    const sessionInsert = transactionExecuteMock.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO user_sessions")
    );
    expect(sessionInsert?.[1]?.[3]).toBe(fixedNow + 7 * 24 * 60 * 60 * 1000);
  });

  it("uses a browser-session cookie and the configured short expiry by default", async () => {
    const response = await request(createTestApp())
      .post("/login")
      .send({ email: "admin@example.com", password: "secret" });

    expect(response.status).toBe(200);
    expect(response.headers["set-cookie"]?.[0]).not.toContain("Max-Age=");
    const sessionInsert = transactionExecuteMock.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO user_sessions")
    );
    expect(sessionInsert?.[1]?.[3]).toBe(fixedNow + config.sessionIdleTimeoutSeconds * 1000);
  });

  it("does not create a session if the password changes before the login transaction", async () => {
    transactionExecuteMock.mockResolvedValue([[{ password_hash: "replacement-hash" }]]);
    const response = await request(createTestApp()).post("/login")
      .send({ email: "admin@example.com", password: "secret" });
    expect(response.status).toBe(401);
    expect(transactionExecuteMock.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO user_sessions"))).toBe(false);
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const step = Math.floor(fixedNow / 30_000);
  const failedLogins = () => transactionExecuteMock.mock.calls.filter(([sql]) => String(sql).includes("'auth.login_failed'")).map(([, values]) => JSON.parse(values[2]));
  const sessions = () => transactionExecuteMock.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO user_sessions"));
  function useTwoFactorAccount(failedLoginCount = 0) {
    const row = { password_hash: "stored-hash", id: "9", public_id: "user-1", is_disabled: 0, failed_login_count: failedLoginCount, locked_until: null,
      two_factor_secret_encrypted: encryptTwoFactorSecret(config.jwt.secret, "user-1", secret), two_factor_enabled_at: "1", two_factor_last_step: null as number | null };
    transactionExecuteMock.mockImplementation(async (sql: string, values: unknown[]) => {
      if (sql.startsWith("SELECT password_hash")) return [[row]];
      if (sql.startsWith("UPDATE internal_users SET two_factor_last_step")) row.two_factor_last_step = values[0] as number;
      return [{ affectedRows: 1 }];
    });
  }
  const signIn = (two_factor_code?: string) => request(createTestApp()).post("/login").send({ email: "admin@example.com", password: "secret", two_factor_code });

  it("asks a two-factor account for a code, then accepts each code once", async () => {
    useTwoFactorAccount();
    const withoutCode = await signIn();
    expect([withoutCode.status, withoutCode.body.error.code]).toEqual([401, "two_factor_required"]);
    expect(withoutCode.headers["set-cookie"]).toBeUndefined();
    expect(sessions()).toHaveLength(0);

    expect((await signIn(totpCode(secret, step))).status).toBe(200);
    expect(sessions()).toHaveLength(1);
    expect((await signIn(totpCode(secret, step))).body.error.code).toBe("two_factor_invalid");
    expect(sessions()).toHaveLength(1);
    expect(failedLogins()).toEqual([expect.objectContaining({ reason: "wrong_two_factor_code", locked_until: null })]);
  });

  it("locks the account on the fifth failure, records it, and alerts Telegram", async () => {
    useTwoFactorAccount(4);
    const poolUser = await poolExecuteMock();
    poolExecuteMock.mockImplementation(async (sql: string) => sql.includes("platform_telegram_settings")
      ? [[{ telegram_bot_token_encrypted: encryptPlatformTelegramBotToken(config.jwt.secret, "123:synthetic"), telegram_chat_id: "-100" }]] : poolUser);
    const lockedUntil = fixedNow + 15 * 60_000;
    expect((await signIn("AAAA")).status).toBe(422);
    const wrong = totpCode(secret, step + 50);
    expect((await signIn(wrong)).body.error.code).toBe("account_locked");
    expect(transactionExecuteMock.mock.calls.find(([sql]) => String(sql).includes("SET failed_login_count = ?, locked_until = ?"))?.[1]).toEqual([0, lockedUntil, fixedNow, "9"]);
    expect(failedLogins()).toEqual([expect.objectContaining({ email: "admin@example.com", locked_until: lockedUntil })]);
    await vi.waitFor(() => expect(telegramMock).toHaveBeenCalledOnce());
    expect(telegramMock.mock.calls[0]![0]).toMatchObject({ botToken: "123:synthetic", chatId: "-100", text: expect.stringContaining("Account Locked") });
  });

  it("does the password work and records the attempt for an unknown email", async () => {
    poolExecuteMock.mockResolvedValue([[], []]);
    transactionExecuteMock.mockImplementation(async (sql: string) => sql.startsWith("SELECT") ? [[]] : [{ affectedRows: 1 }]);
    verifyPasswordMock.mockResolvedValue(false);
    const response = await request(createTestApp()).post("/login").send({ email: "Nobody@example.com", password: "secret" });
    expect(response.body.error.code).toBe("invalid_credentials");
    expect(verifyPasswordMock).toHaveBeenCalledWith("secret", null);
    expect(failedLogins()).toEqual([expect.objectContaining({ email: "nobody@example.com", reason: "unknown_email" })]);
    expect(telegramMock).not.toHaveBeenCalled();
  });
});
