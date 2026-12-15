import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/server/config.js";

const state = vi.hoisted(() => ({ execute: vi.fn(), verify: vi.fn(), hash: vi.fn() }));
vi.mock("../../src/server/db.js", () => ({ getPool: () => ({ execute: state.execute }),
  withTransaction: async (_config: unknown, operation: (connection: unknown) => Promise<unknown>) => operation({ execute: state.execute }) }));
vi.mock("../../src/server/security/crypto.js", async (original) => ({
  ...await original<typeof import("../../src/server/security/crypto.js")>(), verifyPassword: state.verify, hashPassword: state.hash
}));
vi.mock("../../src/server/middleware/auth.js", async (original) => ({
  ...await original<typeof import("../../src/server/middleware/auth.js")>(),
  authenticate: () => (req: Request, _res: Response, next: NextFunction) => {
    req.auth = { user: { id: actorId, email: "actor@example.test", role: "admin", permissions: [], must_change_password: false }, userInternalId: "1", csrfHash: sha256("csrf") } as Request["auth"];
    next();
  }
}));
import { sha256 } from "../../src/server/security/crypto.js";
import { createAdminsRouter } from "../../src/server/routes/admins.js";
import { errorHandler } from "../../src/server/errors.js";

const actorId = "00000000-0000-4000-8000-000000000001";
const memberId = "00000000-0000-4000-8000-000000000002";
function app() { const result = express(); result.use(express.json(), createAdminsRouter({} as AppConfig), errorHandler); return result; }
const post = (path: string, body: unknown) => request(app()).post(path).set("x-csrf-token", "csrf").send(body);
const sqlCalls = () => state.execute.mock.calls.map(([sql]) => String(sql));

beforeEach(() => {
  state.execute.mockReset(); state.verify.mockReset(); state.hash.mockReset();
  state.verify.mockResolvedValue(true); state.hash.mockResolvedValue("temporary-hash");
  state.execute.mockImplementation(async (sql: string) => {
    if (sql.startsWith("SELECT password_hash")) return [[{ password_hash: "acting-hash" }]];
    if (sql.startsWith("SELECT id FROM internal_users")) return [[{ id: "20" }]];
    return [{ affectedRows: 3 }];
  });
});

describe("admin password reset", () => {
  it("stores the temporary hash, requires a change, unlocks, revokes sessions, and audits", async () => {
    const response = await post(`/${memberId}/password-reset`, { temporary_password: "Temporary1!", current_password: "acting" });
    expect(response.status).toBe(204);
    expect(state.hash).toHaveBeenCalledWith("Temporary1!");
    expect(state.execute).toHaveBeenCalledWith(
      "UPDATE internal_users SET password_hash = ?, must_change_password = 1, failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?",
      ["temporary-hash", expect.any(Number), "20"]);
    expect(state.execute).toHaveBeenCalledWith("UPDATE user_sessions SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL", [expect.any(Number), expect.any(Number), "20"]);
    expect(sqlCalls().some((sql) => sql.includes("'team.password.reset'"))).toBe(true);
  });
  it("refuses the acting admin's own account and writes nothing", async () => {
    const response = await post(`/${actorId}/password-reset`, { temporary_password: "Temporary1!", current_password: "acting" });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("own_account");
    expect(state.execute).not.toHaveBeenCalled();
  });
});

describe("require password change for everyone else", () => {
  it("flags and signs out every other account, keeps the actor, and returns the count", async () => {
    const response = await post("/password-change-requirement", { current_password: "acting" });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ affected_count: 3 });
    expect(state.execute).toHaveBeenCalledWith("UPDATE internal_users SET must_change_password = 1, updated_at = ? WHERE id <> ? AND is_delete = 0", [expect.any(Number), "1"]);
    expect(state.execute).toHaveBeenCalledWith("UPDATE user_sessions SET revoked_at = ?, updated_at = ? WHERE user_id <> ? AND revoked_at IS NULL", [expect.any(Number), expect.any(Number), "1"]);
  });
  it("rejects an incorrect acting password without changing any account", async () => {
    state.verify.mockResolvedValue(false);
    const response = await post("/password-change-requirement", { current_password: "wrong" });
    expect(response.status).toBe(400);
    expect(sqlCalls().some((sql) => sql.startsWith("UPDATE"))).toBe(false);
  });
});
