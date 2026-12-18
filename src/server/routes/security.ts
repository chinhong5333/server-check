import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { Router, type Request } from "express";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import {
  SECURITY_EVENT_TYPES, acknowledgeIncidentBodySchema, createLoginIpBodySchema, isSecurityEventType, securityReportSchema,
  updateLoginIpBodySchema, type AgentSecurityResponse, type LoginIp, type LoginIpStatus, type SecurityEventType
} from "../../shared/security.js";
import type { AppConfig } from "../config.js";
import { getPool, withTransaction, type ResultSetHeader } from "../db.js";
import { readSecurityChecks } from "../services/check-configuration.js";
import { AppError, asyncHandler } from "../errors.js";
import { authenticate, requirePermission } from "../middleware/auth.js";
import { requireCsrf } from "../middleware/csrf.js";
import { cancelIncidentAlerts, lockAgentAlerts } from "../services/alert-queue.js";
import { getGithubRunnerCheck } from "../services/deploy-login.js";
import { ipCountryCodes, isPublicIp } from "../services/ip-location.js";
import { acceptCurrentScript, awaitingChecks, normalizeIp, readSecurityState } from "../services/security.js";

const emptyQuerySchema = z.object({}).strict();
const json = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
};

async function findAgent(config: AppConfig, agentId: string) {
  const [rows] = await getPool(config).execute<RowDataPacket[]>(
    `SELECT a.id, a.public_id, a.project_id, a.script_body IS NOT NULL AS tracked, a.last_security_json, a.last_security_at,
            a.security_state_json, a.security_checks_json
     FROM agents a INNER JOIN projects p ON p.id = a.project_id
     WHERE a.public_id = ? AND a.is_delete = 0 AND p.is_delete = 0 LIMIT 1`, [agentId]);
  if (!rows[0]) throw new AppError(404, "agent_not_found", "The selected agent does not exist.");
  return rows[0];
}

/** Public IPs that active admins signed in to Server Check from; the value is true when the given user is one of them. */
async function listSignInIps(config: AppConfig, userId: string | number): Promise<Map<string, boolean>> {
  const [rows] = await getPool(config).execute<RowDataPacket[]>(
    `SELECT s.ip_address, MAX(s.user_id = ?) AS own FROM user_sessions s INNER JOIN internal_users u ON u.id = s.user_id
     WHERE s.ip_address IS NOT NULL AND s.is_delete = 0 AND u.is_delete = 0 AND u.is_disabled = 0 GROUP BY s.ip_address`, [userId]);
  const ips = new Map<string, boolean>();
  for (const row of rows) {
    const ip = normalizeIp(String(row.ip_address));
    // A private address is a proxy or this server itself, so it says nothing about who signed in.
    if (isPublicIp(ip)) ips.set(ip, ips.get(ip) === true || Number(row.own) === 1);
  }
  return ips;
}

async function listLoginIps(config: AppConfig, projectId: string | number, userId: string | number): Promise<LoginIp[]> {
  const [signInIps, isGithubRunner] = await Promise.all([listSignInIps(config, userId), getGithubRunnerCheck()]);
  const [rows] = await getPool(config).execute<RowDataPacket[]>(
    `SELECT ip.public_id, ip.ip_address, ip.status, ip.source, ip.label, ip.login_count, ip.last_user, a.server_name AS last_server_name,
            ip.first_seen_at, ip.last_seen_at, ip.reviewed_at
     FROM project_login_ips ip LEFT JOIN agents a ON a.id = ip.last_agent_id
     WHERE ip.project_id = ? AND ip.is_delete = 0
     ORDER BY FIELD(ip.status, 'unsafe', 'new', 'learned', 'safe'), ip.last_seen_at DESC, ip.id DESC LIMIT 500`, [projectId]);
  const countries = await ipCountryCodes(config, rows.map((row) => normalizeIp(String(row.ip_address))));
  const time = (value: unknown) => (value == null ? null : Number(value));
  const knownSource = (value: string): LoginIp["known_source"] => {
    const ip = normalizeIp(value);
    const own = signInIps.get(ip);
    if (own !== undefined) return own ? "you" : "admin";
    return isGithubRunner(ip) ? "github" : null;
  };
  return rows.map((row) => ({
    id: row.public_id, ip_address: row.ip_address, country_code: countries.get(normalizeIp(String(row.ip_address))) ?? null, status: row.status as LoginIpStatus, source: row.source as LoginIp["source"],
    label: row.label, login_count: Number(row.login_count), last_user: row.last_user ?? null, last_server_name: row.last_server_name ?? null,
    first_seen_at: time(row.first_seen_at), last_seen_at: time(row.last_seen_at), reviewed_at: time(row.reviewed_at),
    known_source: knownSource(String(row.ip_address))
  }));
}

async function writeAudit(connection: PoolConnection, userId: string | number, projectId: string | number, action: string,
  entityType: string, entityId: string, metadata: Record<string, unknown>, now: number): Promise<void> {
  await connection.execute(
    `INSERT INTO audit_events (user_id, project_id, action, entity_type, entity_id, metadata_json, created_at, updated_at, is_delete)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`, [userId, projectId, action, entityType, entityId, JSON.stringify(metadata), now, now]);
}

/**
 * Closes open "Login From New IP" alerts in the project once every IP in them is marked safe, so a safe IP stops ringing.
 * Runs in its own transaction after the status change has committed, locking each agent before its incidents
 * (the same order as heartbeats) so the two never deadlock.
 * @returns The number of alerts closed.
 */
async function resolveSafeLoginAlerts(config: AppConfig, projectId: string | number, userId: string | number): Promise<number> {
  const [candidates] = await getPool(config).execute<RowDataPacket[]>(
    `SELECT DISTINCT i.agent_id FROM incidents i INNER JOIN agents a ON a.id = i.agent_id
     WHERE a.project_id = ? AND a.is_delete = 0 AND i.incident_type = 'unknown_login' AND i.status = 'open' AND i.is_delete = 0`, [projectId]);
  let closed = 0;
  for (const candidate of candidates) {
    closed += await withTransaction(config, async (connection) => {
      if (!await lockAgentAlerts(connection, String(candidate.agent_id))) return 0;
      const [safeRows] = await connection.execute<RowDataPacket[]>(
        "SELECT ip_address FROM project_login_ips WHERE project_id = ? AND status = 'safe' AND is_delete = 0", [projectId]);
      const safe = new Set(safeRows.map((row) => normalizeIp(String(row.ip_address))));
      const [incidents] = await connection.execute<RowDataPacket[]>(
        `SELECT id, public_id, details_json FROM incidents
         WHERE agent_id = ? AND incident_type = 'unknown_login' AND status = 'open' AND is_delete = 0 FOR UPDATE`, [candidate.agent_id]);
      const now = Date.now();
      let count = 0;
      for (const incident of incidents) {
        const details = json(incident.details_json) as { ips?: unknown } | null;
        const ips = Array.isArray(details?.ips) ? details.ips.filter((ip): ip is string => typeof ip === "string") : [];
        if (!ips.length || !ips.every((ip) => safe.has(normalizeIp(ip)))) continue;
        await connection.execute(
          `UPDATE incidents SET status = 'resolved', resolved_at = ?, acknowledged_at = ?, acknowledged_by = ?, updated_at = ? WHERE id = ?`,
          [now, now, userId, now, incident.id]);
        await cancelIncidentAlerts(connection, incident.id, now);
        await writeAudit(connection, userId, projectId, "security.event.acknowledge", "incident", String(incident.public_id),
          { incident_type: "unknown_login", reason: "all_ips_marked_safe", ips }, now);
        count++;
      }
      return count;
    });
  }
  return closed;
}

export function createAgentSecurityRouter(config: AppConfig): Router {
  const router = Router();
  router.use(authenticate(config));
  router.use(requirePermission("view_projects"));

  /**
   * GET /api/v1/agents/:agent_id/security
   * Latest security report, integrity status, open security events and the project's SSH login IPs.
   * Authorization: full admin or a sub-admin with view_projects.
   * @param {Request<{agent_id: string}>} request params.agent_id is the agent's public ID; query must be empty.
   * @param {import("express").Response<AgentSecurityResponse>} response Security summary; report is null until agent 1.6.0 reports.
   * @returns {Promise<void>}
   */
  router.get("/:agent_id/security", asyncHandler(async (request: Request<{ agent_id: string }>, response) => {
    emptyQuerySchema.parse(request.query);
    const agent = await findAgent(config, request.params.agent_id);
    const state = readSecurityState(agent.security_state_json);
    const parsedReport = securityReportSchema.safeParse(json(agent.last_security_json));
    const [eventRows] = await getPool(config).execute<RowDataPacket[]>(
      `SELECT public_id, incident_type, severity, probable_cause, details_json, opened_at, updated_at FROM incidents
       WHERE agent_id = ? AND status = 'open' AND is_delete = 0 AND incident_type IN (${SECURITY_EVENT_TYPES.map(() => "?").join(", ")})
       ORDER BY opened_at DESC`, [agent.id, ...SECURITY_EVENT_TYPES]);
    const body: AgentSecurityResponse = {
      report: parsedReport.success && agent.last_security_at != null ? { ...parsedReport.data, received_at: Number(agent.last_security_at) } : null,
      integrity_status: !Number(agent.tracked) ? "not_tracked" : parsedReport.success ? state.integrity_status : "not_reported",
      monitoring_since: state.baseline_at,
      pre_monitoring_task_count: state.pre_monitoring_task_count,
      open_events: eventRows.map((row) => ({
        id: row.public_id, incident_type: row.incident_type as SecurityEventType, severity: row.severity, probable_cause: row.probable_cause,
        details: json(row.details_json), opened_at: Number(row.opened_at), updated_at: Number(row.updated_at)
      })),
      login_history_learned_at: state.login_history_at,
      login_ips: await listLoginIps(config, agent.project_id, request.auth!.userInternalId),
      checks: readSecurityChecks(agent.security_checks_json),
      awaiting_checks: awaitingChecks(state)
    };
    response.json(body);
  }));

  /**
   * POST /api/v1/agents/:agent_id/incidents/:incident_id/acknowledge
   * Closes one open security event. Security events never close on their own. For agent_script_modified it also trusts the installed script as last reported.
   * Authorization: full admin or a sub-admin with view_projects and edit_agent_settings; CSRF required.
   * @param {"safe"|"unsafe"|null} request.body.login_ip_decision For unknown_login events, marks every IP in the alert safe or unsafe
   *   for all servers in the project; null closes the alert without deciding (the next login from those IPs alerts again).
   * @param {string} [request.body.login_ip_label] Source saved on every IP in the alert, up to 120 characters; omitted keeps theirs. Needs a decision.
   * @param {import("express").Response} response 200 with login_ip_count (IPs marked) and resolved_alert_count (other open login alerts closed because all their IPs are now safe).
   * @returns {Promise<void>}
   */
  router.post("/:agent_id/incidents/:incident_id/acknowledge", requirePermission("edit_agent_settings"), requireCsrf,
    asyncHandler(async (request: Request<{ agent_id: string; incident_id: string }>, response) => {
      const body = acknowledgeIncidentBodySchema.parse(request.body);
      emptyQuerySchema.parse(request.query);
      const marked = await withTransaction(config, async (connection) => {
        const [agents] = await connection.execute<RowDataPacket[]>(
          `SELECT a.id, a.project_id FROM agents a INNER JOIN projects p ON p.id = a.project_id
           WHERE a.public_id = ? AND a.is_delete = 0 AND p.is_delete = 0 LIMIT 1`, [request.params.agent_id]);
        const agent = agents[0];
        if (!agent || !await lockAgentAlerts(connection, String(agent.id))) throw new AppError(404, "agent_not_found", "The selected agent does not exist.");
        const [incidents] = await connection.execute<RowDataPacket[]>(
          `SELECT id, incident_type, details_json FROM incidents
           WHERE public_id = ? AND agent_id = ? AND status = 'open' AND is_delete = 0 FOR UPDATE`, [request.params.incident_id, agent.id]);
        const incident = incidents[0];
        if (!incident || !isSecurityEventType(String(incident.incident_type))) {
          throw new AppError(404, "security_event_not_found", "This security alert is not open, or it closes on its own.");
        }
        const now = Date.now();
        const userId = request.auth!.userInternalId;
        await connection.execute(
          `UPDATE incidents SET status = 'resolved', resolved_at = ?, acknowledged_at = ?, acknowledged_by = ?, updated_at = ? WHERE id = ?`,
          [now, now, userId, now, incident.id]);
        await cancelIncidentAlerts(connection, incident.id, now);
        // Acknowledging trusts the script as it is now; without this the same difference would alert again on every report.
        if (incident.incident_type === "agent_script_modified") {
          const [stored] = await connection.execute<RowDataPacket[]>(
            "SELECT script_body, last_security_json, security_state_json FROM agents WHERE id = ? FOR UPDATE", [agent.id]);
          const lastReport = securityReportSchema.safeParse(json(stored[0]?.last_security_json ?? null));
          const accepted = acceptCurrentScript(readSecurityState(stored[0]?.security_state_json ?? null),
            lastReport.success ? lastReport.data.integrity : null, stored[0]?.script_body == null ? null : String(stored[0].script_body));
          await connection.execute("UPDATE agents SET security_state_json = ?, updated_at = ? WHERE id = ?", [JSON.stringify(accepted), now, agent.id]);
        }

        const ips: string[] = [];
        if (body.login_ip_decision !== null && incident.incident_type === "unknown_login") {
          const details = json(incident.details_json) as { ips?: unknown } | null;
          const listed = Array.isArray(details?.ips) ? details.ips.filter((ip): ip is string => typeof ip === "string" && isIP(ip) !== 0) : [];
          ips.push(...new Set(listed.map(normalizeIp)));
          for (const ip of ips) {
            await connection.execute(
              `INSERT INTO project_login_ips (public_id, project_id, ip_address, status, source, label, login_count, reviewed_by, reviewed_at,
                 created_by, created_at, updated_at, is_delete)
               VALUES (?, ?, ?, ?, 'login', ?, 0, ?, ?, ?, ?, ?, 0)
               ON DUPLICATE KEY UPDATE status = VALUES(status),${body.login_ip_label === undefined ? "" : " label = VALUES(label),"} reviewed_by = VALUES(reviewed_by), reviewed_at = VALUES(reviewed_at),
                 updated_at = VALUES(updated_at), is_delete = 0`,
              [randomUUID(), agent.project_id, ip, body.login_ip_decision, body.login_ip_label ?? "", userId, now, userId, now, now]);
          }
        }
        await writeAudit(connection, userId, agent.project_id, "security.event.acknowledge", "incident", request.params.incident_id,
          { incident_type: incident.incident_type, agent_id: request.params.agent_id, login_ip_decision: body.login_ip_decision, login_ip_label: body.login_ip_label, ips }, now);
        return { count: ips.length, projectId: agent.project_id };
      });
      // Other servers in the project may have open alerts for the same IPs.
      const resolved = body.login_ip_decision === "safe" && marked.count > 0
        ? await resolveSafeLoginAlerts(config, marked.projectId, request.auth!.userInternalId) : 0;
      response.json({ login_ip_count: marked.count, resolved_alert_count: resolved });
    }));

  /**
   * POST /api/v1/agents/:agent_id/login-ips
   * Adds a login IP for every agent in this agent's project. A previously forgotten IP is restored with the new status.
   * Authorization: full admin or a sub-admin with view_projects and edit_agent_settings; CSRF required.
   * @param {string} request.body.ip_address IPv4 or IPv6 address.
   * @param {string} request.body.label Source of the IP, up to 120 characters; may be empty.
   * @param {"safe"|"unsafe"} request.body.status safe never alerts; unsafe alerts on every login.
   * @param {import("express").Response} response 201 with { id, resolved_alert_count } (open login alerts closed because all their IPs are now safe); 409 when the IP is already in the list.
   * @returns {Promise<void>}
   */
  router.post("/:agent_id/login-ips", requirePermission("edit_agent_settings"), requireCsrf,
    asyncHandler(async (request: Request<{ agent_id: string }>, response) => {
      const body = createLoginIpBodySchema.parse(request.body);
      emptyQuerySchema.parse(request.query);
      if (isIP(body.ip_address) === 0) throw new AppError(422, "invalid_ip_address", "ip_address must be a valid IPv4 or IPv6 address.");
      const ip = normalizeIp(body.ip_address);
      const agent = await findAgent(config, request.params.agent_id);
      const now = Date.now();
      const userId = request.auth!.userInternalId;
      const id = await withTransaction(config, async (connection) => {
        const [existing] = await connection.execute<RowDataPacket[]>(
          "SELECT public_id, is_delete FROM project_login_ips WHERE project_id = ? AND ip_address = ? LIMIT 1 FOR UPDATE", [agent.project_id, ip]);
        if (existing[0] && !Number(existing[0].is_delete)) throw new AppError(409, "login_ip_exists", "This IP address is already in the list.");
        const entryId: string = existing[0] ? String(existing[0].public_id) : randomUUID();
        if (existing[0]) {
          await connection.execute(
            `UPDATE project_login_ips SET status = ?, source = 'manual', label = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?, is_delete = 0
             WHERE public_id = ?`, [body.status, body.label, userId, now, now, entryId]);
        } else {
          await connection.execute(
            `INSERT INTO project_login_ips (public_id, project_id, ip_address, status, source, label, login_count, reviewed_by, reviewed_at,
               created_by, created_at, updated_at, is_delete)
             VALUES (?, ?, ?, ?, 'manual', ?, 0, ?, ?, ?, ?, ?, 0)`, [entryId, agent.project_id, ip, body.status, body.label, userId, now, userId, now, now]);
        }
        await writeAudit(connection, userId, agent.project_id, "security.login_ip.create", "login_ip", entryId,
          { ip_address: ip, label: body.label, status: body.status }, now);
        return entryId;
      });
      const resolved = body.status === "safe" ? await resolveSafeLoginAlerts(config, agent.project_id, userId) : 0;
      response.status(201).json({ id, resolved_alert_count: resolved });
    }));

  /**
   * PATCH /api/v1/agents/:agent_id/login-ips/:login_ip_id
   * Marks one login IP safe or unsafe, changes its source, or both, for every agent in this agent's project.
   * Authorization: full admin or a sub-admin with view_projects and edit_agent_settings; CSRF required.
   * @param {"safe"|"unsafe"} [request.body.status] The decision; omitted keeps it.
   * @param {string} [request.body.label] Source of the IP, up to 120 characters; empty clears it, omitted keeps it. Send status, label or both.
   * @param {import("express").Response} response 200 with resolved_alert_count, the open login alerts closed because all their IPs are now safe; 404 when the IP is not in this project's list.
   * @returns {Promise<void>}
   */
  router.patch("/:agent_id/login-ips/:login_ip_id", requirePermission("edit_agent_settings"), requireCsrf,
    asyncHandler(async (request: Request<{ agent_id: string; login_ip_id: string }>, response) => {
      const body = updateLoginIpBodySchema.parse(request.body);
      emptyQuerySchema.parse(request.query);
      const agent = await findAgent(config, request.params.agent_id);
      const now = Date.now();
      const userId = request.auth!.userInternalId;
      await withTransaction(config, async (connection) => {
        // Changing only the source is not a decision, so the review stays as it was.
        const changes: [string, string | number][] = [
          ...(body.status === undefined ? [] : [["status", body.status], ["reviewed_by", userId], ["reviewed_at", now]] as [string, string | number][]),
          ...(body.label === undefined ? [] : [["label", body.label]] as [string, string | number][]), ["updated_at", now]];
        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE project_login_ips SET ${changes.map(([column]) => `${column} = ?`).join(", ")}
           WHERE public_id = ? AND project_id = ? AND is_delete = 0`, [...changes.map(([, value]) => value), request.params.login_ip_id, agent.project_id]);
        if (result.affectedRows !== 1) throw new AppError(404, "login_ip_not_found", "This IP address is no longer in the list.");
        await writeAudit(connection, userId, agent.project_id, "security.login_ip.update", "login_ip", request.params.login_ip_id, { status: body.status, label: body.label }, now);
      });
      const resolved = body.status === "safe" ? await resolveSafeLoginAlerts(config, agent.project_id, userId) : 0;
      response.json({ resolved_alert_count: resolved });
    }));

  /**
   * DELETE /api/v1/agents/:agent_id/login-ips/:login_ip_id
   * Forgets one login IP (soft delete). Its next login raises a new-IP alert again.
   * Authorization: full admin or a sub-admin with view_projects and edit_agent_settings; CSRF required.
   * @param {import("express").Response} response 204, or 404 when the IP is not in this project's list.
   * @returns {Promise<void>}
   */
  router.delete("/:agent_id/login-ips/:login_ip_id", requirePermission("edit_agent_settings"), requireCsrf,
    asyncHandler(async (request: Request<{ agent_id: string; login_ip_id: string }>, response) => {
      emptyQuerySchema.parse(request.query);
      const agent = await findAgent(config, request.params.agent_id);
      const now = Date.now();
      await withTransaction(config, async (connection) => {
        const [result] = await connection.execute<ResultSetHeader>(
          "UPDATE project_login_ips SET is_delete = 1, updated_at = ? WHERE public_id = ? AND project_id = ? AND is_delete = 0",
          [now, request.params.login_ip_id, agent.project_id]);
        if (result.affectedRows !== 1) throw new AppError(404, "login_ip_not_found", "This IP address is no longer in the list.");
        await writeAudit(connection, request.auth!.userInternalId, agent.project_id, "security.login_ip.delete", "login_ip",
          request.params.login_ip_id, {}, now);
      });
      response.status(204).end();
    }));

  return router;
}
