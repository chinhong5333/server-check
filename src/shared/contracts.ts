import { z } from "zod";
import { permissionsSchema, type Permission } from "./permissions.js";
import { cappedNumber, DEFAULT_SECURITY_CHECKS, securityChecksSchema, securityReportSchema, timestampMs, type AgentSecuritySummary, type SecurityChecks } from "./security.js";

export interface CapacitySnapshot {
  used_bytes: number;
  total_bytes: number;
  utilization_percent: number;
}

export interface AgentLatestResources {
  ram: CapacitySnapshot | null;
  storage: (CapacitySnapshot & { mount_point: string }) | null;
}

export const accountPasswordSchema = z.string().min(8).max(128)
  .regex(/[A-Z]/, "Include an uppercase letter.")
  .regex(/[a-z]/, "Include a lowercase letter.")
  .regex(/[0-9]/, "Include a number.")
  .regex(/[^A-Za-z0-9\s]/, "Include a symbol.");

export const createAdminBodySchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: accountPasswordSchema,
  current_password: z.string().min(1).max(1024),
  role: z.enum(["admin", "sub_admin"]).default("admin"),
  permissions: permissionsSchema.default([])
}).strict();

export const resetMemberPasswordBodySchema = z.object({
  temporary_password: accountPasswordSchema,
  current_password: z.string().min(1).max(1024)
}).strict();

export const requirePasswordChangeBodySchema = z.object({
  current_password: z.string().min(1).max(1024)
}).strict();

export const sortProjectsBodySchema = z.object({
  ordered_ids: z.array(z.string().uuid()).min(1).max(2000),
  expected_ids: z.array(z.string().uuid()).min(1).max(2000)
}).strict().refine((value) => new Set(value.ordered_ids).size === value.ordered_ids.length &&
  new Set(value.expected_ids).size === value.expected_ids.length &&
  value.ordered_ids.length === value.expected_ids.length &&
  value.ordered_ids.every((id) => value.expected_ids.includes(id)), "Project IDs must be unique and contain the same projects.");

export const roleSchema = z.enum(["admin", "operator", "sub_admin"]);
export type InternalRole = z.infer<typeof roleSchema>;

export const changePasswordBodySchema = z.object({
  current_password: z.string().min(1).max(1024),
  new_password: accountPasswordSchema
}).strict().refine((value) => value.current_password !== value.new_password, {
  message: "Choose a different new password.", path: ["new_password"]
});

export const DEFAULT_HEALTH_REQUEST_TIMEOUT_SECONDS = 30;
export const REMEMBER_SESSION_SECONDS = 7 * 24 * 60 * 60;

const authenticatorCodeSchema = z.string().trim().regex(/^\d{6}$/);

/** Six digits from the authenticator app, or a recovery code. Spaces, hyphens and letter case do not matter. */
export const twoFactorCodeSchema = z.string().max(64)
  .transform((value) => value.replace(/[\s-]/g, "").toUpperCase())
  .pipe(z.string().regex(/^(?:\d{6}|[A-Z2-7]{16})$/));

export const loginBodySchema = z
  .object({
    email: z.string().trim().email().max(254),
    password: z.string().min(1).max(1024),
    remember_session: z.boolean().default(false),
    two_factor_code: twoFactorCodeSchema.optional()
  })
  .strict();

export const setupTwoFactorBodySchema = z.object({ current_password: z.string().min(1).max(1024) }).strict();
export const enableTwoFactorBodySchema = z.object({ two_factor_code: authenticatorCodeSchema }).strict();
export const disableTwoFactorBodySchema = z.object({
  current_password: z.string().min(1).max(1024),
  two_factor_code: twoFactorCodeSchema
}).strict();
export const resetMemberTwoFactorBodySchema = z.object({ current_password: z.string().min(1).max(1024) }).strict();

const agentPolicyShape = {
  ram_available_threshold_percent: z.number().min(0.1).max(99.9),
  disk_available_threshold_percent: z.number().min(0.1).max(99.9),
  load_5_per_core_threshold: z.number().min(0.1).max(100),
  heartbeat_interval_seconds: z.number().int().min(60).max(3600)
};

/** @deprecated Project policy is no longer an active API; retained for the legacy page module. */
export const updateProjectPolicyBodySchema = z.object(agentPolicyShape).strict();

export const telegramChatIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^(?:-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/,
    "Use a numeric Chat ID or a channel username beginning with @."
  );

export const telegramBotTokenSchema = z
  .string()
  .trim()
  .min(20)
  .max(255)
  .regex(
    /^\d{6,12}:[A-Za-z0-9_-]{20,}$/,
    "Use the bot token supplied by BotFather."
  );

export const telegramGroupUrlSchema = z.string().trim().max(2048).url().refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "t.me" && !url.port && !url.username && !url.password
      && !url.search && !url.hash && /^\/(?:[A-Za-z0-9_]+|\+[A-Za-z0-9_-]+|joinchat\/[A-Za-z0-9_-]+)\/?$/.test(url.pathname);
  } catch { return false; }
}, "Use an HTTPS t.me group or invite link.");

export const updatePlatformTelegramBodySchema = z
  .object({
    telegram_bot_token: telegramBotTokenSchema.nullable().optional(),
    telegram_chat_id: telegramChatIdSchema.nullable(),
    telegram_group_url: telegramGroupUrlSchema.nullable().optional()
  })
  .strict();

export const createProjectBodySchema = z
  .object({
    name: z.string().trim().min(2).max(120)
  })
  .strict();

export const updateProjectBodySchema = createProjectBodySchema;

export const deleteProjectBodySchema = z
  .object({
    confirmation_name: z.string().min(2).max(120)
  })
  .strict();

export const DEFAULT_TELEGRAM_RECOVERY_COOLDOWN_SECONDS = 30;

const agentEditableShape = {
  server_name: z.string().trim().min(2).max(120),
  ...agentPolicyShape,
  telegram_alert_cooldown_seconds: z.number().int().min(300).max(86_400),
  // Rolling-upgrade compatibility: omission preserves updates; installations default to 30 seconds.
  telegram_recovery_cooldown_seconds: z.number().int().min(10).max(300).optional(),
  middleware_failure_threshold: z.number().int().min(1).max(10).default(2)
};

export const agentHealthApiUrlSchema = z.string().trim().url().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}, "Use an HTTP(S) URL without embedded credentials.");
export const agentChecksSchema = z.object({
  apache: z.boolean(), nginx: z.boolean(), middleware_api: z.boolean()
}).strict();
export type AgentChecks = z.infer<typeof agentChecksSchema>;
export const DEFAULT_AGENT_CHECKS: AgentChecks = { apache: true, nginx: false, middleware_api: true };
const scriptConfigurationShape = {
  health_api_url: agentHealthApiUrlSchema.nullable(),
  // Compatibility: pre-1.3 callers omitted checks and always monitored Apache and the API.
  checks: agentChecksSchema.default(DEFAULT_AGENT_CHECKS)
};
/** A URL saved with Middleware API off lets the check be turned on later without a new script. */
function validScriptConfiguration(value: { health_api_url: string | null; checks: AgentChecks }): boolean {
  return !value.checks.middleware_api || value.health_api_url !== null;
}
export const generateAgentScriptBodySchema = z
  .object(scriptConfigurationShape).strict().refine(validScriptConfiguration, {
    message: "health_api_url is required when checks.middleware_api is enabled.", path: ["health_api_url"]
  });
export const createAgentInstallationBodySchema = z
  .object({ ...agentEditableShape, ...scriptConfigurationShape, security_checks: securityChecksSchema.default(DEFAULT_SECURITY_CHECKS) }).strict().refine(validScriptConfiguration, {
    message: "health_api_url is required when checks.middleware_api is enabled.", path: ["health_api_url"]
  });
// checks: optional on update; omission keeps the saved selection. Turning a check off needs no new script.
// security_checks: optional on update; omission keeps the saved switches. They need no new script either.
export const updateAgentBodySchema = z.object({
  ...agentEditableShape, checks: agentChecksSchema.optional(), security_checks: securityChecksSchema.optional()
}).strict();
export type AgentEditableInput = z.infer<typeof updateAgentBodySchema>;

/** Bulk check change: each listed agent gets exactly its own apache/nginx/middleware_api values. */
export const bulkAgentChecksBodySchema = z.object({
  agents: z.array(z.object({ agent_id: z.string().uuid(), checks: agentChecksSchema }).strict()).min(1).max(500)
    .refine((items) => new Set(items.map((item) => item.agent_id)).size === items.length, { message: "Each agent may appear only once." })
}).strict();
export type BulkAgentChecksInput = z.infer<typeof bulkAgentChecksBodySchema>;
export interface BulkAgentChecksResult { updated_count: number }

export const healthErrorCodeSchema = z.enum([
  "dns_error",
  "connection_error",
  "tls_error",
  "timeout",
  "http_status_error",
  "invalid_response",
  "unknown_error"
]);

export const healthProbeSchema = z
  .object({
    checked_at: timestampMs,
    outcome: z.enum(["healthy", "unhealthy", "disabled"]),
    // Some servers answer with codes above 599, such as 999. That is a failed check, not a broken report.
    http_status_code: z.number().int().min(100).max(999).nullable(),
    latency_ms: z.number().int().nonnegative().max(300_000).nullable(),
    error_code: healthErrorCodeSchema.nullable(),
    error_message: z.string().max(500).nullable()
  })
  .strict().refine((value) => value.outcome !== "disabled" || (
    value.http_status_code === null && value.latency_ms === null && value.error_code === null && value.error_message === null
  ), { message: "Disabled checks must not include HTTP results." });

const databaseCountSchema = z.number().int().nonnegative().max(10_000_000).nullable();
const databaseSizeSchema = z.number().nonnegative().finite().max(1_000_000_000_000_000).nullable();

function isSafeDatabaseRaw(value: unknown, depth = 0): boolean {
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 4_000;
  if (depth >= 10) return false;
  if (Array.isArray(value)) return value.length <= 100 && value.every((item) => isSafeDatabaseRaw(item, depth + 1));
  if (typeof value !== "object") return false;
  const entries = Object.entries(value);
  return entries.length <= 100 && entries.every(([key, item]) => key.length <= 120 && isSafeDatabaseRaw(item, depth + 1));
}

export const databaseRawSchema = z.record(z.string().max(120), z.unknown()).superRefine((value, context) => {
  if (!isSafeDatabaseRaw(value) || JSON.stringify(value).length > 32_768) {
    context.addIssue({ code: "custom", message: "Raw database response exceeds the safe structure or size limit." });
  }
});

export const databaseHealthSchema = z.object({
  status: z.string().trim().min(1).max(40),
  message: z.string().max(500),
  connection_count: databaseCountSchema,
  connection_max: databaseCountSchema,
  threads_running: databaseCountSchema,
  peak_connections: databaseCountSchema,
  long_queries: databaseCountSchema,
  db_size_mb: databaseSizeSchema,
  // Optional for compatibility with database snapshots collected before raw-response support.
  raw: databaseRawSchema.optional()
}).strict();
export type DatabaseHealthSnapshot = z.infer<typeof databaseHealthSchema>;
/** Newest alive database report, shown as history while the current report has no alive values. */
export interface LastAliveDatabaseHealth { received_at: number; health: DatabaseHealthSnapshot; }

const nullableMetric = z.number().nonnegative().finite().nullable();

export const hostMetricsSchema = z
  .object({
    cpu_count: z.number().int().positive().max(65_536).nullable(),
    load_1: nullableMetric,
    load_5: nullableMetric,
    load_15: nullableMetric,
    memory_total_bytes: z.number().int().nonnegative().nullable(),
    memory_available_bytes: z.number().int().nonnegative().nullable(),
    swap_total_bytes: z.number().int().nonnegative().nullable(),
    swap_free_bytes: z.number().int().nonnegative().nullable(),
    uptime_seconds: z.number().int().nonnegative().nullable()
  })
  .strict();

export const filesystemMetricSchema = z
  .object({
    filesystem: z.string().min(1).max(255),
    mount_point: z.string().min(1).max(512),
    // Cloud storage mounts can claim 16 exabytes.
    total_bytes: cappedNumber(),
    available_bytes: cappedNumber(),
    inode_used_percent: z.number().min(0).max(100).nullable()
  })
  .strict();

export const MAX_TOP_PROCESSES = 10;

export const processMetricSchema = z
  .object({
    // Any user can run a program without a name.
    command: z.string().max(120).transform((name) => name || "(no name)"),
    cpu_percent: z.number().min(0).max(100_000),
    memory_percent: z.number().min(0).max(100)
  })
  .strict();

// not_installed: agent 1.5.0+ found no unit, process, or binary for the service.
export const serviceStatusSchema = z.enum(["active", "inactive", "unknown", "disabled", "not_installed"]);
export const serviceResultSchema = z.object({
  service_name: z.string().min(1).max(120), status: serviceStatusSchema
}).strict();
export const serviceCheckSchema = z
  .object({
    apache: serviceResultSchema,
    // Legacy agents do not send an Nginx result; normalize only at this boundary.
    nginx: serviceResultSchema.optional()
  })
  .strict();

export const telemetryPayloadSchema = z
  .object({
    sequence_id: z.number().int().nonnegative(),
    observed_at: timestampMs,
    agent_version: z.string().min(1).max(40),
    health_probe: healthProbeSchema,
    // Rolling-upgrade compatibility: agents before 1.4 do not report database health.
    // The monitored app writes this part, so one that cannot be used is left out instead of making the whole report invalid.
    database_health: databaseHealthSchema.nullable().optional().default(null).catch(null),
    metrics: hostMetricsSchema,
    filesystems: z.array(filesystemMetricSchema).max(32),
    top_processes: z.array(processMetricSchema).max(MAX_TOP_PROCESSES),
    service_checks: serviceCheckSchema,
    // Rolling-upgrade compatibility: agents before 1.6 do not report security.
    security: securityReportSchema.nullable().optional().default(null)
  })
  .strict();

export type TelemetryPayload = z.infer<typeof telemetryPayloadSchema>;

export const agentHealthSnapshotSchema = z.object({
  apache: serviceResultSchema,
  nginx: serviceResultSchema,
  middleware_api: healthProbeSchema
}).strict();
export type AgentHealthSnapshot = z.infer<typeof agentHealthSnapshotSchema>;

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: InternalRole;
  permissions?: Permission[];
  /** True until the user sets a new password; every other API returns 403 password_change_required meanwhile. */
  must_change_password: boolean;
}

export interface SessionResponse {
  user: AuthenticatedUser;
  csrf_token: string;
}

export interface TwoFactorStatus {
  /** Unix milliseconds, or null while two-factor sign-in is off. */
  enabled_at: number | null;
  recovery_codes_left: number;
}

export interface TwoFactorSetup {
  secret: string;
  otpauth_url: string;
}

export interface TwoFactorRecoveryCodes {
  recovery_codes: string[];
}

export interface ProjectSummary {
  id: string;
  name: string;
  slug: string;
  /** Active maintenance takes priority over scheduled project/agent windows. */
  maintenance?: MaintenanceIndicator | null;
  /** Up to six active agents, ordered by condition severity then registration recency. */
  agents_preview?: ProjectAgentPreview[];
  /** Every active agent's server name, for project-list search. */
  agent_names?: string[];
  /** @deprecated Monitoring policy is agent-scoped. */
  ram_available_threshold_percent?: number;
  /** @deprecated Monitoring policy is agent-scoped. */
  disk_available_threshold_percent?: number;
  /** @deprecated Monitoring policy is agent-scoped. */
  load_5_per_core_threshold?: number;
  /** @deprecated Monitoring policy is agent-scoped. */
  heartbeat_interval_seconds?: number;
  healthy_agents: number;
  new_agents: number;
  warning_agents: number;
  critical_agents: number;
  security_alert_agents: number;
  stale_agents: number;
}

/**
 * critical: the server or a service is down. security_alert: a security alert is open and nobody has acknowledged it.
 * warning, stale and new describe the last report. When several apply, the first one in this order shows:
 * critical, security_alert, warning, stale, new, healthy.
 */
export type AgentStatus = "new" | "healthy" | "warning" | "critical" | "stale" | "security_alert";

export interface ProjectAgentPreview {
  id: string;
  server_name: string;
  status: AgentStatus;
  maintenance?: MaintenanceIndicator | null;
}

/** One agent in the Agent View list and its exported status image. */
export interface AgentDirectoryEntry {
  id: string;
  server_name: string;
  status: AgentStatus;
  probable_cause: string | null;
  last_heartbeat_at: number | null;
  /** Includes inherited project maintenance; active takes priority over scheduled. */
  maintenance: MaintenanceIndicator | null;
}

/** A project that has agents, in the saved project order. */
export interface AgentDirectoryProject {
  id: string;
  name: string;
  /** The project's own window only; an agent-only window shows on that agent. */
  maintenance: MaintenanceIndicator | null;
  agents: AgentDirectoryEntry[];
}

export interface MaintenanceIndicator {
  status: "scheduled" | "active";
  scope: "project" | "agent";
}

export const createMaintenanceBodySchema = z.object({
  starts_at: z.number().int().nonnegative().safe().nullable(),
  ends_at: z.number().int().positive().safe(),
  reason: z.string().trim().min(3).max(500)
}).strict();

export interface MaintenanceWindow {
  id: string;
  scope: "project" | "agent";
  starts_at: number;
  ends_at: number;
  reason: string;
  status: "scheduled" | "active";
}

export interface MaintenanceState {
  own: MaintenanceWindow | null;
  inherited: MaintenanceWindow | null;
  server_time: number;
}

export interface PlatformTelegramSettings {
  telegram_bot_configured: boolean;
  telegram_chat_id: string | null;
  telegram_group_url: string | null;
}

export interface TelegramChatOption {
  id: string;
  name: string;
  type: "group" | "supergroup" | "channel";
}

export interface TelegramChatDiscovery {
  bot_username: string;
  chats: TelegramChatOption[];
}

export interface AgentSummary {
  id: string;
  server_name: string;
  /** Includes inherited project maintenance; active takes priority over scheduled. */
  maintenance?: MaintenanceIndicator | null;
  health_api_url: string | null;
  /** Optional during rolling upgrades from the pre-1.3 API. */
  checks?: AgentChecks;
  /** Which security checks raise alerts; omitted by servers before per-check switches (all on). */
  security_checks?: SecurityChecks;
  /** Open security alerts and warnings for the roster; null until agent 1.6.0 reports, absent from older servers. */
  security?: AgentSecuritySummary | null;
  status: AgentStatus;
  probable_cause: string | null;
  last_heartbeat_at: number | null;
  last_metrics_at: number | null;
  agent_version: string | null;
  /** Optional during rolling central-server upgrades; last accepted OS uptime, not an extrapolated clock. */
  uptime_seconds?: number | null;
  uptime_received_at?: number | null;
  /** Validated latest persisted service results; absent/corrupt snapshots are null. */
  service_health?: AgentHealthSnapshot | null;
  /** Latest heartbeat's database status only. Raw responses remain on the detail endpoint. */
  database_status?: string | null;
  ram_available_percent: number | null;
  disk_available_percent: number | null;
  load_5_per_core: number | null;
  /** Raw five-minute load from the latest heartbeat; null when unavailable. */
  latest_load_5: number | null;
  health_outcome: "healthy" | "unhealthy" | "disabled" | null;
  health_http_status_code: number | null;
  health_latency_ms: number | null;
  ram_available_threshold_percent: number;
  disk_available_threshold_percent: number;
  load_5_per_core_threshold: number;
  heartbeat_interval_seconds: number;
  telegram_alert_cooldown_seconds: number;
  /** Optional for responses from a central server that predates separate recovery intervals. */
  telegram_recovery_cooldown_seconds?: number;
  middleware_failure_threshold?: number;
}

export interface AgentInstallationResponse {
  agent_id: string;
  script_filename: string;
  script: string;
  crontab_entry: string;
  credential_shown_once: true;
  /** How many minutes a one-time install link works, from the platform's Agent Setup settings. */
  install_link_ttl_minutes: number;
}

export const DEFAULT_INSTALL_LINK_MINUTES = 10;
export const MAX_INSTALL_LINK_MINUTES = 1440;
export const agentSetupSettingsSchema = z.object({
  install_link_ttl_minutes: z.number().int().min(1).max(MAX_INSTALL_LINK_MINUTES)
}).strict();
export type AgentSetupSettings = z.infer<typeof agentSetupSettingsSchema>;
export const createInstallLinkBodySchema = z.object({ script: z.string().min(1).max(200_000) }).strict();
export interface InstallLinkResponse {
  link_id: string;
  /** Public address that serves the script once. */
  url: string;
  /** Remaining lifetime instead of a clock time, so a wrong clock on the admin's PC cannot change the countdown. */
  expires_in_ms: number;
}
export interface InstallLinkStatusResponse {
  status: "ready" | "used" | "expired";
  /** The agent's report after the download; null until one arrives. */
  first_report_at: number | null;
}

export interface IncidentSummary {
  id: string;
  agent_id: string;
  server_name: string;
  incident_type: string;
  status: "open" | "resolved";
  opened_at: number;
  resolved_at: number | null;
  probable_cause: string;
}

export interface AgentIncidentLog extends IncidentSummary {
  severity: "warning" | "critical";
  details: unknown;
  last_notification_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface TelegramDeliverySummary {
  id: string;
  /** Public id of the incident this message was queued for (matches AgentIncidentLog.id). */
  incident_id: string;
  event_type: "opened" | "resolved";
  incident_type: string;
  probable_cause: string;
  status: "pending" | "sent" | "failed" | "cancelled";
  attempt_count: number;
  queued_at: number;
  next_attempt_at: number;
  sent_at: number | null;
  last_error: string | null;
}
