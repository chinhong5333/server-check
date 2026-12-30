import { STATUS_CODES } from "node:http";
import { formatServerUptime, SERVER_RESTART_INCIDENT_TYPE } from "../../shared/uptime.js";
import { shorten } from "./shorten.js";

/** Values looked up at send time; every field is optional so a missing row only drops its line. */
export interface TelegramSendContext {
  opened_at?: number | null;
  resolved_at?: number | null;
  incident_details?: Record<string, unknown> | null;
  agent_created_at?: number | null;
  health_api_url?: string | null;
  health_request_timeout_seconds?: number | null;
  ram_available_threshold_percent?: number | null;
  disk_available_threshold_percent?: number | null;
  load_5_per_core_threshold?: number | null;
  last_ram_available_percent?: number | null;
  last_disk_available_percent?: number | null;
  last_load_5_per_core?: number | null;
  last_health_http_status_code?: number | null;
  last_health_latency_ms?: number | null;
  service_checks?: Record<string, { service_name?: string; status?: string } | undefined> | null;
  open_issues?: { incident_type: string; severity: string }[];
}

const ALERT_TITLES: Record<string, string> = {
  ram_low: "RAM Usage High", disk_low: "Storage Almost Full", load_high: "CPU Load High",
  health_api_unhealthy: "Middleware API Unhealthy", database_not_alive: "Database Not Alive",
  apache_inactive: "Apache Is Down", nginx_inactive: "Nginx Is Down",
  apache_unknown: "Apache Status Unknown", nginx_unknown: "Nginx Status Unknown",
  apache_not_installed: "Apache Not Installed", nginx_not_installed: "Nginx Not Installed",
  heartbeat_missed: "Server Not Reporting", awaiting_first_heartbeat: "Waiting For First Report",
  telemetry_missing: "Metrics Missing", telemetry_invalid: "Invalid Metrics Report",
  [SERVER_RESTART_INCIDENT_TYPE]: "Possible Server Restart",
  cloud_assist_task: "Cloud Assistant Command Ran",
  unknown_login: "Login From New IP", file_changed: "Watched File Changed",
  listening_ports_changed: "Listening Ports Changed", agent_script_modified: "Agent Script Modified",
  report_flood: "Too Many Reports", ftp_open: "FTP Port Open"
};

const RECOVERY_TITLES: Record<string, string> = {
  ram_low: "RAM Usage Back To Normal", disk_low: "Storage Back To Normal", load_high: "CPU Load Back To Normal",
  health_api_unhealthy: "Middleware API Healthy Again", database_not_alive: "Database Alive Again",
  apache_inactive: "Apache Is Running Again", nginx_inactive: "Nginx Is Running Again",
  apache_unknown: "Apache Status Readable Again", nginx_unknown: "Nginx Status Readable Again",
  apache_not_installed: "Apache Now Detected", nginx_not_installed: "Nginx Now Detected",
  heartbeat_missed: "Server Reporting Again", awaiting_first_heartbeat: "First Report Received",
  telemetry_missing: "Metrics Valid Again", telemetry_invalid: "Metrics Valid Again",
  ftp_open: "FTP Port Closed"
};

const ERROR_CODE_TEXT: Record<string, string> = {
  dns_error: "Host name could not be resolved", connection_error: "Connection failed",
  tls_error: "TLS handshake failed", http_status_error: "Unexpected HTTP status",
  invalid_response: "Invalid response", unknown_error: "Unknown error"
};

/** Telegram HTML parse mode only needs these three characters escaped in text. */
export function escapeHtml(value: unknown): string {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const num = (value: unknown): number | null => {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const percent = (value: number) => `${Number(value.toFixed(1))}%`;
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

function timeParts(ms: number) {
  const parts = new Intl.DateTimeFormat("en-US", { day: "2-digit", month: "short", year: "numeric", hour: "numeric",
    minute: "2-digit", hour12: true, timeZoneName: "short" }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? "";
  return { date: `${get("day")} ${get("month")} ${get("year")}`, time: `${get("hour")}:${get("minute")} ${get("dayPeriod")}`, zone: get("timeZoneName") };
}

/** Full time in the server's own time zone, e.g. "01 Dec 2026, 9:32 AM (GMT+8)". */
export function formatTelegramTime(ms: number): string {
  const { date, time, zone } = timeParts(ms);
  return `${date}, ${time} (${zone})`;
}

/** Clock time alone when `ms` falls on the same day as `reference`, otherwise the full time. */
function clock(ms: number, reference: number): string {
  const a = timeParts(ms), b = timeParts(reference);
  return a.date === b.date ? a.time : formatTelegramTime(ms);
}

function duration(ms: number): string {
  const minutes = Math.round(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (hours < 24) return rest ? `${hours} h ${rest} min` : `${hours} h`;
  const days = Math.floor(hours / 24), restHours = hours % 24;
  return restHours ? `${days} d ${restHours} h` : `${days} d`;
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const kv = (label: string, value: string, note = "") => `${label}: <b>${escapeHtml(value)}</b>${note ? ` ${escapeHtml(note)}` : ""}`;
/**
 * Like kv, for text the monitored server sent. Telegram never makes a link of text inside <code>, so a hacked server cannot post one.
 * Line breaks and invisible characters become spaces, so the text cannot pass for other lines of the message.
 */
const reported = (label: string, value: string, note = "") =>
  `${label}: <code>${escapeHtml(shorten(value.replace(/[\s\p{C}]+/gu, " ").trim(), 600))}</code>${note ? ` ${escapeHtml(note)}` : ""}`;

/** Converts stored validation diagnostics into clear Telegram copy without changing the stored error. */
export function telemetryDetails(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "The report contains missing or invalid monitoring values.";
  return value.split("; ").map(error => {
    const memory = /^top_processes\.(\d+)\.memory_percent:\s*(.+)$/.exec(error);
    if (!memory) return `The report contains invalid monitoring values. Technical detail: ${error}`;
    const process = Number(memory[1]) + 1;
    if (memory[2].startsWith("Too big:")) return `Process ${process} reported RAM usage above 100%.`;
    if (memory[2].startsWith("Too small:")) return `Process ${process} reported RAM usage below 0%.`;
    return `Process ${process} did not report a valid RAM usage percentage. The allowed range is 0% to 100%.`;
  }).join(" ");
}

/** Host and path only: the query string of a health URL may carry a token. */
function endpoint(url: string | null | undefined): string | null {
  if (!url) return null;
  try { const parsed = new URL(url); return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`; } catch { return null; }
}

function marker(severity: string): string {
  return severity === "critical" ? "🔴 CRITICAL" : "🟠 WARNING";
}

function serviceName(type: string): "apache" | "nginx" | null {
  return type.startsWith("apache_") ? "apache" : type.startsWith("nginx_") ? "nginx" : null;
}

function alertLines(type: string, details: Record<string, unknown>, context: TelegramSendContext, observedAt: number | null, now: number): string[] {
  const lines: string[] = [];
  const observed = () => { if (observedAt !== null) lines.push(kv("Observed", formatTelegramTime(observedAt))); };
  const available = num(details.available_percent), threshold = num(details.threshold_percent);
  switch (type) {
    case "ram_low":
      if (available !== null) lines.push(kv("RAM Used", percent(100 - available), threshold === null ? "" : `(alert at ${percent(100 - threshold)})`));
      observed(); break;
    case "disk_low": {
      const total = num(details.total_bytes), free = num(details.available_bytes);
      const mount = typeof details.mount_point === "string" ? `on ${details.mount_point} ` : "";
      if (available !== null) lines.push(kv("Storage Used", percent(100 - available), `${mount}${threshold === null ? "" : `(alert at ${percent(100 - threshold)})`}`.trim()));
      if (total !== null && free !== null) lines.push(kv("Free Space", gib(free), `of ${gib(total)}`));
      observed(); break;
    }
    case "load_high": {
      const perCore = num(details.load_5_per_core), limit = num(details.threshold), load = num(details.load_5), cores = num(details.cpu_count);
      if (perCore !== null) lines.push(kv("Load Per Core", perCore.toFixed(2), limit === null ? "" : `(alert at ${limit.toFixed(2)})`));
      if (load !== null && cores !== null) lines.push(kv("5-Min Load", load.toFixed(2), `on ${cores} CPU ${cores === 1 ? "core" : "cores"}`));
      observed(); break;
    }
    case "health_api_unhealthy": {
      const status = num(details.http_status_code), code = typeof details.error_code === "string" ? details.error_code : null;
      const timeout = num(context.health_request_timeout_seconds);
      if (code === "timeout") lines.push(kv("Response", timeout === null ? "No reply before the timeout" : `No reply within ${timeout} s`));
      else if (status !== null) lines.push(kv("Response", `HTTP ${status}${STATUS_CODES[status] ? ` ${STATUS_CODES[status]}` : ""}`));
      else if (code) lines.push(kv("Response", ERROR_CODE_TEXT[code] ?? code));
      const failures = num(details.consecutive_failures), needed = num(details.failure_threshold);
      if (failures !== null) lines.push(kv("Failed Checks", `${failures} in a row`, needed === null ? "" : `(alert after ${needed})`));
      const latency = num(details.latency_ms);
      if (code !== "timeout" && latency !== null) lines.push(kv("Latency", `${Math.round(latency)} ms`));
      const url = endpoint(context.health_api_url);
      if (url) lines.push(kv("Endpoint", url));
      observed(); break;
    }
    case "database_not_alive": {
      if (details.database_status != null) lines.push(reported("Reported Status", String(details.database_status)));
      if (typeof details.database_message === "string" && details.database_message.trim()) lines.push(reported("Message", details.database_message));
      const used = num(details.connection_count), max = num(details.connection_max);
      if (used !== null && max !== null) lines.push(kv("Connections", String(used), `of ${max}`));
      observed(); break;
    }
    case "heartbeat_missed": {
      const last = num(details.last_heartbeat_at);
      lines.push(last === null ? kv("Last Heartbeat", "None yet") : kv("Last Heartbeat", clock(last, now), `(${duration(now - last)} ago)`));
      lines.push("The server, the agent’s cron job, or its network may be down.");
      break;
    }
    case "awaiting_first_heartbeat": {
      const created = num(context.agent_created_at);
      if (created !== null) lines.push(kv("Registered", formatTelegramTime(created)));
      lines.push("No report has arrived yet. Check that the agent script is installed and its cron job is running.");
      break;
    }
    case "telemetry_missing":
      lines.push("The agent is online, but its last report had no metrics, so RAM, Storage and Load checks are paused.");
      observed(); break;
    case "telemetry_invalid":
      lines.push(reported("Problem", telemetryDetails(details.validation_error)));
      lines.push("The agent is online. This report’s metrics were rejected, so resource checks are paused until a valid report arrives.");
      observed(); break;
    case SERVER_RESTART_INCIDENT_TYPE: {
      const before = num(details.previous_uptime_seconds), current = num(details.current_uptime_seconds);
      lines.push(kv("Uptime Before", formatServerUptime(before)), kv("Uptime Now", formatServerUptime(current)));
      if (observedAt !== null) lines.push(kv("Detected", formatTelegramTime(observedAt)));
      lines.push("Uptime went down, so the server likely restarted. The cause isn’t known.");
      break;
    }
    case "cloud_assist_task": {
      const count = num(details.task_count), ids = strings(details.task_ids).slice(-5);
      if (count !== null) lines.push(kv("Commands", String(count)));
      if (ids.length) lines.push(reported("Task IDs", ids.join(", ")));
      lines.push("Someone ran a command as root through Alibaba Cloud Assistant. If it wasn’t your team, disable the AccessKey now.");
      observed(); break;
    }
    case "unknown_login": {
      const ips = strings(details.ips).slice(0, 5);
      if (ips.length) lines.push(reported("IP", ips.join(", ")));
      const unsafe = strings(details.unsafe_ips).slice(0, 5);
      if (unsafe.length) lines.push(reported("Marked Unsafe", unsafe.join(", ")));
      lines.push("An SSH login came from an IP this project hasn’t seen before, or one marked unsafe. Open the agent page to acknowledge the IP or mark it unsafe; if you don’t recognise it, block it and rotate keys.");
      observed(); break;
    }
    case "listening_ports_changed": {
      const added = strings(details.ports_added), removed = strings(details.ports_removed);
      const programs = details.port_programs && typeof details.port_programs === "object" ? details.port_programs as Record<string, unknown> : {};
      const named = added.map((address) => typeof programs[address] === "string" ? `${address} · ${programs[address] as string}` : address);
      if (added.length) lines.push(reported("New Ports", named.slice(0, 10).join(", "), added.length > 10 ? `and ${added.length - 10} more` : ""));
      if (removed.length) lines.push(reported("Closed Ports", removed.join(", ")));
      lines.push("A port that was never open before can now be reached from the network. If nobody on your team opened it, it can be a backdoor.");
      observed(); break;
    }
    case "file_changed": {
      const changes = Array.isArray(details.changes) ? details.changes as { path?: unknown; changes?: unknown }[] : [];
      for (const change of changes.slice(0, 3)) {
        if (typeof change.path === "string") lines.push(reported("File", change.path, `· ${strings(change.changes).join(", ")}`));
      }
      const count = num(details.change_count);
      if (count !== null && count > 3) lines.push(kv("More Files", String(count - 3)));
      lines.push("A login key, user, sudo rule, cron job, service, preload library or secret file (SSH key, saved login) was edited, replaced, added or removed. Confirm the change was yours; if not, remove it and rotate the secrets involved.");
      observed(); break;
    }
    case "agent_script_modified": {
      const problems = strings(details.problems);
      if (problems.length) lines.push(kv("Problem", problems[0]!));
      lines.push("The Server Check agent may have been tampered with. If your team edited it, acknowledge the alert to trust it as it is now. If not, reinstall it from the portal and check who has root access.");
      observed(); break;
    }
    case "report_flood": {
      const ips = strings(details.source_ips).slice(-5);
      if (ips.length) lines.push(reported("Sent From", ips.join(", ")));
      lines.push("This server’s secret sends more reports than its agent ever does, so the extra ones are refused. The server may be hacked, or someone else has the secret. Check the server, then rotate its secret.");
      observed(); break;
    }
    case "ftp_open":
      lines.push("Port 21 is listening. FTP sends passwords in plain text; close it unless you really need it.");
      observed(); break;
    default: {
      const service = serviceName(type);
      const name = typeof details.service_name === "string" ? details.service_name : null;
      const label = service === "apache" ? "Apache" : "Nginx";
      if (service && type.endsWith("_inactive")) {
        if (name) lines.push(reported("Service", name, "· inactive"));
        lines.push("The web server is installed but not running.");
      } else if (service && type.endsWith("_unknown")) {
        if (name) lines.push(reported("Service", name, "· status unreadable"));
        lines.push(`The agent couldn’t read this service’s status, so ${label} may still be running.`);
      } else if (service && type.endsWith("_not_installed")) {
        lines.push(`The ${label} check is on for this server, but ${label} isn’t installed. Install it, or turn the ${label} check off for this agent.`);
        break;
      }
      observed();
    }
  }
  return lines;
}

function recoveryLines(type: string, context: TelegramSendContext, remaining: number, now: number): string[] {
  const lines: string[] = [];
  const opened = num(context.opened_at), resolved = num(context.resolved_at) ?? now;
  const range = (from: number) => `· ${clock(from, resolved)} → ${clock(resolved, resolved)}`;
  if (type === "heartbeat_missed") {
    const last = num(context.incident_details?.last_heartbeat_at) ?? opened;
    if (last !== null) lines.push(kv("Silent For", duration(resolved - last), range(last)));
  } else if (opened !== null) lines.push(kv("Lasted", duration(resolved - opened), range(opened)));

  const ramLimit = num(context.ram_available_threshold_percent), diskLimit = num(context.disk_available_threshold_percent);
  const loadLimit = num(context.load_5_per_core_threshold);
  const ram = num(context.last_ram_available_percent), disk = num(context.last_disk_available_percent), load = num(context.last_load_5_per_core);
  const service = serviceName(type);
  if (type === "ram_low" && ram !== null) lines.push(kv("RAM Used Now", percent(100 - ram), ramLimit === null ? "" : `(alert at ${percent(100 - ramLimit)})`));
  else if (type === "disk_low" && disk !== null) lines.push(kv("Storage Used Now", percent(100 - disk), diskLimit === null ? "" : `(alert at ${percent(100 - diskLimit)})`));
  else if (type === "load_high" && load !== null) lines.push(kv("Load Per Core Now", load.toFixed(2), loadLimit === null ? "" : `(alert at ${loadLimit.toFixed(2)})`));
  else if (type === "health_api_unhealthy") {
    const status = num(context.last_health_http_status_code), latency = num(context.last_health_latency_ms);
    if (status !== null) lines.push(kv("Response Now", `HTTP ${status}`, latency === null ? "" : `· ${Math.round(latency)} ms`));
  } else if (type === "telemetry_missing" || type === "telemetry_invalid") {
    lines.push("Valid metrics are arriving again, and resource checks have resumed.");
  } else if (service) {
    const check = context.service_checks?.[service];
    if (check?.service_name && check.status) lines.push(reported("Service", check.service_name, `· ${check.status}`));
  }

  if (remaining > 0) {
    const names = (context.open_issues ?? []).map(issue => `${issue.severity === "critical" ? "🔴" : "🟠"} ${ALERT_TITLES[issue.incident_type] ?? issue.incident_type.replaceAll("_", " ")}`);
    lines.push(kv("Still Open", `${remaining} ${remaining === 1 ? "issue" : "issues"}`, names.length ? `· ${names.join(", ")}` : ""));
  } else lines.push("All checks on this server are healthy.");
  return lines;
}

/**
 * Renders a Telegram HTML message for one alert or recovery. Every value is escaped; a line is left out when its value is unknown.
 * @param {Record<string, unknown>} payload Stored outbox payload, plus optional remaining_open_incidents and a send-time `context`.
 * @param {number} now Send time, Unix milliseconds; used for "ago" and same-day clock times.
 * @returns {string} Telegram message, at most 4096 characters; the stored payload is not changed.
 */
export function telegramText(payload: Record<string, unknown>, now = Date.now()): string {
  const type = String(payload.incident_type ?? "");
  const serverName = String(payload.server_name ?? "Unknown server");
  const projectName = String(payload.project_name ?? "Unknown project");
  const details = (payload.details ?? {}) as Record<string, unknown>;
  const context = (payload.context ?? {}) as TelegramSendContext;
  const recovery = String(payload.severity ?? "recovery") === "recovery";
  const severity = String(payload.severity ?? "warning");
  const fallback = String(payload.probable_cause ?? "Monitoring state changed");
  const title = recovery ? (RECOVERY_TITLES[type] ?? `${type.replaceAll("_", " ") || "Check"} Recovered`)
    : type === "health_api_unhealthy" && details.error_code === "timeout" ? "Middleware API Not Responding"
    : (ALERT_TITLES[type] ?? fallback);
  const header = `<b>${recovery ? "🟢 RECOVERED" : marker(severity)} · ${escapeHtml(title)}</b>`;
  const body = recovery ? recoveryLines(type, context, Number(payload.remaining_open_incidents ?? 0), now)
    : alertLines(type, details, context, num(payload.observed_at), now);
  // Adds whole lines only: Telegram refuses a message that is cut inside a tag, and then the alert would never arrive.
  return [header, escapeHtml(`${serverName} · Project ${projectName}`), "", ...withDescriptionLast(body)]
    .reduce((text, line) => text.length + line.length < 4096 ? `${text}\n${line}` : text);
}

/** Value lines first, then a blank line, then the plain-sentence description, so the description never sits tight under the values. */
function withDescriptionLast(body: string[]): string[] {
  const isValue = (line: string) => /: <(?:b|code)>/.test(line);
  const values = body.filter(isValue), description = body.filter(line => !isValue(line));
  return values.length && description.length ? [...values, "", ...description] : [...values, ...description];
}

/** The Settings test message, sent with the same HTML formatting as alerts. */
export function telegramTestText(now = Date.now()): string {
  return ["<b>✅ TEST · Telegram Connected</b>", "Server Monitor", "",
    ...withDescriptionLast([kv("Sent", formatTelegramTime(now)), "Alerts and recoveries for every project will arrive in this chat."])].join("\n");
}

/** The alert for an account locked by failed sign-ins. A wrong two-factor code means the password was right, so that one is critical. */
export function accountLockedText({ email, ipAddress, cause, lockedUntil }: {
  email: string; ipAddress: string | null; cause: "wrong_password" | "wrong_two_factor_code"; lockedUntil: number;
}): string {
  const passwordKnown = cause === "wrong_two_factor_code";
  return [`<b>${marker(passwordKnown ? "critical" : "warning")} · Account Locked</b>`, "Server Monitor · Sign-In", "",
    ...withDescriptionLast([
      kv("Account", email),
      ...(ipAddress ? [kv("Last IP", ipAddress)] : []),
      kv("Locked Until", formatTelegramTime(lockedUntil)),
      passwordKnown
        ? "Too many failed sign-ins. The last one had the correct password but a wrong two-factor code. If this wasn’t the account owner, change the password now."
        : "Too many failed sign-ins. If this wasn’t a team member, someone may be guessing the password."
    ])].join("\n");
}
