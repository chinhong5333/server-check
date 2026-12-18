import { X } from "lucide-react";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { LOGIN_IP_LABEL_MAX } from "../../shared/security";
import { t } from "../i18n";
import { ModalDialog } from "./ModalDialog";

/**
 * Asks where login IPs come from. The source is free text, always optional, and stored as the IP's label.
 * Used when acknowledging the IPs of a login alert and when editing the source in the SSH Logins list.
 * @param onSubmit Receives the trimmed text; a rejected promise keeps the dialog open and shows its message.
 */
export function LoginIpSourceDialog({ id, open, title, ips, initialSource = "", lead, submit, restoreFocusTo, onSubmit, onClose }: {
  id: string; open: boolean; title: string; ips: string[]; initialSource?: string; lead?: string;
  submit: { label: string; icon?: ReactNode }; restoreFocusTo: HTMLElement | null;
  onSubmit: (source: string) => Promise<void>; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const close = () => { if (!busy) onClose(); };
  return <ModalDialog id={id} open={open} labelledBy={`${id}-title`} restoreFocusTo={restoreFocusTo} onDismiss={close}
    dialogClassName="agent-dialog--compact agent-dialog--ip-source" surfaceClassName="agent-dialog__surface form-surface">
    <div className="section-heading"><h2 id={`${id}-title`}>{title}</h2>
      <button type="button" className="icon-button" aria-label={t("Close")} disabled={busy} onClick={close}><X aria-hidden="true" /></button></div>
    {/* Mounted only while open, so every opening starts from the saved source. */}
    {open ? <SourceForm ips={ips} initialSource={initialSource} lead={lead} submit={submit} busy={busy} setBusy={setBusy} onSubmit={onSubmit} onCancel={close} /> : null}
  </ModalDialog>;
}

function SourceForm({ ips, initialSource, lead, submit, busy, setBusy, onSubmit, onCancel }: {
  ips: string[]; initialSource: string; lead?: string; submit: { label: string; icon?: ReactNode };
  busy: boolean; setBusy: (busy: boolean) => void; onSubmit: (source: string) => Promise<void>; onCancel: () => void;
}) {
  const [source, setSource] = useState(initialSource);
  const [error, setError] = useState("");
  const field = useId();

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try { await onSubmit(source.trim()); }
    catch (cause) { setError(cause instanceof Error ? cause.message : t("Could not update this IP address.")); }
    finally { setBusy(false); }
  }

  return <form className="form-grid" onSubmit={(event) => void save(event)}>
    <p className="field--wide agent-security__source-ips">{ips.map((ip) => <code key={ip}>{ip}</code>)}</p>
    {lead ? <p className="field--wide agent-security__source-lead">{lead}</p> : null}
    <div className="field field--wide"><label htmlFor={field}>{t("Source (Optional)")}</label>
      <input id={field} data-dialog-initial-focus autoComplete="off" maxLength={LOGIN_IP_LABEL_MAX} disabled={busy} value={source}
        placeholder={t("Office, home or company name")} aria-describedby={error ? `${field}-error` : undefined} onChange={(change) => setSource(change.target.value)} /></div>
    {error ? <p role="alert" id={`${field}-error`} className="field--wide field__help--error">{error}</p> : null}
    <div className="teams-actions field--wide agent-security__ack-actions">
      <button type="button" className="button button--secondary" disabled={busy} onClick={onCancel}>{t("Cancel")}</button>
      <button type="submit" className="button button--primary" disabled={busy}>{submit.icon}{busy ? t("Saving…") : submit.label}</button>
    </div>
  </form>;
}
