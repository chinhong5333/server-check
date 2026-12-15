import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { randomUUID } from "node:crypto";
import {
  isQuietLoginIpStatus, SECURITY_EVENT_CHECK, type IntegrityStatus, type LoginIpStatus,
  type SecurityChecks, type SecurityEventType, type SecurityReport
} from "../../shared/security.js";
import { readSecurityChecks } from "./check-configuration.js";
import { sha256 } from "../security/crypto.js";
import { recordAgentCondition, type AgentIdentity, type Condition } from "./incidents.js";

type WatchedFileStat = Omit<SecurityReport["watched_files"]["files"][number], "path">;
/** What happened to one watched file between two reports. */
export type FileChange = "added" | "removed" | "replaced" | "content" | "permissions" | "owner" | "metadata";
export interface WatchedFileChange { path: string; group: WatchedFileStat["group"]; changes: FileChange[] }

/**
 * Paths agents before the watch-list update still report, but which change in normal work (deploys rewrite .env and
 * ecosystem files, pm2 save rewrites dump.pm2, npm and docker logins rewrite their configs, every systemctl enable adds
 * a *.wants link, and a crontab edit also touches its folder). They never alert, so old agents stop the noise too.
 */
const RETIRED_WATCH_PATH = /(?:\/\.env(?:\.[^/]*)?|\/ecosystem\.config\.[^/]+|\/\.pm2\/dump\.pm2|\/\.npmrc|\/\.docker\/config\.json)$|^\/etc\/systemd\/system\/[^/]+\.wants\/|^\/var\/spool\/cron\/crontabs$/;

/** Secret files only alert when an existing one is edited, swapped or re-permissioned; the hourly search finding or losing one is not an attack. */
const QUIET_SECRET_CHANGES: readonly FileChange[] = ["added", "removed", "metadata"];

/**
 * Compares two stat snapshots. "metadata" means only the change time moved: the file's details were touched without
 * a visible edit, which is what resetting the modified time after an edit looks like.
 */
export function compareWatchedFiles(before: Record<string, WatchedFileStat>, after: Record<string, WatchedFileStat>): WatchedFileChange[] {
  return rawWatchedFileChanges(before, after).filter(({ path }) => !RETIRED_WATCH_PATH.test(path))
    .map((change) => change.group === "secret" ? { ...change, changes: change.changes.filter((kind) => !QUIET_SECRET_CHANGES.includes(kind)) } : change)
    .filter((change) => change.changes.length > 0);
}

function rawWatchedFileChanges(before: Record<string, WatchedFileStat>, after: Record<string, WatchedFileStat>): WatchedFileChange[] {
  const result: WatchedFileChange[] = [];
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[path], now = after[path];
    if (!old) { result.push({ path, group: now!.group, changes: ["added"] }); continue; }
    if (!now) { result.push({ path, group: old.group, changes: ["removed"] }); continue; }
    if (old.inode !== now.inode) { result.push({ path, group: now.group, changes: ["replaced"] }); continue; }
    const changes: FileChange[] = [];
    if (old.size_bytes !== now.size_bytes || old.modified_at !== now.modified_at) changes.push("content");
    if (old.mode !== now.mode) changes.push("permissions");
    if (old.uid !== now.uid || old.gid !== now.gid) changes.push("owner");
    if (!changes.length && old.changed_at !== now.changed_at) changes.push("metadata");
    if (changes.length) result.push({ path, group: now.group, changes });
  }
  return result;
}

/** Server-side memory of what each agent reported before, so only new activity raises an alert. */
export interface SecurityState {
  baseline_at: number | null;
  pre_monitoring_task_count: number;
  cloud_assist_seen: string[];
  cloud_assist_lines: number | null;
  last_login_at: number | null;
  /** When the agent's existing SSH logs were learned; until then the server asks the agent to send them. */
  login_history_at: number | null;
  listening_ports: string[] | null;
  /** Stat details of each watched file at the last report, by path. */
  watched_files: Record<string, WatchedFileStat> | null;
  /** Newest first. The agent may answer any of the last three, so one lost response is not an alarm. */
  challenges: string[];
  integrity_status: IntegrityStatus;
}

const EMPTY_STATE: SecurityState = {
  baseline_at: null, pre_monitoring_task_count: 0, cloud_assist_seen: [], cloud_assist_lines: null, last_login_at: null, login_history_at: null,
  listening_ports: null, watched_files: null, challenges: [], integrity_status: "not_reported"
};

export function readSecurityState(value: unknown): SecurityState {
  const parsed = typeof value === "string" ? safeJson(value) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return structuredClone(EMPTY_STATE);
  return { ...structuredClone(EMPTY_STATE), ...(parsed as Partial<SecurityState>) };
}

function safeJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

/**
 * The integrity text is the generated script with its credential line removed and CR characters dropped.
 * It holds no secret, so the server can keep it and verify the agent's challenge answers.
 */
export function scriptBodyForIntegrity(script: string): string {
  return script.replaceAll("\r", "").split("\n").filter((line) => !line.startsWith("AGENT_CREDENTIAL=")).join("\n");
}

export function normalizeIp(ip: string): string {
  const lower = ip.trim().toLowerCase();
  return lower.startsWith("::ffff:") && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower;
}

/** Merges new event details into an incident that is still waiting for acknowledgement. */
export function mergeEventDetails(previous: unknown, next: Record<string, unknown>): Record<string, unknown> {
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return next;
  const merged: Record<string, unknown> = { ...(previous as Record<string, unknown>) };
  for (const [key, value] of Object.entries(next)) {
    const old = merged[key];
    if (Array.isArray(old) && Array.isArray(value)) {
      const seen = new Set<string>();
      merged[key] = [...old, ...value].filter((item) => {
        const id = JSON.stringify(item);
        if (seen.has(id)) return false;
        seen.add(id); return true;
      }).slice(-20);
    } else if (typeof old === "number" && typeof value === "number" && key.endsWith("_count")) merged[key] = old + value;
    else merged[key] = value;
  }
  return merged;
}

async function recordSecurityEvent(connection: PoolConnection, agent: AgentIdentity, type: SecurityEventType,
  probableCause: string, details: Record<string, unknown>, now: number): Promise<void> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    "SELECT details_json FROM incidents WHERE agent_id = ? AND incident_type = ? AND status = 'open' AND is_delete = 0 LIMIT 1",
    [agent.agentInternalId, type]);
  const previous = rows[0] ? (typeof rows[0].details_json === "string" ? safeJson(rows[0].details_json) : rows[0].details_json) : null;
  const condition: Condition = { type, severity: "critical", probableCause, details: mergeEventDetails(previous, details) };
  await recordAgentCondition(connection, agent, condition, now);
}

/** One IP to add to (or refresh in) the project's login IP list. Existing rows keep their status. */
export interface LoginIpUpdate {
  ip: string;
  status: Extract<LoginIpStatus, "unsafe" | "new">;
  source: "history" | "login";
  user: string;
  count: number;
  first_at: number;
  last_at: number;
}

export interface SecurityEvaluation {
  state: SecurityState;
  challenge: string;
  events: { type: SecurityEventType; probableCause: string; details: Record<string, unknown> }[];
  loginIpUpdates: LoginIpUpdate[];
  /** True until the agent has sent its existing SSH log history once. */
  wantLoginHistory: boolean;
}

/**
 * Pure rules: compares one report with the stored state and lists the events to raise.
 * The first report only records a baseline, so activity from before monitoring started never raises an alert.
 * @param loginIps The project's known login IPs (normalized) and their status.
 */
export function evaluateSecurityReport(previous: SecurityState, report: SecurityReport, scriptBody: string | null,
  loginIps: ReadonlyMap<string, LoginIpStatus>, now: number, newChallenge = randomBytes(32).toString("hex")): SecurityEvaluation {
  const state: SecurityState = structuredClone(previous);
  const events: SecurityEvaluation["events"] = [];
  const firstReport = state.baseline_at === null;
  if (firstReport) state.baseline_at = now;

  // 6. Agent self-check.
  const integrityProblems: string[] = [];
  if (scriptBody === null) state.integrity_status = "not_tracked";
  else if (report.integrity === null) integrityProblems.push("The agent could not read its own script file.");
  else if (report.integrity.script_sha256 !== sha256(scriptBody)) integrityProblems.push("The script on the server differs from the one Server Check generated.");
  else if (state.challenges.length > 0) {
    const answer = report.integrity.challenge_response;
    if (answer === null || !state.challenges.some((challenge) => sha256(challenge + scriptBody) === answer)) {
      integrityProblems.push("The script did not answer the integrity challenge.");
    }
  }
  if (scriptBody !== null) state.integrity_status = integrityProblems.length ? "modified" : "verified";

  if (integrityProblems.length && scriptBody !== null) {
    events.push({ type: "agent_script_modified", probableCause: integrityProblems[0]!, details: { problems: integrityProblems } });
  }

  // 1. Cloud Assistant tasks.
  const seen = new Set(state.cloud_assist_seen);
  const newTaskIds = report.cloud_assist.task_ids.filter((id) => !seen.has(id));
  const lineGrowth = state.cloud_assist_lines !== null && report.cloud_assist.script_line_count > state.cloud_assist_lines
    ? report.cloud_assist.script_line_count - state.cloud_assist_lines : 0;
  if (firstReport) {
    state.pre_monitoring_task_count = Math.max(report.cloud_assist.task_ids.length, report.cloud_assist.script_line_count);
  } else if (newTaskIds.length > 0 || lineGrowth > 0) {
    events.push({ type: "cloud_assist_task", probableCause: "A Cloud Assistant command ran on this server as root",
      details: { task_ids: newTaskIds.slice(-20), task_count: Math.max(newTaskIds.length, lineGrowth) } });
  }
  state.cloud_assist_seen = [...state.cloud_assist_seen, ...newTaskIds].slice(-200);
  state.cloud_assist_lines = report.cloud_assist.script_line_count;

  // 2. SSH logins. Every IP starts unsafe: IPs already in the server's logs are saved as unsafe without an alert (the server
  // may have been attacked before monitoring), and any later login from an unsafe or unknown IP alerts until an admin marks it safe.
  const known = new Map(loginIps);
  const loginIpUpdates: LoginIpUpdate[] = [];
  /** IPs delivered in this report's log history; a login from one of them in the same report is part of that history, not an alert. */
  const historyIps = new Set<string>();
  if (report.login_history !== null && state.login_history_at === null) {
    for (const entry of report.login_history) {
      if (!isIP(entry.ip) || entry.last_at > now + 86_400_000) continue;
      const ip = normalizeIp(entry.ip);
      loginIpUpdates.push({ ip, status: "unsafe", source: "history", user: entry.user, count: entry.count, first_at: entry.first_at, last_at: entry.last_at });
      if (!known.has(ip)) known.set(ip, "unsafe");
      historyIps.add(ip);
    }
    state.login_history_at = now;
  }
  const freshLogins = report.logins.filter((login) => login.at > (state.last_login_at ?? 0) && login.at <= now + 60_000 && isIP(login.ip))
    .map((login) => ({ ...login, ip: normalizeIp(login.ip) }));
  for (const login of freshLogins) state.last_login_at = Math.max(state.last_login_at ?? 0, login.at);
  const alerting = new Map<string, LoginIpStatus>();
  for (const login of freshLogins) {
    loginIpUpdates.push({ ip: login.ip, status: firstReport ? "unsafe" : "new", source: firstReport ? "history" : "login",
      user: login.user, count: 1, first_at: login.at, last_at: login.at });
    if (firstReport) { if (!known.has(login.ip)) known.set(login.ip, "unsafe"); continue; }
    if (historyIps.has(login.ip)) continue;
    const status = known.get(login.ip);
    if (!isQuietLoginIpStatus(status)) alerting.set(login.ip, status ?? "new");
  }
  if (alerting.size) {
    const unsafe = [...alerting].filter(([, status]) => status === "unsafe").map(([ip]) => ip);
    const alertLogins = freshLogins.filter((login) => alerting.has(login.ip));
    events.push({ type: "unknown_login",
      probableCause: unsafe.length ? `SSH login from an IP marked unsafe (${unsafe[0]})` : `SSH login from a new IP (${alertLogins[0]!.ip})`,
      details: { logins: alertLogins.slice(-10), ips: [...alerting.keys()], unsafe_ips: unsafe, login_count: alertLogins.length } });
  }

  // 3. Listening ports: any port opened or closed after the baseline.
  if (state.listening_ports !== null) {
    const before = new Set(state.listening_ports), after = new Set(report.listening_ports);
    const added = [...after].filter((port) => !before.has(port)), removed = [...before].filter((port) => !after.has(port));
    if (added.length || removed.length) {
      events.push({ type: "listening_ports_changed",
        probableCause: added.length ? `New listening port: ${added.join(", ")}` : `Listening port closed: ${removed.join(", ")}`,
        details: { ports_added: added, ports_removed: removed } });
    }
  }
  state.listening_ports = report.listening_ports;

  // 5. Watched files: any edit, swap, permission or owner change, new file or removed file after the baseline.
  const watchedFiles = Object.fromEntries(report.watched_files.files.map(({ path, ...stat }) => [path, stat]));
  if (state.watched_files !== null) {
    const changes = compareWatchedFiles(state.watched_files, watchedFiles);
    if (changes.length) {
      const first = changes[0]!;
      events.push({ type: "file_changed",
        probableCause: changes.length === 1 ? `File changed: ${first.path} (${first.changes.join(", ")})`
          : `${changes.length} watched files changed, including ${first.path}`,
        details: { changes: changes.slice(0, 20), change_count: changes.length } });
    }
  }
  state.watched_files = watchedFiles;

  state.challenges = [newChallenge, ...state.challenges].slice(0, 3);
  return { state, challenge: newChallenge, events, loginIpUpdates, wantLoginHistory: state.login_history_at === null };
}

/** Drops events whose check is turned off for this agent. The state and login IPs are still kept, so data stays current. */
export function alertingEvents(events: SecurityEvaluation["events"], checks: SecurityChecks): SecurityEvaluation["events"] {
  return events.filter((event) => checks[SECURITY_EVENT_CHECK[event.type]]);
}

/**
 * Adds or refreshes one login IP. A forgotten (soft-deleted) IP comes back with the new status; any other existing
 * row keeps its status, label and review. History counts replace the stored count; live logins add to it.
 */
async function upsertLoginIp(connection: PoolConnection, agent: AgentIdentity, update: LoginIpUpdate, now: number): Promise<void> {
  await connection.execute(
    `INSERT INTO project_login_ips (public_id, project_id, ip_address, status, source, label, login_count, last_user, last_agent_id,
       first_seen_at, last_seen_at, created_by, created_at, updated_at, is_delete)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, NULL, ?, ?, 0)
     ON DUPLICATE KEY UPDATE
       status = IF(is_delete = 1, VALUES(status), status),
       source = IF(is_delete = 1, VALUES(source), source),
       label = IF(is_delete = 1, '', label),
       reviewed_by = IF(is_delete = 1, NULL, reviewed_by),
       reviewed_at = IF(is_delete = 1, NULL, reviewed_at),
       login_count = IF(is_delete = 1, VALUES(login_count),
         IF(VALUES(source) = 'history', GREATEST(login_count, VALUES(login_count)), login_count + VALUES(login_count))),
       last_user = IF(is_delete = 1 OR VALUES(last_seen_at) >= COALESCE(last_seen_at, 0), VALUES(last_user), last_user),
       last_agent_id = IF(is_delete = 1 OR VALUES(last_seen_at) >= COALESCE(last_seen_at, 0), VALUES(last_agent_id), last_agent_id),
       first_seen_at = IF(is_delete = 1 OR first_seen_at IS NULL, VALUES(first_seen_at), LEAST(first_seen_at, VALUES(first_seen_at))),
       last_seen_at = IF(is_delete = 1, VALUES(last_seen_at), GREATEST(COALESCE(last_seen_at, 0), VALUES(last_seen_at))),
       updated_at = VALUES(updated_at),
       is_delete = 0`,
    [randomUUID(), agent.projectInternalId, update.ip, update.status, update.source, update.count, update.user, agent.agentInternalId,
      update.first_at, update.last_at, now, now]);
}

/**
 * Applies one security report inside the heartbeat transaction (the caller holds the agent lock).
 * @returns The next integrity challenge, and whether to ask the agent for its SSH log history.
 */
export async function processSecurityReport(connection: PoolConnection, agent: AgentIdentity, report: SecurityReport,
  now: number): Promise<{ challenge: string; wantLoginHistory: boolean }> {
  const [agentRows] = await connection.execute<RowDataPacket[]>(
    "SELECT script_body, security_state_json, security_checks_json FROM agents WHERE id = ? AND is_delete = 0", [agent.agentInternalId]);
  const scriptBody = agentRows[0]?.script_body == null ? null : String(agentRows[0].script_body);
  const stateValue: unknown = agentRows[0]?.security_state_json ?? null;
  const [ipRows] = await connection.execute<RowDataPacket[]>(
    "SELECT ip_address, status FROM project_login_ips WHERE project_id = ? AND is_delete = 0", [agent.projectInternalId]);
  const loginIps = new Map(ipRows.map((row) => [normalizeIp(String(row.ip_address)), row.status as LoginIpStatus]));
  const evaluation = evaluateSecurityReport(readSecurityState(stateValue), report, scriptBody, loginIps, now);
  for (const update of evaluation.loginIpUpdates) await upsertLoginIp(connection, agent, update, now);
  for (const event of alertingEvents(evaluation.events, readSecurityChecks(agentRows[0]?.security_checks_json ?? null))) {
    await recordSecurityEvent(connection, agent, event.type, event.probableCause, event.details, now);
  }
  await connection.execute(
    "UPDATE agents SET last_security_json = ?, last_security_at = ?, security_state_json = ?, updated_at = ? WHERE id = ?",
    [JSON.stringify(report), now, JSON.stringify(evaluation.state), now, agent.agentInternalId]);
  return { challenge: evaluation.challenge, wantLoginHistory: evaluation.wantLoginHistory };
}
