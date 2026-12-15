import { CheckCheck, CircleX, ShieldCheck, X } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import type { AgentSecurityResponse, LoginIpDecision, SecurityEventType } from "../../shared/security";
import { apiFetch } from "../api";
import { formatDateTime } from "../lib/format";
import { t } from "../i18n";
import { ModalDialog } from "./ModalDialog";
import { useToast } from "./ToastProvider";

type SecurityEvent = AgentSecurityResponse["open_events"][number];

export function securityEventTitle(type: SecurityEventType): string {
  const titles: Record<SecurityEventType, string> = {
    cloud_assist_task: t("Cloud Assistant Command Ran"), unknown_login: t("Login From New IP"),
    file_changed: t("Watched File Changed"), listening_ports_changed: t("Listening Ports Changed"),
    agent_script_modified: t("Agent Script Modified")
  };
  return titles[type];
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
        : chosen === "safe" ? (count === 1 ? t("Alert acknowledged. 1 IP address marked safe.") : t("Alert acknowledged. {0} IP addresses marked safe.", count))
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
      <div className="section-heading"><div><h2 id={`${prefix}-title`}>{t("Acknowledge Alert")}</h2><p>{securityEventTitle(event.incident_type)}</p></div>
        <button type="button" className="icon-button" aria-label={t("Close Acknowledge Alert")} disabled={busy} onClick={close}><X aria-hidden="true" /></button></div>
      <form className="form-grid" onSubmit={(formEvent) => void submit(formEvent)}>
        <p className="field--wide" id={`${prefix}-description`}>{t("This closes the alert. Only acknowledge it after you have checked what happened; a new alert opens if the activity happens again.")}</p>
        {ips.length ? <fieldset className="field--wide agent-security__decision">
          <legend>{t("What Are These IPs?")} <code>{ips.join(", ")}</code></legend>
          {([
            ["safe", t("Mark Safe"), t("My team. Future logins from these IPs will not alert on any server in this project.")],
            ["unsafe", t("Mark Unsafe"), t("Not us. Every login from these IPs will raise an alert.")],
            [null, t("Decide Later"), t("Close this alert only. The next login from these IPs alerts again.")]
          ] as const).map(([value, title, help]) => <label key={title} className="agent-security__trust">
            <input type="radio" name={`${prefix}-decision`} checked={decision === value} disabled={busy}
              data-dialog-initial-focus={value === null ? true : undefined} onChange={() => setDecision(value)} />
            <span><strong>{title}</strong><small className="field__help">{help}</small></span>
          </label>)}
        </fieldset> : null}
        {error && <p role="alert" className="field--wide field__help--error">{error}</p>}
        <div className="teams-actions field--wide"><button type="button" className="button button--secondary" disabled={busy} onClick={close}>{t("Cancel")}</button>
          <button type="submit" className="button button--primary" disabled={busy} data-dialog-initial-focus={ips.length ? undefined : true}>{busy ? t("Saving…") : t("Acknowledge")}</button></div>
      </form>
    </ModalDialog>
  </>;
}

/** One click for the common case: the new IP is the team's. Marks every IP in the alert safe and closes it. */
function MarkSafeButton({ agentId, event, onDone }: { agentId: string; event: SecurityEvent; onDone: () => void }) {
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const ips = loginIps(event);
  async function markSafe() {
    if (busy) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v1/agents/${agentId}/incidents/${encodeURIComponent(event.id)}/acknowledge`,
        { method: "POST", body: JSON.stringify({ login_ip_decision: "safe" }) });
      showToast({ tone: "success", message: ips.length === 1 ? t("{0} marked safe. Its alert is closed.", ips[0]!)
        : t("{0} IP addresses marked safe. The alert is closed.", ips.length) });
      onDone();
    } catch (cause) {
      showToast({ tone: "error", message: cause instanceof Error ? cause.message : t("Could not update this IP address.") });
      setBusy(false);
    }
  }
  return <button type="button" className="button button--primary" disabled={busy} onClick={() => void markSafe()}
    aria-label={ips.length === 1 ? t("Mark {0} Safe", ips[0]!) : t("Mark These IPs Safe")}>
    <ShieldCheck aria-hidden="true" />{busy ? t("Saving…") : t("Mark Safe")}</button>;
}

/** Open security alerts; each stays here until someone acknowledges it. */
export function SecurityAlerts({ agentId, events, canManage, onChanged }: {
  agentId: string; events: SecurityEvent[]; canManage: boolean; onChanged: () => void;
}) {
  if (!events.length) return null;
  return <div className="agent-health-checks__alert agent-security__alerts" role="alert">
    <span className="agent-health-checks__alert-icon" aria-hidden="true"><CircleX /></span>
    <div>
      <strong>{events.length === 1 ? t("1 Security Alert Needs Review") : t("{0} Security Alerts Need Review", events.length)}</strong>
      <ul className="agent-security__alert-list">
        {events.map((event) => <li key={event.id}>
          <div><strong>{securityEventTitle(event.incident_type)}</strong>
            <p>{event.probable_cause}</p>
            {event.incident_type === "unknown_login" && loginIps(event).length ? <p className="agent-security__alert-ips">
              {loginIps(event).map((ip) => <code key={ip}>{ip}</code>)}</p> : null}
            <p className="field__help agent-security__alert-times"><span>{t("Opened {0}", formatDateTime(event.opened_at))}</span>
              <span>{t("Last Seen {0}", formatDateTime(event.updated_at))}</span></p></div>
          {canManage ? <div className="agent-security__alert-actions">
            {event.incident_type === "unknown_login" && loginIps(event).length ? <MarkSafeButton agentId={agentId} event={event} onDone={onChanged} /> : null}
            <AcknowledgeButton agentId={agentId} event={event} onDone={onChanged} />
          </div> : null}
        </li>)}
      </ul>
    </div>
  </div>;
}
