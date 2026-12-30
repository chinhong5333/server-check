import { ShieldOff, X } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { apiFetch } from "../api";
import { ModalDialog } from "./ModalDialog";
import { t } from "../i18n";

/** Turns two-factor sign-in off for a team member who lost their authenticator app and recovery codes. */
export function ResetMemberTwoFactorButton({ member, onSaved }: {
  member: { id: string; email: string }; onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const prefix = `reset-two-factor-${member.id}`;
  function close() {
    if (busy) return;
    setOpen(false); setCurrentPassword(""); setError("");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      await apiFetch(`/api/v1/admins/${encodeURIComponent(member.id)}/two-factor-reset`, { method: "POST", body: JSON.stringify({ current_password: currentPassword }) });
      setBusy(false); setOpen(false); setCurrentPassword(""); onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("Could not reset two-factor sign-in."));
      setBusy(false);
    }
  }
  return <>
    <button ref={trigger} type="button" className="icon-button icon-button--danger" aria-label={t("Reset Two-Factor Sign-In For {0}", member.email)} title={t("Reset Two-Factor Sign-In")} aria-haspopup="dialog" onClick={() => setOpen(true)}><ShieldOff aria-hidden="true" /></button>
    <ModalDialog id={prefix} open={open} labelledBy={`${prefix}-title`} describedBy={`${prefix}-description`} restoreFocusTo={trigger.current} onDismiss={close} dialogClassName="agent-dialog--project-rename" surfaceClassName="agent-dialog__surface form-surface account-password">
      <div className="section-heading"><div><h2 id={`${prefix}-title`}>{t("Reset Two-Factor Sign-In")}</h2><p>{member.email}</p></div>
        <button type="button" className="icon-button" aria-label={t("Close Two-Factor Reset")} disabled={busy} onClick={close}><X aria-hidden="true" /></button></div>
      <form className="two-factor-form" onSubmit={(event) => void submit(event)}>
        <p id={`${prefix}-description`}>{t("Use this when they lost their phone and recovery codes. It signs them out everywhere, and their password alone signs them in until they set it up again. Confirm the request came from them first.")}</p>
        <div className="field"><label htmlFor={`${prefix}-current`}>{t("Your Current Password")}</label>
          <input data-dialog-initial-focus id={`${prefix}-current`} type="password" autoComplete="current-password" maxLength={1024} required disabled={busy} aria-invalid={error ? "true" : undefined} aria-describedby={error ? `${prefix}-error` : undefined} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} />
          {error && <span role="alert" className="field__help field__help--error" id={`${prefix}-error`}>{error}</span>}</div>
        <div className="teams-actions"><button type="button" className="button button--secondary" disabled={busy} onClick={close}>{t("Cancel")}</button>
          <button type="submit" className="button button--danger" disabled={busy}>{busy ? t("Saving…") : t("Reset Two-Factor Sign-In")}</button></div>
      </form>
    </ModalDialog>
  </>;
}
