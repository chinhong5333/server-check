import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/server/config.js";

/** One in-memory link row, so a download really changes what the next request sees. */
interface LinkRow { id: string; public_id: string; token_hash: string; credential_hash: string; script_encrypted: Buffer | null; expires_at: number; used_at: number | null; is_delete: number }
const state = vi.hoisted(() => ({
  permissions: ["view_projects", "edit_agent_settings"] as string[],
  minutes: undefined as number | undefined,
  agent: { id: "7", project_id: "3", server_name: "atlas", credential_hash: "", script_body: "", last_heartbeat_at: null as number | null },
  links: [] as unknown[]
}));
const links = state.links as LinkRow[];

const execute = vi.hoisted(() => vi.fn());
vi.mock("../../src/server/db.js", () => ({
  getPool: () => ({ execute }),
  verifyDatabaseConnection: vi.fn(),
  withTransaction: async (_config: unknown, operation: (connection: unknown) => Promise<unknown>) => operation({ execute })
}));
vi.mock("../../src/server/middleware/auth.js", async (original) => ({
  ...await original<typeof import("../../src/server/middleware/auth.js")>(),
  authenticate: () => (incoming: Request, _response: Response, next: NextFunction) => {
    incoming.auth = { user: { id: "user-1", email: "a@example.test", role: "sub_admin", permissions: state.permissions }, userInternalId: "9" } as never;
    next();
  }
}));
vi.mock("../../src/server/middleware/csrf.js", () => ({ requireCsrf: (_request: Request, _response: Response, next: NextFunction) => next() }));

import { createApp } from "../../src/server/app.js";
import { createAgentCredential, sha256 } from "../../src/server/security/crypto.js";
import { scriptBodyForIntegrity } from "../../src/server/services/security.js";

const config: AppConfig = {
  nodeEnv: "test", host: "127.0.0.1", port: 3100, publicBaseUrl: new URL("https://monitor.example.test"),
  database: { host: "127.0.0.1", port: 3306, name: "server_check_test", user: "server_check_test", password: "not-used", connectionLimit: 1 },
  jwt: { issuer: "server-check-test", audience: "server-check-backoffice-test", secret: "a".repeat(48), ttlSeconds: 300 },
  sessionIdleTimeoutSeconds: 1800
};
const credential = createAgentCredential("11111111-1111-4111-8111-111111111111");
const script = `#!/bin/sh\n# Atlas 服务器\nAGENT_CREDENTIAL='${credential.credential}'\necho report\n`;
const app = createApp(config).app;
const create = (body: object = { script }) => request(app).post("/api/v1/agents/agent-1/install-links").send(body);
const pathOf = (url: string) => new URL(url).pathname;

beforeEach(() => {
  vi.useRealTimers();
  links.length = 0;
  Object.assign(state, { permissions: ["view_projects", "edit_agent_settings"], minutes: undefined });
  Object.assign(state.agent, { credential_hash: credential.credentialHash, script_body: scriptBodyForIntegrity(script), last_heartbeat_at: null });
  execute.mockReset();
  execute.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.includes("FROM platform_settings")) return [state.minutes === undefined ? [] : [{ install_link_ttl_minutes: state.minutes }]];
    if (sql.includes("FROM agents a INNER JOIN projects")) return [[state.agent]];
    if (sql.includes("SET script_encrypted = NULL, is_delete = 1")) { for (const link of links) if (link.used_at === null) Object.assign(link, { script_encrypted: null, is_delete: 1 }); return [{}]; }
    if (sql.includes("INSERT INTO agent_install_links")) {
      const [public_id, , token_hash, credential_hash, script_encrypted, expires_at] = values as [string, string, string, string, Buffer, number];
      links.push({ id: String(links.length + 1), public_id, token_hash, credential_hash, script_encrypted, expires_at, used_at: null, is_delete: 0 });
      return [{}];
    }
    if (sql.includes("SELECT l.id, l.script_encrypted")) return [links.filter((link) => link.token_hash === values[0] && link.used_at === null && link.is_delete === 0
      && link.expires_at > Number(values[1]) && link.credential_hash === state.agent.credential_hash)];
    if (sql.includes("SET used_at = ?")) {
      const link = links.find((row) => row.id === values[2] && row.used_at === null && row.is_delete === 0);
      if (link) Object.assign(link, { used_at: values[0], script_encrypted: null });
      return [{ affectedRows: link ? 1 : 0 }];
    }
    if (sql.includes("SELECT l.used_at")) return [links.filter((link) => link.public_id === values[0]).map((link) => ({ ...link, is_current: link.credential_hash === state.agent.credential_hash ? 1 : 0, last_heartbeat_at: state.agent.last_heartbeat_at }))];
    return [{}];
  });
});

describe("one-time install links", () => {
  it("serves the exact script once, wipes it, and reports the download and the first report", async () => {
    const created = await create();
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ link_id: expect.any(String), url: expect.stringMatching(/^https:\/\/monitor\.example\.test\/install\/[A-Za-z0-9_-]{43}$/), expires_in_ms: 600_000 });
    const path = pathOf(created.body.url), statusPath = `/api/v1/agents/agent-1/install-links/${created.body.link_id}`;
    // Nothing stored gives the credential away: no token, no readable script.
    expect(links[0].token_hash).toBe(sha256(path.slice("/install/".length)));
    expect(links[0].script_encrypted!.includes(credential.credential)).toBe(false);
    expect((await request(app).get(statusPath)).body).toEqual({ status: "ready", first_report_at: null });
    expect((await request(app).head(path)).status).toBe(405);

    const first = await request(app).get(path);
    expect(first.status).toBe(200);
    expect(first.text).toBe(script);
    expect(first.headers["content-type"]).toContain("text/plain");
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(links[0].script_encrypted).toBeNull();
    expect((await request(app).get(statusPath)).body).toEqual({ status: "used", first_report_at: null });
    state.agent.last_heartbeat_at = Number(links[0].used_at) + 500;
    expect((await request(app).get(statusPath)).body).toEqual({ status: "used", first_report_at: state.agent.last_heartbeat_at });

    const second = await request(app).get(path);
    expect(second.status).toBe(404);
    expect(second.text).not.toContain("AGENT_CREDENTIAL");
  });

  it("lets only one of two downloads at the same moment succeed", async () => {
    const path = pathOf((await create()).body.url);
    const statuses = (await Promise.all([request(app).get(path), request(app).get(path)])).map((response) => response.status).sort();
    expect(statuses).toEqual([200, 404]);
  });

  it("refuses an expired link and follows the saved lifetime", async () => {
    state.minutes = 5;
    const created = await create();
    expect(created.body.expires_in_ms).toBe(300_000);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 299_000 });
    expect((await request(app).get(`/api/v1/agents/agent-1/install-links/${created.body.link_id}`)).body.status).toBe("ready");
    vi.setSystemTime(Date.now() + 2_000);
    expect((await request(app).get(pathOf(created.body.url))).status).toBe(404);
    expect(links[0].used_at).toBeNull();
    expect((await request(app).get(`/api/v1/agents/agent-1/install-links/${created.body.link_id}`)).body.status).toBe("expired");
  });

  it("refuses a wrong link, a replaced link, and a link from before a secret rotation", async () => {
    expect((await request(app).get(`/install/${"x".repeat(43)}`)).status).toBe(404);
    const replaced = await create(), current = await create();
    expect((await request(app).get(pathOf(replaced.body.url))).status).toBe(404);
    state.agent.credential_hash = sha256("another credential");
    expect((await request(app).get(pathOf(current.body.url))).status).toBe(404);
    expect((await request(app).get(`/api/v1/agents/agent-1/install-links/${current.body.link_id}`)).body.status).toBe("expired");
  });

  it.each([
    ["changed", script.replace("echo report", "echo changed")],
    ["extended on the credential line", script.replace(/^(AGENT_CREDENTIAL=.*)$/m, "$1; echo extra")],
    ["given a second credential line", `${script}AGENT_CREDENTIAL=x; echo extra\n`],
    ["from an older secret", script.replace(credential.credential, createAgentCredential("11111111-1111-4111-8111-111111111111").credential)]
  ])("never hosts a script that was %s", async (_case, body) => {
    const response = await create({ script: body });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("install_script_outdated");
    expect(links).toHaveLength(0);
  });

  it("saves the link expiry for global-settings admins only, and accepts whole minutes up to 24 hours", async () => {
    const settings = "/api/v1/settings/agent-setup";
    expect((await request(app).get(settings)).status).toBe(403);
    state.permissions = ["edit_global_settings"];
    expect((await request(app).get(settings)).body).toEqual({ install_link_ttl_minutes: 10 });
    for (const minutes of [0, 1441, 7.5, "30"]) expect((await request(app).patch(settings).send({ install_link_ttl_minutes: minutes })).status).toBe(422);
    expect(execute.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO platform_settings"))).toBe(false);
    expect((await request(app).patch(settings).send({ install_link_ttl_minutes: 1440 })).status).toBe(204);
    expect(execute.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO platform_settings"))![1]).toEqual(["platform", 1440, expect.any(Number), expect.any(Number)]);
  });

  it("needs permission to register agents or rotate secrets", async () => {
    state.permissions = ["view_projects"];
    expect((await create()).status).toBe(403);
    state.permissions = ["view_projects", "rotate_agent_secrets"];
    expect((await create()).status).toBe(201);
    expect((await create({ scripts: script })).status).toBe(422);
  });
});
