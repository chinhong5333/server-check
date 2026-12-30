import { CircleAlert, CircleCheck, CircleDashed, Power, CircleHelp, CircleX, Clock3, Cog, FileKey, Info, KeyRound, Layers, LockOpen, Network, RotateCw, Server, ShieldCheck, ShieldX, TerminalSquare, Trash2, UserCog, X, type LucideIcon } from "lucide-react";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { DEFAULT_SECURITY_CHECKS, isUnreviewedLoginIp, type AgentSecurityResponse, type SecurityCheckKey, type SecurityEventType } from "../../shared/security";
import { apiFetch } from "../api";
import { FAST_REFRESH_INTERVAL_MS, useApiResource } from "../hooks/useApiResource";
import { formatDateTime } from "../lib/format";
import { t } from "../i18n";
import { InlineLoader } from "./Feedback";
import { SecurityAlerts } from "./SecurityAlerts";
import { LoginIpList } from "./LoginIpList";
import { ModalDialog } from "./ModalDialog";
import { ListeningPortsButton } from "./ListeningPortsButton";
import { openFileChanges, WatchedFilesButton } from "./WatchedFilesButton";

type Tone = "healthy" | "warning" | "critical" | "new" | "off";
interface View { label: string; tone: Tone; Icon: LucideIcon; /** The server does not have what this check reads, so it gets the dashed border of an off check. */ absent?: boolean }
const ok = (label: string): View => ({ label, tone: "healthy", Icon: CircleCheck });
const warn = (label: string): View => ({ label, tone: "warning", Icon: CircleAlert });
const bad = (label: string): View => ({ label, tone: "critical", Icon: CircleX });
const idle = (label: string): View => ({ label, tone: "new", Icon: CircleDashed });
/** A check turned off for this agent: a grey pill, so it never reads like a passing check. */
const off = (): View => ({ label: t("Not Monitored"), tone: "off", Icon: CircleDashed });

/** Bar of the SSH Logins panel while its check is off: what no longer happens, and the way back on. */
export function OffBar({ onTurnOn }: { onTurnOn?: () => void }) {
  return <div className="agent-security__off-bar" role="note">
    <CircleDashed aria-hidden="true" />
    <p>{t("Logins from this agent are not saved. No alerts or Telegram messages.")}</p>
    {onTurnOn ? <button type="button" className="button button--secondary agent-security__turn-on-button" onClick={onTurnOn}><Power aria-hidden="true" />{t("Turn On")}</button> : null}
  </div>;
}

interface HintItem { label: string; Icon: LucideIcon; detail?: string; sources: string[] }
interface HintGroup { title: string; items: HintItem[] }
const item = (label: string, Icon: LucideIcon, sources: string[], detail?: string): HintItem => ({ label, Icon, sources, detail });

/** The file groups the agent stats each minute (see agent-security-script.ts, system_files and secret_files), in three sections. */
const watchedGroups = (): HintGroup[][] => [[
  { title: t("Access"), items: [
    item(t("SSH Login Keys"), KeyRound, ["~/.ssh/authorized_keys"]),
    item(t("SSH Server Config"), Server, ["/etc/ssh/sshd_config", "/etc/ssh/sshd_config.d"]),
    item(t("User Accounts"), UserCog, ["/etc/passwd", "/etc/shadow", "/etc/group", "/etc/gshadow"]),
    item(t("Sudo Rules"), ShieldCheck, ["/etc/sudoers", "/etc/sudoers.d"]),
    item(t("Login Modules"), LockOpen, ["/etc/pam.d/sshd", "/etc/pam.d/sudo", "/etc/pam.d/su"])
  ] },
  { title: t("Secrets"), items: [
    item(t("Secret Files"), FileKey, ["~/.ssh/id_*", "~/.aws/credentials", ".my.cnf", ".pgpass", ".netrc"])
  ] }
], [
  { title: t("Startup And Scheduling"), items: [
    item(t("Cron Jobs"), Clock3, ["/etc/crontab", "/etc/cron.d", "/var/spool/cron"]),
    item(t("Systemd Units"), Cog, ["/etc/systemd/system/*.service", "/etc/systemd/system/*.d/*.conf"]),
    item(t("Login Scripts"), TerminalSquare, ["/etc/profile", "/etc/profile.d", "/etc/bash.bashrc", "/etc/environment", "~/.bashrc", "~/.profile"]),
    item(t("Boot Script"), RotateCw, ["/etc/rc.local"]),
    item(t("Library Loading"), Layers, ["/etc/ld.so.preload", "/etc/ld.so.conf", "/etc/ld.so.conf.d"])
  ] }
]];

/** What the Cloud Assistant check needs and what it covers (see agent-security-script.ts, section 1). */
const cloudGroups = (): HintGroup[][] => [[{ title: t("What It Watches"), items: [
  item(t("Needs The Aliyun Agent"), Server, ["/usr/local/share/aliyun-assist"],
    t("Only Alibaba Cloud servers with the Cloud Assistant agent installed. Other servers show Not Installed.")),
  item(t("Catches Every Client"), TerminalSquare, ["aliyun ecs RunCommand"],
    t("Commands sent from the console, the aliyun CLI or the API all run through this agent, so all of them are caught."))
] }]];

/** What the Open Ports check reads and when it alerts (see agent-security-script.ts, section 3). */
const portGroups = (): HintGroup[][] => [[{ title: t("What It Watches"), items: [
  item(t("Listening Ports"), Network, ["ss -ltn", "netstat -ltn"],
    t("Every address and port a program is waiting for connections on. A new port other machines can reach raises an alert once three reports in a row show it. Closed ports, restarts and local-only ports (127.0.0.1) do not.")),
  item(t("FTP Port 21"), LockOpen, [":21"],
    t("FTP sends passwords in plain text. While port 21 is listening the card shows a warning; it clears once FTP is closed."))
] }]];

/** While a check is off its help says so and offers the way back on. */
interface HintOff { text: string; onTurnOn?: () => void }

/**
 * Help button beside a card title; opens a modal explaining what the check covers.
 * Layout: one intro line, groups of rows (icon, name, paths as separate chips), one closing note.
 */
function SecurityHint({ id, buttonLabel, title, description, columns, noteTitle, note, off }: {
  id: string; buttonLabel: string; title: string; description: string; columns: HintGroup[][]; noteTitle: string; note: ReactNode;
  off?: HintOff | null;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  return <>
    <button ref={trigger} type="button" className="icon-button agent-security__hint-toggle"
      aria-label={buttonLabel} title={buttonLabel} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <CircleHelp aria-hidden="true" />
    </button>
    <ModalDialog id={id} open={open} labelledBy={`${id}-title`} describedBy={`${id}-description`} restoreFocusTo={trigger.current} onDismiss={close}
      dialogClassName={`agent-dialog--security-hint agent-dialog--compact${columns.length > 1 ? " agent-dialog--security-hint-wide" : ""}`}
      surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><div><h2 id={`${id}-title`}>{title}</h2></div>
        <button data-dialog-initial-focus className="icon-button" type="button" aria-label={t("Close")} onClick={close}><X aria-hidden="true" /></button></div>
      <div className="agent-security__hint">
        <p id={`${id}-description`} className="agent-security__hint-intro">{description}</p>
        {off ? <div className="agent-security__off-note" role="note">
          <CircleDashed aria-hidden="true" />
          <p><strong>{t("Turned Off For This Agent.")}</strong> {off.text}</p>
          {off.onTurnOn ? <button type="button" className="agent-security__turn-on" onClick={() => { close(); off.onTurnOn!(); }}>{t("Turn On")}</button> : null}
        </div> : null}
        <div className="agent-security__hint-columns">
          {columns.map((groups, index) => <div className="agent-security__hint-column" key={index}>
            {groups.map((group) => <section className="agent-security__hint-group" key={group.title} aria-label={group.title}>
              <h3>{group.title}</h3>
              <ul>{group.items.map(({ label, Icon, detail, sources }) => <li key={label}>
                <Icon aria-hidden="true" />
                <strong>{label}</strong>
                <div className="agent-security__hint-text">
                  {detail ? <p>{detail}</p> : null}
                  <div className="agent-security__hint-paths">{sources.map((source) => <code key={source}>{source}</code>)}</div>
                </div>
              </li>)}</ul>
            </section>)}
          </div>)}
        </div>
        <div className="agent-security__hint-note" role="note">
          <Info aria-hidden="true" />
          <p><strong>{noteTitle}.</strong> {note}</p>
        </div>
      </div>
    </ModalDialog>
  </>;
}

const WatchedFilesHelp = ({ off }: { off?: HintOff | null }) => <SecurityHint id="watched-files-hint" buttonLabel={t("Show Watched Items")} title={t("Watched For Changes")}
  description={t("Checked every minute by size, times, owner and permissions. File contents are never read. Edits raise an alert; system upgrades and tools that save the same file again do not. New secret files are searched for about once an hour.")}
  columns={watchedGroups()} off={off} noteTitle={t("Not Watched")}
  note={<>{t("App code, .env, ecosystem.config and pm2 dump files, which deploys rewrite. Add your own paths, one per line, to")} <code>/etc/server-check/extra-watch-paths</code>.{" "}
    {t("The agent only sees files its user can open, so run it as root to cover /root and other users' folders.")}</>} />;

const CloudAssistHelp = ({ off }: { off?: HintOff | null }) => <SecurityHint id="cloud-assist-hint" buttonLabel={t("Show Cloud Assistant Coverage")} title={t("Cloud Assistant Coverage")}
  description={t("Watches root commands sent through Alibaba Cloud Assistant.")} columns={cloudGroups()} off={off}
  noteTitle={t("Not Covered")} note={t("Disk snapshots and VNC console logins skip the agent. Check ActionTrail in your Alibaba Cloud account for those.")} />;

const OpenPortsHelp = ({ off }: { off?: HintOff | null }) => <SecurityHint id="open-ports-hint" buttonLabel={t("Show Open Ports Coverage")} title={t("Open Ports Coverage")}
  description={t("Checked every minute. Only reads the list of listening ports; no traffic is sent or inspected.")} columns={portGroups()} off={off}
  noteTitle={t("Not Covered")} note={t("Firewall and security group rules. A port listed here may still be blocked from the internet; check your cloud security group.")} />;

/** What each Self-Check result means (see IntegrityStatus in shared/security.ts). */
const selfCheckGroups = (): HintGroup[][] => [[{ title: t("Status"), items: [
  item(t("Verified"), CircleCheck, [], t("The installed script is the copy Server Check generated.")),
  item(t("Accepted"), CircleCheck, [], t("The installed script differs from the generated copy, but has not changed since it was first seen or acknowledged. Any later change raises an alert.")),
  item(t("Modified"), CircleX, [], t("The script changed after that. If the change is yours, acknowledge the alert to accept it.")),
  item(t("Too Many Reports"), CircleX, [], t("More than 10 reports arrived in one minute. The extra ones were refused. The server may be hacked, or someone else has its secret."))
] }]];

const SelfCheckHelp = ({ off }: { off?: HintOff | null }) => <SecurityHint id="self-check-hint" buttonLabel={t("Show Self-Check Guide")} title={t("Self-Check Guide")}
  description={t("Checks the installed script against the copy Server Check generated, every minute.")} columns={selfCheckGroups()} off={off}
  noteTitle={t("Not Tracked")} note={t("Scripts created before self-checks show this. Rotate the secret to install one that can be verified.")} />;

/** SSH Logins guide: what each IP status means and what each action does. Replaces the inline caution. */
const sshGroups = (): HintGroup[][] => [[
  { title: t("IP Status"), items: [
    item(t("Unknown"), CircleHelp, [], t("Nobody has decided on this IP yet. Its next login alerts once, then waits for you.")),
    item(t("Ack'd"), CircleCheck, [], t("Acknowledged: your team's IP. Its logins to this server never alert.")),
    item(t("Unsafe"), CircleX, [], t("You marked it unsafe. Every login from it alerts."))
  ] },
  { title: t("Actions"), items: [
    item(t("Acknowledge"), ShieldCheck, [], t("Use only for your team's IPs. Closes its open login alert.")),
    item(t("Mark Unsafe"), ShieldX, [], t("Every future login from it alerts.")),
    item(t("Remove"), Trash2, [], t("Forgets the IP. Its next login adds it back as Unknown and alerts."))
  ] }
]];

const SshLoginsHelp = ({ off }: { off?: HintOff | null }) => <SecurityHint id="ssh-logins-hint" buttonLabel={t("Show SSH Logins Guide")} title={t("SSH Logins Guide")}
  description={t("Reads SSH logins every minute. Each server keeps its own IP list.")} columns={sshGroups()} off={off}
  noteTitle={t("Start Here")} note={t("IPs from the server's SSH logs start as Unknown. Acknowledge only your team's IPs.")} />;

/** What each card's help says while its check is off. */
const OFF_TEXT: Record<SecurityCheckKey, () => string> = {
  cloud_assist: () => t("Commands are not saved. A new command raises no alert."),
  watched_files: () => t("File details are not saved. A change raises no alert."),
  listening_ports: () => t("Open ports are not saved. A new port raises no alert."),
  agent_self_check: () => t("The script is still checked every minute. A changed script raises no alert."),
  ssh_logins: () => t("Logins to this server are not saved and raise no alert.")
};

/** One check card: a big number with its label, one short detail line and an optional action. Longer text belongs in the card's help dialog. */
interface Card {
  key: string; check: SecurityCheckKey; title: string; Icon: LucideIcon; view: View;
  metric: { value: string; label: string; muted?: boolean }; detail?: ReactNode; action?: ReactNode;
}

/** Status of the SSH Logins panel: an open alert wins, then learning, then IPs left to review. */
function loginView(data: AgentSecurityResponse): View {
  if (!data.report) return idle(t("Awaiting Data"));
  const reviewCount = data.login_ips.filter(isUnreviewedLoginIp).length;
  return data.open_events.some((event) => event.incident_type === "unknown_login") ? bad(t("New IP Login"))
    : data.login_history_learned_at === null ? idle(t("Learning"))
    : reviewCount > 0 ? warn(t("Needs Review"))
    : data.login_ips.some((ip) => ip.status !== "safe") ? warn(t("Unsafe IPs Listed")) : ok(t("Known IPs Only"));
}

/** Builds the four check panels from the latest report and the open security alerts. SSH logins live in LoginIpList. */
function securityCards(data: AgentSecurityResponse): Card[] {
  const open = new Set<SecurityEventType>(data.open_events.map((event) => event.incident_type));
  const report = data.report;
  const waiting = idle(t("Awaiting Data"));
  const integrity: Card = {
    key: "integrity", check: "agent_self_check", title: t("Agent Self-Check"), Icon: ShieldCheck,
    metric: data.integrity_status === "verified" || data.integrity_status === "accepted" ? { value: t("Unchanged"), label: t("Script") }
      : data.integrity_status === "modified" ? { value: t("Changed"), label: t("Script") }
      : { value: "—", label: t("Script"), muted: true },
    view: open.has("agent_script_modified") || data.integrity_status === "modified" ? bad(t("Modified"))
      : open.has("report_flood") ? bad(t("Too Many Reports"))
      : data.integrity_status === "verified" ? ok(t("Verified"))
      : data.integrity_status === "accepted" ? ok(t("Accepted"))
      : data.integrity_status === "not_tracked" ? warn(t("Not Tracked")) : waiting,
    detail: data.integrity_status === "verified" ? t("Matches Generated Copy")
      : data.integrity_status === "accepted" ? t("Differs From Generated Copy")
      : data.integrity_status === "modified" ? t("Differs From Last Known Copy")
      : data.integrity_status === "not_tracked" ? t("Rotate Secret To Track") : undefined
  };
  const none = { value: "—", label: t("Awaiting Data"), muted: true };
  if (!report) return [
    { key: "cloud_assist", check: "cloud_assist", title: t("Cloud Assistant"), Icon: TerminalSquare, view: waiting, metric: none },
    { key: "files", check: "watched_files", title: t("Watched Files"), Icon: FileKey, view: waiting, metric: none },
    { key: "posture", check: "listening_ports", title: t("Open Ports"), Icon: Network, view: waiting, metric: none },
    integrity
  ];

  const ftpOpen = report.listening_ports.some((port) => port.endsWith(":21"));
  const files = report.watched_files;
  const systemCount = files.files.filter((file) => file.group === "system").length;
  const secretCount = files.files.length - systemCount;
  const commandEvent = data.open_events.find((event) => event.incident_type === "cloud_assist_task");
  const newCommands = (commandEvent?.details as { task_count?: unknown } | null | undefined)?.task_count;
  return [
    {
      key: "cloud_assist", check: "cloud_assist", title: t("Cloud Assistant"), Icon: TerminalSquare,
      view: open.has("cloud_assist_task") ? bad(t("Command Ran"))
        : report.cloud_assist.installed ? ok(t("No New Commands")) : { ...idle(t("Not Installed")), absent: true },
      metric: report.cloud_assist.installed ? { value: String(typeof newCommands === "number" ? newCommands : 0), label: t("New Commands") }
        : { value: "—", label: t("No Agent Found"), muted: true },
      detail: report.cloud_assist.installed ? t("{0} Before Monitoring", data.pre_monitoring_task_count) : t("Alibaba Cloud Servers Only")
    },
    {
      key: "files", check: "watched_files", title: t("Watched Files"), Icon: FileKey,
      view: open.has("file_changed") ? bad(t("Changed")) : files.files.length === 0 ? idle(t("None Found")) : ok(t("Unchanged")),
      metric: { value: String(files.files.length), label: t("Files Watched") },
      action: files.files.length ? <WatchedFilesButton files={files.files} changes={openFileChanges(data.open_events)}
        checkedAt={report.received_at} scannedAt={files.scanned_at} /> : undefined,
      detail: secretCount ? t("{0} System · {1} Secret", systemCount, secretCount) : t("{0} System · No Secret Files Found", systemCount)
    },
    {
      key: "posture", check: "listening_ports", title: t("Open Ports"), Icon: Network,
      view: open.has("listening_ports_changed") ? bad(t("Ports Changed"))
        : ftpOpen ? warn(t("FTP Open")) : ok(t("No Changes")),
      metric: { value: String(report.listening_ports.length), label: t("Listening Ports") },
      detail: <>{t("FTP Port 21")} <span className={ftpOpen ? "agent-security__detail-bad" : undefined}>{ftpOpen ? t("Open") : t("Closed")}</span></>,
      action: report.listening_ports.length ? <ListeningPortsButton listeners={report.listening_ports} processes={report.port_processes} checkedAt={report.received_at} /> : undefined
    },
    integrity
  ];
}

/**
 * The four machine checks beside Access (SSH logins). A check that is off shows no data, because the server saves none;
 * only Agent Self-Check keeps its result. A check just turned on waits for its first report.
 */
function SecurityGroups({ agentId, data, canManage, onChanged, onTurnOn }: {
  agentId: string; data: AgentSecurityResponse; canManage: boolean; onChanged: () => void; onTurnOn?: () => void;
}) {
  const checks = data.checks ?? DEFAULT_SECURITY_CHECKS;
  const offNote = (check: SecurityCheckKey): HintOff | null => checks[check] ? null : { text: OFF_TEXT[check](), onTurnOn };
  const cards = securityCards(data).map((card): Card => {
    if (checks[card.check]) return data.awaiting_checks.includes(card.check)
      ? { ...card, view: idle(t("Awaiting Data")), metric: { value: "—", label: t("Awaiting Data"), muted: true }, detail: undefined, action: undefined } : card;
    if (card.check === "agent_self_check") return { ...card, view: off(), metric: { ...card.metric, muted: true }, detail: t("Recorded, No Alerts") };
    return { ...card, view: off(), metric: { value: "—", label: t("Not Saved"), muted: true }, detail: t("No Alerts While Off"), action: undefined };
  });
  const login = checks.ssh_logins ? loginView(data) : off();
  return <div className="agent-health-checks__panels">
    <section className="agent-security__group" aria-label={t("Server Integrity")}>
      <div className="agent-security__checks">
        {cards.map(({ key, check, title, Icon, view, metric, detail, action }) => {
          const isOff = !checks[check];
          const turnOn = isOff && onTurnOn ? <button type="button" className="button button--secondary agent-security__turn-on-button" onClick={onTurnOn}>
            <Power aria-hidden="true" />{t("Turn On")}</button> : null;
          return <section className={`agent-security__check agent-security__check--${view.tone}${isOff ? " agent-security__check--off" : view.absent ? " agent-security__check--absent" : ""}`}
            key={key} aria-labelledby={`agent-security-${key}-title`}>
            <header className="agent-security__check-head">
              <span className="agent-security__check-icon" aria-hidden="true"><Icon /></span>
              <h4 id={`agent-security-${key}-title`}>{title}</h4>
              {key === "files" ? <WatchedFilesHelp off={offNote("watched_files")} /> : key === "cloud_assist" ? <CloudAssistHelp off={offNote("cloud_assist")} />
                : key === "posture" ? <OpenPortsHelp off={offNote("listening_ports")} /> : <SelfCheckHelp off={offNote("agent_self_check")} />}
            </header>
            <span className={`status status--${view.tone} agent-security__check-status`}><view.Icon aria-hidden="true" />{view.label}</span>
            <p className={`agent-security__metric${metric.muted ? " agent-security__metric--muted" : ""}`}><strong>{metric.value}</strong><span>{metric.label}</span></p>
            {detail ? <p className="agent-security__detail">{detail}</p> : null}
            {action || turnOn ? <div className="agent-security__check-actions">{action}{turnOn}</div> : null}
          </section>;
        })}
      </div>
    </section>
    <section className={`agent-security__group agent-security__group--access agent-security__group--${login.tone}`} aria-label={t("Access")}>
      <LoginIpList agentId={agentId} loginIps={data.login_ips} learnedAt={data.login_history_learned_at} reporting={data.report !== null} canManage={canManage} onChanged={onChanged}
        status={login} lastLogin={data.report?.logins.at(-1) ?? null} offBar={checks.ssh_logins ? null : <OffBar onTurnOn={onTurnOn} />}
        help={<SshLoginsHelp off={offNote("ssh_logins")} />} />
    </section>
  </div>;
}

/**
 * @param onAlertsChanged Runs after an alert or login IP is reviewed, so the page's agent status follows at once.
 * @param onTurnOn Opens Manage on its Checks tab; shown on checks that are off when the user may edit the agent.
 */
export function AgentSecurity({ agentId, canManage, onAlertsChanged, onTurnOn }: {
  agentId: string; canManage: boolean; onAlertsChanged?: () => void; onTurnOn?: () => void;
}) {
  const load = useCallback(() => apiFetch<AgentSecurityResponse>(`/api/v1/agents/${agentId}/security`), [agentId]);
  const resource = useApiResource<AgentSecurityResponse>(`agent-security:${agentId}`, load, { refreshIntervalMs: FAST_REFRESH_INTERVAL_MS });
  const data = resource.data;
  const changed = () => { resource.reload(); onAlertsChanged?.(); };
  return (
    <section className="agent-health-checks agent-security" aria-labelledby="agent-security-title">
      <div className="section-heading"><div><h2 id="agent-security-title">{t("Security Checks")}</h2>
        <p>{t("Read-only checks from agent 1.6.0. Security alerts stay open until someone acknowledges them.")}</p></div>
        {data?.report ? <span className="field__help agent-security__reported">{t("Last Report")}: <time dateTime={new Date(data.report.received_at).toISOString()}>{formatDateTime(data.report.received_at)}</time></span> : null}</div>
      {!data && resource.status === "loading" ? <div className="agent-security__state"><InlineLoader label={t("Loading Security Checks…")} /></div> : null}
      {!data && resource.status === "error" ? <div className="form-banner form-banner--error agent-security__notice agent-security__load-error" role="alert">
        <CircleX aria-hidden="true" />
        <div><strong>{t("Security Checks Unavailable")}</strong>
          <p>{t("The server could not load this agent's security checks. Monitoring keeps running; only this view is affected.")}</p>
          {resource.error?.message ? <p className="agent-security__error-detail">{t("Details")}: {resource.error.message}</p> : null}</div>
        <button type="button" className="button button--secondary" onClick={resource.reload}><RotateCw aria-hidden="true" />{t("Try Again")}</button>
      </div> : null}
      {data && resource.error && resource.refreshFailures > 0 ? <div className="form-banner form-banner--warning agent-security__notice agent-security__load-error" role="status">
        <CircleAlert aria-hidden="true" />
        <div><strong>{t("Showing Older Results")}</strong>
          <p>{resource.fetchedAt ? t("Could not refresh. These results are from {0}.", formatDateTime(resource.fetchedAt)) : t("Could not refresh these results.")}</p></div>
        <button type="button" className="button button--secondary" onClick={resource.reload}><RotateCw aria-hidden="true" />{t("Try Again")}</button>
      </div> : null}
      {data && !data.report ? <div className="form-banner form-banner--warning agent-security__notice" role="note">
        <strong>{t("Needs Agent 1.6.0")}</strong>
        <p>{t("This server runs an older agent. Rotate the secret and install the new script to turn on security checks.")}</p>
      </div> : null}
      {data ? <SecurityAlerts agentId={agentId} events={data.open_events} canManage={canManage} onChanged={changed} /> : null}
      {data ? <SecurityGroups agentId={agentId} data={data} canManage={canManage} onChanged={changed} onTurnOn={canManage ? onTurnOn : undefined} /> : null}
    </section>
  );
}
