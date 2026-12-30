import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/server/config.js";

const { poolExecuteMock, transactionExecuteMock, withTransactionMock } = vi.hoisted(() => ({
  poolExecuteMock: vi.fn(),
  transactionExecuteMock: vi.fn(),
  withTransactionMock: vi.fn()
}));

vi.mock("../../src/server/db.js", () => ({
  getPool: () => ({ execute: poolExecuteMock }),
  withTransaction: withTransactionMock
}));

vi.mock("../../src/server/middleware/auth.js", async original => ({
  ...await original<typeof import("../../src/server/middleware/auth.js")>(),
  authenticate: () => (request: Request, _response: Response, next: NextFunction) => {
    request.auth = {
      // x-role: sub_admin simulates a sub-admin holding only view_projects.
      user: { id: "user-1", email: "admin@example.com", role: (request.get("x-role") ?? "admin") as "admin", permissions: ["view_projects"] },
      userInternalId: "9",
      sessionId: "session-1",
      sessionInternalId: "10",
      csrfHash: "not-used",
      expiresAt: Date.now() + 60_000,
      jwtExpiresAt: Date.now() + 60_000
    };
    next();
  },
  requireRole: () => (_request: Request, _response: Response, next: NextFunction) => next()
}));

vi.mock("../../src/server/middleware/csrf.js", () => ({
  requireCsrf: (_request: Request, _response: Response, next: NextFunction) => next()
}));

import { errorHandler } from "../../src/server/errors.js";
import { createProjectsRouter } from "../../src/server/routes/projects.js";
import { SECURITY_EVENT_TYPES } from "../../src/shared/security.js";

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

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(createProjectsRouter(config));
  app.use(errorHandler);
  return app;
}

describe("agent settings update route", () => {
  beforeEach(() => {
    poolExecuteMock.mockReset();
    transactionExecuteMock.mockReset();
    withTransactionMock.mockReset();
    poolExecuteMock.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM projects")) {
        return [[{ id: "21", public_id: "project-1", name: "Project Atlas", slug: "project-atlas" }], []];
      }
      if (sql.includes("FROM agents")) {
        return [[{
          id: "31",
          public_id: "agent-1",
          server_name: "atlas-web-01",
          health_api_url: "https://atlas.example.com/health",
          ram_available_threshold_percent: "15",
          disk_available_threshold_percent: "10",
          load_5_per_core_threshold: "1.5",
          heartbeat_interval_seconds: 120,
          telegram_alert_cooldown_seconds: 900
        }], []];
      }
      if (sql.includes("FROM platform_settings")) return [[], []];
      throw new Error(`Unexpected pool query: ${sql}`);
    });
    transactionExecuteMock.mockResolvedValue([{ affectedRows: 1 }]);
    withTransactionMock.mockImplementation(async (_config, operation) =>
      operation({ execute: transactionExecuteMock })
    );
  });

  it.each(["0.76", "0", null])("lists raw latest-heartbeat load without changing per-core values (%s)", async (rawLoad) => {
    poolExecuteMock.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM projects")) return [[{ id: "21", public_id: "project-1" }], []];
      if (sql.includes("FROM agents")) return [[{
        id: "31", public_id: "agent-1", server_name: "Synthetic",
        latest_load_5: rawLoad, last_load_5_per_core: "0.19",
        load_5_per_core_threshold: "1.5"
      }], []];
      if (sql.includes("FROM incidents")) return [[], []];
      throw new Error("Unexpected query");
    });
    const response = await request(createTestApp()).get("/project-1/agents");
    expect(response.status).toBe(200);
    expect(response.body[0]).toMatchObject({
      latest_load_5: rawLoad === null ? null : Number(rawLoad),
      load_5_per_core: 0.19, load_5_per_core_threshold: 1.5
    });
    const sql = poolExecuteMock.mock.calls[1][0];
    expect(sql).toContain("m.received_at = agents.last_heartbeat_at");
    expect(sql).toContain("m.is_delete = 0");
    expect(withTransactionMock).not.toHaveBeenCalled();
  });

  it("updates configuration without rotating credentials or clearing monitoring state", async () => {
    const response = await request(createTestApp())
      .put("/project-1/agents/agent-1")
      .send({
        server_name: "atlas-web-renamed",
        ram_available_threshold_percent: 15,
        disk_available_threshold_percent: 10,
        load_5_per_core_threshold: 1.5,
        heartbeat_interval_seconds: 120,
        telegram_alert_cooldown_seconds: 900,
        middleware_failure_threshold: 3
      });

    expect(response.status).toBe(204);
    const statements = transactionExecuteMock.mock.calls.map(([sql]) => String(sql));
    const updateStatement = statements.find((sql) => sql.includes("UPDATE agents"));
    expect(updateStatement).toBeDefined();
    expect(updateStatement).not.toContain("credential_hash");
    expect(updateStatement).not.toContain("credential_hint");
    expect(updateStatement).not.toContain("status =");
    expect(updateStatement).not.toContain("last_heartbeat_at");
    expect(updateStatement).not.toContain("last_metrics_at");
    expect(updateStatement).not.toContain("health_api_url");
    expect(updateStatement).toContain("middleware_failure_threshold = ?");
    expect(updateStatement).toContain("middleware_failure_count = IF(middleware_failure_threshold = ?, middleware_failure_count, 0)");
    const saved = transactionExecuteMock.mock.calls.find(([sql])=>String(sql).includes("UPDATE agents"))!;
    expect(String(saved[0]).match(/\?/g)?.length).toBe(saved[1].length);
    expect(saved[1].slice(9,11)).toEqual([3,3]);
    expect(saved[1][1]).toBeNull();
    expect(saved[1][2]).toBeNull();
    expect(statements.some((sql) => sql.includes("UPDATE incidents"))).toBe(false);
    expect(statements.some((sql) => sql.includes("UPDATE notification_outbox"))).toBe(false);
    expect(statements.some((sql) => sql.includes("'agent.update'"))).toBe(true);

    const auditCall = transactionExecuteMock.mock.calls.find(([sql]) =>
      String(sql).includes("'agent.update'")
    );
    expect(JSON.parse(String(auditCall?.[1]?.[3]))).toMatchObject({
      previous_server_name: "atlas-web-01",
      server_name: "atlas-web-renamed",
      credential_rotated: false
    });
  });

  it("saves security switches and closes the open alert of a check turned off, leaving other alerts open", async () => {
    transactionExecuteMock.mockImplementation(async (sql: string) =>
      sql.includes("SELECT id FROM incidents") ? [[{ id: "77" }], []] : [{ affectedRows: 1 }]);
    const security_checks = { ssh_logins: true, watched_files: true, listening_ports: false, cloud_assist: true, agent_self_check: true };
    const response = await request(createTestApp()).put("/project-1/agents/agent-1").send({
      server_name: "atlas-web-01", ram_available_threshold_percent: 15, disk_available_threshold_percent: 10, load_5_per_core_threshold: 1.5,
      heartbeat_interval_seconds: 120, telegram_alert_cooldown_seconds: 900, middleware_failure_threshold: 2, security_checks
    });
    expect(response.status).toBe(204);
    const saved = transactionExecuteMock.mock.calls.find(([sql]) => String(sql).includes("UPDATE agents"))!;
    expect(String(saved[0])).toContain("security_checks_json = COALESCE(?, security_checks_json)");
    expect(JSON.parse(saved[1][2])).toEqual(security_checks);
    const select = transactionExecuteMock.mock.calls.find(([sql]) => String(sql).includes("SELECT id FROM incidents"))!;
    expect(select[1]).toEqual(["31", "listening_ports_changed"]);
    const resolved = transactionExecuteMock.mock.calls.find(([sql]) => String(sql).includes("UPDATE incidents SET status = 'resolved'"))!;
    expect(resolved[1][2]).toBe("77");
    const audit = transactionExecuteMock.mock.calls.find(([sql]) => String(sql).includes("'agent.update'"))!;
    expect(JSON.parse(String(audit[1][3]))).toMatchObject({ security_checks, closed_security_alerts: 1 });
  });

  it("persists optional selections and creates a script without an API URL", async () => {
    transactionExecuteMock.mockResolvedValue([{ affectedRows: 1, insertId: 31 }]);
    const checks = { apache: false, nginx: true, middleware_api: false };
    const response = await request(createTestApp()).post("/project-1/agent-installations").send({
      server_name: "nginx-test", health_api_url: null, checks,
      ram_available_threshold_percent: 15, disk_available_threshold_percent: 10,
      load_5_per_core_threshold: 1.5, heartbeat_interval_seconds: 120, telegram_alert_cooldown_seconds: 900
    });
    expect(response.status).toBe(201);
    expect(response.body.script).toContain("HEALTH_API_URL=''");
    expect(response.body.script).not.toContain("CHECK_");
    const insert = transactionExecuteMock.mock.calls.find(([sql]) => String(sql).includes("INSERT INTO agents"));
    expect(insert?.[1][3]).toBeNull();
    expect(JSON.parse(insert?.[1][4])).toEqual(checks);
    expect(String(insert?.[0]).match(/\?/g)?.length).toBe(insert?.[1].length);
  });

  it("updates the selections during explicit replacement and clears the previous result", async () => {
    const checks = { apache: false, nginx: true, middleware_api: false };
    const response = await request(createTestApp()).post("/project-1/agents/agent-1/credential-rotation")
      .send({ health_api_url: null, checks });
    expect(response.status).toBe(200);
    const update = transactionExecuteMock.mock.calls.find(([sql]) => String(sql).includes("SET credential_hash"));
    expect(update?.[0]).toContain("last_service_checks_json = NULL");
    expect(JSON.parse(update?.[1][3])).toEqual(checks);
    expect(String(update?.[0]).match(/\?/g)?.length).toBe(update?.[1].length);
  });

  it("saves check selections and refuses to enable Middleware API without a saved URL", async () => {
    const base = { server_name: "atlas-web-01", ram_available_threshold_percent: 15, disk_available_threshold_percent: 10,
      load_5_per_core_threshold: 1.5, heartbeat_interval_seconds: 120, telegram_alert_cooldown_seconds: 900, middleware_failure_threshold: 2 };
    const off = { apache: false, nginx: false, middleware_api: false };
    expect((await request(createTestApp()).put("/project-1/agents/agent-1").send({ ...base, checks: off })).status).toBe(204);
    const saved = transactionExecuteMock.mock.calls.find(([sql]) => String(sql).includes("UPDATE agents"))!;
    expect(saved[1][1]).toBe(JSON.stringify(off));
    transactionExecuteMock.mockClear();
    poolExecuteMock.mockImplementation(async (sql: string) => sql.includes("FROM projects")
      ? [[{ id: "21", public_id: "project-1", name: "Project Atlas", slug: "project-atlas" }], []]
      : [[{ id: "31", public_id: "agent-1", server_name: "atlas-web-01", health_api_url: null }], []]);
    const refused = await request(createTestApp()).put("/project-1/agents/agent-1").send({ ...base, checks: { ...off, middleware_api: true } });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("middleware_url_missing");
    expect(transactionExecuteMock).not.toHaveBeenCalled();
  });

  it("bulk-saves each agent's own check values", async () => {
    const first = "00000000-0000-4000-8000-0000000000a1", second = "00000000-0000-4000-8000-0000000000a2";
    transactionExecuteMock.mockImplementation(async (sql: string) => String(sql).includes("FROM agents") ? [[
      { id: "31", public_id: first, server_name: "with-url", health_api_url: "https://atlas.example.com/health" },
      { id: "32", public_id: second, server_name: "no-url", health_api_url: null }], []] : [{ affectedRows: 1 }]);
    const agents = [
      { agent_id: first, checks: { apache: false, nginx: true, middleware_api: true } },
      { agent_id: second, checks: { apache: true, nginx: false, middleware_api: false } }];
    const response = await request(createTestApp()).patch("/project-1/agent-checks").send({ agents });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ updated_count: 2 });
    const saved = transactionExecuteMock.mock.calls.filter(([sql]) => String(sql).startsWith("UPDATE agents SET check_configuration_json"))
      .map(([, values]) => [values[2], JSON.parse(values[0])]);
    expect(saved).toEqual([["31", agents[0].checks], ["32", agents[1].checks]]);
    expect(transactionExecuteMock.mock.calls.some(([sql]) => String(sql).includes("'agent.checks.bulk_update'"))).toBe(true);
  });

  it("saves nothing when Middleware API is on without a URL or an agent is outside the project", async () => {
    const agentId = "00000000-0000-4000-8000-0000000000a2";
    transactionExecuteMock.mockImplementation(async (sql: string) => String(sql).includes("FROM agents")
      ? [[{ id: "32", public_id: agentId, server_name: "no-url", health_api_url: null }], []] : [{ affectedRows: 1 }]);
    const refused = await request(createTestApp()).patch("/project-1/agent-checks")
      .send({ agents: [{ agent_id: agentId, checks: { apache: true, nginx: false, middleware_api: true } }] });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe("middleware_url_missing");
    transactionExecuteMock.mockImplementation(async (sql: string) => String(sql).includes("FROM agents") ? [[], []] : [{ affectedRows: 1 }]);
    const missing = await request(createTestApp()).patch("/project-1/agent-checks")
      .send({ agents: [{ agent_id: agentId, checks: { apache: false, nginx: false, middleware_api: false } }] });
    expect(missing.status).toBe(404);
    expect(transactionExecuteMock.mock.calls.some(([sql]) => String(sql).startsWith("UPDATE agents"))).toBe(false);
  });

  it("refuses check changes from a sub-admin without Register & Edit Agents", async () => {
    const checks = { apache: false, nginx: false, middleware_api: false };
    const bulk = await request(createTestApp()).patch("/project-1/agent-checks").set("x-role", "sub_admin")
      .send({ agents: [{ agent_id: "00000000-0000-4000-8000-0000000000a1", checks }] });
    const single = await request(createTestApp()).put("/project-1/agents/agent-1").set("x-role", "sub_admin").send({ checks });
    expect([bulk.status, single.status]).toEqual([403, 403]);
    expect(withTransactionMock).not.toHaveBeenCalled();
  });

  it("rotates credentials only through the explicit replacement-script endpoint", async () => {
    const response = await request(createTestApp())
      .post("/project-1/agents/agent-1/credential-rotation")
      .send({ health_api_url: "https://atlas.example.com/replacement-health" });

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toMatchObject({
      agent_id: "agent-1",
      script_filename: "server-check-atlas-web-01.sh",
      crontab_entry: "* * * * * /bin/sh '/root/server-check-atlas-web-01.sh'",
      credential_shown_once: true
    });
    expect(response.body.script).toContain("# Agent: atlas-web-01");
    expect(response.body.script).toContain("HEALTH_API_URL='https://atlas.example.com/replacement-health'");

    const statements = transactionExecuteMock.mock.calls.map(([sql]) => String(sql));
    const credentialUpdate = statements.find((sql) => sql.includes("UPDATE agents"));
    expect(credentialUpdate).toContain("credential_hash");
    expect(credentialUpdate).toContain("health_api_url");
    // A hacked server's new script learns the server as it is, so its security alerts and their messages must stay.
    for (const target of ["UPDATE incidents", "UPDATE notification_outbox"]) {
      const [sql, values] = transactionExecuteMock.mock.calls.find(([statement]) => String(statement).includes(target))!;
      expect(sql).toMatch(/incident_type NOT IN \((\?, )+\?\)/);
      expect(values).toEqual(expect.arrayContaining([...SECURITY_EVENT_TYPES]));
      expect(String(sql).match(/\?/g)).toHaveLength(values.length);
    }
    expect(statements.some((sql) => sql.includes("'agent.credential.rotate'"))).toBe(true);
  });

  it("rejects Server Health API URL changes through general agent settings", async () => {
    const response = await request(createTestApp())
      .put("/project-1/agents/agent-1")
      .send({
        server_name: "atlas-web-01",
        health_api_url: "https://atlas.example.com/not-allowed-here",
        ram_available_threshold_percent: 15,
        disk_available_threshold_percent: 10,
        load_5_per_core_threshold: 1.5,
        heartbeat_interval_seconds: 120,
        telegram_alert_cooldown_seconds: 900
      });

    expect(response.status).toBe(422);
    expect(withTransactionMock).not.toHaveBeenCalled();
  });

  it("requires Server Health API URL when generating a replacement script", async () => {
    const response = await request(createTestApp())
      .post("/project-1/agents/agent-1/credential-rotation")
      .send({});

    expect(response.status).toBe(422);
    expect(withTransactionMock).not.toHaveBeenCalled();
  });
});
