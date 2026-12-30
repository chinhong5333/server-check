import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_SECURITY_CHECKS, isQuietLoginIpStatus, isUnreviewedLoginIp, portProgramLabel, SECURITY_EVENT_CHECK, type IntegrityStatus, type LoginIpStatus,
  type SecurityCheckKey, type SecurityChecks, type SecurityEventType, type SecurityReport
} from "../../shared/security.js";
import { readSecurityChecks } from "./check-configuration.js";
import { sha256 } from "../security/crypto.js";
import { isDeployLogin, type DeployLogin } from "./deploy-login.js";
import { recordAgentCondition, type AgentIdentity, type Condition } from "./incidents.js";

type WatchedFileStat = Omit<SecurityReport["watched_files"]["files"][number], "path">;
/** What happened to one watched file between two reports. */
export type FileChange = "added" | "removed" | "replaced" | "content" | "permissions" | "owner";
export interface WatchedFileChange { path: string; group: WatchedFileStat["group"]; changes: FileChange[] }

/** A problem must show up in this many reports in a row, so a restart, a half-written file or one failed command never alerts. */
export const CONFIRM_REPORTS = 3;
/** The agent lists at most this many system files; at the cap, files drift in and out of the list without being added or removed. */
const SYSTEM_FILE_CAP = 200;

/**
 * Paths that change in normal work and never alert. Agents installed earlier still report some of them.
 * - Deploys rewrite .env and ecosystem files, pm2 save rewrites dump.pm2, npm and docker logins rewrite their configs.
 * - Git's "store" helper rewrites .git-credentials after every HTTPS pull, even when the login is the same.
 * - Every systemctl enable adds a *.wants link, and a crontab edit also touches its folder and a tmp.* file.
 * - Package upgrades and editors leave .dpkg-*, .ucf-*, .rpm*, .swp and ~ copies, which the system does not load.
 */
const RETIRED_WATCH_PATH = new RegExp([
  /\/\.env(?:\.[^/]*)?$/, /\/ecosystem\.config\.[^/]+$/, /\/\.pm2\/dump\.pm2$/, /\/\.npmrc$/, /\/\.docker\/config\.json$/, /\/\.git-credentials$/,
  /^\/etc\/systemd\/system\/[^/]+\.wants\//, /^\/var\/spool\/cron\/crontabs$/, /^\/var\/spool\/cron\/(?:crontabs\/)?tmp\.[^/]*$/,
  /\.(?:dpkg-[a-z]+|ucf-[a-z]+|rpmnew|rpmsave|rpmorig|swp)$/, /~$/
].map((pattern) => pattern.source).join("|"));

/** snapd rewrites its own units on every automatic refresh; only a unit that was never there before alerts. */
const SNAP_UNIT = /^\/etc\/systemd\/system\/snap[.-]/;

/**
 * Files where an edit can keep the exact size and still matter (a changed password hash, uid, key or yes/no option).
 * Anywhere else, a rewrite with the same size is a tool saving the same content again, such as crontab or aws.
 */
const SAME_SIZE_MATTERS = /\/authorized_keys2?$|^\/etc\/(?:passwd|shadow|group|gshadow|sudoers(?:\.d\/.+)?|ssh\/.+|pam\.d\/.+)$/;
/** Secret files the agent finds itself. Any other secret path was added by hand in extra-watch-paths, so every edit of it alerts. */
const FOUND_SECRET = /\/(?:\.my\.cnf|\.pgpass|\.netrc|\.aws\/credentials|\.ssh\/id_[^/]*)$/;

const mode = (value: string): number => Number.parseInt(value, 8);

/**
 * Compares two stat snapshots and lists only changes that mean something:
 * - an edit: the size changed, or the modified time did on a file where a same-size edit matters. A new inode or change
 *   time alone is a package upgrade, a backup restore or a tool saving the same content, so it is ignored.
 * - new permission bits (tightening a file is not a risk) or a new owner.
 * - a system file that was not there before. The hourly search finding or losing a secret file is not an attack.
 * Removed system files are reported here too; the caller confirms them before alerting.
 */
export function compareWatchedFiles(before: Record<string, WatchedFileStat>, after: Record<string, WatchedFileStat>): WatchedFileChange[] {
  const result: WatchedFileChange[] = [];
  for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (RETIRED_WATCH_PATH.test(path)) continue;
    const old = before[path], now = after[path];
    if (!old || !now) {
      const { group } = (now ?? old)!;
      if (group === "system") result.push({ path, group, changes: [now ? "added" : "removed"] });
      continue;
    }
    if (SNAP_UNIT.test(path)) continue;
    const changes: FileChange[] = [];
    const sameSizeMatters = now.group === "system" ? SAME_SIZE_MATTERS.test(path) : !FOUND_SECRET.test(path);
    if (old.size_bytes !== now.size_bytes || (sameSizeMatters && old.modified_at !== now.modified_at)) {
      changes.push(old.inode !== now.inode ? "replaced" : "content");
    }
    if ((mode(now.mode) & ~mode(old.mode)) !== 0) changes.push("permissions");
    if (old.uid !== now.uid || old.gid !== now.gid) changes.push("owner");
    if (changes.length) result.push({ path, group: now.group, changes });
  }
  return result;
}

/** Compares this report's files with the stored ones and updates the state. A missing system file alerts once it stays missing. */
function checkWatchedFiles(state: SecurityState, files: SecurityReport["watched_files"]["files"]): WatchedFileChange[] {
  const after = Object.fromEntries(files.map(({ path, ...stat }) => [path, stat]));
  const systemCount = (list: Record<string, WatchedFileStat>) => Object.values(list).filter((file) => file.group === "system").length;
  // Every server has system files, so a list without any means the agent could not read them this time. Keep the last good
  // list, or keep waiting for the first one; otherwise the next report would make every file look added.
  if (systemCount(after) === 0) return [];
  if (state.watched_files === null) { state.watched_files = after; return []; }
  const capped = Math.max(systemCount(after), systemCount(state.watched_files)) >= SYSTEM_FILE_CAP;
  const before = { ...Object.fromEntries(Object.entries(state.missing_files).map(([path, entry]) => [path, entry.stat])), ...state.watched_files };
  const missing: SecurityState["missing_files"] = {};
  const changes = compareWatchedFiles(before, after).filter(({ path, changes: [kind] }) => {
    if (kind === "added") return !capped;
    if (kind !== "removed") return true;
    if (capped) return false;
    const reports = (state.missing_files[path]?.reports ?? 0) + 1;
    if (reports >= CONFIRM_REPORTS && !SNAP_UNIT.test(path)) return true;
    missing[path] = { stat: before[path]!, reports };
    return false;
  });
  state.missing_files = missing;
  state.watched_files = after;
  return changes;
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
  /** System files missing from the last reports, with their last details, until they come back or are confirmed removed. */
  missing_files: Record<string, { stat: WatchedFileStat; reports: number }>;
  /** Port numbers already seen open to the network. They stay known, so a service that restarts or moves never alerts. Null until first checked. */
  known_ports: number[] | null;
  /** New network ports waiting for confirmation, with how many reports in a row showed them. */
  pending_ports: Record<string, number>;
  /** True when the first list was already full: ports it left out may have been open before monitoring started. Unset until the first list. */
  ports_full_at_start?: boolean;
  /** The one to answer next, then the last one answered, so a lost response or a full disk is not an alarm. */
  challenges: string[];
  /** True once the agent has answered a challenge; an agent that can never save one is not an alarm. */
  challenge_proven: boolean;
  /** Hash of an installed script that is trusted although it differs from the generated copy; see checkIntegrity. */
  accepted_script_sha256: string | null;
  /** Self-check problems in a row. */
  integrity_failures: number;
  /** The problem already alerted on, so an open alert does not send a new message on every report. Null while healthy. */
  integrity_alerted: string | null;
  integrity_status: IntegrityStatus;
}

const EMPTY_STATE: SecurityState = {
  baseline_at: null, pre_monitoring_task_count: 0, cloud_assist_seen: [], cloud_assist_lines: null, last_login_at: null, login_history_at: null,
  listening_ports: null, watched_files: null, missing_files: {}, known_ports: null, pending_ports: {}, challenges: [], challenge_proven: false,
  accepted_script_sha256: null, integrity_failures: 0, integrity_alerted: null, integrity_status: "not_reported"
};

export function readSecurityState(value: unknown): SecurityState {
  const parsed = typeof value === "string" ? safeJson(value) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return structuredClone(EMPTY_STATE);
  return { ...structuredClone(EMPTY_STATE), ...(parsed as Partial<SecurityState>) };
}

/** Checks that have not learned their baseline yet; the page shows Awaiting Data for them instead of an empty result. */
export function awaitingChecks(state: SecurityState): SecurityCheckKey[] {
  const awaiting: SecurityCheckKey[] = [];
  if (state.cloud_assist_lines === null) awaiting.push("cloud_assist");
  if (state.listening_ports === null) awaiting.push("listening_ports");
  if (state.watched_files === null) awaiting.push("watched_files");
  return awaiting;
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

/** Opens a security alert, or adds to the open one of that type; the caller holds the agent lock. */
export async function recordSecurityEvent(connection: PoolConnection, agent: AgentIdentity, type: SecurityEventType,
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
  /** The report to store: the one received, without the data of checks that are off. */
  report: SecurityReport;
  challenge: string;
  events: { type: SecurityEventType; probableCause: string; details: Record<string, unknown> }[];
  loginIpUpdates: LoginIpUpdate[];
  /** True until the agent has sent its existing SSH log history once; never while SSH Logins is off. */
  wantLoginHistory: boolean;
}

/**
 * Empties the sections of checks that are off, so their data is neither analysed nor stored.
 * Agent Self-Check is always kept: it is only a hash, and without it a script changed while the check was off would be trusted.
 */
function dropOffChecks(report: SecurityReport, checks: SecurityChecks): SecurityReport {
  return {
    ...report,
    ...(checks.cloud_assist ? {} : { cloud_assist: { installed: false, task_ids: [], script_line_count: 0 } }),
    ...(checks.ssh_logins ? {} : { logins: [], login_history: null }),
    ...(checks.listening_ports ? {} : { listening_ports: [], port_processes: [] }),
    ...(checks.watched_files ? {} : { watched_files: { scanned_at: null, files: [] } })
  };
}

/**
 * Forgets what checks that are off remembered, so a check turned back on learns a new baseline from its first report instead
 * of alerting on everything that changed in between. For SSH logins only the time moves on: logins made while off stay unread.
 */
function forgetOffChecks(state: SecurityState, checks: SecurityChecks, now: number): void {
  if (!checks.cloud_assist) {
    state.pre_monitoring_task_count = 0; state.cloud_assist_seen = []; state.cloud_assist_lines = null;
  }
  if (!checks.ssh_logins) state.last_login_at = Math.max(state.last_login_at ?? 0, now);
  if (!checks.listening_ports) {
    state.listening_ports = null; state.known_ports = null; state.pending_ports = {}; state.ports_full_at_start = undefined;
  }
  if (!checks.watched_files) {
    state.watched_files = null; state.missing_files = {};
  }
}

/**
 * Agent self-check. The question is "did the script change after it was set up?", not "is it byte-for-byte the generated
 * copy": an editor or a paste can add a blank line or change a character before the first run. So the first version seen
 * is trusted, and so is a version an admin acknowledged; any later change alerts once it is confirmed, and only once.
 * @returns A newly confirmed problem, or null.
 */
function checkIntegrity(state: SecurityState, integrity: SecurityReport["integrity"], scriptBody: string | null, newChallenge: string): string | null {
  if (scriptBody === null) { state.integrity_status = "not_tracked"; return null; }
  const firstSeen = state.integrity_status === "not_reported" || state.integrity_status === "not_tracked";
  let problem: string | null = null;
  let healthy: IntegrityStatus = "verified";
  if (integrity === null) {
    // Piped into sh, or no sha256sum: this server never could check itself, so there is nothing to alert about.
    if (firstSeen) { state.integrity_status = "not_reported"; return null; }
    problem = "The agent can no longer read its own script file.";
  } else if (integrity.script_sha256 === sha256(scriptBody)) {
    state.accepted_script_sha256 = null;
    const answered = state.challenges.find((challenge) => sha256(challenge + scriptBody) === integrity.challenge_response);
    if (answered) { state.challenges = [newChallenge, answered]; state.challenge_proven = true; }
    else if (state.challenges.length === 0) state.challenges = [newChallenge];
    else if (state.challenge_proven) problem = "The script did not answer the integrity challenge.";
  } else if (firstSeen || integrity.script_sha256 === state.accepted_script_sha256) {
    state.accepted_script_sha256 = integrity.script_sha256;
    healthy = "accepted";
  } else problem = "The script on the server changed after it was set up.";

  if (problem === null) { state.integrity_failures = 0; state.integrity_alerted = null; state.integrity_status = healthy; return null; }
  state.integrity_failures += 1;
  if (state.integrity_failures < CONFIRM_REPORTS) return null;
  state.integrity_status = "modified";
  const current = `${problem} ${integrity?.script_sha256 ?? ""}`;
  if (state.integrity_alerted === current) return null;
  state.integrity_alerted = current;
  return problem;
}

/** Acknowledging an Agent Script Modified alert trusts the script as last reported, so only a further change alerts again. */
export function acceptCurrentScript(state: SecurityState, integrity: SecurityReport["integrity"], scriptBody: string | null): SecurityState {
  const matches = integrity !== null && scriptBody !== null && integrity.script_sha256 === sha256(scriptBody);
  return {
    ...state, integrity_failures: 0, integrity_alerted: null, challenges: [], challenge_proven: false,
    accepted_script_sha256: integrity === null || matches ? null : integrity.script_sha256,
    integrity_status: integrity === null ? "not_reported" : matches ? "verified" : "accepted"
  };
}

/** The agent sends at most this many listening addresses and Cloud Assistant task IDs. */
const PORT_CAP = 64, TASK_ID_CAP = 50;
/** Linux gives out these port numbers at random to services that do not ask for a fixed one (NFS helpers, Java RMI). */
const isRandomPort = (port: number): boolean => port >= 32_768 && port <= 60_999;

/** Ports other machines can reach, by number, with the first address seen. Loopback addresses are left out. */
function networkPorts(addresses: readonly string[]): Map<number, string> {
  const result = new Map<number, string>();
  for (const address of addresses) {
    const match = /^(.*):(\d+)$/.exec(address);
    if (!match) continue;
    const host = match[1]!.replace(/[[\]]/g, "").replace(/%.*$/, "").toLowerCase();
    if (host === "::1" || /^(?:::ffff:)?127\./.test(host)) continue;
    if (!result.has(Number(match[2]))) result.set(Number(match[2]), address);
  }
  return result;
}

/**
 * Open ports: alerts on a port number that was never open to the network before and stays open. Closed ports, restarts,
 * loopback-only ports (editor and SSH helpers open random ones) and short-lived ports such as FTP transfers do not alert.
 * A new random port that takes the place of a closed one is the same service after a restart; each closed port covers one move.
 * @returns Addresses of the confirmed new ports.
 */
function checkPorts(state: SecurityState, addresses: string[]): string[] {
  // A running server always listens somewhere, so an empty list means the agent could not read it this time.
  if (addresses.length === 0) return [];
  const current = networkPorts(addresses);
  const last = state.listening_ports ?? addresses, full = last.length >= PORT_CAP;
  state.ports_full_at_start ??= full;
  // On a server with more ports than fit in the list, one can appear only because another left. A list that fills up later is
  // full of new ports, so those do alert: otherwise 60 open ports at once would hide a backdoor among them.
  const learn = state.known_ports === null ? last : state.ports_full_at_start && full ? addresses : [];
  const known = new Set([...(state.known_ports ?? []), ...networkPorts(learn).keys()]);
  const pending: Record<string, number> = {};
  const opened: string[] = [];
  for (const [port, address] of current) {
    if (known.has(port)) continue;
    const reports = (state.pending_ports[port] ?? 0) + 1;
    if (reports < CONFIRM_REPORTS) { pending[port] = reports; continue; }
    const moved = isRandomPort(port) ? [...known].find((old) => isRandomPort(old) && !current.has(old)) : undefined;
    known.add(port);
    if (moved === undefined) opened.push(address); else known.delete(moved);
  }
  state.known_ports = [...known].sort((left, right) => left - right);
  state.pending_ports = pending;
  state.listening_ports = addresses;
  return opened;
}

/**
 * Pure rules: compares one report with the stored state and lists the events to raise.
 * The first report only records a baseline, so activity from before monitoring started never raises an alert.
 * @param loginIps This server's known login IPs (normalized) and their status.
 * @param alertedIps Undecided IPs the open login alert already told the team about; more logins from them stay quiet.
 * @param deployLogins This application's own recent deploys; the one login that started each is neither listed nor alerted.
 * @param checks The agent's switches; a check that is off raises nothing and none of its data is kept.
 */
export function evaluateSecurityReport(previous: SecurityState, received: SecurityReport, scriptBody: string | null,
  loginIps: ReadonlyMap<string, LoginIpStatus>, now: number, newChallenge = randomBytes(32).toString("hex"),
  alertedIps: ReadonlySet<string> = new Set(), deployLogins: readonly DeployLogin[] = [],
  checks: SecurityChecks = DEFAULT_SECURITY_CHECKS): SecurityEvaluation {
  const report = dropOffChecks(received, checks);
  const state: SecurityState = structuredClone(previous);
  const events: SecurityEvaluation["events"] = [];
  const firstReport = state.baseline_at === null;
  if (firstReport) state.baseline_at = now;

  // 6. Agent self-check.
  const integrityProblem = checkIntegrity(state, report.integrity, scriptBody, newChallenge);
  if (integrityProblem) events.push({ type: "agent_script_modified", probableCause: integrityProblem, details: { problems: [integrityProblem] } });

  // 1. Cloud Assistant tasks.
  const seen = new Set(state.cloud_assist_seen);
  const newTaskIds = report.cloud_assist.task_ids.filter((id) => !seen.has(id));
  const lineGrowth = state.cloud_assist_lines !== null && report.cloud_assist.script_line_count > state.cloud_assist_lines
    ? report.cloud_assist.script_line_count - state.cloud_assist_lines : 0;
  // Task IDs decide. The line count only helps when the log has no IDs or the ID list is full; on its own it also grows
  // when a scheduled command the team already knows runs again. With a full list, an ID without a new line is an old
  // one that a log rotation moved into view.
  const taskIds = report.cloud_assist.task_ids.length, idsFull = taskIds >= TASK_ID_CAP;
  const newCommand = newTaskIds.length > 0 ? !idsFull || lineGrowth > 0 : lineGrowth > 0 && (taskIds === 0 || idsFull);
  // No stored line count: the first report, or the first one after the check was turned back on.
  if (state.cloud_assist_lines === null) {
    state.pre_monitoring_task_count = Math.max(taskIds, report.cloud_assist.script_line_count);
  } else if (newCommand) {
    events.push({ type: "cloud_assist_task", probableCause: "A Cloud Assistant command ran on this server as root",
      details: { task_ids: newTaskIds.slice(-20), task_count: Math.max(newTaskIds.length, lineGrowth) } });
  }
  state.cloud_assist_seen = [...state.cloud_assist_seen, ...newTaskIds].slice(-200);
  state.cloud_assist_lines = report.cloud_assist.script_line_count;

  // 2. SSH logins. Every IP starts unsafe: IPs already in the server's logs are saved as unsafe without an alert (the server
  // may have been attacked before monitoring), and any later login from an unsafe or unknown IP alerts. An IP nobody has decided on
  // alerts once while its alert is open; one an admin marked unsafe alerts on every login.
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
  // A login from before monitoring started can turn up late, when log rotation or the journal fallback moves it into view.
  const loginsAfter = Math.max(state.last_login_at ?? 0, previous.baseline_at ?? 0);
  const unseenLogins = report.logins.filter((login) => login.at > loginsAfter && login.at <= now + 60_000 && isIP(login.ip))
    .map((login) => ({ ...login, ip: normalizeIp(login.ip) }));
  for (const login of unseenLogins) state.last_login_at = Math.max(state.last_login_at ?? 0, login.at);
  const freshLogins = unseenLogins.filter((login) => !isDeployLogin(login, deployLogins));
  const alerting = new Map<string, LoginIpStatus>();
  for (const login of freshLogins) {
    loginIpUpdates.push({ ip: login.ip, status: firstReport ? "unsafe" : "new", source: firstReport ? "history" : "login",
      user: login.user, count: 1, first_at: login.at, last_at: login.at });
    if (firstReport) { if (!known.has(login.ip)) known.set(login.ip, "unsafe"); continue; }
    if (historyIps.has(login.ip) || alertedIps.has(login.ip)) continue;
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

  // 3. Open ports.
  const opened = checkPorts(state, report.listening_ports);
  if (opened.length) {
    // Program names (agent 1.7.0+) are a hint only: they never decide whether a port alerts.
    const programs: Record<string, string> = {};
    for (const entry of report.port_processes ?? []) if (opened.includes(entry.listener)) programs[entry.listener] = portProgramLabel(entry);
    const named = opened.map((address) => programs[address] ? `${address} (${programs[address]})` : address);
    events.push({ type: "listening_ports_changed", probableCause: `New port open to the network: ${named.join(", ")}`,
      details: { ports_added: opened, ...(Object.keys(programs).length ? { port_programs: programs } : {}) } });
  }

  // 5. Watched files.
  const changes = checkWatchedFiles(state, report.watched_files.files);
  if (changes.length) {
    const first = changes[0]!;
    events.push({ type: "file_changed",
      probableCause: changes.length === 1 ? `File changed: ${first.path} (${first.changes.join(", ")})`
        : `${changes.length} watched files changed, including ${first.path}`,
      details: { changes: changes.slice(0, 20), change_count: changes.length } });
  }

  forgetOffChecks(state, checks, now);
  return {
    state, report, challenge: state.challenges[0] ?? newChallenge, events: events.filter((event) => checks[SECURITY_EVENT_CHECK[event.type]]),
    loginIpUpdates, wantLoginHistory: checks.ssh_logins && state.login_history_at === null
  };
}

/**
 * Adds or refreshes one login IP. A forgotten (soft-deleted) IP comes back with the new status; any other existing
 * row keeps its status, label and review. History counts replace the stored count; live logins add to it.
 */
async function upsertLoginIp(connection: PoolConnection, agent: AgentIdentity, update: LoginIpUpdate, now: number): Promise<void> {
  await connection.execute(
    `INSERT INTO agent_login_ips (public_id, agent_id, ip_address, status, source, label, login_count, last_user,
       first_seen_at, last_seen_at, created_by, created_at, updated_at, is_delete)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, NULL, ?, ?, 0)
     ON DUPLICATE KEY UPDATE
       status = IF(is_delete = 1, VALUES(status), status),
       source = IF(is_delete = 1, VALUES(source), source),
       label = IF(is_delete = 1, '', label),
       reviewed_by = IF(is_delete = 1, NULL, reviewed_by),
       reviewed_at = IF(is_delete = 1, NULL, reviewed_at),
       login_count = IF(is_delete = 1, VALUES(login_count),
         IF(VALUES(source) = 'history', GREATEST(login_count, VALUES(login_count)), login_count + VALUES(login_count))),
       last_user = IF(is_delete = 1 OR VALUES(last_seen_at) >= COALESCE(last_seen_at, 0), VALUES(last_user), last_user),
       first_seen_at = IF(is_delete = 1 OR first_seen_at IS NULL, VALUES(first_seen_at), LEAST(first_seen_at, VALUES(first_seen_at))),
       last_seen_at = IF(is_delete = 1, VALUES(last_seen_at), GREATEST(COALESCE(last_seen_at, 0), VALUES(last_seen_at))),
       updated_at = VALUES(updated_at),
       is_delete = 0`,
    [randomUUID(), agent.agentInternalId, update.ip, update.status, update.source, update.count, update.user,
      update.first_at, update.last_at, now, now]);
}

/**
 * IPs named in a message that was sent, or is waiting to be sent, for the agent's open login alert. A message cancelled
 * by maintenance or given up on does not count, so the team always hears about an IP at least once.
 */
async function listAlertedLoginIps(connection: PoolConnection, agentInternalId: string): Promise<string[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT o.payload_json FROM notification_outbox o INNER JOIN incidents i ON i.id = o.incident_id
     WHERE i.agent_id = ? AND i.incident_type = 'unknown_login' AND i.status = 'open' AND i.is_delete = 0
       AND o.channel = 'telegram' AND o.event_type = 'opened' AND o.status IN ('pending', 'sent') AND o.is_delete = 0`, [agentInternalId]);
  return rows.flatMap((row) => {
    const payload = (typeof row.payload_json === "string" ? safeJson(row.payload_json) : row.payload_json) as { details?: { ips?: unknown } } | null;
    const ips = payload?.details?.ips;
    return Array.isArray(ips) ? ips.filter((ip): ip is string => typeof ip === "string").map(normalizeIp) : [];
  });
}

/** More login IPs than a server really has. Every report reads the whole list, so without a limit made-up logins would slow it down. */
const LOGIN_IP_CAP = 1000;

/** Deploys of the last day. Each login is judged once, in the first report that carries it, so older ones are no longer needed. */
async function listDeployLogins(connection: PoolConnection, now: number): Promise<DeployLogin[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    "SELECT ip_address, deployed_at FROM deploy_logins WHERE is_delete = 0 AND deployed_at > ?", [now - 86_400_000]);
  return rows.map((row) => ({ ip: normalizeIp(String(row.ip_address)), deployed_at: Number(row.deployed_at) }));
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
    "SELECT ip_address, status, reviewed_at FROM agent_login_ips WHERE agent_id = ? AND is_delete = 0", [agent.agentInternalId]);
  const loginIps = new Map(ipRows.map((row) => [normalizeIp(String(row.ip_address)), row.status as LoginIpStatus]));
  const decidedIps = new Set(ipRows.filter((row) => !isUnreviewedLoginIp({ status: row.status as LoginIpStatus, reviewed_at: row.reviewed_at as number | null }))
    .map((row) => normalizeIp(String(row.ip_address))));
  const alertedIps = new Set(report.logins.length ? (await listAlertedLoginIps(connection, agent.agentInternalId)).filter((ip) => !decidedIps.has(ip)) : []);
  // An IP an admin decided on keeps that decision: one marked unsafe alerts even if a deploy came from it.
  const deployLogins = report.logins.length ? (await listDeployLogins(connection, now)).filter((deploy) => !decidedIps.has(deploy.ip)) : [];
  const evaluation = evaluateSecurityReport(readSecurityState(stateValue), report, scriptBody, loginIps, now, undefined, alertedIps, deployLogins,
    readSecurityChecks(agentRows[0]?.security_checks_json ?? null));
  for (const update of evaluation.loginIpUpdates) await upsertLoginIp(connection, agent, update, now);
  const excessIps = new Set([...loginIps.keys(), ...evaluation.loginIpUpdates.map((update) => update.ip)]).size - LOGIN_IP_CAP;
  // The IPs seen longest ago make room. One that a person decided on always stays.
  if (excessIps > 0) await connection.execute(
    `DELETE FROM agent_login_ips WHERE agent_id = ? AND is_delete = 0 AND status <> 'safe' AND reviewed_at IS NULL
     ORDER BY last_seen_at, id LIMIT ${excessIps}`, [agent.agentInternalId]);
  for (const event of evaluation.events) {
    await recordSecurityEvent(connection, agent, event.type, event.probableCause, event.details, now);
  }
  await connection.execute(
    "UPDATE agents SET last_security_json = ?, last_security_at = ?, security_state_json = ?, updated_at = ? WHERE id = ?",
    [JSON.stringify(evaluation.report), now, JSON.stringify(evaluation.state), now, agent.agentInternalId]);
  return { challenge: evaluation.challenge, wantLoginHistory: evaluation.wantLoginHistory };
}
