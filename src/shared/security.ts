import { z } from "zod";

/**
 * Security report sent by agent 1.6.0 and newer inside the heartbeat as `security`.
 * The agent never sends file contents, script text or command output: only hashes, counts, IDs, IPs and paths.
 */
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
/** The last moment a JavaScript date can hold, in Unix milliseconds. Anything later would crash the page that shows it. */
const LAST_DATE_MS = 8_640_000_000_000_000;
export const timestampMs = z.number().int().nonnegative().max(LAST_DATE_MS);
/**
 * For sizes and times that anyone on the monitored server can make up, such as a file of 8 exabytes. A number that is too large
 * becomes the largest usable one, because a single odd file must not make the whole report invalid.
 */
export const cappedNumber = (max = Number.MAX_SAFE_INTEGER) => z.number().nonnegative().transform((value) => Math.min(Math.trunc(value), max));
const count = z.number().int().nonnegative().max(10_000_000);

const loginIpText = z.string().regex(/^[0-9A-Fa-f:.]{2,45}$/);
const loginUser = z.string().min(1).max(64);

export const securityReportSchema = z.object({
  /** Null when the agent cannot read its own file (for example when it is piped into sh). */
  integrity: z.object({
    script_sha256: sha256Hex,
    challenge_response: sha256Hex.nullable()
  }).strict().nullable(),
  cloud_assist: z.object({
    installed: z.boolean(),
    task_ids: z.array(z.string().regex(/^t-[a-z0-9]{6,40}$/)).max(50),
    script_line_count: count
  }).strict(),
  logins: z.array(z.object({
    at: timestampMs,
    ip: loginIpText,
    user: loginUser,
    method: z.string().regex(/^[a-z-]{1,40}$/)
  }).strict()).max(20),
  /**
   * Every SSH login IP in the server's existing logs, one row per IP. Sent once, after the server asks for it
   * (heartbeat response security_login_history: true); null on every other run.
   */
  login_history: z.array(z.object({
    ip: loginIpText,
    user: loginUser,
    count,
    first_at: timestampMs,
    last_at: timestampMs
  }).strict()).max(200).nullable(),
  listening_ports: z.array(z.string().min(1).max(80)).max(64),
  /**
   * Program behind each listening address, from agent 1.7.0 (older agents leave it out). process is the program name,
   * "PM2" when PM2 runs it; pm2_app is the PM2 app name. Addresses whose program the agent could not see are left out.
   */
  port_processes: z.array(z.object({
    listener: z.string().min(1).max(80),
    process: z.string().regex(/^[A-Za-z0-9._:@/+ -]{1,64}$/),
    pm2_app: z.string().regex(/^[A-Za-z0-9._:@/+-]{1,64}$/).nullable()
  }).strict()).max(64).optional(),
  /**
   * Watched files with their stat details; the agent never opens them, it only reads inode, size, times, permissions and owner.
   * system: where backdoors live (SSH login keys, /etc/passwd, sudo rules, cron, systemd units, ld.so.preload), listed every run.
   * secret: .env, SSH private keys, cloud credentials and similar, found by a search that runs at most once an hour.
   */
  watched_files: z.object({
    /** When the secret file search last ran. */
    scanned_at: timestampMs.nullable(),
    files: z.array(z.object({
      // Leaves out the same characters as the agent script. Other kinds of space, common in Chinese file names, are fine.
      path: z.string().regex(/^\/[^\u0000-\u0020\u007f"\\]{1,299}$/),
      group: z.enum(["system", "secret"]),
      inode: z.string().regex(/^[0-9]{1,20}$/),
      size_bytes: cappedNumber(),
      modified_at: cappedNumber(LAST_DATE_MS),
      changed_at: cappedNumber(LAST_DATE_MS),
      // stat prints no leading zeros: 0 means no permissions at all, as on /etc/shadow in CentOS.
      mode: z.string().regex(/^[0-7]{1,4}$/),
      uid: z.number().int().nonnegative(),
      gid: z.number().int().nonnegative()
    }).strict()).max(300)
  }).strict()
}).strict();
export type SecurityReport = z.infer<typeof securityReportSchema>;
export type PortProcess = NonNullable<SecurityReport["port_processes"]>[number];

/** Program name shown for a listening address: "PM2 (app-name)" for a PM2 app, otherwise the process name, such as nginx. */
export function portProgramLabel(entry: Pick<PortProcess, "process" | "pm2_app">): string {
  return entry.pm2_app ? `PM2 (${entry.pm2_app})` : entry.process;
}

/** Security events stay open until a person acknowledges them; they never close on their own. */
export const SECURITY_EVENT_TYPES = [
  "cloud_assist_task", "unknown_login", "file_changed", "listening_ports_changed", "agent_script_modified", "report_flood"
] as const;
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];
export function isSecurityEventType(type: string): type is SecurityEventType {
  return (SECURITY_EVENT_TYPES as readonly string[]).includes(type);
}

/**
 * Per-agent switches for the five security checks. The agent always reports everything; the server drops the data of a check
 * that is off and raises no alerts for it. Turned back on, the check learns a new baseline from its first report, so it never
 * alerts on changes made while it was off. Agent Self-Check keeps its script hash and result even while off.
 */
export const securityChecksSchema = z.object({
  ssh_logins: z.boolean(), watched_files: z.boolean(), listening_ports: z.boolean(), cloud_assist: z.boolean(), agent_self_check: z.boolean()
}).strict();
export type SecurityChecks = z.infer<typeof securityChecksSchema>;
export type SecurityCheckKey = keyof SecurityChecks;
export const DEFAULT_SECURITY_CHECKS: SecurityChecks = {
  ssh_logins: true, watched_files: true, listening_ports: true, cloud_assist: true, agent_self_check: true
};
/** Why an otherwise healthy agent reads Warning: SSH Logins lists an IP that is not acknowledged (status safe). Nothing is sent to Telegram for it. */
export const UNSAFE_IPS_CAUSE = "SSH Logins lists IPs that are not acknowledged";
/** Roster summary of an agent's security checks; null until agent 1.6.0 or newer reports. */
export interface AgentSecuritySummary {
  /** Open (unacknowledged) alerts per check. */
  open_alerts: Partial<Record<SecurityCheckKey, number>>;
  /** Checks with a standing warning that is not an alert (FTP port 21 listening, or login IPs not marked safe). */
  warnings: SecurityCheckKey[];
}
/** The check that raises each security event. report_flood comes from the server's report limit and is shown with the agent's own check. */
export const SECURITY_EVENT_CHECK: Record<SecurityEventType, SecurityCheckKey> = {
  cloud_assist_task: "cloud_assist", unknown_login: "ssh_logins", file_changed: "watched_files",
  listening_ports_changed: "listening_ports", agent_script_modified: "agent_self_check", report_flood: "agent_self_check"
};

/** Posture findings behave like ordinary conditions and close when the finding is gone. */
export const SECURITY_CONDITION_TYPES = ["ftp_open"] as const;

/**
 * learned: legacy only; older builds saved IPs from the server's logs this way (no alert). New history IPs start unsafe.
 * new: first seen in a login after monitoring started; alerts once, then stays quiet while that alert is open.
 * safe: confirmed by an admin; no alert. unsafe: the default for IPs from the server's logs (reviewed_at null), which alert once like new;
 * or confirmed bad by an admin, where every login alerts.
 */
export const LOGIN_IP_STATUSES = ["learned", "new", "safe", "unsafe"] as const;
export type LoginIpStatus = (typeof LOGIN_IP_STATUSES)[number];
export const LOGIN_IP_DECISIONS = ["safe", "unsafe"] as const;
export type LoginIpDecision = (typeof LOGIN_IP_DECISIONS)[number];
/** IPs with these statuses never raise a login alert. */
export function isQuietLoginIpStatus(status: LoginIpStatus | undefined): boolean {
  return status === "learned" || status === "safe";
}

export const LOGIN_IP_LABEL_MAX = 120;
const loginIpLabelSchema = z.string().trim().max(LOGIN_IP_LABEL_MAX);

/**
 * login_ip_decision: for unknown_login alerts, marks every IP in the alert; null acknowledges without deciding.
 * login_ip_label: the source saved on those IPs; omitted keeps what they have. Only valid together with a decision.
 */
export const acknowledgeIncidentBodySchema = z.object({
  login_ip_decision: z.enum(LOGIN_IP_DECISIONS).nullable(),
  login_ip_label: loginIpLabelSchema.optional()
}).strict().refine((body) => body.login_ip_label === undefined || body.login_ip_decision !== null,
  { path: ["login_ip_label"], message: "login_ip_label needs a login_ip_decision." });
export const createLoginIpBodySchema = z.object({
  ip_address: z.string().trim().regex(/^[0-9A-Fa-f:.]{2,45}$/, "Enter a valid IPv4 or IPv6 address."),
  label: loginIpLabelSchema,
  status: z.enum(LOGIN_IP_DECISIONS)
}).strict();
/** Changes the decision, the label, or both; an omitted field keeps its value. */
export const updateLoginIpBodySchema = z.object({ status: z.enum(LOGIN_IP_DECISIONS).optional(), label: loginIpLabelSchema.optional() }).strict()
  .refine((body) => body.status !== undefined || body.label !== undefined, { message: "Send status, label or both." });

/**
 * verified: the installed script is the generated copy. accepted: it differs, but has not changed since the first report or
 * since an admin acknowledged it. modified: it changed after that.
 */
export type IntegrityStatus = "verified" | "accepted" | "modified" | "not_tracked" | "not_reported";

/** One SSH login IP known to one server. Each agent keeps its own list. */
export interface LoginIp {
  id: string;
  ip_address: string;
  /** Two-letter country code: the offline country file first, then online lookup services; null for private addresses and unknown ones. */
  country_code: string | null;
  status: LoginIpStatus;
  source: "history" | "login" | "manual";
  /** Where the IP comes from, as typed by an admin ("Office VPN"); empty when nobody has. Shown as its Source. */
  label: string;
  login_count: number;
  last_user: string | null;
  first_seen_at: number | null;
  last_seen_at: number | null;
  reviewed_at: number | null;
  /**
   * Where the IP is known from. you / admin: the admin reading the list, or another active admin, signed in to Server Check
   * from it. github: one of GitHub's published Actions runners, which anyone can use, so it is not proof of a safe login.
   * Information only; it never changes the status.
   */
  known_source: "you" | "admin" | "github" | null;
}

/** True while nobody has decided on this IP yet: a new login, a legacy learned IP, or an IP from the server's logs still unsafe by default. */
export function isUnreviewedLoginIp(ip: Pick<LoginIp, "status" | "reviewed_at">): boolean {
  return ip.status === "new" || ip.status === "learned" || (ip.status === "unsafe" && ip.reviewed_at === null);
}

/** GET /api/v1/agents/:agent_id/security */
export interface AgentSecurityResponse {
  /** Null until agent 1.6.0 or newer reports. */
  report: (SecurityReport & { received_at: number }) | null;
  integrity_status: IntegrityStatus;
  monitoring_since: number | null;
  /** Cloud Assistant tasks already in the log when monitoring started. */
  pre_monitoring_task_count: number;
  open_events: { id: string; incident_type: SecurityEventType; severity: "warning" | "critical"; probable_cause: string;
    details: unknown; opened_at: number; updated_at: number }[];
  /** When this agent's existing SSH logs were learned; null while waiting for the agent to send them. */
  login_history_learned_at: number | null;
  login_ips: LoginIp[];
  /** Which checks are on for this agent. The server keeps no data for checks that are off, except Agent Self-Check. */
  checks: SecurityChecks;
  /** Checks with nothing saved to compare with yet: before their first report, or just after being turned on. */
  awaiting_checks: SecurityCheckKey[];
}
