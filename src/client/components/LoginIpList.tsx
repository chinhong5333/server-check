import { ArrowUpDown, BellRing, CheckCheck, ChevronDown, ChevronRight, Clock3, ChevronUp, CircleCheck, CircleHelp, CircleX, ExternalLink, LogIn, Pencil, Plus, Search, Server, ShieldCheck, ShieldX, Trash2, UserCheck, X, type LucideIcon } from "lucide-react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { createLoginIpBodySchema, isUnreviewedLoginIp, LOGIN_IP_LABEL_MAX, type AgentSecurityResponse, type LoginIp, type LoginIpDecision } from "../../shared/security";
import { apiFetch } from "../api";
import { formatCompactDateTime, formatCountry, formatDateTime, formatRelativeTime } from "../lib/format";
import { t } from "../i18n";
import { LoginIpSourceDialog } from "./LoginIpSourceDialog";
import { ModalDialog } from "./ModalDialog";
import { useToast } from "./ToastProvider";

/** Rows each IP group shows before Show All: 5 when stacked, 10 when Detected and Acknowledged sit side by side.
 * styles.css hides the rest with li:nth-child(n + 6) and li:nth-child(n + 11). */
const COLLAPSED_IP_ROWS = 5;
const WIDE_COLLAPSED_IP_ROWS = 10;

/** The status badge. Stored statuses keep their names (safe, unsafe, new, learned); an IP reads Unknown until someone
 * decides on it, then Ack'd (safe; short for Acknowledged, spelled out on hover) or Unsafe. */
function statusView(entry: LoginIp): { label: string; hint?: string; tone: string; Icon: LucideIcon } {
  if (isUnreviewedLoginIp(entry)) return { label: t("Unknown"), tone: "warning", Icon: CircleHelp };
  return entry.status === "safe" ? { label: t("Ack'd"), hint: t("Acknowledged"), tone: "healthy", Icon: CircleCheck }
    : { label: t("Unsafe"), tone: "critical", Icon: CircleX };
}

/** Where a known IP comes from. Only a Server Check sign-in is green: GitHub's servers are open to anyone. */
const SOURCE_VIEW: Record<NonNullable<LoginIp["known_source"]>, { label: () => string; hint: () => string; tone: string; Icon: LucideIcon }> = {
  you: { label: () => t("Server Check · You"), hint: () => t("You signed in to Server Check from this IP."), tone: "sign-in", Icon: UserCheck },
  admin: { label: () => t("Server Check · Admin"), hint: () => t("Another admin signed in to Server Check from this IP."), tone: "sign-in", Icon: UserCheck },
  github: { label: () => "GitHub", hint: () => t("This IP is on GitHub's published list. Anyone can use GitHub's servers, so check that the time matches your deploy."), tone: "github", Icon: Server }
};

/** The source Server Check found by itself. */
function KnownSource({ source }: { source: NonNullable<LoginIp["known_source"]> }) {
  const view = SOURCE_VIEW[source];
  return <span className={`agent-security__ip-source agent-security__ip-source--${view.tone}`} title={`${view.label()} · ${view.hint()}`}>
    <view.Icon aria-hidden="true" /><span className="agent-security__ip-source-text">{view.label()}</span></span>;
}

/**
 * The Source of an IP: the text an admin typed on the first line and the match Server Check found on the second, or whichever
 * of the two exists; "-" (or emptyText) when neither does. With onEdit (phone cards) the whole cell is a button; the table has
 * an edit button in its Action column instead.
 */
function IpSource({ entry, emptyText, onEdit }: { entry: LoginIp; emptyText?: string; onEdit?: (trigger: HTMLButtonElement) => void }) {
  const content = <span className="agent-security__ip-source-lines">
    {entry.label ? <span className="agent-security__ip-source agent-security__ip-source--typed" title={entry.label}>
      <span className="agent-security__ip-source-text">{entry.label}</span></span> : null}
    {entry.known_source ? <KnownSource source={entry.known_source} /> : null}
    {entry.label || entry.known_source ? null
      : <span className="agent-security__ip-source agent-security__ip-source--unknown" title={t("No match with Server Check sign-ins or GitHub.")}>
        {emptyText ?? <><span aria-hidden="true">-</span><span className="visually-hidden">{t("No Known Source")}</span></>}</span>}
  </span>;
  if (!onEdit) return <div className="agent-security__ip-source-cell">{content}</div>;
  return <button type="button" className="agent-security__ip-source-cell" aria-haspopup="dialog" onClick={(event) => onEdit(event.currentTarget)}>
    {content}<Pencil aria-hidden="true" /><span className="visually-hidden">{t("Edit Source For {0}", entry.ip_address)}</span></button>;
}

const location = (entry: LoginIp): string => entry.country_code ? formatCountry(entry.country_code) : t("Unknown Location");

/** The country badge. "-" when the country is not known, like an empty Source; the full words are on hover and for screen readers. */
function CountryBadge({ entry }: { entry: LoginIp }) {
  if (entry.country_code) return <span className="agent-security__ip-country">{location(entry)}</span>;
  return <span className="agent-security__ip-country" title={location(entry)}>
    <span aria-hidden="true">-</span><span className="visually-hidden">{location(entry)}</span></span>;
}

/** The line under the IP and its country badge: how often it logs in and when it last did. */
function summarize(entry: LoginIp): string {
  const parts: string[] = [];
  if (entry.login_count > 0) parts.push(entry.login_count === 1 ? t("1 Login") : t("{0} Logins", entry.login_count));
  parts.push(entry.last_seen_at ? formatCompactDateTime(entry.last_seen_at) : t("No Logins Yet"));
  // On phones the line wraps between parts, never inside a date or a count.
  return parts.map((part) => part.replace(/ /g, "\u00a0")).join(" · ");
}

/** True when the search text is part of user@IP, the country or the typed source. An empty search matches everything. */
const matches = (entry: LoginIp, needle: string): boolean => !needle
  || [entry.last_user ? `${entry.last_user}@${entry.ip_address}` : entry.ip_address, location(entry), entry.label].some((text) => text.toLowerCase().includes(needle));

/** How the IP lists are ordered. last_login keeps the server's order: unsafe first, then the most recently seen. */
type IpSort = "last_login" | "ip" | "logins" | "country" | "source";
const SORT_OPTIONS: [IpSort, () => string][] = [["last_login", () => t("Last Login")], ["ip", () => t("IP Address")],
  ["logins", () => t("Logins")], ["country", () => t("Country")], ["source", () => t("Source")]];

/** Sort key that orders IPs by number: IPv4 first, then IPv6, each part padded so "10.0.0.2" comes before "10.0.0.10". */
function ipSortKey(ip: string): string {
  const lower = ip.toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(lower)) return `4 ${lower.split(".").map((part) => part.padStart(3, "0")).join(".")}`;
  const [head = "", tail = ""] = lower.split("::");
  const front = head ? head.split(":") : [], back = tail ? tail.split(":") : [];
  const parts = lower.includes("::") ? [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  return `6 ${parts.map((part) => part.padStart(4, "0")).join(":")}`;
}

/** The text a Source sort compares: the typed source, else the match Server Check found; "" when neither. */
const sourceText = (entry: LoginIp): string => entry.label || (entry.known_source ? SOURCE_VIEW[entry.known_source].label() : "");

/** A sorted copy. IP, Country and Source run A to Z with blanks last; Logins runs most first. Ties keep the server's order. */
function sortIps(entries: LoginIp[], sort: IpSort): LoginIp[] {
  if (sort === "last_login") return entries;
  const text = (left: string, right: string) => (left === "") !== (right === "") ? (left === "" ? 1 : -1) : left.localeCompare(right);
  return [...entries].sort((left, right) => sort === "ip" ? text(ipSortKey(left.ip_address), ipSortKey(right.ip_address))
    : sort === "logins" ? right.login_count - left.login_count
    : sort === "country" ? text(left.country_code ? location(left) : "", right.country_code ? location(right) : "")
    : text(sourceText(left), sourceText(right)));
}

/** Sort drop-down beside a search box; a native select, so the keyboard and phones work without extra code. */
function SortSelect({ value, onChange }: { value: IpSort; onChange: (sort: IpSort) => void }) {
  return <label className="agent-security__ip-sort" title={t("Sort IPs")}>
    <ArrowUpDown aria-hidden="true" /><span className="visually-hidden">{t("Sort IPs")}</span>
    <select value={value} onChange={(change) => onChange(change.target.value as IpSort)}>
      {SORT_OPTIONS.map(([option, label]) => <option key={option} value={option}>{label()}</option>)}
    </select>
  </label>;
}

/** The account that logged in and from where, as user@IP, with the searched part of the IP highlighted. Only the IP when nobody has logged in from it. */
function LoginText({ ip, user, needle = "", title }: { ip: string; user: string | null; needle?: string; title?: string }) {
  const at = needle ? ip.toLowerCase().indexOf(needle) : -1;
  const account = user ? <><span className="agent-security__ip-user">{user}</span>@<wbr /></> : null;
  if (at < 0) return <code title={title}>{account}{ip}</code>;
  return <code title={title}>{account}{ip.slice(0, at)}<mark>{ip.slice(at, at + needle.length)}</mark>{ip.slice(at + needle.length)}</code>;
}

/** Everything known about an IP, shown on hover: adds who logged in, on which server, the exact time and where the IP came from. */
function describe(entry: LoginIp): string {
  const parts = [location(entry)];
  if (entry.source === "history" && entry.reviewed_at === null) parts.push(t("From Server Logs, Not Reviewed"));
  if (entry.label) parts.push(entry.label);
  if (entry.last_user) parts.push(entry.last_user);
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

/** Last Login as one strip read left to right: user@IP, its status in this server's list, location, then how long ago and the exact time. */
function LastLoginStrip({ login, entry }: { login: LastLogin; entry: LoginIp | null }) {
  const view = entry ? statusView(entry) : null;
  return <div className="agent-security__ip-last" role="group" aria-label={t("Last Login")}>
    <span className="agent-security__ip-last-label"><Clock3 aria-hidden="true" />{t("Last Login")}</span>
    <LoginText ip={login.ip} user={login.user} />
    {view ? <span className={`status status--${view.tone} agent-security__ip-status`} title={view.hint}><view.Icon aria-hidden="true" />{view.label}</span> : null}
    {entry ? <CountryBadge entry={entry} /> : null}
    <time className="agent-security__ip-last-time" dateTime={new Date(login.at).toISOString()}>
      <strong>{formatRelativeTime(login.at, Date.now(), "narrow")}</strong> · {formatDateTime(login.at)}</time>
  </div>;
}

const IP_DATA_SOURCES = [["IPLocate.io", "https://www.iplocate.io"], ["DB-IP", "https://db-ip.com"],
  ["ip-location-db", "https://github.com/sapics/ip-location-db"]] as const;

/**
 * SSH Logins panel: the check's status and last login, then this server's login IPs. Every server keeps its own list.
 * Every IP that is not acknowledged is listed under Detected IPs with Acknowledge; an acknowledged IP stops raising alerts
 * and its open alert closes. Acknowledged IPs are listed below. Each list has a column header so the Action buttons read as clickable.
 */
export function LoginIpList({ agentId, loginIps, learnedAt, reporting = true, canManage, onChanged, status: check, lastLogin, offBar, help }: {
  agentId: string; loginIps: LoginIp[]; learnedAt: number | null; canManage: boolean; onChanged: () => void;
  /** False while the agent is older than 1.6.0 and sends no security report, so it cannot learn its SSH logs yet. */
  reporting?: boolean;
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
  /** The IP whose source is being edited, and the button that opened it. */
  const [editing, setEditing] = useState<{ entry: LoginIp; trigger: HTMLButtonElement } | null>(null);
  const busy = busyId !== null;
  /** Groups the user expanded with Show All. */
  const [expanded, setExpanded] = useState<{ detected: boolean; safe: boolean }>({ detected: false, safe: false });
  /** Height of each group's five collapsed rows, measured on Show All; the expanded list keeps it and scrolls the rest. */
  const [boxHeight, setBoxHeight] = useState<{ detected?: number; safe?: number }>({});
  /** Phones: the list opened full screen from its button, the button that opened it, and the search text. */
  const [sheet, setSheet] = useState<"detected" | "safe" | null>(null);
  const [sheetTrigger, setSheetTrigger] = useState<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState("");
  /** Wider screens: one search box in the header filters both lists. Phones search inside each list's own screen. */
  const [filter, setFilter] = useState("");
  const filterInput = useRef<HTMLInputElement>(null);
  const filterNeedle = filter.trim().toLowerCase();
  /** One order for both lists and the phone screens. */
  const [sort, setSort] = useState<IpSort>("last_login");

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
      return result.resolved_alert_count > 0 ? t("{0} acknowledged. Its alert is closed.", entry.ip_address)
        : t("{0} acknowledged. It will not raise alerts anymore.", entry.ip_address);
    }, t("Could not update this IP address."));
  }

  async function saveSource(entry: LoginIp, label: string) {
    await apiFetch(`/api/v1/agents/${agentId}/login-ips/${encodeURIComponent(entry.id)}`, { method: "PATCH", body: JSON.stringify({ label }) });
    setEditing(null);
    showToast({ tone: "success", message: label ? t("Source saved for {0}.", entry.ip_address) : t("Source removed from {0}.", entry.ip_address) });
    onChanged();
  }
  const editSource = (entry: LoginIp) => canManage ? (trigger: HTMLButtonElement) => setEditing({ entry, trigger }) : undefined;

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
      return parsed.data.status === "safe" ? t("IP address added as acknowledged.") : t("IP address added as unsafe.");
    }, t("Could not add this IP address."));
  }

  /** The phone list (canvas design A): one card per IP with the IP and status on top, then country and logins, the source,
   * and named Acknowledge / Mark Unsafe buttons with Remove along the bottom. */
  function cards(entries: LoginIp[]) {
    return <ul className="agent-security__ip-cards">{entries.map((entry) => {
      const view = statusView(entry);
      return <li key={entry.id} className="agent-security__ip-card" aria-busy={busyId === entry.id || undefined}
        data-known-source={entry.status !== "safe" && entry.known_source ? entry.known_source : undefined}>
        <div className="agent-security__ip-card-head"><LoginText ip={entry.ip_address} user={entry.last_user} title={describe(entry)} />
          <span className={`status status--${view.tone} agent-security__ip-status`} title={view.hint}><view.Icon aria-hidden="true" />{view.label}</span></div>
        <div className="agent-security__ip-card-meta"><CountryBadge entry={entry} />
          <span className="agent-security__ip-meta">{summarize(entry)}</span></div>
        {canManage || entry.label || entry.known_source ? <IpSource entry={entry} emptyText={t("Add Source")} onEdit={editSource(entry)} /> : null}
        {canManage ? <div className="agent-security__ip-card-actions">
          {entry.status !== "safe" ? <button type="button" className="agent-security__ip-action agent-security__ip-action--safe" disabled={busy}
            aria-label={t("Acknowledge {0}", entry.ip_address)} onClick={() => mark(entry, "safe")}><ShieldCheck aria-hidden="true" />{t("Acknowledge")}</button> : null}
          {entry.status !== "unsafe" || entry.reviewed_at === null ? <button type="button" className="agent-security__ip-action agent-security__ip-action--unsafe" disabled={busy}
            aria-label={t("Mark {0} Unsafe", entry.ip_address)} onClick={() => mark(entry, "unsafe")}><ShieldX aria-hidden="true" />{t("Mark Unsafe")}</button> : null}
          <button type="button" className="agent-security__ip-action agent-security__ip-action--remove" disabled={busy} aria-haspopup="dialog"
            onClick={(event) => { setError(""); setRemoving({ entry, trigger: event.currentTarget }); }}
            aria-label={t("Remove {0}", entry.ip_address)} title={t("Remove")}><Trash2 aria-hidden="true" /></button>
        </div> : null}
      </li>;
    })}</ul>;
  }

  /** A list's count: the total, or "3 Of 15" while the search box filters it. */
  function listCount(entries: LoginIp[]) {
    return <span className="agent-security__ip-count" data-filtered={filterNeedle ? true : undefined}>
      {filterNeedle ? t("{0} Of {1}", entries.filter((entry) => matches(entry, filterNeedle)).length, entries.length) : entries.length}</span>;
  }

  function rows(group: "detected" | "safe", all: LoginIp[]) {
    const entries = sortIps(all.filter((entry) => matches(entry, filterNeedle)), sort);
    if (!entries.length) return <div className="agent-security__ip-empty agent-security__ip-empty--filtered">
      <div><strong>{t("No IPs Match {0}", filter.trim())}</strong>
        <p>{all.length === 1 ? t("1 IP is hidden by the search.") : t("{0} IPs are hidden by the search.", all.length)}</p></div></div>;
    const listId = `login-ips-${group}-${agentId}`;
    const collapsible = entries.length > COLLAPSED_IP_ROWS;
    const fitsWide = entries.length <= WIDE_COLLAPSED_IP_ROWS;
    const open = expanded[group];
    return <>
      <div className="agent-security__ip-columns" aria-hidden="true">
        <span>{t("Status")}</span><span>{t("IP Address")}</span><span>{t("Source")}</span>{canManage ? <span>{t("Action")}</span> : null}
      </div>
      <ul className="agent-security__ip-list" id={listId} data-collapsed={collapsible && !open ? true : undefined}
        data-expanded={collapsible && open ? true : undefined} tabIndex={collapsible && open ? 0 : undefined}
        style={collapsible && open && boxHeight[group] ? { maxHeight: boxHeight[group] } : undefined}>
      {entries.map((entry) => {
        const view = statusView(entry);
        const saving = busyId === entry.id;
        // A detected IP with a known source (a Server Check sign-in or GitHub) may be yours: styles.css tints its row.
        return <li key={entry.id} aria-busy={saving || undefined} data-known-source={entry.status !== "safe" && entry.known_source ? entry.known_source : undefined}>
          <span className={`status status--${view.tone} agent-security__ip-status`} title={view.hint}><view.Icon aria-hidden="true" />{view.label}</span>
          <div className="agent-security__ip-main" title={describe(entry)}>
            <LoginText ip={entry.ip_address} user={entry.last_user} needle={filterNeedle} />
            <CountryBadge entry={entry} />
            <span className="agent-security__ip-meta">{summarize(entry)}</span>
          </div>
          <IpSource entry={entry} />
          {canManage ? <div className="agent-security__ip-actions">
            {entry.status !== "safe" ? <button type="button" className="agent-security__ip-action agent-security__ip-action--safe" disabled={busy}
              aria-label={t("Acknowledge {0}", entry.ip_address)} title={t("Acknowledge")} onClick={() => mark(entry, "safe")}>
              <ShieldCheck aria-hidden="true" /></button> : null}
            {entry.status !== "unsafe" || entry.reviewed_at === null ? <button type="button" className="agent-security__ip-action agent-security__ip-action--unsafe" disabled={busy}
              aria-label={t("Mark {0} Unsafe", entry.ip_address)} title={t("Mark Unsafe")} onClick={() => mark(entry, "unsafe")}>
              <ShieldX aria-hidden="true" /></button> : null}
            <button type="button" className="agent-security__ip-action agent-security__ip-action--edit" disabled={busy} aria-haspopup="dialog"
              aria-label={t("Edit Source For {0}", entry.ip_address)} title={t("Edit Source")} onClick={(event) => setEditing({ entry, trigger: event.currentTarget })}>
              <Pencil aria-hidden="true" /></button>
            <button type="button" className="agent-security__ip-action agent-security__ip-action--remove" disabled={busy} aria-haspopup="dialog"
              onClick={(event) => { setError(""); setRemoving({ entry, trigger: event.currentTarget }); }}
              aria-label={t("Remove {0}", entry.ip_address)} title={t("Remove")}><Trash2 aria-hidden="true" /></button>
          </div> : null}
        </li>;
      })}
      </ul>
      {collapsible ? <button type="button" className="button button--secondary agent-security__ip-more" aria-expanded={open}
        data-fits-wide={fitsWide ? true : undefined}
        aria-controls={listId} onClick={(event) => {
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
        <CheckCheck aria-hidden="true" />{filterNeedle ? t("{0} Of {1} IPs Match", entries.length, all.length)
          : entries.length === 1 ? t("1 IP Shown") : t("All {0} IPs Shown", entries.length)}</p>
    </>;
  }

  const removeDialog = canManage ? <ModalDialog id={`login-ip-remove-${agentId}`} open={removing !== null} labelledBy={`login-ip-remove-title-${agentId}`}
    describedBy={`login-ip-remove-description-${agentId}`} restoreFocusTo={removing?.trigger ?? null} onDismiss={closeRemove}
    surfaceClassName="agent-dialog__surface form-surface">
    <div className="section-heading"><h2 id={`login-ip-remove-title-${agentId}`}>{t("Remove IP Address")}</h2></div>
    {removing ? <div className="form-grid">
      <div id={`login-ip-remove-description-${agentId}`} className="confirm-step__message field--wide">
        <p className="confirm-step__lead">{t("Remove {0} from this server's IP list?", removing.entry.ip_address)}</p>
        <ul className="confirm-step__points">
          <li><Server aria-hidden="true" />{t("Applies to this server only.")}</li>
          <li><BellRing aria-hidden="true" />{t("Its next SSH login adds it back as a new IP and raises an alert.")}</li>
        </ul>
      </div>
      {error ? <p role="alert" className="field--wide field__help--error">{error}</p> : null}
      <button data-dialog-initial-focus type="button" className="button button--secondary" disabled={busy} onClick={closeRemove}>{t("Keep IP")}</button>
      <button type="button" className="button button--danger" disabled={busy} onClick={() => forget(removing.entry)}>{busy ? t("Removing") : t("Remove")}</button>
    </div> : null}
  </ModalDialog> : null;

  const sourceDialog = canManage ? <LoginIpSourceDialog id={`login-ip-source-${agentId}`} open={editing !== null} title={t("Edit Source")}
    ips={editing ? [editing.entry.ip_address] : []} initialSource={editing?.entry.label} restoreFocusTo={editing?.trigger ?? null}
    submit={{ label: t("Save") }} onSubmit={(source) => editing ? saveSource(editing.entry, source) : Promise.resolve()} onClose={() => setEditing(null)} /> : null;

  function openSheet(group: "detected" | "safe", trigger: HTMLButtonElement) {
    setError(""); setQuery(""); setSheetTrigger(trigger); setSheet(group);
  }
  function closeSheet() { setSheet(null); setQuery(""); }
  const needle = query.trim().toLowerCase();
  const sheetEntries = sortIps((sheet === "safe" ? safe : detected).filter((entry) => matches(entry, needle)), sort);
  const sheetEmpty = sheet === "safe"
    ? { title: t("No Acknowledged IPs Yet"), text: t("Acknowledge an IP and it appears here. An acknowledged IP never raises a login alert.") }
    : { title: loginIps.length ? t("All IPs Reviewed") : t("No SSH Logins Detected Yet"),
      text: loginIps.length ? t("Every detected IP is acknowledged. A new IP will appear here with an Acknowledge button.")
        : t("When someone logs in over SSH, the IP appears here with an Acknowledge button.") };

  /** Phones: one button per list; each opens its list full screen instead of showing both lists in the page. */
  const navItem = (group: "detected" | "safe", count: number) => {
    const isDetected = group === "detected";
    const Icon = isDetected ? ShieldX : ShieldCheck;
    return <button type="button" className={`agent-security__ip-nav-item agent-security__ip-nav-item--${group}`} aria-haspopup="dialog"
      aria-controls={`login-ips-sheet-${agentId}`} onClick={(event) => openSheet(group, event.currentTarget)}>
      <span className="agent-security__ip-nav-icon" aria-hidden="true"><Icon /></span>
      {/* Spaces between the parts keep the button's spoken name readable; flex and grid ignore them visually. */}
      <span className="agent-security__ip-nav-text"><strong>{isDetected ? t("Detected IPs") : t("Acknowledged IPs")}</strong>{" "}
        <small>{isDetected ? (count ? t("Need A Decision") : t("All Reviewed")) : t("Never Alert")}</small></span>{" "}
      <span className="agent-security__ip-count">{count}</span>
      <ChevronRight className="agent-security__ip-nav-chevron" aria-hidden="true" />
    </button>;
  };

  return <section className="agent-health-panel agent-security__ips" aria-labelledby="agent-login-ips-title">
    <header className="agent-health-panel__header">
      <div className="agent-health-panel__identity"><LogIn aria-hidden="true" /><h4 id="agent-login-ips-title">{t("SSH Logins")}</h4>{help}</div>
      <div className="agent-security__ips-head-actions">
        {loginIps.length ? <div className="watched-files__search agent-security__ip-search" role="search">
          <Search aria-hidden="true" />
          <input ref={filterInput} type="search" value={filter} aria-label={t("Search IP Or Country")} placeholder={t("Search IP Or Country")}
            autoComplete="off" spellCheck={false} onChange={(change) => setFilter(change.target.value)}
            onKeyDown={(key) => { if (key.key === "Escape") setFilter(""); }} />
          {filter ? <button type="button" aria-label={t("Clear Search")} title={t("Clear Search")}
            onClick={() => { setFilter(""); filterInput.current?.focus(); }}><X aria-hidden="true" /></button> : null}
        </div> : null}
        {loginIps.length ? <SortSelect value={sort} onChange={setSort} /> : null}
        <span className="visually-hidden" role="status">{filterNeedle
          ? t("{0} Of {1} IPs Match", loginIps.filter((entry) => matches(entry, filterNeedle)).length, loginIps.length) : ""}</span>
        {canManage ? <button ref={addButton} type="button" className="button button--secondary agent-security__ip-add"
          aria-haspopup="dialog" onClick={() => { setError(""); setAdding(true); }}>
          <Plus aria-hidden="true" />{t("Add IP Manually")}</button> : null}
        <span className={`status status--${check.tone}`}><check.Icon aria-hidden="true" />{check.label}</span>
      </div>
    </header>
    {offBar}
    <div className="agent-security__ips-body">
      {reporting && learnedAt === null && !offBar ? <p className="field__help">{t("Learning the IPs already in this server's SSH logs. This takes one or two agent runs.")}</p> : null}
      {lastLogin ? <LastLoginStrip login={lastLogin} entry={loginIps.find((entry) => comparableIp(entry.ip_address) === comparableIp(lastLogin.ip)) ?? null} /> : null}

      {error && !adding && sheet === null ? <p role="alert" className="field__help--error">{error}</p> : null}
      <div className="agent-security__ip-nav">{navItem("detected", detected.length)}{navItem("safe", safe.length)}</div>
      {/* Side by side when the panel is wide: Acknowledged IPs on the left, Detected IPs on the right. Stacked on phones,
          where styles.css puts Detected IPs first because they need a decision. */}
      <div className="agent-security__ip-groups">
      {safe.length ? <div className="agent-security__ip-group agent-security__ip-block--safe">
        <h5 className="agent-security__ip-heading">{t("Acknowledged IPs")} {listCount(safe)}</h5>
        <div className="agent-security__ip-block">{rows("safe", safe)}</div>
      </div> : null}
      <div className="agent-security__ip-group">
      <h5 className="agent-security__ip-heading">{t("Detected IPs")} {listCount(detected)}</h5>
      {detected.length ? <div className="agent-security__ip-block">
        {rows("detected", detected)}
      </div> : <div className="agent-security__ip-empty" role="status">
        <div><strong>{loginIps.length ? t("All IPs Reviewed") : t("No SSH Logins Detected Yet")}</strong>
          <p>{loginIps.length ? t("Every detected IP is acknowledged. A new IP will appear here with an Acknowledge button.")
            : t("When someone logs in over SSH, the IP appears here with an Acknowledge button.")}</p></div>
      </div>}

      </div>
      </div>
      {/* DB-IP and IPLocate are free on condition of this credit wherever their country data shows (THIRD_PARTY_NOTICES.md). */}
      <p className="field__help agent-security__ip-credit"><span>{t("IP address data powered by")}</span>{" "}
        {IP_DATA_SOURCES.map(([name, href]) => <a key={name} className="agent-security__ip-country" href={href} target="_blank" rel="noopener noreferrer"
          title={t("Open In A New Tab")}>{name}<ExternalLink aria-hidden="true" /></a>)}</p>
    </div>
    {/* Phones: one list at a time, in the same modal frame, search box and scroll box as the Watched Files dialog. */}
    <ModalDialog id={`login-ips-sheet-${agentId}`} open={sheet !== null} labelledBy={`login-ips-sheet-title-${agentId}`}
      restoreFocusTo={sheetTrigger} onDismiss={closeSheet}
      dialogClassName="agent-dialog--security-hint agent-dialog--compact agent-dialog--ip-list" surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><div><h2 id={`login-ips-sheet-title-${agentId}`}>{sheet === "safe" ? t("Acknowledged IPs") : t("Detected IPs")}{" "}
        <span className="agent-security__ip-count">{sheet === "safe" ? safe.length : detected.length}</span></h2></div>
        <button data-dialog-initial-focus className="icon-button" type="button" aria-label={t("Close")} onClick={closeSheet}><X aria-hidden="true" /></button></div>
      <div className="watched-files__toolbar">
        <label className="watched-files__search">
          <Search aria-hidden="true" />
          <span className="visually-hidden">{t("Search IP Or Country")}</span>
          <input type="search" value={query} placeholder={t("Search IP Or Country")} autoComplete="off" spellCheck={false}
            onChange={(change) => setQuery(change.target.value)} />
        </label>
        {/* Always beside the search box, even for one IP, so the screen looks the same whatever the count. */}
        <SortSelect value={sort} onChange={setSort} />
      </div>
      {error ? <p role="alert" className="field__help--error">{error}</p> : null}
      <div className="watched-files__scroll">
        {sheet === null ? null : sheetEntries.length ? cards(sheetEntries)
          : <div className="watched-files__empty" role="status"><div>
            <strong>{needle ? t("No IPs Match {0}", query.trim()) : sheetEmpty.title}</strong>
            {needle ? null : <p>{sheetEmpty.text}</p>}</div></div>}
      </div>
    </ModalDialog>
    {canManage ? <ModalDialog id={`login-ip-dialog-${agentId}`} open={adding} labelledBy={`login-ip-dialog-title-${agentId}`}
      describedBy={`login-ip-dialog-description-${agentId}`} restoreFocusTo={addButton.current} onDismiss={() => { if (!busy) closeForm(); }}
      dialogClassName="agent-dialog--compact" surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><div><h2 id={`login-ip-dialog-title-${agentId}`}>{t("Add IP Manually")}</h2></div>
        <button type="button" className="icon-button" aria-label={t("Close Add IP Manually")} disabled={busy} onClick={closeForm}><X aria-hidden="true" /></button></div>
      <form className="form-grid" onSubmit={(event) => void add(event)}>
        <p className="field--wide" id={`login-ip-dialog-description-${agentId}`}>{t("Applies to this server only. An acknowledged IP never raises a login alert; an unsafe IP alerts on every login.")}</p>
        <div className="field field--wide"><label htmlFor={`login-ip-${agentId}`}>{t("IP Address")}</label>
          <input id={`login-ip-${agentId}`} data-dialog-initial-focus inputMode="text" autoComplete="off" spellCheck={false} maxLength={45} required disabled={busy}
            aria-invalid={error ? true : undefined} aria-describedby={error ? `login-ip-error-${agentId}` : undefined}
            value={ipAddress} onChange={(change) => setIpAddress(change.target.value)} /></div>
        <div className="field"><label htmlFor={`login-ip-label-${agentId}`}>{t("Source (Optional)")}</label>
          <input id={`login-ip-label-${agentId}`} autoComplete="off" maxLength={LOGIN_IP_LABEL_MAX} disabled={busy} value={label} onChange={(change) => setLabel(change.target.value)} /></div>
        <div className="field"><label htmlFor={`login-ip-status-${agentId}`}>{t("Status")}</label>
          <select id={`login-ip-status-${agentId}`} disabled={busy} value={status} onChange={(change) => setStatus(change.target.value as LoginIpDecision)}>
            <option value="safe">{t("Acknowledged")}</option><option value="unsafe">{t("Unsafe")}</option></select></div>
        {error ? <p role="alert" id={`login-ip-error-${agentId}`} className="field--wide field__help--error">{error}</p> : null}
        <div className="teams-actions field--wide">
          <button type="button" className="button button--secondary" disabled={busy} onClick={closeForm}>{t("Cancel")}</button>
          <button type="submit" className="button button--primary" disabled={busy}>{busyId === "add" ? t("Saving…") : t("Add IP")}</button>
        </div>
      </form>
    </ModalDialog> : null}
    {removeDialog}
    {sourceDialog}
  </section>;
}
