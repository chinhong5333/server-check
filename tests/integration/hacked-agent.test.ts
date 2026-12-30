import { randomUUID } from "node:crypto";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { SecurityReport } from "../../src/shared/security.js";
import { assertSafeTestDatabase, loadConfig, type AppConfig } from "../../src/server/config.js";
import { closePool, getPool, withTransaction } from "../../src/server/db.js";
import { runMigrations } from "../../src/server/migrations.js";
import { encryptPlatformTelegramBotToken } from "../../src/server/security/telegram-secrets.js";
import { lockAgentAlerts } from "../../src/server/services/alert-queue.js";
import { recordAgentCondition, type AgentIdentity } from "../../src/server/services/incidents.js";
import { processSecurityReport } from "../../src/server/services/security.js";
import { deliverTelegram } from "../../src/server/workers.js";

// What one hacked server can do to the others, on a real database.
let config: AppConfig;
const agents: AgentIdentity[] = [];
const now = Date.now();

async function insert(table: string, values: Record<string, string | number | null>): Promise<string> {
  const names = Object.keys(values);
  const [result] = await getPool(config).execute<ResultSetHeader>(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, Object.values(values));
  return String(result.insertId);
}

beforeAll(async () => {
  config = loadConfig();
  assertSafeTestDatabase(config);
  await runMigrations(config);
  const stamp = { created_at: now, updated_at: now, is_delete: 0 };
  const limits = { ram_available_threshold_percent: 15, disk_available_threshold_percent: 10, load_5_per_core_threshold: 1.5, heartbeat_interval_seconds: 60 };
  for (const name of ["hacked", "other"]) {
    const publicId = randomUUID();
    const projectId = await insert("projects", { public_id: publicId, name: `Synthetic ${name}`, slug: publicId, ...limits, heartbeat_grace_seconds: 0, ...stamp });
    const agentId = await insert("agents", { public_id: publicId, project_id: projectId, server_name: name, health_api_url: null, health_request_timeout_seconds: 5,
      apache_service_name: "apache2", credential_hash: "0".repeat(64), credential_hint: "synthetic", telegram_alert_cooldown_seconds: 900, ...limits, ...stamp });
    agents.push({ agentInternalId: agentId, agentPublicId: publicId, serverName: name, projectInternalId: projectId, projectName: `Synthetic ${name}` });
  }
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const agent of agents) {
    await getPool(config).execute("DELETE o FROM notification_outbox o INNER JOIN incidents i ON i.id = o.incident_id WHERE i.agent_id = ?", [agent.agentInternalId]);
    for (const table of ["incidents", "agent_login_ips"]) await getPool(config).execute(`DELETE FROM ${table} WHERE agent_id = ?`, [agent.agentInternalId]);
    await getPool(config).execute("DELETE FROM agents WHERE id = ?", [agent.agentInternalId]);
    await getPool(config).execute("DELETE FROM projects WHERE id = ?", [agent.projectInternalId]);
  }
  await getPool(config).execute("DELETE FROM platform_telegram_settings WHERE telegram_chat_id = 'synthetic-chat'");
  await closePool();
});

it("sends another server's alert before the second one of a server with a long queue", async () => {
  await insert("platform_telegram_settings", { scope_key: "platform", telegram_chat_id: "synthetic-chat", created_at: now, updated_at: now, is_delete: 0,
    telegram_bot_token_encrypted: encryptPlatformTelegramBotToken(config.jwt.secret, "123456789:synthetic_token_for_tests_only") });
  const [hacked, other] = agents as [AgentIdentity, AgentIdentity];
  const open = (agent: AgentIdentity, type: string) => withTransaction(config, async (connection) => {
    await lockAgentAlerts(connection, agent.agentInternalId);
    await recordAgentCondition(connection, agent, { type, severity: "critical", probableCause: type, details: {} }, now);
  });
  for (let index = 0; index < 30; index += 1) await open(hacked, `synthetic_${index}`);
  await open(other, "heartbeat_missed");
  await getPool(config).execute("UPDATE notification_outbox SET next_attempt_at = 0 WHERE status = 'pending'");

  const sent: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).text.split("\n")[1]);
    return new Response('{"ok":true}');
  }));
  // Telegram takes one message every few seconds, so each pass of the worker sends one.
  for (let pass = 0; pass < 2; pass += 1) {
    await getPool(config).execute("UPDATE telegram_delivery_state SET next_delivery_at = 0");
    await deliverTelegram(config);
  }
  expect(sent).toEqual(["hacked · Project Synthetic hacked", "other · Project Synthetic other"]);
});

it("keeps at most 1,000 login IPs per server and never drops one that a person decided on", async () => {
  const agent = agents[0]!;
  const read = async (where = "") => Number((await getPool(config).execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS total FROM agent_login_ips WHERE agent_id = ? ${where}`, [agent.agentInternalId]))[0][0]!.total);
  let next = 0;
  const report = (): SecurityReport => ({ integrity: null, cloud_assist: { installed: false, task_ids: [], script_line_count: 0 }, login_history: null,
    listening_ports: ["0.0.0.0:22"], watched_files: { scanned_at: null, files: [] },
    logins: Array.from({ length: 20 }, () => { next += 1; return { at: now + next, ip: `10.0.${next >> 8}.${next & 255}`, user: "root", method: "publickey" }; }) });
  const send = () => withTransaction(config, async (connection) => {
    await lockAgentAlerts(connection, agent.agentInternalId);
    await processSecurityReport(connection, agent, report(), now + next);
  });
  for (let index = 0; index < 3; index += 1) await send();
  await getPool(config).execute("UPDATE agent_login_ips SET status = 'unsafe', reviewed_at = 1, last_seen_at = 1 WHERE agent_id = ? ORDER BY id LIMIT 5", [agent.agentInternalId]);
  for (let index = 0; index < 52; index += 1) await send();
  expect(await read()).toBe(1000);
  expect(await read("AND reviewed_at IS NOT NULL")).toBe(5);
});
