import { BellOff, CheckCheck, CircleX, RotateCw, ShieldCheck, X } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import type { AgentSecurityResponse, LoginIpDecision, SecurityEventType } from "../../shared/security";
import { apiFetch } from "../api";
import { formatDateTime } from "../lib/format";
import { t } from "../i18n";
import { LoginIpSourceDialog } from "./LoginIpSourceDialog";
import { ModalDialog } from "./ModalDialog";
import { useToast } from "./ToastProvider";

type SecurityEvent = AgentSecurityResponse["open_events"][number];

export function securityEventTitle(type: SecurityEventType): string {
  const titles: Record<SecurityEventType, string> = {
    cloud_assist_task: t("Cloud Assistant Command Ran"), unknown_login: t("Login From New IP"),
    file_changed: t("Watched File Changed"), listening_ports_changed: t("Listening Ports Changed"),
    agent_script_modified: t("Agent Script Modified"), report_flood: t("Too Many Reports")
  };
  return titles[type];
}

/** What happens after acknowledging, per alert type. */
function nextTime(type: SecurityEventType): string {
  const lines: Record<SecurityEventType, string> = {
    agent_script_modified: t("Trusts the script as it is on the server now. A new alert opens only if it changes again."),
    cloud_assist_task: t("A new alert opens if another Cloud Assistant command runs."),
    file_changed: t("A new alert opens if a watched file changes again."),
    listening_ports_changed: t("A new alert opens if another new port opens to the network."),
    report_flood: t("A new alert opens if too many reports arrive again."),
    unknown_login: t("A new alert opens on the next login from an IP that is not acknowledged.")
  };
  return lines[type];
}

function loginIps(event: SecurityEvent): string[] {
  const ips = (event.details as { ips?: unknown } | null)?.ips;
  return Array.isArray(ips) ? ips.filter((ip): ip is string => typeof ip === "string") : [];
}

function AcknowledgeButton({ agentId, event, onDone }: { agentId: string; event: SecurityEvent; onDone: () => void }) {
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [decision, setDecision] = useState<LoginIpDecision | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const prefix = `acknowledge-${event.id}`;
  const ips = event.incident_type === "unknown_login" ? loginIps(event) : [];
  function close() {
    if (busy) return;
    setOpen(false); setDecision(null); setError("");
  }
  async function submit(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      const chosen = ips.length ? decision : null;
      const result = await apiFetch<{ login_ip_count: number }>(`/api/v1/agents/${agentId}/incidents/${encodeURIComponent(event.id)}/acknowledge`,
        { method: "POST", body: JSON.stringify({ login_ip_decision: chosen }) });
      setBusy(false); setOpen(false); setDecision(null);
      const count = result.login_ip_count;
      showToast({ tone: "success", message: count === 0 || chosen === null ? t("Alert acknowledged.")
        : chosen === "safe" ? (count === 1 ? t("Alert and 1 IP address acknowledged.") : t("Alert and {0} IP addresses acknowledged.", count))
        : (count === 1 ? t("Alert acknowledged. 1 IP address marked unsafe.") : t("Alert acknowledged. {0} IP addresses marked unsafe.", count)) });
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("Could not acknowledge the alert."));
      setBusy(false);
    }
  }
  return <>
    <button ref={trigger} type="button" className="button button--secondary agent-security__ack" aria-haspopup="dialog" onClick={() => setOpen(true)}
      aria-label={t("Acknowledge {0}", securityEventTitle(event.incident_type))}><CheckCheck aria-hidden="true" />{t("Acknowledge")}</button>
    <ModalDialog id={prefix} open={open} labelledBy={`${prefix}-title`} describedBy={`${prefix}-description`} restoreFocusTo={trigger.current}
      onDismiss={close} dialogClassName="agent-dialog--compact" surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><h2 id={`${prefix}-title`}>{t("Acknowledge Alert")}</h2>
        <button type="button" className="icon-button" aria-label={t("Close Acknowledge Alert")} disabled={busy} onClick={close}><X aria-hidden="true" /></button></div>
      <form className="form-grid" onSubmit={(formEvent) => void submit(formEvent)}>
        <div className="field--wide agent-security__ack-summary">
          <span className="agent-security__ack-icon" aria-hidden="true"><CircleX /></span>
          <div><strong>{securityEventTitle(event.incident_type)}</strong>
            <p>{event.probable_cause}</p>
            <small>{t("Opened {0}", formatDateTime(event.opened_at))}</small></div>
        </div>
        <div className="confirm-step__message field--wide" id={`${prefix}-description`}>
          <p className="confirm-step__lead">{t("Check what happened on the server first, then acknowledge.")}</p>
          <ul className="confirm-step__points">
            <li><BellOff aria-hidden="true" />{t("Closes this alert and cancels its Telegram messages that are not sent yet.")}</li>
            <li><RotateCw aria-hidden="true" />{nextTime(event.incident_type)}</li>
          </ul>
        </div>
        {ips.length ? <fieldset className="field--wide agent-security__decision">
          <legend>{t("What Are These IPs?")} <code>{ips.join(", ")}</code></legend>
          {([
            ["safe", t("Acknowledge IP"), t("My team. Future logins from these IPs to this server will not alert.")],
            ["unsafe", t("Mark Unsafe"), t("Not us. Every login from these IPs will raise an alert.")],
            [null, t("Decide Later"), t("Close this alert only. The next login from these IPs alerts again.")]
          ] as const).map(([value, title, help]) => <label key={title} className="agent-security__trust">
            <input type="radio" name={`${prefix}-decision`} checked={decision === value} disabled={busy}
              data-dialog-initial-focus={value === null ? true : undefined} onChange={() => setDecision(value)} />
            <span><strong>{title}</strong><small className="field__help">{help}</small></span>
          </label>)}
        </fieldset> : null}
        {error && <p role="alert" className="field--wide field__help--error">{error}</p>}
        <div className="teams-actions field--wide agent-security__ack-actions"><button type="button" className="button button--secondary" disabled={busy} onClick={close}>{t("Cancel")}</button>
          <button type="submit" className="button button--primary" disabled={busy} data-dialog-initial-focus={ips.length ? undefined : true}>
            <CheckCheck aria-hidden="true" />{busy ? t("Saving…") : t("Acknowledge")}</button></div>
      </form>
    </ModalDialog>
  </>;
}

/** The common case: the new IP is the team's. Asks for its source (optional), then acknowledges every IP in the alert and closes it. */
function MarkSafeButton({ agentId, event, onDone }: { agentId: string; event: SecurityEvent; onDone: () => void }) {
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const ips = loginIps(event);
  async function markSafe(source: string) {
    await apiFetch(`/api/v1/agents/${agentId}/incidents/${encodeURIComponent(event.id)}/acknowledge`,
      { method: "POST", body: JSON.stringify({ login_ip_decision: "safe", ...(source ? { login_ip_label: source } : {}) }) });
    setOpen(false);
    showToast({ tone: "success", message: ips.length === 1 ? t("{0} acknowledged. Its alert is closed.", ips[0]!)
      : t("{0} IP addresses acknowledged. The alert is closed.", ips.length) });
    onDone();
  }
  return <><button ref={trigger} type="button" className="button button--primary" aria-haspopup="dialog" onClick={() => setOpen(true)}
    aria-label={ips.length === 1 ? t("Acknowledge IP {0}", ips[0]!) : t("Acknowledge IP: {0}", ips.join(", "))}>
    <ShieldCheck aria-hidden="true" />{t("Acknowledge IP")}</button>
    <LoginIpSourceDialog id={`acknowledge-ip-${event.id}`} open={open} title={t("Acknowledge IP")} ips={ips} restoreFocusTo={trigger.current}
      lead={t("Future logins from it to this server will not alert.")} submit={{ label: t("Acknowledge IP"), icon: <ShieldCheck aria-hidden="true" /> }}
      onSubmit={markSafe} onClose={() => setOpen(false)} /></>;
}

/** Open security alerts, one compact row each (icon, title, cause, times, actions); each stays until someone acknowledges it. */
export function SecurityAlerts({ agentId, events, canManage, onChanged }: {
  agentId: string; events: SecurityEvent[]; canManage: boolean; onChanged: () => void;
}) {
  if (!events.length) return null;
  return <div className="agent-security__alerts" role="alert">
    <span className="visually-hidden">{events.length === 1 ? t("1 Security Alert Needs Review") : t("{0} Security Alerts Need Review", events.length)}</span>
    <ul className="agent-security__alert-list">
      {events.map((event) => <li key={event.id}>
        <CircleX className="agent-security__alert-icon" aria-hidden="true" />
        <div className="agent-security__alert-text"><strong>{securityEventTitle(event.incident_type)}</strong>
          <span>{event.probable_cause}</span>
          {event.incident_type === "unknown_login" && loginIps(event).length ? <span className="agent-security__alert-ips">
            {loginIps(event).map((ip) => <code key={ip}>{ip}</code>)}</span> : null}</div>
        <p className="agent-security__alert-times"><span>{t("Opened {0}", formatDateTime(event.opened_at))}</span>
          <span>{t("Last Seen {0}", formatDateTime(event.updated_at))}</span></p>
        {canManage ? <div className="agent-security__alert-actions">
          {event.incident_type === "unknown_login" && loginIps(event).length ? <MarkSafeButton agentId={agentId} event={event} onDone={onChanged} /> : null}
          <AcknowledgeButton agentId={agentId} event={event} onDone={onChanged} />
        </div> : null}
      </li>)}
    </ul>
  </div>;
}
