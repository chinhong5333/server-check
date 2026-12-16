import { BellRing, CheckCheck, ChevronDown, Clock3, ChevronUp, CircleAlert, CircleCheck, CircleDashed, CircleX, Globe, LogIn, Plus, ShieldCheck, ShieldX, Trash2, User, X, type LucideIcon } from "lucide-react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { createLoginIpBodySchema, type AgentSecurityResponse, type LoginIp, type LoginIpDecision, type LoginIpStatus } from "../../shared/security";
import { apiFetch } from "../api";
import { formatCompactDateTime, formatCountry, formatDateTime, formatRelativeTime } from "../lib/format";
import { t } from "../i18n";
import { ModalDialog } from "./ModalDialog";
import { useToast } from "./ToastProvider";

/** Rows each IP group shows before Show All: 5 when stacked, 10 when Detected and Safe sit side by side.
 * styles.css hides the rest with li:nth-child(n + 6) and li:nth-child(n + 11). */
const COLLAPSED_IP_ROWS = 5;
const WIDE_COLLAPSED_IP_ROWS = 10;

const STATUS_VIEW: Record<LoginIpStatus, { label: () => string; tone: string; Icon: LucideIcon }> = {
  new: { label: () => t("New"), tone: "warning", Icon: CircleAlert },
  learned: { label: () => t("Learned"), tone: "new", Icon: CircleDashed },
  unsafe: { label: () => t("Unsafe"), tone: "critical", Icon: CircleX },
  safe: { label: () => t("Safe"), tone: "healthy", Icon: CircleCheck }
};

const location = (entry: LoginIp): string => entry.country_code ? formatCountry(entry.country_code) : t("Unknown Location");

/** What decides whether an IP is yours, after its country badge: your note, how often it logs in and when it last did. */
function summarize(entry: LoginIp): string {
  const parts: string[] = [];
  if (entry.label) parts.push(entry.label);
  if (entry.login_count > 0) parts.push(entry.login_count === 1 ? t("1 Login") : t("{0} Logins", entry.login_count));
  parts.push(entry.last_seen_at ? formatCompactDateTime(entry.last_seen_at) : t("No Logins Yet"));
  // On phones the line wraps between parts, never inside a date or a count. A note can be long, so it wraps anywhere.
  return parts.map((part) => part === entry.label ? part : part.replace(/ /g, "\u00a0")).join(" · ");
}

/** Everything known about an IP, shown on hover: adds who logged in, on which server, the exact time and where the IP came from. */
function describe(entry: LoginIp): string {
  const parts = [location(entry)];
  if (entry.source === "history" && entry.reviewed_at === null) parts.push(t("From Server Logs, Not Reviewed"));
  if (entry.label) parts.push(entry.label);
  if (entry.last_user) parts.push(entry.last_user);
  if (entry.last_server_name) parts.push(entry.last_server_name);
  if (entry.login_count > 0) parts.push(entry.login_count === 1 ? t("1 Login") : t("{0} Logins", entry.login_count));
  if (entry.last_seen_at) parts.push(t("Last Seen {0}", formatDateTime(entry.last_seen_at)));
  else if (entry.source === "manual") parts.push(t("Added By Hand"));
  return parts.join(" · ");
}

/** Same form the server stores (lower case, IPv4-mapped IPv6 unwrapped), so a duplicate is caught before the request. */
function comparableIp(ip: string): string {
  const lower = ip.trim().toLowerCase();
  const mapped = lower.startsWith("::ffff:") ? lower.slice(7) : "";
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(mapped) ? mapped : lower;
}

type LastLogin = NonNullable<AgentSecurityResponse["report"]>["logins"][number];

/** Last Login as one strip read left to right: IP, its status in the project list, location, user, then how long ago and the exact time. */
function LastLoginStrip({ login, entry }: { login: LastLogin; entry: LoginIp | null }) {
  const view = entry ? STATUS_VIEW[entry.status] : null;
  return <div className="agent-security__ip-last" role="group" aria-label={t("Last Login")}>
    <span className="agent-security__ip-last-label"><Clock3 aria-hidden="true" />{t("Last Login")}</span>
    <code>{login.ip}</code>
    {view ? <span className={`status status--${view.tone} agent-security__ip-status`}><view.Icon aria-hidden="true" />{view.label()}</span> : null}
    {entry ? <span className="agent-security__ip-country">{location(entry)}</span> : null}
    <span className="agent-security__ip-last-user"><User aria-hidden="true" />{login.user}</span>
    <time className="agent-security__ip-last-time" dateTime={new Date(login.at).toISOString()}>
      <strong>{formatRelativeTime(login.at, Date.now(), "narrow")}</strong> · {formatDateTime(login.at)}</time>
  </div>;
}

/**
 * SSH Logins panel: the check's status and last login, then the login IPs shared by every server in the project.
 * Every IP that is not safe is listed under Detected IPs with Mark Safe; a safe IP stops raising alerts and its
 * open alert closes. Safe IPs are listed below. Each list has a column header so the Action buttons read as clickable.
 */
export function LoginIpList({ agentId, loginIps, learnedAt, canManage, onChanged, status: check, lastLogin, offBar, help }: {
  agentId: string; loginIps: LoginIp[]; learnedAt: number | null; canManage: boolean; onChanged: () => void;
  status: { label: string; tone: string; Icon: LucideIcon }; lastLogin: LastLogin | null;
  /** Shown under the header while SSH Logins is turned off for this agent. */
  offBar?: ReactNode;
  /** Guide button shown beside the SSH Logins title. */
  help?: ReactNode;
}) {
  const { showToast } = useToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [ipAddress, setIpAddress] = useState("");
  const [label, setLabel] = useState("");
  const [status, setStatus] = useState<LoginIpDecision>("safe");
  const addButton = useRef<HTMLButtonElement>(null);
  /** The IP whose remove question is open, and the button that opened it. */
  const [removing, setRemoving] = useState<{ entry: LoginIp; trigger: HTMLButtonElement | null } | null>(null);
  const busy = busyId !== null;
  /** Groups the user expanded with Show All. */
  const [expanded, setExpanded] = useState<{ detected: boolean; safe: boolean }>({ detected: false, safe: false });
  /** Height of each group's five collapsed rows, measured on Show All; the expanded list keeps it and scrolls the rest. */
  const [boxHeight, setBoxHeight] = useState<{ detected?: number; safe?: number }>({});

  const detected = loginIps.filter((entry) => entry.status !== "safe");
  const safe = loginIps.filter((entry) => entry.status === "safe");

  async function run(id: string, action: () => Promise<string>, failure: string) {
    if (busy) return;
    setBusyId(id); setError("");
    try {
      showToast({ tone: "success", message: await action() });
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : failure);
    } finally { setBusyId(null); }
  }

  function mark(entry: LoginIp, decision: LoginIpDecision) {
    void run(entry.id, async () => {
      const result = await apiFetch<{ resolved_alert_count: number }>(`/api/v1/agents/${agentId}/login-ips/${encodeURIComponent(entry.id)}`,
        { method: "PATCH", body: JSON.stringify({ status: decision }) });
      if (decision === "unsafe") return t("{0} marked unsafe. Every login from it will raise an alert.", entry.ip_address);
      return result.resolved_alert_count > 0 ? t("{0} marked safe. Its alert is closed.", entry.ip_address)
        : t("{0} marked safe. It will not raise alerts anymore.", entry.ip_address);
    }, t("Could not update this IP address."));
  }

  function closeRemove() {
    if (busyId !== null) return;
    setRemoving(null);
  }

  function forget(entry: LoginIp) {
    void run(entry.id, async () => {
      await apiFetch(`/api/v1/agents/${agentId}/login-ips/${encodeURIComponent(entry.id)}`, { method: "DELETE" });
      setRemoving(null);
      return t("{0} removed. Its next login will raise an alert.", entry.ip_address);
    }, t("Could not remove this IP address."));
  }

  function closeForm() {
    setAdding(false); setIpAddress(""); setLabel(""); setStatus("safe"); setError("");
    requestAnimationFrame(() => addButton.current?.focus());
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const parsed = createLoginIpBodySchema.safeParse({ ip_address: ipAddress, label, status });
    if (!parsed.success) { setError(t("Enter a valid IPv4 or IPv6 address.")); return; }
    const wanted = comparableIp(parsed.data.ip_address);
    if (loginIps.some((entry) => comparableIp(entry.ip_address) === wanted)) { setError(t("This IP address is already in the list.")); return; }
    await run("add", async () => {
      await apiFetch(`/api/v1/agents/${agentId}/login-ips`, { method: "POST", body: JSON.stringify(parsed.data) });
      closeForm();
      return parsed.data.status === "safe" ? t("IP address added as safe.") : t("IP address added as unsafe.");
    }, t("Could not add this IP address."));
  }

  function rows(group: "detected" | "safe", entries: LoginIp[]) {
    const collapsible = entries.length > COLLAPSED_IP_ROWS;
    const fitsWide = entries.length <= WIDE_COLLAPSED_IP_ROWS;
    const open = expanded[group];
    return <>
      <div className="agent-security__ip-columns" aria-hidden="true">
        <span>{t("Status")}</span><span>{t("IP Address")}</span><span>{t("Details")}</span>{canManage ? <span>{t("Action")}</span> : null}
      </div>
      <ul className="agent-security__ip-list" id={`login-ips-${group}-${agentId}`} data-collapsed={collapsible && !open ? true : undefined}
        data-expanded={collapsible && open ? true : undefined} tabIndex={collapsible && open ? 0 : undefined}
        style={collapsible && open && boxHeight[group] ? { maxHeight: boxHeight[group] } : undefined}>
      {entries.map((entry) => {
        const view = STATUS_VIEW[entry.status];
        const saving = busyId === entry.id;
        return <li key={entry.id} aria-busy={saving || undefined}>
          <span className={`status status--${view.tone} agent-security__ip-status`}><view.Icon aria-hidden="true" />{view.label()}</span>
          <code>{entry.ip_address}</code>
          <span className="agent-security__ip-meta" title={describe(entry)}><span className="agent-security__ip-country">{location(entry)}</span> {summarize(entry)}</span>
          {canManage ? <div className="agent-security__ip-actions">
            {entry.status !== "safe" ? <button type="button" className="agent-security__ip-action agent-security__ip-action--safe" disabled={busy}
              aria-label={t("Mark {0} Safe", entry.ip_address)} title={t("Mark Safe")} onClick={() => mark(entry, "safe")}>
              <ShieldCheck aria-hidden="true" /></button> : null}
            {entry.status !== "unsafe" || entry.reviewed_at === null ? <button type="button" className="agent-security__ip-action agent-security__ip-action--unsafe" disabled={busy}
              aria-label={t("Mark {0} Unsafe", entry.ip_address)} title={t("Mark Unsafe")} onClick={() => mark(entry, "unsafe")}>
              <ShieldX aria-hidden="true" /></button> : null}
            <button type="button" className="agent-security__ip-action agent-security__ip-action--remove" disabled={busy} aria-haspopup="dialog"
              onClick={(event) => { setError(""); setRemoving({ entry, trigger: event.currentTarget }); }}
              aria-label={t("Remove {0}", entry.ip_address)} title={t("Remove")}><Trash2 aria-hidden="true" /></button>
          </div> : null}
        </li>;
      })}
      </ul>
      {collapsible ? <button type="button" className="button button--secondary agent-security__ip-more" aria-expanded={open}
        data-fits-wide={fitsWide ? true : undefined}
        aria-controls={`login-ips-${group}-${agentId}`} onClick={(event) => {
          if (!open) {
            const list = document.getElementById(event.currentTarget.getAttribute("aria-controls") ?? "");
            const height = list?.getBoundingClientRect().height ?? 0;
            setBoxHeight((current) => ({ ...current, [group]: height > 0 ? Math.ceil(height) : undefined }));
          }
          setExpanded((current) => ({ ...current, [group]: !current[group] }));
        }}>
        {open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        {open ? t("Show Less") : t("Show All {0}", entries.length)}</button> : null}
      {/* Nothing hidden: the same bottom bar says so. Shown when the list fits (5 stacked, 10 side by side). */}
      <p className="agent-security__ip-all" data-narrow-hidden={collapsible ? true : undefined} data-fits-wide={fitsWide ? true : undefined}>
        <CheckCheck aria-hidden="true" />{entries.length === 1 ? t("1 IP Shown") : t("All {0} IPs Shown", entries.length)}</p>
    </>;
  }

  const removeDialog = canManage ? <ModalDialog id={`login-ip-remove-${agentId}`} open={removing !== null} labelledBy={`login-ip-remove-title-${agentId}`}
    describedBy={`login-ip-remove-description-${agentId}`} restoreFocusTo={removing?.trigger ?? null} onDismiss={closeRemove}
    surfaceClassName="agent-dialog__surface form-surface">
    <div className="section-heading"><h2 id={`login-ip-remove-title-${agentId}`}>{t("Remove IP Address")}</h2></div>
    {removing ? <div className="form-grid">
      <div id={`login-ip-remove-description-${agentId}`} className="confirm-step__message field--wide">
        <p className="confirm-step__lead">{t("Remove {0} from this project's IP list?", removing.entry.ip_address)}</p>
        <ul className="confirm-step__points">
          <li><Globe aria-hidden="true" />{t("Applies to every server in this project.")}</li>
          <li><BellRing aria-hidden="true" />{t("Its next SSH login adds it back as a new IP and raises an alert.")}</li>
        </ul>
      </div>
      {error ? <p role="alert" className="field--wide field__help--error">{error}</p> : null}
      <button data-dialog-initial-focus type="button" className="button button--secondary" disabled={busy} onClick={closeRemove}>{t("Keep IP")}</button>
      <button type="button" className="button button--danger" disabled={busy} onClick={() => forget(removing.entry)}>{busy ? t("Removing") : t("Remove")}</button>
    </div> : null}
  </ModalDialog> : null;

  return <section className="agent-health-panel agent-security__ips" aria-labelledby="agent-login-ips-title">
    <header className="agent-health-panel__header">
      <div className="agent-health-panel__identity"><LogIn aria-hidden="true" /><h4 id="agent-login-ips-title">{t("SSH Logins")}</h4>{help}</div>
      <div className="agent-security__ips-head-actions">
        {canManage ? <button ref={addButton} type="button" className="button button--secondary agent-security__ip-add"
          aria-haspopup="dialog" onClick={() => { setError(""); setAdding(true); }}>
          <Plus aria-hidden="true" />{t("Add IP Manually")}</button> : null}
        <span className={`status status--${check.tone}`}><check.Icon aria-hidden="true" />{check.label}</span>
      </div>
    </header>
    {offBar}
    <div className="agent-security__ips-body">
      {learnedAt === null ? <p className="field__help">{t("Learning the IPs already in this server's SSH logs. This takes one or two agent runs.")}</p> : null}
      {lastLogin ? <LastLoginStrip login={lastLogin} entry={loginIps.find((entry) => comparableIp(entry.ip_address) === comparableIp(lastLogin.ip)) ?? null} /> : null}

      {error && !adding ? <p role="alert" className="field__help--error">{error}</p> : null}
      {/* Side by side when the panel is wide: Safe IPs on the left, Detected IPs on the right. Stacked on phones,
          where styles.css puts Detected IPs first because they need a decision. */}
      <div className="agent-security__ip-groups">
      {safe.length ? <div className="agent-security__ip-group agent-security__ip-block--safe">
        <h5 className="agent-security__ip-heading">{t("Safe IPs")} <span className="agent-security__ip-count">{safe.length}</span></h5>
        <div className="agent-security__ip-block">{rows("safe", safe)}</div>
      </div> : null}
      <div className="agent-security__ip-group">
      <h5 className="agent-security__ip-heading">{t("Detected IPs")} <span className="agent-security__ip-count">{detected.length}</span></h5>
      {detected.length ? <div className="agent-security__ip-block">
        {rows("detected", detected)}
      </div> : <div className="agent-security__ip-empty" role="status">
        <div><strong>{loginIps.length ? t("All IPs Reviewed") : t("No SSH Logins Detected Yet")}</strong>
          <p>{loginIps.length ? t("Every detected IP is marked safe. A new IP will appear here with a Mark Safe button.")
            : t("When someone logs in over SSH, the IP appears here with a Mark Safe button.")}</p></div>
      </div>}

      </div>
      </div>

    </div>
    {canManage ? <ModalDialog id={`login-ip-dialog-${agentId}`} open={adding} labelledBy={`login-ip-dialog-title-${agentId}`}
      describedBy={`login-ip-dialog-description-${agentId}`} restoreFocusTo={addButton.current} onDismiss={() => { if (!busy) closeForm(); }}
      dialogClassName="agent-dialog--compact" surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><div><h2 id={`login-ip-dialog-title-${agentId}`}>{t("Add IP Manually")}</h2></div>
        <button type="button" className="icon-button" aria-label={t("Close Add IP Manually")} disabled={busy} onClick={closeForm}><X aria-hidden="true" /></button></div>
      <form className="form-grid" onSubmit={(event) => void add(event)}>
        <p className="field--wide" id={`login-ip-dialog-description-${agentId}`}>{t("Applies to every server in this project. A safe IP never raises a login alert; an unsafe IP alerts on every login.")}</p>
        <div className="field field--wide"><label htmlFor={`login-ip-${agentId}`}>{t("IP Address")}</label>
          <input id={`login-ip-${agentId}`} data-dialog-initial-focus inputMode="text" autoComplete="off" spellCheck={false} maxLength={45} required disabled={busy}
            aria-invalid={error ? true : undefined} aria-describedby={error ? `login-ip-error-${agentId}` : undefined}
            value={ipAddress} onChange={(change) => setIpAddress(change.target.value)} /></div>
        <div className="field"><label htmlFor={`login-ip-label-${agentId}`}>{t("Label")}</label>
          <input id={`login-ip-label-${agentId}`} autoComplete="off" maxLength={120} disabled={busy} value={label} onChange={(change) => setLabel(change.target.value)} /></div>
        <div className="field"><label htmlFor={`login-ip-status-${agentId}`}>{t("Status")}</label>
          <select id={`login-ip-status-${agentId}`} disabled={busy} value={status} onChange={(change) => setStatus(change.target.value as LoginIpDecision)}>
            <option value="safe">{t("Safe")}</option><option value="unsafe">{t("Unsafe")}</option></select></div>
        {error ? <p role="alert" id={`login-ip-error-${agentId}`} className="field--wide field__help--error">{error}</p> : null}
        <div className="teams-actions field--wide">
          <button type="button" className="button button--secondary" disabled={busy} onClick={closeForm}>{t("Cancel")}</button>
          <button type="submit" className="button button--primary" disabled={busy}>{busyId === "add" ? t("Saving…") : t("Add IP")}</button>
        </div>
      </form>
    </ModalDialog> : null}
    {removeDialog}
  </section>;
}
