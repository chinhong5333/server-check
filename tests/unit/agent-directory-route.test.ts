import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/server/config.js";

const { query, execute } = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn() }));
vi.mock("../../src/server/db.js", () => ({ getPool: () => ({ query, execute }), withTransaction: vi.fn() }));
vi.mock("../../src/server/middleware/auth.js", () => ({
  authenticate: () => (_request: Request, _response: Response, next: NextFunction) => next(),
  requirePermission: (permission: string) => (_request: Request, response: Response, next: NextFunction) => {
    response.setHeader("x-required-permission", permission); next();
  }
}));
import { createAgentsRouter } from "../../src/server/routes/agents.js";
import { errorHandler } from "../../src/server/errors.js";

function app() {
  const server = express();
  server.use(createAgentsRouter({} as AppConfig), errorHandler);
  return server;
}
const row = (id: string, project: string, extra: object = {}) => ({
  id, public_id: `agent-${id}`, server_name: `server-${id}`, status: "healthy", probable_cause: null, last_heartbeat_at: "1798000000000",
  project_id: project, project_public_id: `project-${project}`, project_name: `Project ${project}`, ...extra
});

beforeEach(() => { query.mockReset(); execute.mockReset(); execute.mockResolvedValue([[]]); });

describe("Agent directory", () => {
  it("groups every agent by project and marks project and agent maintenance", async () => {
    query.mockResolvedValueOnce([[
      row("1", "7", { status: "critical", probable_cause: "Heartbeat overdue", last_heartbeat_at: null }), row("2", "7"), row("3", "4")
    ]]);
    execute.mockResolvedValueOnce([[{ project_id: "7", agent_id: "2", starts_at: 0 }, { project_id: "4", agent_id: null, starts_at: Date.now() + 3_600_000 }]]);
    const response = await request(app()).get("/");
    expect(response.status).toBe(200);
    expect(response.headers["x-required-permission"]).toBe("view_projects");
    expect(response.body).toEqual([
      { id: "project-7", name: "Project 7", maintenance: null, agents: [
        { id: "agent-1", server_name: "server-1", status: "critical", probable_cause: "Heartbeat overdue", last_heartbeat_at: null, maintenance: null },
        { id: "agent-2", server_name: "server-2", status: "healthy", probable_cause: null, last_heartbeat_at: 1798000000000, maintenance: { status: "active", scope: "agent" } }
      ] },
      { id: "project-4", name: "Project 4", maintenance: { status: "scheduled", scope: "project" }, agents: [
        { id: "agent-3", server_name: "server-3", status: "healthy", probable_cause: null, last_heartbeat_at: 1798000000000, maintenance: { status: "scheduled", scope: "project" } }
      ] }
    ]);
  });

  it("rejects query fields it does not declare", async () => {
    const response = await request(app()).get("/?project=project-7");
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(query).not.toHaveBeenCalled();
  });
});
