import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sortProjectsBodySchema } from "../../shared/contracts.js";
import { Router, type Request } from "express";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import {
  DEFAULT_HEALTH_REQUEST_TIMEOUT_SECONDS,
  DEFAULT_TELEGRAM_RECOVERY_COOLDOWN_SECONDS,
  agentHealthSnapshotSchema,
  databaseHealthSchema,
  createAgentInstallationBodySchema,
  createProjectBodySchema,
  deleteProjectBodySchema,
  generateAgentScriptBodySchema,
  updateAgentBodySchema,
  bulkAgentChecksBodySchema,
  type BulkAgentChecksResult,
  updateProjectBodySchema,
  type AgentInstallationResponse,
  type ProjectAgentPreview,
  type AgentSummary,
  type IncidentSummary,
  type ProjectSummary
} from "../../shared/contracts.js";
import type { AppConfig } from "../config.js";
import { getPool, withTransaction } from "../db.js";
import { AppError, asyncHandler } from "../errors.js";
import { authenticate, requirePermission } from "../middleware/auth.js";
import { requireCsrf } from "../middleware/csrf.js";
import { readAgentChecks, readSecurityChecks } from "../services/check-configuration.js";
import { cancelIncidentAlerts } from "../services/alert-queue.js";
import { SECURITY_EVENT_CHECK, SECURITY_EVENT_TYPES, type SecurityCheckKey } from "../../shared/security.js";
import { preferredMaintenance, readMaintenanceIndicators } from "../services/maintenance.js";
import { createAgentCredential, sha256 } from "../security/crypto.js";
import { scriptBodyForIntegrity } from "../services/security.js";
import { readInstallLinkMinutes } from "../services/platform-settings.js";
import { AGENT_CAUSE_SQL, AGENT_STATUS_SQL, statusOrderSql, UNSAFE_IPS_SQL } from "../services/agent-status.js";
import {
  APACHE_AUTO_DETECT_LABEL,
  agentCronEntry,
  defaultAgentScriptPath,
  generateAgentScript,
  normalizeHealthApiUrl
} from "../services/agent-script.js";

interface ProjectRow extends RowDataPacket {
  id: string;
  public_id: string;
  name: string;
  slug: string;
  healthy_agents: number;
  new_agents: number;
  warning_agents: number;
  critical_agents: number;
  security_alert_agents: number;
  stale_agents: number;
}

interface ProjectAgentPreviewRow extends RowDataPacket {
  id: string;
  project_id: string;
  public_id: string;
  server_name: string;
  status: ProjectAgentPreview["status"];
}

interface ProjectAgentNameRow extends RowDataPacket {
  project_id: string;
  server_name: string;
}

interface AgentRow extends RowDataPacket {
  id: string;
  public_id: string;
  server_name: string;
  health_api_url: string | null;
  check_configuration_json: unknown;
  security_checks_json: unknown;
  security_reported: number;
  ftp_open: number | null;
  unsafe_ips: number | null;
  status: AgentSummary["status"];
  probable_cause: string | null;
  last_heartbeat_at: string | null;
  last_metrics_at: string | null;
  agent_version: string | null;
  last_uptime_seconds: string | null;
  last_uptime_received_at: string | null;
  last_service_checks_json: unknown;
  latest_database_health_json: unknown;
  last_ram_available_percent: string | null;
  last_disk_available_percent: string | null;
  last_load_5_per_core: string | null;
  latest_load_5: string | null;
  last_health_outcome: "healthy" | "unhealthy" | null;
  last_health_http_status_code: number | null;
  last_health_latency_ms: number | null;
  ram_available_threshold_percent: string;
  disk_available_threshold_percent: string;
  load_5_per_core_threshold: string;
  heartbeat_interval_seconds: number;
  telegram_alert_cooldown_seconds: number;
  telegram_recovery_cooldown_seconds: number;
}

interface AgentInternalRow extends RowDataPacket {
  id: string;
  public_id: string;
  server_name: string;
  health_api_url: string | null;
  check_configuration_json: unknown;
  security_checks_json: unknown;
  ram_available_threshold_percent: string;
  disk_available_threshold_percent: string;
  load_5_per_core_threshold: string;
  heartbeat_interval_seconds: number;
  telegram_alert_cooldown_seconds: number;
}

interface IncidentRow extends RowDataPacket {
  public_id: string;
  agent_public_id: string;
  server_name: string;
  incident_type: string;
  status: "open" | "resolved";
  opened_at: string;
  resolved_at: string | null;
  probable_cause: string;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

function numeric(value: string | number | null): number | null {
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Validates optional stored snapshots without allowing malformed JSON to break the roster. */
function readSnapshot<T>(value: unknown, schema: z.ZodType<T>): T | null {
  if (value == null) return null;
  try {
    const parsed = schema.safeParse(typeof value === "string" ? JSON.parse(value) : value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function findProject(config: AppConfig, projectPublicId: string): Promise<ProjectRow> {
  const [rows] = await getPool(config).execute<ProjectRow[]>(
    `SELECT id, public_id, name, slug,
            0 AS healthy_agents, 0 AS new_agents, 0 AS warning_agents,
            0 AS critical_agents, 0 AS stale_agents
     FROM projects
     WHERE public_id = ? AND is_delete = 0
     LIMIT 1`,
    [projectPublicId]
  );
  if (!rows[0]) throw new AppError(404, "project_not_found", "The selected project does not exist.");
  return rows[0];
}

async function findAgent(
  config: AppConfig,
  projectInternalId: string,
  agentPublicId: string
): Promise<AgentInternalRow> {
  const [rows] = await getPool(config).execute<AgentInternalRow[]>(
    `SELECT id, public_id, server_name, health_api_url, security_checks_json,
            ram_available_threshold_percent, disk_available_threshold_percent,
            load_5_per_core_threshold, heartbeat_interval_seconds,
            telegram_alert_cooldown_seconds
     FROM agents
     WHERE project_id = ? AND public_id = ? AND is_delete = 0
     LIMIT 1`,
    [projectInternalId, agentPublicId]
  );
  if (!rows[0]) throw new AppError(404, "agent_not_found", "The selected agent does not exist in this project.");
  return rows[0];
}

export function createProjectsRouter(config: AppConfig): Router {
  const router = Router();
  router.use(authenticate(config));
  router.use(requirePermission("view_projects"));

  /**
   * GET /api/v1/projects
   * Lists active monitoring projects with condition counts and up to six agent previews per project.
   * Previews place critical, warning, and stale agents first, then new and healthy agents;
   * registration recency breaks ties within a condition.
   * Authorization: full admin or a sub-admin with view_projects.
   * @param {Request} request Authenticated request.
   * @param {object} request.body Empty request body; no fields are accepted.
   * @param {object} request.query Empty query object; no fields are accepted.
   * @param {import("express").Response<ProjectSummary[]>} response Project summaries with bounded agents_preview and nullable maintenance {status, scope} on projects/previews; active wins over scheduled, and agents inherit project windows.
   * @returns {Promise<void>} Resolves after project aggregation and bounded agent preview lookup.
   */
  router.get(
    "/",
    asyncHandler(async (request, response) => {
      z.object({}).strict().parse(request.query);
      z.object({}).strict().parse(request.body ?? {});
      const now = Date.now();
      const [rows] = await getPool(config).query<ProjectRow[]>(
        `SELECT
           p.id, p.public_id, p.name, p.slug,
           COALESCE(SUM(agent.status = 'healthy'), 0) AS healthy_agents,
           COALESCE(SUM(agent.status = 'new'), 0) AS new_agents,
           COALESCE(SUM(agent.status = 'warning'), 0) AS warning_agents,
           COALESCE(SUM(agent.status = 'critical'), 0) AS critical_agents,
           COALESCE(SUM(agent.status = 'security_alert'), 0) AS security_alert_agents,
           COALESCE(SUM(agent.status = 'stale'), 0) AS stale_agents
         FROM projects p
         LEFT JOIN (SELECT a.project_id, ${AGENT_STATUS_SQL} AS status FROM agents a WHERE a.is_delete = 0) agent ON agent.project_id = p.id
         WHERE p.is_delete = 0
         GROUP BY p.id
         ORDER BY p.sort_order ASC, p.name ASC, p.id ASC`
      );

      const previewsByProject = new Map<string, ProjectAgentPreview[]>();
      const agentNamesByProject = new Map<string, string[]>();
      const maintenance = await readMaintenanceIndicators(getPool(config), rows.map(row => String(row.id)), now);
      if (rows.length > 0) {
        const [previewRows] = await getPool(config).query<ProjectAgentPreviewRow[]>(
          `SELECT id, project_id, public_id, server_name, status
           FROM (
             SELECT id, project_id, public_id, server_name, status,
                    ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY ${statusOrderSql("status")}, created_at DESC, id DESC) AS preview_rank
             FROM (
               SELECT a.id, a.project_id, a.public_id, a.server_name, a.created_at, ${AGENT_STATUS_SQL} AS status
               FROM agents a
               INNER JOIN projects p ON p.id = a.project_id AND p.is_delete = 0
               WHERE a.is_delete = 0
             ) listed
           ) ranked
           WHERE preview_rank <= 6
           ORDER BY project_id, preview_rank`
        );
        for (const row of previewRows) {
          const projectId = String(row.project_id);
          const previews = previewsByProject.get(projectId) ?? [];
          previews.push({ id: row.public_id, server_name: row.server_name, status: row.status,
            maintenance: preferredMaintenance(maintenance.inherited.get(projectId) ?? null, maintenance.agents.get(String(row.id)) ?? null) });
          previewsByProject.set(projectId, previews);
        }
        const [nameRows] = await getPool(config).query<ProjectAgentNameRow[]>(
          `SELECT a.project_id, a.server_name
           FROM agents a
           INNER JOIN projects p ON p.id = a.project_id AND p.is_delete = 0
           WHERE a.is_delete = 0
           ORDER BY a.project_id, a.server_name`
        );
        for (const row of nameRows) {
          const projectId = String(row.project_id);
          agentNamesByProject.set(projectId, [...(agentNamesByProject.get(projectId) ?? []), row.server_name]);
        }
      }

      const projects: ProjectSummary[] = rows.map((row) => ({
        id: row.public_id,
        name: row.name,
        slug: row.slug,
        maintenance: maintenance.projects.get(String(row.id)) ?? null,
        agents_preview: previewsByProject.get(String(row.id)) ?? [],
        agent_names: agentNamesByProject.get(String(row.id)) ?? [],
        healthy_agents: Number(row.healthy_agents),
        new_agents: Number(row.new_agents),
        warning_agents: Number(row.warning_agents),
        critical_agents: Number(row.critical_agents),
        security_alert_agents: Number(row.security_alert_agents),
        stale_agents: Number(row.stale_agents)
      }));
      response.status(200).json(projects);
    })
  );

  /**
   * PUT /api/v1/projects/order
   * Saves a global project order atomically, rejecting stale project snapshots.
   * Authorization: full admin or a sub-admin with view_projects and edit_project_settings.
   * @param {Request} request Admin request with empty query.
   * @param {string[]} request.body.ordered_ids Unique active project UUIDs in the desired order, maximum 2000.
   * @param {string[]} request.body.expected_ids All active project UUIDs in their originally displayed order.
   * @param {import("express").Response} response Empty 204 response; 409 if the project list changed.
   * @returns {Promise<void>} Persists order and audit together; requires admin role and CSRF.
   */
  router.put("/order", requirePermission("edit_project_settings"), requireCsrf, asyncHandler(async (request, response) => {
    const body = sortProjectsBodySchema.parse(request.body);
    z.object({}).strict().parse(request.query);
    await withTransaction(config, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, public_id FROM projects WHERE is_delete = 0 ORDER BY sort_order, name, id FOR UPDATE"
      );
      if (rows.length !== body.expected_ids.length || rows.some((row, index) => row.public_id !== body.expected_ids[index])) {
        throw new AppError(409, "project_order_changed", "The project list changed. Cancel sorting, refresh, and try again.");
      }
      const now = Date.now();
      const byId = new Map(rows.map((row) => [row.public_id, row.id]));
      for (const [index, publicId] of body.ordered_ids.entries()) {
        await connection.execute("UPDATE projects SET sort_order = ?, updated_at = ? WHERE id = ?", [index + 1, now, byId.get(publicId)]);
      }
      await connection.execute(
        `INSERT INTO audit_events (user_id, action, entity_type, metadata_json, created_at, updated_at, is_delete)
         VALUES (?, 'project.reorder', 'project', ?, ?, ?, 0)`,
        [request.auth!.userInternalId, JSON.stringify({ ordered_ids: body.ordered_ids }), now, now]
      );
    });
    response.sendStatus(204);
  }));

  /**
   * POST /api/v1/projects
   * Creates one project. Monitoring policy is configured per agent.
   * Authorization: full admin or a sub-admin with view_projects and edit_project_settings.
   * @param {Request<{}, {}, import("zod").infer<typeof createProjectBodySchema>>} request Admin request with canonical body.name.
   * @param {string} request.body.name Project display name.
   * @param {import("express").Response<{id: string}>} response Created project identifier.
   * @returns {Promise<void>} Resolves after project and audit persistence.
   */
  router.post(
    "/",
    requirePermission("edit_project_settings"),
    requireCsrf,
    asyncHandler(async (request, response) => {
      const body = createProjectBodySchema.parse(request.body);
      const publicId = randomUUID();
      const slugBase = slugify(body.name) || "project";
      const slug = `${slugBase}-${publicId.slice(0, 8)}`;
      const now = Date.now();

      await withTransaction(config, async (connection) => {
        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO projects
            (public_id, name, slug, ram_available_threshold_percent,
             disk_available_threshold_percent, load_5_per_core_threshold,
             heartbeat_interval_seconds, heartbeat_grace_seconds,
             created_at, updated_at, is_delete)
           VALUES (?, ?, ?, 15, 10, 1.5, 120, 0, ?, ?, 0)`,
          [publicId, body.name, slug, now, now]
        );
        await connection.execute(
          `INSERT INTO audit_events
            (user_id, project_id, action, entity_type, entity_id, metadata_json,
             created_at, updated_at, is_delete)
           VALUES (?, ?, 'project.create', 'project', ?, ?, ?, ?, 0)`,
          [request.auth!.userInternalId, result.insertId, publicId, JSON.stringify({ name: body.name }), now, now]
        );
      });

      response.status(201).json({ id: publicId });
    })
  );

  /**
   * PUT /api/v1/projects/:project_id
   * Replaces a project's display name while preserving its stable public identifier and slug.
   * Authorization: full admin or a sub-admin with view_projects and edit_project_settings.
   * @param {Request<{project_id: string}, {}, import("zod").infer<typeof updateProjectBodySchema>>} request Admin request with the canonical project identifier and body.name.
   * @param {string} request.params.project_id Public identifier of the project being renamed.
   * @param {string} request.body.name Replacement project display name.
   * @param {import("express").Response<void>} response Empty success response.
   * @returns {Promise<void>} Resolves after the project name and audit event are persisted.
   */
  router.put(
    "/:project_id",
    requirePermission("edit_project_settings"),
    requireCsrf,
    asyncHandler(async (request: Request<{ project_id: string }>, response) => {
      const body = updateProjectBodySchema.parse(request.body);
      const project = await findProject(config, request.params.project_id);
      const now = Date.now();

      await withTransaction(config, async (connection) => {
        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE projects
           SET name = ?, updated_at = ?
           WHERE id = ? AND is_delete = 0`,
          [body.name, now, project.id]
        );
        if (result.affectedRows !== 1) {
          throw new AppError(404, "project_not_found", "The selected project no longer exists.");
        }

        await connection.execute(
          `INSERT INTO audit_events
            (user_id, project_id, action, entity_type, entity_id, metadata_json,
             created_at, updated_at, is_delete)
           VALUES (?, ?, 'project.update', 'project', ?, ?, ?, ?, 0)`,
          [
            request.auth!.userInternalId,
            project.id,
            project.public_id,
            JSON.stringify({ previous_name: project.name, name: body.name }),
            now,
            now
          ]
        );
      });

      response.status(204).send();
    })
  );

  /**
   * DELETE /api/v1/projects/:project_id
   * Soft-removes a project, revokes and soft-removes its agents, resolves open incidents, and cancels pending notifications while retaining history.
   * Authorization: full admin or a sub-admin with view_projects and delete_projects.
   * @param {Request<{project_id: string}, {}, import("zod").infer<typeof deleteProjectBodySchema>>} request Admin request with the canonical project identifier and confirmation body; query must be empty.
   * @param {string} request.params.project_id Public identifier of the project being removed.
   * @param {string} request.body.confirmation_name Exact current project name required for destructive confirmation.
   * @param {import("express").Response<void>} response Empty success response.
   * @returns {Promise<void>} Resolves after project removal, credential revocation, incident closure, pending-notification cancellation, and audit persistence.
   */
  router.delete(
    "/:project_id",
    requirePermission("delete_projects"),
    requireCsrf,
    asyncHandler(async (request: Request<{ project_id: string }>, response) => {
      const body = deleteProjectBodySchema.parse(request.body);
      const project = await findProject(config, request.params.project_id);
      if (body.confirmation_name !== project.name) {
        throw new AppError(
          400,
          "project_confirmation_mismatch",
          "confirmation_name must exactly match the current project name."
        );
      }

      const now = Date.now();
      const credentialRevocationNonce = randomUUID();

      await withTransaction(config, async (connection) => {
        const [projectResult] = await connection.execute<ResultSetHeader>(
          `UPDATE projects
           SET is_delete = 1, updated_at = ?
           WHERE id = ? AND is_delete = 0`,
          [now, project.id]
        );
        if (projectResult.affectedRows !== 1) {
          throw new AppError(404, "project_not_found", "The selected project no longer exists.");
        }

        const [agentResult] = await connection.execute<ResultSetHeader>(
          `UPDATE agents
           SET credential_hash = SHA2(CONCAT('revoked:', public_id, ':', ?), 256),
               credential_hint = 'revoked', status = 'stale',
               probable_cause = 'Project removed', is_delete = 1, updated_at = ?
           WHERE project_id = ? AND is_delete = 0`,
          [credentialRevocationNonce, now, project.id]
        );
        await connection.execute(
          `UPDATE incidents
           SET status = 'resolved', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
           WHERE project_id = ? AND status = 'open' AND is_delete = 0`,
          [now, now, project.id]
        );
        await connection.execute(
          `UPDATE notification_outbox
           SET is_delete = 1, updated_at = ?
           WHERE project_id = ? AND status = 'pending' AND is_delete = 0`,
          [now, project.id]
        );
        await connection.execute(
          `INSERT INTO audit_events
            (user_id, project_id, action, entity_type, entity_id, metadata_json,
             created_at, updated_at, is_delete)
           VALUES (?, ?, 'project.delete', 'project', ?, ?, ?, ?, 0)`,
          [
            request.auth!.userInternalId,
            project.id,
            project.public_id,
            JSON.stringify({
              name: project.name,
              revoked_agent_count: agentResult.affectedRows,
              history_retained: true
            }),
            now,
            now
          ]
        );
      });

      response.status(204).send();
    })
  );

  /**
   * POST /api/v1/projects/:project_id/agents/:agent_id/credential-rotation
   * Explicitly rotates one agent credential and returns its one-time replacement script and crontab entry.
   * Authorization: full admin or a sub-admin with view_projects and rotate_agent_secrets.
   * @param {Request<{project_id: string, agent_id: string}, {}, import("zod").infer<typeof generateAgentScriptBodySchema>>} request Admin request with canonical project and agent identifiers and script health endpoint.
   * @param {string} request.params.project_id Public identifier of the owning project.
   * @param {string} request.params.agent_id Public identifier of the agent whose credential will be rotated.
   * @param {string|null} request.body.health_api_url Middleware HTTP(S) endpoint; required when checks.middleware_api is true, otherwise null.
   * @param {object} request.body.checks Check selections: apache, nginx, and middleware_api booleans. Omission preserves the pre-1.3 Apache/API defaults.
   * @param {boolean} request.body.checks.apache Enables the local Apache service check.
   * @param {boolean} request.body.checks.nginx Enables the local Nginx service/process check.
   * @param {boolean} request.body.checks.middleware_api Enables the HTTP 200 middleware probe.
   * @param {import("express").Response<AgentInstallationResponse>} response One-time replacement script and crontab response.
   * Closes open incidents and drops their waiting messages, except security alerts: the new script learns the server as it is now,
   * a backdoor included, so those alerts stay open until someone acknowledges them.
   * @returns {Promise<void>} Resolves after credential rotation, monitoring-state reset, incident closure, notification cancellation, and audit persistence.
   */
  router.post(
    "/:project_id/agents/:agent_id/credential-rotation",
    requirePermission("rotate_agent_secrets"),
    requireCsrf,
    asyncHandler(async (request: Request<{ project_id: string; agent_id: string }>, response) => {
      const body = generateAgentScriptBodySchema.parse(request.body);
      if (Object.keys(request.query).length > 0) {
        throw new AppError(400, "unexpected_rotation_query", "Credential rotation does not accept query parameters.");
      }
      const project = await findProject(config, request.params.project_id);
      const agent = await findAgent(config, project.id, request.params.agent_id);
      const healthApiUrl = body.health_api_url === null ? null : normalizeHealthApiUrl(body.health_api_url);
      // Read before anything changes: a failed read must not lose the one-time script.
      const installLinkMinutes = await readInstallLinkMinutes(config);
      const credential = createAgentCredential(agent.public_id);
      const now = Date.now();
      const scriptFilename = `server-check-${slugify(agent.server_name) || agent.public_id.slice(0, 8)}.sh`;
      const scriptPath = defaultAgentScriptPath(scriptFilename);
      const centralApiUrl = new URL("/api/v1/agent/heartbeats", config.publicBaseUrl).toString();
      const script = generateAgentScript({
        agentId: agent.public_id,
        projectName: project.name,
        agentName: agent.server_name,
        credential: credential.credential,
        centralApiUrl,
        healthApiUrl,
        healthRequestTimeoutSeconds: DEFAULT_HEALTH_REQUEST_TIMEOUT_SECONDS
      });

      await withTransaction(config, async (connection) => {
        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE agents
           SET credential_hash = ?, credential_hint = ?, script_body = ?, security_state_json = NULL,
               last_security_json = NULL, last_security_at = NULL, health_api_url = ?,
               check_configuration_json = ?, last_service_checks_json = NULL,
               health_request_timeout_seconds = ?, status = 'new',
               probable_cause = 'Awaiting first heartbeat after script replacement',
               agent_version = NULL, last_heartbeat_at = NULL, last_metrics_at = NULL,
               last_uptime_seconds = NULL, last_uptime_observed_at = NULL, last_uptime_received_at = NULL,
               last_validation_error = NULL, last_ram_available_percent = NULL,
               last_disk_available_percent = NULL, last_load_5_per_core = NULL,
               last_health_outcome = NULL, last_health_http_status_code = NULL,
               last_health_latency_ms = NULL, updated_at = ?
           WHERE id = ? AND project_id = ? AND is_delete = 0`,
          [
            credential.credentialHash,
            credential.credentialHint,
            scriptBodyForIntegrity(script),
            healthApiUrl,
            JSON.stringify(body.checks),
            DEFAULT_HEALTH_REQUEST_TIMEOUT_SECONDS,
            now,
            agent.id,
            project.id
          ]
        );
        if (result.affectedRows !== 1) {
          throw new AppError(404, "agent_not_found", "The selected agent no longer exists in this project.");
        }
        const securityTypes = SECURITY_EVENT_TYPES.map(() => "?").join(", ");
        await connection.execute(
          `UPDATE incidents
           SET status = 'resolved', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
           WHERE agent_id = ? AND status = 'open' AND is_delete = 0 AND incident_type NOT IN (${securityTypes})`,
          [now, now, agent.id, ...SECURITY_EVENT_TYPES]
        );
        await connection.execute(
          `UPDATE notification_outbox outbox
           INNER JOIN incidents incident ON incident.id = outbox.incident_id
           SET outbox.is_delete = 1, outbox.updated_at = ?
           WHERE incident.agent_id = ? AND outbox.status = 'pending' AND outbox.is_delete = 0 AND incident.incident_type NOT IN (${securityTypes})`,
          [now, agent.id, ...SECURITY_EVENT_TYPES]
        );
        await connection.execute(
          `INSERT INTO audit_events
            (user_id, project_id, action, entity_type, entity_id, metadata_json,
             created_at, updated_at, is_delete)
           VALUES (?, ?, 'agent.credential.rotate', 'agent', ?, ?, ?, ?, 0)`,
          [
            request.auth!.userInternalId,
            project.id,
            agent.public_id,
            JSON.stringify({
              server_name: agent.server_name,
              previous_health_api_origin: agent.health_api_url ? new URL(agent.health_api_url).origin : null,
              health_api_origin: healthApiUrl ? new URL(healthApiUrl).origin : null,
              checks: body.checks,
              credential_rotated: true
            }),
            now,
            now
          ]
        );
      });

      const payload: AgentInstallationResponse = {
        agent_id: agent.public_id,
        script_filename: scriptFilename,
        script,
        crontab_entry: agentCronEntry(scriptPath),
        credential_shown_once: true,
        install_link_ttl_minutes: installLinkMinutes
      };
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(payload);
    })
  );

  /**
   * GET /api/v1/projects/:project_id/agents
   * Lists monitored agents and their latest diagnostic state for one project.
   * Includes latest_load_5 as raw five-minute load from the current heartbeat, or null
   * when unavailable. Existing load_5_per_core and alert thresholds remain normalized.
   * Authorization: full admin or a sub-admin with view_projects.
   * @param {Request<{project_id: string}>} request Authenticated request with canonical params.project_id; body and query must be empty.
   * @param {string} request.params.project_id Active project's public UUID.
   * @param {import("express").Response<AgentSummary[]>} response Agent summaries ordered by severity.
   * @param {object} response.body.checks Saved Apache, Nginx, and middleware_api selections for each agent.
   * @param {object|null} response.body.service_health Validated latest Apache, Nginx and middleware API results; null when absent or corrupt.
   * @param {string|null} response.body.database_status Latest heartbeat's validated database status; null when that report has no database snapshot. Raw responses are not included.
   * @param {number|null} response.body.uptime_seconds Last accepted OS uptime in seconds, independent of a later payloadless heartbeat.
   * @param {number|null} response.body.uptime_received_at Central receipt timestamp for the uptime reading, Unix milliseconds; clients must mark expired readings stale.
   * @param {number} response.body.telegram_alert_cooldown_seconds Minimum gap between successfully delivered issue alerts of the same issue type for this agent.
   * @param {number} response.body.telegram_recovery_cooldown_seconds Per-agent recovery delay and minimum recovery-delivery gap, in seconds.
   * @param {object|null} response.body.maintenance Effective {status, scope}, including inherited project maintenance; active wins over scheduled.
   * @returns {Promise<void>} Resolves after agent lookup.
   */
  router.get(
    "/:project_id/agents",
    asyncHandler(async (request: Request<{ project_id: string }>, response) => {
      z.object({}).strict().parse(request.query);
      z.object({}).strict().parse(request.body ?? {});
      const now = Date.now();
      const project = await findProject(config, request.params.project_id);
      const [rows] = await getPool(config).execute<AgentRow[]>(
        `SELECT a.id, a.public_id, a.server_name, a.health_api_url, a.check_configuration_json, a.security_checks_json,
                ${AGENT_STATUS_SQL} AS status, ${AGENT_CAUSE_SQL} AS probable_cause,
                a.last_security_at IS NOT NULL AS security_reported,
                JSON_SEARCH(a.last_security_json, 'one', '%:21', NULL, '$.listening_ports') IS NOT NULL AS ftp_open,
                ${UNSAFE_IPS_SQL} AS unsafe_ips,
                a.last_heartbeat_at, a.last_metrics_at, a.agent_version,
                a.last_uptime_seconds, a.last_uptime_received_at, a.last_service_checks_json,
                a.last_ram_available_percent, a.last_disk_available_percent,
                a.last_load_5_per_core, a.last_health_outcome,
                a.last_health_http_status_code, a.last_health_latency_ms,
                a.ram_available_threshold_percent, a.disk_available_threshold_percent,
                a.load_5_per_core_threshold, a.heartbeat_interval_seconds,
                a.telegram_alert_cooldown_seconds, a.telegram_recovery_cooldown_seconds, a.middleware_failure_threshold,
                latest.load_5 AS latest_load_5, latest.database_health_json AS latest_database_health_json
         FROM agents a
         LEFT JOIN metric_samples latest ON latest.id = (
           SELECT m.id FROM metric_samples m WHERE m.agent_id = a.id
             AND m.received_at = a.last_heartbeat_at AND m.is_delete = 0 ORDER BY m.id DESC LIMIT 1)
         WHERE a.project_id = ? AND a.is_delete = 0
         ORDER BY ${statusOrderSql(AGENT_STATUS_SQL)}, a.server_name ASC`,
        [project.id]
      );
      const maintenance = await readMaintenanceIndicators(getPool(config), [String(project.id)], now);
      // Open security alerts per agent and check, for the roster's Security column.
      const [alertRows] = await getPool(config).execute<RowDataPacket[]>(
        `SELECT i.agent_id, i.incident_type, COUNT(*) AS open_count FROM incidents i
         INNER JOIN agents a ON a.id = i.agent_id AND a.project_id = ? AND a.is_delete = 0
         WHERE i.status = 'open' AND i.is_delete = 0 AND i.incident_type IN (${SECURITY_EVENT_TYPES.map(() => "?").join(", ")})
         GROUP BY i.agent_id, i.incident_type`, [project.id, ...SECURITY_EVENT_TYPES]);
      const openAlerts = new Map<string, Partial<Record<SecurityCheckKey, number>>>();
      for (const alert of alertRows) {
        const check = SECURITY_EVENT_CHECK[alert.incident_type as keyof typeof SECURITY_EVENT_CHECK];
        if (!check) continue;
        const counts = openAlerts.get(String(alert.agent_id)) ?? {};
        counts[check] = (counts[check] ?? 0) + Number(alert.open_count);
        openAlerts.set(String(alert.agent_id), counts);
      }
      const agents: AgentSummary[] = rows.map((row) => ({
        id: row.public_id,
        server_name: row.server_name,
        maintenance: preferredMaintenance(maintenance.inherited.get(String(project.id)) ?? null, maintenance.agents.get(String(row.id)) ?? null),
        health_api_url: row.health_api_url,
        checks: readAgentChecks(row.check_configuration_json),
        security_checks: readSecurityChecks(row.security_checks_json),
        security: Number(row.security_reported)
          ? { open_alerts: openAlerts.get(String(row.id)) ?? {}, warnings: [...(Number(row.ftp_open) ? ["listening_ports" as const] : []), ...(Number(row.unsafe_ips) ? ["ssh_logins" as const] : [])] }
          : null,
        status: row.status,
        probable_cause: row.probable_cause,
        last_heartbeat_at: numeric(row.last_heartbeat_at),
        last_metrics_at: numeric(row.last_metrics_at),
        agent_version: row.agent_version,
        uptime_seconds: numeric(row.last_uptime_seconds),
        uptime_received_at: numeric(row.last_uptime_received_at),
        service_health: readSnapshot(row.last_service_checks_json, agentHealthSnapshotSchema),
        database_status: readSnapshot(row.latest_database_health_json, databaseHealthSchema)?.status ?? null,
        ram_available_percent: numeric(row.last_ram_available_percent),
        disk_available_percent: numeric(row.last_disk_available_percent),
        load_5_per_core: numeric(row.last_load_5_per_core),
        latest_load_5: row.latest_load_5 == null ? null : Number(row.latest_load_5),
        health_outcome: row.last_health_outcome,
        health_http_status_code: row.last_health_http_status_code,
        health_latency_ms: row.last_health_latency_ms,
        ram_available_threshold_percent: Number(row.ram_available_threshold_percent),
        disk_available_threshold_percent: Number(row.disk_available_threshold_percent),
        load_5_per_core_threshold: Number(row.load_5_per_core_threshold),
        heartbeat_interval_seconds: Number(row.heartbeat_interval_seconds),
        telegram_alert_cooldown_seconds: Number(row.telegram_alert_cooldown_seconds),
        telegram_recovery_cooldown_seconds: Number(row.telegram_recovery_cooldown_seconds),
        middleware_failure_threshold: Number(row.middleware_failure_threshold)
      }));
      response.status(200).json(agents);
    })
  );

  /**
   * PUT /api/v1/projects/:project_id/agents/:agent_id
   * Replaces an agent's editable configuration without changing its credential or current monitoring state.
   * Authorization: full admin or a sub-admin with view_projects and edit_agent_settings.
   * @param {Request<{project_id: string, agent_id: string}, {}, import("zod").infer<typeof updateAgentBodySchema>>} request Admin request with canonical agent update fields.
   * @param {string} request.params.project_id Public identifier of the owning project.
   * @param {string} request.params.agent_id Public identifier of the agent being updated.
   * @param {string} request.body.server_name Replacement internal server name.
   * @param {number} request.body.ram_available_threshold_percent Available-RAM incident threshold.
   * @param {number} request.body.disk_available_threshold_percent Available-storage incident threshold.
   * @param {number} request.body.load_5_per_core_threshold Five-minute load-per-core threshold.
   * @param {number} request.body.heartbeat_interval_seconds Maximum heartbeat interval expected by the central monitor.
   * @param {number} request.body.telegram_alert_cooldown_seconds Minimum gap between successful issue-alert deliveries of the same issue type for this agent, 300-86400 seconds.
   * @param {number} [request.body.telegram_recovery_cooldown_seconds] Recovery delay and delivery gap, integer 10-300 seconds. Omission preserves the saved recovery interval during rolling upgrades.
   * @param {number} [request.body.middleware_failure_threshold=2] Consecutive unhealthy middleware checks required before opening an alert, integer 1–10. Changing this value resets a pending streak; existing incidents stay open until recovery.
   * @param {object} [request.body.checks] Apache, nginx, and middleware_api booleans; omission keeps the saved selection. Turning a check off takes effect on the next heartbeat without a new script; turning Middleware API on requires a saved health_api_url (422 otherwise).
   * @param {import("express").Response<void>} response Empty success response.
   * @returns {Promise<void>} Resolves after configuration replacement and audit persistence.
   */
  /**
   * PATCH /api/v1/projects/:project_id/agent-checks
   * Sets Apache, Nginx, and Middleware API checks on several agents at once, each to its own values.
   * Turning a check off applies on the next heartbeat; Middleware API can only be on for agents with a saved health_api_url.
   * Authorization: full admin or a sub-admin with view_projects and edit_agent_settings.
   * @param {string} request.params.project_id Public identifier of the owning project.
   * @param {Array<{agent_id: string, checks: {apache: boolean, nginx: boolean, middleware_api: boolean}}>} request.body.agents 1–500 distinct active agents of the project.
   * @param {import("express").Response<BulkAgentChecksResult>} response updated_count.
   * @returns {Promise<void>} Returns 200; 404 if any agent is not an active agent of the project; 422 for invalid input or Middleware API on without a URL (nothing is saved).
   */
  router.patch(
    "/:project_id/agent-checks",
    requirePermission("edit_agent_settings"),
    requireCsrf,
    asyncHandler(async (request: Request<{ project_id: string }>, response) => {
      const body = bulkAgentChecksBodySchema.parse(request.body);
      const project = await findProject(config, request.params.project_id);
      const now = Date.now();
      const result = await withTransaction(config, async (connection) => {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT id, public_id, server_name, health_api_url FROM agents
           WHERE project_id = ? AND is_delete = 0 AND public_id IN (${body.agents.map(() => "?").join(",")}) FOR UPDATE`,
          [project.id, ...body.agents.map((item) => item.agent_id)]
        );
        if (rows.length !== body.agents.length) {
          throw new AppError(404, "agent_not_found", "One or more selected agents no longer exist in this project.");
        }
        const byId = new Map(rows.map((row) => [String(row.public_id), row]));
        const missingUrl = body.agents.filter((item) => item.checks.middleware_api && byId.get(item.agent_id)!.health_api_url === null);
        if (missingUrl.length) {
          throw new AppError(422, "middleware_url_missing", `No Middleware API URL is saved for ${missingUrl.map((item) => byId.get(item.agent_id)!.server_name).join(", ")}. Rotate the secret to add one first.`);
        }
        for (const item of body.agents) {
          await connection.execute("UPDATE agents SET check_configuration_json = ?, updated_at = ? WHERE id = ?",
            [JSON.stringify(item.checks), now, byId.get(item.agent_id)!.id]);
        }
        await connection.execute(
          `INSERT INTO audit_events (user_id, project_id, action, entity_type, entity_id, metadata_json, created_at, updated_at, is_delete)
           VALUES (?, ?, 'agent.checks.bulk_update', 'project', ?, ?, ?, ?, 0)`,
          [request.auth!.userInternalId, project.id, project.public_id, JSON.stringify({ agents: body.agents }), now, now]
        );
        return { updated_count: body.agents.length } satisfies BulkAgentChecksResult;
      });
      response.json(result);
    })
  );

  router.put(
    "/:project_id/agents/:agent_id",
    requirePermission("edit_agent_settings"),
    requireCsrf,
    asyncHandler(async (request: Request<{ project_id: string; agent_id: string }>, response) => {
      const body = updateAgentBodySchema.parse(request.body);
      const project = await findProject(config, request.params.project_id);
      const agent = await findAgent(config, project.id, request.params.agent_id);
      if (body.checks?.middleware_api && agent.health_api_url === null) {
        throw new AppError(422, "middleware_url_missing", "This agent has no Middleware API URL. Rotate the secret to add one before turning the Middleware API check on.");
      }
      const now = Date.now();

      await withTransaction(config, async (connection) => {
        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE agents
           SET server_name = ?, check_configuration_json = COALESCE(?, check_configuration_json),
               security_checks_json = COALESCE(?, security_checks_json), ram_available_threshold_percent = ?,
               disk_available_threshold_percent = ?,
               load_5_per_core_threshold = ?, heartbeat_interval_seconds = ?,
               telegram_alert_cooldown_seconds = ?,
               telegram_recovery_cooldown_seconds = COALESCE(?, telegram_recovery_cooldown_seconds),
               middleware_failure_count = IF(middleware_failure_threshold = ?, middleware_failure_count, 0),
               middleware_failure_threshold = ?,
               updated_at = ?
           WHERE id = ? AND project_id = ? AND is_delete = 0`,
          [
            body.server_name,
            body.checks ? JSON.stringify(body.checks) : null,
            body.security_checks ? JSON.stringify(body.security_checks) : null,
            body.ram_available_threshold_percent,
            body.disk_available_threshold_percent,
            body.load_5_per_core_threshold,
            body.heartbeat_interval_seconds,
            body.telegram_alert_cooldown_seconds,
            body.telegram_recovery_cooldown_seconds ?? null,
            body.middleware_failure_threshold,
            body.middleware_failure_threshold,
            now,
            agent.id,
            project.id
          ]
        );
        if (result.affectedRows !== 1) {
          throw new AppError(404, "agent_not_found", "The selected agent no longer exists in this project.");
        }
        // A security check turned off closes its open alert: nobody is watching it any more, so it would never be acknowledged.
        const previousSecurity = readSecurityChecks(agent.security_checks_json);
        const closedTypes = body.security_checks
          ? SECURITY_EVENT_TYPES.filter((type) => previousSecurity[SECURITY_EVENT_CHECK[type]] && !body.security_checks![SECURITY_EVENT_CHECK[type]])
          : [];
        let closedAlerts = 0;
        if (closedTypes.length) {
          const [openRows] = await connection.execute<RowDataPacket[]>(
            `SELECT id FROM incidents WHERE agent_id = ? AND status = 'open' AND is_delete = 0
               AND incident_type IN (${closedTypes.map(() => "?").join(", ")}) FOR UPDATE`, [agent.id, ...closedTypes]);
          for (const incident of openRows) {
            await connection.execute("UPDATE incidents SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?", [now, now, incident.id]);
            await cancelIncidentAlerts(connection, incident.id, now);
            closedAlerts++;
          }
        }
        await connection.execute(
          `INSERT INTO audit_events
            (user_id, project_id, action, entity_type, entity_id, metadata_json,
             created_at, updated_at, is_delete)
           VALUES (?, ?, 'agent.update', 'agent', ?, ?, ?, ?, 0)`,
          [
            request.auth!.userInternalId,
            project.id,
            agent.public_id,
            JSON.stringify({
              previous_server_name: agent.server_name,
              server_name: body.server_name,
              ram_available_threshold_percent: body.ram_available_threshold_percent,
              disk_available_threshold_percent: body.disk_available_threshold_percent,
              load_5_per_core_threshold: body.load_5_per_core_threshold,
              heartbeat_interval_seconds: body.heartbeat_interval_seconds,
              telegram_alert_cooldown_seconds: body.telegram_alert_cooldown_seconds,
              telegram_recovery_cooldown_seconds: body.telegram_recovery_cooldown_seconds,
              middleware_failure_threshold: body.middleware_failure_threshold,
              checks: body.checks ?? null,
              security_checks: body.security_checks ?? null,
              closed_security_alerts: closedAlerts,
              credential_rotated: false
            }),
            now,
            now
          ]
        );
      });

      response.status(204).send();
    })
  );

  /**
   * DELETE /api/v1/projects/:project_id/agents/:agent_id
   * Soft-removes an agent, revokes its credential, resolves open incidents, and cancels pending notifications.
   * Authorization: full admin or a sub-admin with view_projects and delete_agents.
   * @param {Request<{project_id: string, agent_id: string}>} request Admin request with canonical project and agent identifiers; body and query must be empty.
   * @param {string} request.params.project_id Public identifier of the owning project.
   * @param {string} request.params.agent_id Public identifier of the agent being removed.
   * @param {import("express").Response<void>} response Empty success response.
   * @returns {Promise<void>} Resolves after credential revocation, soft deletion, incident closure, and audit persistence.
   */
  router.delete(
    "/:project_id/agents/:agent_id",
    requirePermission("delete_agents"),
    requireCsrf,
    asyncHandler(async (request: Request<{ project_id: string; agent_id: string }>, response) => {
      const project = await findProject(config, request.params.project_id);
      const agent = await findAgent(config, project.id, request.params.agent_id);
      const now = Date.now();
      const revokedCredentialHash = sha256(`revoked:${agent.public_id}:${randomUUID()}:${now}`);

      await withTransaction(config, async (connection) => {
        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE agents
           SET credential_hash = ?, credential_hint = 'revoked', status = 'stale',
               probable_cause = 'Agent removed', is_delete = 1, updated_at = ?
           WHERE id = ? AND project_id = ? AND is_delete = 0`,
          [revokedCredentialHash, now, agent.id, project.id]
        );
        if (result.affectedRows !== 1) {
          throw new AppError(404, "agent_not_found", "The selected agent no longer exists in this project.");
        }
        await connection.execute(
          `UPDATE incidents
           SET status = 'resolved', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
           WHERE agent_id = ? AND status = 'open' AND is_delete = 0`,
          [now, now, agent.id]
        );
        await connection.execute(
          `UPDATE notification_outbox outbox
           INNER JOIN incidents incident ON incident.id = outbox.incident_id
           SET outbox.is_delete = 1, outbox.updated_at = ?
           WHERE incident.agent_id = ? AND outbox.status = 'pending' AND outbox.is_delete = 0`,
          [now, agent.id]
        );
        await connection.execute(
          `INSERT INTO audit_events
            (user_id, project_id, action, entity_type, entity_id, metadata_json,
             created_at, updated_at, is_delete)
           VALUES (?, ?, 'agent.delete', 'agent', ?, ?, ?, ?, 0)`,
          [
            request.auth!.userInternalId,
            project.id,
            agent.public_id,
            JSON.stringify({ server_name: agent.server_name, credential_revoked: true }),
            now,
            now
          ]
        );
      });

      response.status(204).send();
    })
  );

  /**
   * GET /api/v1/projects/:project_id/incidents
   * Lists recent incidents for one project.
   * Authorization: full admin or a sub-admin with view_projects.
   * @param {Request<{project_id: string}>} request Authenticated request with canonical params.project_id.
   * @param {import("express").Response<IncidentSummary[]>} response Recent incident summaries.
   * @returns {Promise<void>} Resolves after incident lookup.
   */
  router.get(
    "/:project_id/incidents",
    asyncHandler(async (request: Request<{ project_id: string }>, response) => {
      const project = await findProject(config, request.params.project_id);
      const [rows] = await getPool(config).execute<IncidentRow[]>(
        `SELECT i.public_id, a.public_id AS agent_public_id, a.server_name,
                i.incident_type, i.status, i.opened_at, i.resolved_at, i.probable_cause
         FROM incidents i
         INNER JOIN agents a ON a.id = i.agent_id
         WHERE i.project_id = ? AND i.is_delete = 0
         ORDER BY i.opened_at DESC
         LIMIT 200`,
        [project.id]
      );
      const incidents: IncidentSummary[] = rows.map((row) => ({
        id: row.public_id,
        agent_id: row.agent_public_id,
        server_name: row.server_name,
        incident_type: row.incident_type,
        status: row.status,
        opened_at: Number(row.opened_at),
        resolved_at: row.resolved_at === null ? null : Number(row.resolved_at),
        probable_cause: row.probable_cause
      }));
      response.status(200).json(incidents);
    })
  );

  /**
   * POST /api/v1/projects/:project_id/agent-installations
   * Creates one registered agent and returns its one-time self-contained shell installation.
   * Authorization: full admin or a sub-admin with view_projects and edit_agent_settings.
   * @param {Request<{project_id: string}, {}, import("zod").infer<typeof createAgentInstallationBodySchema>>} request Admin request with canonical agent installation fields.
   * @param {string} request.params.project_id Public identifier of the owning project.
   * @param {string} request.body.server_name Internal display name for the monitored server.
   * @param {string|null} request.body.health_api_url Middleware HTTP(S) endpoint; required when checks.middleware_api is true, otherwise null.
   * @param {object} request.body.checks Check selections: apache, nginx, and middleware_api booleans. Omission preserves the pre-1.3 Apache/API defaults.
   * @param {boolean} request.body.checks.apache Enables the local Apache service check.
   * @param {boolean} request.body.checks.nginx Enables the local Nginx service/process check.
   * @param {boolean} request.body.checks.middleware_api Enables the HTTP 200 middleware probe.
   * @param {number} request.body.ram_available_threshold_percent Available-RAM incident threshold.
   * @param {number} request.body.disk_available_threshold_percent Available-storage incident threshold.
   * @param {number} request.body.load_5_per_core_threshold Five-minute load-per-core threshold.
   * @param {number} request.body.heartbeat_interval_seconds Maximum heartbeat interval and generated cron schedule.
   * @param {number} request.body.telegram_alert_cooldown_seconds Minimum gap between successful issue-alert deliveries of the same issue type for this agent, 300-86400 seconds.
   * @param {number} [request.body.telegram_recovery_cooldown_seconds=30] Recovery delay and delivery gap, integer 10-300 seconds. Omitted by pre-recovery-interval clients, which receive the 30-second default.
   * @param {number} [request.body.middleware_failure_threshold=2] Consecutive unhealthy middleware checks required before opening an alert, integer 1–10. Changing this value resets a pending streak; existing incidents stay open until recovery.
   * @param {import("express").Response<AgentInstallationResponse>} response One-time script and crontab response.
   * @returns {Promise<void>} Resolves after agent and audit persistence.
   */
  router.post(
    "/:project_id/agent-installations",
    requirePermission("edit_agent_settings"),
    requireCsrf,
    asyncHandler(async (request: Request<{ project_id: string }>, response) => {
      const body = createAgentInstallationBodySchema.parse(request.body);
      const project = await findProject(config, request.params.project_id);
      const healthApiUrl = body.health_api_url === null ? null : normalizeHealthApiUrl(body.health_api_url);
      const installLinkMinutes = await readInstallLinkMinutes(config);
      const agentPublicId = randomUUID();
      const credential = createAgentCredential(agentPublicId);
      const now = Date.now();
      const scriptFilename = `server-check-${slugify(body.server_name) || agentPublicId.slice(0, 8)}.sh`;
      const scriptPath = defaultAgentScriptPath(scriptFilename);
      const centralApiUrl = new URL("/api/v1/agent/heartbeats", config.publicBaseUrl).toString();
      const script = generateAgentScript({
        agentId: agentPublicId,
        projectName: project.name,
        agentName: body.server_name,
        credential: credential.credential,
        centralApiUrl,
        healthApiUrl,
        healthRequestTimeoutSeconds: DEFAULT_HEALTH_REQUEST_TIMEOUT_SECONDS
      });

      await withTransaction(config, async (connection) => {
        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO agents
            (public_id, project_id, server_name, health_api_url, check_configuration_json, security_checks_json,
             health_request_timeout_seconds, ram_available_threshold_percent,
             disk_available_threshold_percent, load_5_per_core_threshold,
             heartbeat_interval_seconds, telegram_alert_cooldown_seconds, telegram_recovery_cooldown_seconds, middleware_failure_threshold, apache_service_name,
             credential_hash, credential_hint, script_body, status, probable_cause,
             agent_version, last_heartbeat_at, last_metrics_at, last_validation_error,
             last_ram_available_percent, last_disk_available_percent,
             last_load_5_per_core, last_health_outcome,
             last_health_http_status_code, last_health_latency_ms,
             created_at, updated_at, is_delete)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'Awaiting first heartbeat',
                   NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, 0)`,
          [
            agentPublicId,
            project.id,
            body.server_name,
            healthApiUrl,
            JSON.stringify(body.checks),
            JSON.stringify(body.security_checks),
            DEFAULT_HEALTH_REQUEST_TIMEOUT_SECONDS,
            body.ram_available_threshold_percent,
            body.disk_available_threshold_percent,
            body.load_5_per_core_threshold,
            body.heartbeat_interval_seconds,
            body.telegram_alert_cooldown_seconds,
            body.telegram_recovery_cooldown_seconds ?? DEFAULT_TELEGRAM_RECOVERY_COOLDOWN_SECONDS,
            body.middleware_failure_threshold,
            APACHE_AUTO_DETECT_LABEL,
            credential.credentialHash,
            credential.credentialHint,
            scriptBodyForIntegrity(script),
            now,
            now
          ]
        );
        await connection.execute(
          `INSERT INTO audit_events
            (user_id, project_id, action, entity_type, entity_id, metadata_json,
             created_at, updated_at, is_delete)
           VALUES (?, ?, 'agent.installation.generate', 'agent', ?, ?, ?, ?, 0)`,
          [
            request.auth!.userInternalId,
            project.id,
            agentPublicId,
            JSON.stringify({
              server_name: body.server_name,
              health_api_origin: healthApiUrl ? new URL(healthApiUrl).origin : null,
              ram_available_threshold_percent: body.ram_available_threshold_percent,
              disk_available_threshold_percent: body.disk_available_threshold_percent,
              load_5_per_core_threshold: body.load_5_per_core_threshold,
              heartbeat_interval_seconds: body.heartbeat_interval_seconds,
              telegram_alert_cooldown_seconds: body.telegram_alert_cooldown_seconds,
              telegram_recovery_cooldown_seconds: body.telegram_recovery_cooldown_seconds ?? DEFAULT_TELEGRAM_RECOVERY_COOLDOWN_SECONDS,
              middleware_failure_threshold: body.middleware_failure_threshold,
              checks: body.checks,
              apache_detection: APACHE_AUTO_DETECT_LABEL,
              agent_internal_id: String(result.insertId)
            }),
            now,
            now
          ]
        );
      });

      const payload: AgentInstallationResponse = {
        agent_id: agentPublicId,
        script_filename: scriptFilename,
        script,
        crontab_entry: agentCronEntry(scriptPath),
        credential_shown_once: true,
        install_link_ttl_minutes: installLinkMinutes
      };
      response.setHeader("Cache-Control", "no-store");
      response.status(201).json(payload);
    })
  );

  return router;
}
