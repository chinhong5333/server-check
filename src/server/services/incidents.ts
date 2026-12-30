import { randomUUID } from "node:crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { TelemetryPayload } from "../../shared/contracts.js";
import { isSecurityEventType } from "../../shared/security.js";
import { queueTelegramNotification, cancelIncidentAlerts, cancelConditionRecoveries } from "./alert-queue.js";
import { shorten } from "./shorten.js";

interface AgentPolicy {
  agentInternalId: string;
  agentPublicId: string;
  serverName: string;
  projectInternalId: string;
  projectName: string;
  ramThreshold: number;
  diskThreshold: number;
  loadThreshold: number;
  middlewareFailures?: { count: number; threshold: number };
}

interface OpenIncidentRow extends RowDataPacket {
  id: string;
  public_id: string;
  incident_type: string;
}

export interface Condition {
  type: string;
  severity: "warning" | "critical";
  probableCause: string;
  details: Record<string, unknown>;
}

export interface DiagnosticSnapshot {
  ramAvailablePercent: number | null;
  diskAvailablePercent: number | null;
  load5PerCore: number | null;
  status: "healthy" | "warning" | "critical";
  probableCause: string | null;
}

function rootFilesystem(payload: TelemetryPayload) {
  return payload.filesystems.find((filesystem) =>
    filesystem.mount_point === "/" && filesystem.total_bytes > 0 && filesystem.available_bytes <= filesystem.total_bytes
  ) ?? null;
}

function calculateSnapshot(payload: TelemetryPayload): Omit<DiagnosticSnapshot, "status" | "probableCause"> {
  const memoryTotal = payload.metrics.memory_total_bytes;
  const memoryAvailable = payload.metrics.memory_available_bytes;
  const ramAvailablePercent =
    memoryTotal && memoryAvailable !== null ? (memoryAvailable / memoryTotal) * 100 : null;

  const root = rootFilesystem(payload);
  const diskAvailablePercent = root === null ? null : (root.available_bytes / root.total_bytes) * 100;

  const load5PerCore =
    payload.metrics.load_5 !== null && payload.metrics.cpu_count
      ? payload.metrics.load_5 / payload.metrics.cpu_count
      : null;

  return { ramAvailablePercent, diskAvailablePercent, load5PerCore };
}

function conditionsForPayload(
  policy: AgentPolicy,
  payload: TelemetryPayload,
  snapshot: ReturnType<typeof calculateSnapshot>
): Condition[] {
  const conditions: Condition[] = [];

  if (
    snapshot.ramAvailablePercent !== null &&
    snapshot.ramAvailablePercent < policy.ramThreshold
  ) {
    conditions.push({
      type: "ram_low",
      severity: "warning",
      probableCause: "Available RAM is below the project threshold",
      details: {
        available_percent: snapshot.ramAvailablePercent,
        threshold_percent: policy.ramThreshold
      }
    });
  }

  if (
    snapshot.diskAvailablePercent !== null &&
    snapshot.diskAvailablePercent < policy.diskThreshold
  ) {
    const filesystem = rootFilesystem(payload);
    conditions.push({
      type: "disk_low",
      severity: "warning",
      probableCause: "Root storage is low",
      details: {
        available_percent: snapshot.diskAvailablePercent,
        threshold_percent: policy.diskThreshold,
        mount_point: filesystem?.mount_point ?? null,
        total_bytes: filesystem?.total_bytes ?? null,
        available_bytes: filesystem?.available_bytes ?? null
      }
    });
  }

  if (snapshot.load5PerCore !== null && snapshot.load5PerCore >= policy.loadThreshold) {
    conditions.push({
      type: "load_high",
      severity: "warning",
      probableCause: "Five-minute load per CPU core is above the project threshold",
      details: {
        load_5_per_core: snapshot.load5PerCore,
        threshold: policy.loadThreshold,
        load_5: payload.metrics.load_5,
        cpu_count: payload.metrics.cpu_count
      }
    });
  }

  if (payload.health_probe.outcome === "unhealthy") {
    conditions.push({
      type: "health_api_unhealthy",
      severity: "critical",
      probableCause: "The middleware API did not return HTTP 200",
      details: {
        http_status_code: payload.health_probe.http_status_code,
        error_code: payload.health_probe.error_code,
        latency_ms: payload.health_probe.latency_ms
      }
    });
  }

  if (payload.health_probe.outcome !== "disabled" && payload.database_health && payload.database_health.status.trim().toLowerCase() !== "alive") {
    conditions.push({ type: "database_not_alive", severity: "critical",
      probableCause: "The database did not report alive",
      details: { database_status: payload.database_health.status, database_message: payload.database_health.message,
        connection_count: payload.database_health.connection_count, connection_max: payload.database_health.connection_max,
        threads_running: payload.database_health.threads_running, long_queries: payload.database_health.long_queries } });
  }

  for (const name of ["apache", "nginx"] as const) {
    const service = payload.service_checks[name];
    if (!service || service.status === "disabled" || service.status === "active") continue;
    conditions.push({
      type: `${name}_${service.status}`,
      severity: service.status === "inactive" ? "critical" : "warning",
      probableCause: service.status === "inactive" ? `${service.service_name} is inactive`
        : service.status === "not_installed" ? `${name === "apache" ? "Apache" : "Nginx"} is not installed on this server`
        : `Unable to determine ${name === "apache" ? "Apache" : "Nginx"} service status`,
      details: { service_name: service.service_name, service_status: service.status }
    });
  }

  // 4. Posture findings close on their own once they are fixed.
  const security = payload.security;
  if (security) {
    const ftpPorts = security.listening_ports.filter((port) => port.endsWith(":21"));
    if (ftpPorts.length) conditions.push({ type: "ftp_open", severity: "warning", probableCause: "FTP (port 21) is open",
      details: { ports: ftpPorts } });
  }

  return conditions;
}

const queueNotification = queueTelegramNotification;

export type AgentIdentity = Pick<AgentPolicy, "agentInternalId" | "agentPublicId" | "serverName" | "projectInternalId" | "projectName">;

/** Opens/updates an observed condition and queues one pending alert; caller holds the agent lock. */
export async function recordAgentCondition(connection: PoolConnection, policy: AgentIdentity, condition: Condition, now: number): Promise<void> {
  // The column holds 255 characters. A cause that names many ports or a long path is whole in the details.
  const probableCause = shorten(condition.probableCause, 255);
  await cancelConditionRecoveries(connection, policy.agentInternalId, condition.type, now);
  const [rows] = await connection.execute<OpenIncidentRow[]>(
    "SELECT id, public_id, incident_type FROM incidents WHERE agent_id = ? AND incident_type = ? AND status = 'open' AND is_delete = 0 FOR UPDATE",
    [policy.agentInternalId, condition.type]
  );
  let incidentId: string | number;
  let publicId: string;
  if (rows[0]) {
    incidentId = rows[0].id; publicId = rows[0].public_id;
    await connection.execute("UPDATE incidents SET severity = ?, probable_cause = ?, details_json = ?, updated_at = ? WHERE id = ?",
      [condition.severity, probableCause, JSON.stringify(condition.details), now, incidentId]);
  } else {
    publicId = randomUUID();
    const [result] = await connection.execute<ResultSetHeader>(
      `INSERT INTO incidents (public_id, project_id, agent_id, incident_type, severity, status,
       probable_cause, details_json, opened_at, resolved_at, last_notification_at, created_at, updated_at, is_delete)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL, NULL, ?, ?, 0)`,
      [publicId, policy.projectInternalId, policy.agentInternalId, condition.type, condition.severity,
        probableCause, JSON.stringify(condition.details), now, now, now]
    );
    incidentId = result.insertId;
  }
  await queueNotification(connection, policy.projectInternalId, incidentId, "opened", {
    incident_id: publicId, incident_type: condition.type, project_name: policy.projectName, agent_id: policy.agentPublicId,
    server_name: policy.serverName, probable_cause: probableCause, severity: condition.severity,
    observed_at: now, details: condition.details
  }, now);
}

/** Resolves a specific condition under the agent lock, optionally collecting its recovery. */
export async function resolveAgentCondition(
  connection: PoolConnection,
  policy: AgentIdentity, type: string, now: number, notifyRecovery = true
): Promise<void> {
  const [rows] = await connection.execute<OpenIncidentRow[]>(
    "SELECT id, public_id, incident_type FROM incidents WHERE agent_id = ? AND incident_type = ? AND status = 'open' AND is_delete = 0 FOR UPDATE",
    [policy.agentInternalId, type]
  );
  for (const incident of rows) {
    await connection.execute("UPDATE incidents SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?", [now, now, incident.id]);
    await cancelIncidentAlerts(connection, incident.id, now);
    if (notifyRecovery) await queueNotification(connection, policy.projectInternalId, incident.id, "resolved", {
      incident_id: incident.public_id, incident_type: type, project_name: policy.projectName, agent_id: policy.agentPublicId,
      server_name: policy.serverName, probable_cause: `${type.replaceAll("_", " ")} recovered`, resolved_at: now
    }, now);
  }
}

/** An incident whose check is now off closes without a misleading "recovered" alert. */
function checkTurnedOff(incidentType: string, payload: TelemetryPayload): boolean {
  if (incidentType.startsWith("apache_")) return payload.service_checks.apache.status === "disabled";
  if (incidentType.startsWith("nginx_")) return (payload.service_checks.nginx?.status ?? "disabled") === "disabled";
  if (incidentType === "health_api_unhealthy" || incidentType === "database_not_alive") return payload.health_probe.outcome === "disabled";
  return false;
}

export async function evaluateTelemetryIncidents(
  connection: PoolConnection,
  policy: AgentPolicy,
  payload: TelemetryPayload,
  now: number
): Promise<DiagnosticSnapshot> {
  const snapshot = calculateSnapshot(payload);
  const conditions = conditionsForPayload(policy, payload, snapshot);
  const [openRows] = await connection.execute<OpenIncidentRow[]>(
    `SELECT id, public_id, incident_type
     FROM incidents
     WHERE agent_id = ? AND status = 'open' AND is_delete = 0`,
    [policy.agentInternalId]
  );
  const openByType = new Map(openRows.map((incident) => [incident.incident_type, incident]));
  // An indeterminate probe is not evidence that an existing outage recovered.
  for (const name of ["apache", "nginx"] as const) {
    const service = payload.service_checks[name];
    if (service?.status === "unknown" && openByType.has(`${name}_inactive`)) {
      conditions.push({ type: `${name}_inactive`, severity: "critical",
        probableCause: `${service.service_name} status is unknown; previous outage recovery is unconfirmed`,
        details: { service_name: service.service_name, service_status: "unknown" } });
    }
  }
  const activeTypes = new Set(conditions.map((condition) => condition.type));
  const unconfirmedDatabase = payload.health_probe.outcome !== "disabled" && payload.database_health === null && openByType.has("database_not_alive");
  if (unconfirmedDatabase) activeTypes.add("database_not_alive");

  for (const condition of conditions) {
    if (condition.type === "health_api_unhealthy" && policy.middlewareFailures) {
      const { count, threshold } = policy.middlewareFailures;
      condition.details = { ...condition.details, consecutive_failures: count, failure_threshold: threshold };
      if (count < threshold && !openByType.has("health_api_unhealthy")) {
        await cancelConditionRecoveries(connection, policy.agentInternalId, condition.type, now);
        condition.severity = "warning";
        condition.probableCause = `Middleware API check failed (${count}/${threshold}); waiting for consecutive failures before alerting`;
        continue;
      }
    }
    await recordAgentCondition(connection, policy, condition, now);
  }
  for (const incident of openRows) {
    // Security events stay open until someone acknowledges them.
    if (incident.incident_type === "heartbeat_missed" || isSecurityEventType(incident.incident_type) || activeTypes.has(incident.incident_type)) {
      continue;
    }
    await connection.execute(
      `UPDATE incidents
       SET status = 'resolved', resolved_at = ?, updated_at = ?
       WHERE id = ?`,
      [now, now, incident.id]
    );
    if (checkTurnedOff(incident.incident_type, payload)) {
      await cancelIncidentAlerts(connection, incident.id, now);
      continue;
    }
    await queueNotification(
      connection,
      policy.projectInternalId,
      incident.id,
      "resolved",
      {
        incident_id: incident.public_id,
        incident_type: incident.incident_type,
        project_name: policy.projectName,
        agent_id: policy.agentPublicId,
        server_name: policy.serverName,
        probable_cause: `${incident.incident_type.replaceAll("_", " ")} recovered`,
        resolved_at: now
      },
      now
    );
  }

  const primary = conditions.sort((left, right) => {
    if (left.severity === right.severity) return 0;
    return left.severity === "critical" ? -1 : 1;
  })[0];

  return {
    ...snapshot,
    status: unconfirmedDatabase ? "critical" : primary?.severity ?? "healthy",
    probableCause: unconfirmedDatabase && primary?.severity !== "critical"
      ? "Database recovery is unconfirmed; no database status was reported" : primary?.probableCause ?? null
  };
}

export async function resolveHeartbeatIncident(
  connection: PoolConnection,
  policy: Pick<
    AgentPolicy,
    "agentInternalId" | "agentPublicId" | "serverName" | "projectInternalId" | "projectName"
  >,
  now: number
): Promise<void> {
  await resolveAgentCondition(connection, policy, "heartbeat_missed", now);
  await resolveAgentCondition(connection, policy, "awaiting_first_heartbeat", now);
}
