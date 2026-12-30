import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "../../src/server/security/crypto";
import type { AppConfig } from "../../src/server/config";
const { poolExecute, execute, transact } = vi.hoisted(() => ({ poolExecute: vi.fn(), execute: vi.fn(), transact: vi.fn() }));
vi.mock("../../src/server/db", () => ({ getPool: () => ({ execute: poolExecute }), withTransaction: transact }));
vi.mock("../../src/server/services/incidents", () => ({ resolveHeartbeatIncident: vi.fn(), recordAgentCondition: vi.fn(),
  evaluateTelemetryIncidents: vi.fn(async () => ({ status: "healthy", probableCause: null, ramAvailablePercent: 80, diskAvailablePercent: null, load5PerCore: 0 })) }));
import { createHeartbeatRouter } from "../../src/server/routes/heartbeat";
import { errorHandler } from "../../src/server/errors";
import { recordAgentCondition } from "../../src/server/services/incidents";
const id = "2eaac131-76e2-4d36-b1f4-54ddf5a17a6f";
const credential = `ag_${id}.synthetic-secret`;
const body = {
  sequence_id: 1, observed_at: 1, agent_version: "1.3.0",
  health_probe: { checked_at: 1, outcome: "healthy", http_status_code: 200, latency_ms: 18, error_code: null, error_message: null },
  database_health: { status: "alive", message: "", connection_count: 58, connection_max: 150,
    threads_running: 1, peak_connections: 67, long_queries: 0, db_size_mb: 8329.7,
    raw: { status: "alive", fragmented_mb: "46.0" } },
  metrics: { cpu_count: 1, load_1: 0, load_5: 0, load_15: 0, memory_total_bytes: 100,
    memory_available_bytes: 80, swap_total_bytes: 0, swap_free_bytes: 0, uptime_seconds: 100 },
  filesystems: [], top_processes: [], service_checks: {
    apache: { service_name: "apache2", status: "active" }, nginx: { service_name: "nginx", status: "inactive" }
  }
};
function app(checks: unknown) {
  poolExecute.mockResolvedValue([[{ id: "1", public_id: id, project_id: "2", server_name: "Synthetic",
    project_name: "Test", credential_hash: sha256(credential), ram_available_threshold_percent: "15",
    disk_available_threshold_percent: "10", load_5_per_core_threshold: "1", check_configuration_json: checks }]]);
  const result = express(); result.use(createHeartbeatRouter({} as AppConfig), errorHandler); return result;
}
describe("Health result persistence", () => {
  beforeEach(() => {
    vi.mocked(recordAgentCondition).mockClear();
    execute.mockReset(); poolExecute.mockReset(); transact.mockReset();
    execute.mockImplementation(async (sql: string, values: unknown[]) => {
      expect(sql.match(/\?/g)?.length ?? 0).toBe(values.length);
      if (sql.includes("SELECT middleware_failure_threshold")) return [[{middleware_failure_threshold:2,middleware_failure_count:0}]];
      if (sql.includes("FROM agents") && sql.includes("FOR UPDATE")) return [[{ id: "1" }]];
      return sql.trim().startsWith("SELECT") ? [[]] : [{ insertId: 4, affectedRows: 1 }];
    });
    transact.mockImplementation(async (_config, operation) => operation({ execute }));
  });
  it("persists both service samples and an independently labelled latest snapshot", async () => {
    const response = await request(app(JSON.stringify({ apache: true, nginx: true, middleware_api: true })))
      .post("/").set("authorization", `Bearer ${credential}`).send(body);
    expect(response.status).toBe(202);
    expect(response.body.telemetry_accepted).toBe(true);
    const metricInsert = execute.mock.calls.find(([sql]) => sql.includes("INSERT INTO metric_samples"));
    expect(metricInsert?.[0]).toContain("database_health_json");
    expect(metricInsert?.[1]).toContain(JSON.stringify(body.database_health));
    expect(execute.mock.calls.filter(([sql]) => sql.includes("INSERT INTO service_check_samples"))).toHaveLength(2);
    const update = execute.mock.calls.find(([sql]) => sql.includes("last_service_checks_json = ?"));
    const snapshot = JSON.parse(update?.[1][11]);
    expect(snapshot.apache.status).toBe("active"); expect(snapshot.nginx.status).toBe("inactive");
    expect(snapshot.middleware_api.http_status_code).toBe(200);
  });
  it("does not advance a failure streak for a duplicate sequence", async () => {
    const original=execute.getMockImplementation()!;
    execute.mockImplementation((sql:string,values:unknown[])=>sql.includes("SELECT id FROM metric_samples")?Promise.resolve([[{id:"existing"}]]):original(sql,values));
    const response=await request(app({apache:true,nginx:true,middleware_api:true})).post("/").set("authorization",`Bearer ${credential}`).send({...body,health_probe:{...body.health_probe,outcome:"unhealthy",http_status_code:null,error_code:"timeout"}});
    expect(response.status).toBe(202);
    expect(execute.mock.calls.some(([sql])=>sql.includes("middleware_failure_count"))).toBe(false);
    expect(execute.mock.calls.some(([sql])=>sql.includes("last_uptime_seconds"))).toBe(false);
  });
  it("accepts legacy Apache/API reports without an Nginx field", async () => {
    const response = await request(app(null)).post("/").set("authorization", `Bearer ${credential}`)
      .send({ ...body, service_checks: { apache: body.service_checks.apache } });
    expect(response.status).toBe(202);
    const update = execute.mock.calls.find(([sql]) => sql.includes("last_service_checks_json = ?"));
    expect(JSON.parse(update?.[1][11]).nginx.status).toBe("disabled");
  });
  it("accepts metrics when Nginx is turned on but the installed script does not run it", async () => {
    // Apache turned off and Nginx turned on after an Apache-only script was installed.
    const response = await request(app({ apache: false, nginx: true, middleware_api: true }))
      .post("/").set("authorization", `Bearer ${credential}`).send({ ...body, service_checks: { apache: body.service_checks.apache } });
    expect(response.status).toBe(202); expect(response.body.telemetry_accepted).toBe(true);
    expect(execute.mock.calls.some(([sql]) => sql.includes("INSERT INTO metric_samples"))).toBe(true);
    const snapshot = JSON.parse(execute.mock.calls.find(([sql]) => sql.includes("last_service_checks_json = ?"))?.[1][11]);
    expect([snapshot.apache.status, snapshot.nginx.status]).toEqual(["disabled", "disabled"]);
    expect(recordAgentCondition).not.toHaveBeenCalledWith(expect.anything(),expect.anything(),expect.objectContaining({type:"telemetry_invalid"}),expect.any(Number));
  });
  it("collects missing telemetry as a warning while accepting liveness",async()=>{
    const response=await request(app(null)).post("/").set("authorization",`Bearer ${credential}`).send();
    expect(response.status).toBe(202);
    expect(recordAgentCondition).toHaveBeenCalledWith(expect.anything(),expect.anything(),expect.objectContaining({type:"telemetry_missing",severity:"warning"}),expect.any(Number));
  });
  it("collects malformed JSON as invalid telemetry without rejecting liveness",async()=>{
    const response=await request(app(null)).post("/").set("authorization",`Bearer ${credential}`).set("content-type","application/json").send("{invalid");
    expect(response.status).toBe(422);expect(response.body.heartbeat_accepted).toBe(true);
    expect(recordAgentCondition).toHaveBeenCalledWith(expect.anything(),expect.anything(),expect.objectContaining({type:"telemetry_invalid"}),expect.any(Number));
  });
  it("saves 10 reports a minute from one agent, refuses more, and raises one alert for them",async()=>{
    const server=app(null),send=(secret=credential)=>request(server).post("/").set("authorization",`Bearer ${secret}`).send();
    for(let n=0;n<10;n++) expect((await send()).status).toBe(202);
    execute.mockClear();vi.mocked(recordAgentCondition).mockClear();
    for(let n=0;n<3;n++) expect(await send()).toMatchObject({status:429,body:{error:{code:"too_many_reports"}}});
    expect(execute.mock.calls.some(([sql])=>sql.includes("INSERT INTO heartbeat_events"))).toBe(false);
    expect(vi.mocked(recordAgentCondition).mock.calls.map(([,,condition])=>condition.type)).toEqual(["report_flood"]);
    // Someone without the secret is turned away first and cannot use up the agent's reports.
    expect((await send(`ag_${id}.wrong`)).status).toBe(401);
  });
  it("accepts a report with odd values that any user of the server can cause",async()=>{
    const file={path:"/home/u/my\u00a0key/.aws/credentials",group:"secret",inode:"1",size_bytes:9.3e18,modified_at:0,changed_at:1000,mode:"0",uid:0,gid:0};
    const odd={...body,health_probe:{...body.health_probe,outcome:"unhealthy",http_status_code:999,error_code:"http_status_error"},
      database_health:{...body.database_health,message:"cut in half \ud83d"},top_processes:[{command:"",cpu_percent:99,memory_percent:1}],
      filesystems:[{filesystem:"s3fs",mount_point:"/",total_bytes:2**64,available_bytes:2**64,inode_used_percent:null}],
      security:{integrity:null,cloud_assist:{installed:false,task_ids:[],script_line_count:0},logins:[],login_history:null,listening_ports:[],port_processes:[],
        watched_files:{scanned_at:null,files:[file]}}};
    // Agents before 1.8.0 write a file date of 1970-01-01 like this.
    const text=JSON.stringify(odd).replace('"modified_at":0','"modified_at":0000');
    const response=await request(app(null)).post("/").set("authorization",`Bearer ${credential}`).set("content-type","application/json").send(text);
    expect(response.status,JSON.stringify(response.body)).toBe(202);
    const saved=execute.mock.calls.find(([sql])=>sql.includes("INSERT INTO metric_samples"))![1];
    expect(saved.find((value:unknown)=>String(value).includes("cut in half"))).toContain("cut in half \ufffd");
    expect(saved).toContain(JSON.stringify([{command:"(no name)",cpu_percent:99,memory_percent:1}]));
  });
});
