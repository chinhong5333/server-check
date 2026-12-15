import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/server/config.js";

const state = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../../src/server/db.js", () => ({ getPool: () => ({ execute: state.execute }) }));
vi.mock("../../src/server/security/jwt.js", async (original) => ({
  ...await original<typeof import("../../src/server/security/jwt.js")>(),
  verifySessionJwt: async () => ({ sub: "user-public", sid: "session-public", role: "sub_admin", exp: Math.floor(Date.now() / 1000) + 3600 })
}));
import { authenticate } from "../../src/server/middleware/auth.js";
import { errorHandler } from "../../src/server/errors.js";

const config = { nodeEnv: "test", jwt: { issuer: "test", audience: "test", secret: "x".repeat(48), ttlSeconds: 900 } } as unknown as AppConfig;
function app(options?: { allowPasswordChangeRequired?: boolean }) {
  const result = express();
  result.get("/probe", authenticate(config, options), (req, res) => { res.json({ must_change_password: req.auth!.user.must_change_password }); });
  result.use(errorHandler);
  return result;
}
const probe = (options?: { allowPasswordChangeRequired?: boolean }) => request(app(options)).get("/probe").set("cookie", "server_check_session=synthetic; __Host-server_check_session=synthetic");

beforeEach(() => {
  const now = Date.now();
  state.execute.mockReset();
  state.execute.mockImplementation(async (sql: string) => sql.startsWith("SELECT") ? [[{
    session_internal_id: "5", session_public_id: "session-public", csrf_hash: "hash", expires_at: now + 3_600_000,
    revoked_at: null, last_seen_at: now, user_internal_id: "9", user_public_id: "user-public", email: "member@example.test",
    role: "sub_admin", permissions_json: "[]", is_disabled: 0, must_change_password: 1
  }]] : [{ affectedRows: 1 }]);
});

describe("required password change enforcement", () => {
  it("rejects a flagged user on ordinary routes with password_change_required", async () => {
    const response = await probe();
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("password_change_required");
  });
  it("lets a flagged user reach routes that allow a pending password change", async () => {
    const response = await probe({ allowPasswordChangeRequired: true });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ must_change_password: true });
  });
});
