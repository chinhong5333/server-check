import { SECURITY_EVENT_TYPES, UNSAFE_IPS_CAUSE } from "../../shared/security.js";

/**
 * agents.status holds server health from the last report. The status people see also counts security alerts, worked out
 * on every read, so it changes the moment an alert opens or is acknowledged instead of at the next report.
 * Order: critical, security_alert, warning, stale, new, healthy.
 * A healthy agent reads warning while its SSH Logins panel does, so the page never says Healthy above an orange panel.
 * Every fragment expects the agents table to be aliased as `a`. The event types are constants, never user input.
 */
const OPEN_SECURITY_ALERTS = `FROM incidents security_alert WHERE security_alert.agent_id = a.id AND security_alert.status = 'open'
  AND security_alert.is_delete = 0 AND security_alert.incident_type IN (${SECURITY_EVENT_TYPES.map((type) => `'${type}'`).join(", ")})`;

/** The same conditions as loginView in AgentSecurity.tsx: the check is on, the logs are learned and an IP is not marked safe. */
export const UNSAFE_IPS_SQL = `(a.last_security_at IS NOT NULL AND JSON_EXTRACT(a.security_state_json, '$.login_history_at') > 0
  AND NOT COALESCE(JSON_CONTAINS(a.security_checks_json, 'false', '$.ssh_logins'), 0)
  AND EXISTS (SELECT 1 FROM project_login_ips login_ip WHERE login_ip.project_id = a.project_id AND login_ip.is_delete = 0 AND login_ip.status <> 'safe'))`;

export const AGENT_STATUS_SQL = `CASE WHEN a.status <> 'critical' AND EXISTS (SELECT 1 ${OPEN_SECURITY_ALERTS}) THEN 'security_alert'
  WHEN a.status = 'healthy' AND ${UNSAFE_IPS_SQL} THEN 'warning' ELSE a.status END`;

/** The reason shown with AGENT_STATUS_SQL: the newest open security alert unless the server itself is critical, then the unsafe IPs. */
export const AGENT_CAUSE_SQL = `CASE WHEN a.status <> 'critical' THEN COALESCE((SELECT security_alert.probable_cause ${OPEN_SECURITY_ALERTS}
  ORDER BY security_alert.opened_at DESC, security_alert.id DESC LIMIT 1),
  CASE WHEN a.status = 'healthy' AND ${UNSAFE_IPS_SQL} THEN '${UNSAFE_IPS_CAUSE}' END, a.probable_cause) ELSE a.probable_cause END`;

/**
 * Sorts with the most urgent status first. Pass AGENT_STATUS_SQL itself, or a derived table's column: inside FIELD() MySQL
 * reads a bare `status` as agents.status, not as the SELECT alias.
 */
export const statusOrderSql = (status: string): string => `FIELD(${status}, 'critical', 'security_alert', 'warning', 'stale', 'new', 'healthy')`;
