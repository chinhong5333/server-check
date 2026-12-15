import { KeyRound, X } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { resetMemberPasswordBodySchema } from "../../shared/contracts";
import { apiFetch } from "../api";
import { ModalDialog } from "./ModalDialog";
import { t } from "../i18n";

/** Sets a temporary password for another team member, signs them out, and requires a new password at next sign-in. */
export function ResetMemberPasswordButton({ member, onSaved }: {
  member: { id: string; email: string }; onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [temporaryPassword, setTemporaryPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const prefix = `reset-password-${member.id}`;
  function close() {
    if (busy) return;
    setOpen(false); setTemporaryPassword(""); setConfirmation(""); setCurrentPassword(""); setError("");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const parsed = resetMemberPasswordBodySchema.safeParse({ temporary_password: temporaryPassword, current_password: currentPassword });
    if (!parsed.success || temporaryPassword !== confirmation) {
      setError(temporaryPassword !== confirmation ? t("The passwords do not match.") : t("Use an 8–128 character temporary password with uppercase, lowercase, a number, and a symbol, and enter your current password."));
      return;
    }
    setBusy(true); setError("");
    try {
      await apiFetch(`/api/v1/admins/${encodeURIComponent(member.id)}/password-reset`, { method: "POST", body: JSON.stringify(parsed.data) });
      setBusy(false); setOpen(false); setTemporaryPassword(""); setConfirmation(""); setCurrentPassword(""); onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("Could not reset the password."));
      setBusy(false);
    }
  }
  return <>
    <button ref={trigger} type="button" className="icon-button" aria-label={t("Reset Password For {0}", member.email)} title={t("Reset Password")} aria-haspopup="dialog" onClick={() => setOpen(true)}><KeyRound aria-hidden="true" /></button>
    <ModalDialog id={prefix} open={open} labelledBy={`${prefix}-title`} describedBy={`${prefix}-description`} restoreFocusTo={trigger.current} onDismiss={close} surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><div><h2 id={`${prefix}-title`}>{t("Reset Password")}</h2><p>{member.email}</p></div>
        <button type="button" className="icon-button" aria-label={t("Close Password Reset")} disabled={busy} onClick={close}><X aria-hidden="true" /></button></div>
      <form className="form-grid" onSubmit={(event) => void submit(event)}>
        <p className="field--wide" id={`${prefix}-description`}>{t("This signs them out on every device. They sign in with the temporary password and must choose a new one before doing anything else.")}</p>
        <div className="field"><label htmlFor={`${prefix}-temporary`}>{t("Temporary Password")}</label>
          <input data-dialog-initial-focus id={`${prefix}-temporary`} type="password" autoComplete="new-password" minLength={8} maxLength={128} required disabled={busy} value={temporaryPassword} onChange={(event) => setTemporaryPassword(event.target.value)} />
          <span className="field__help">{t("Use 8–128 characters with uppercase, lowercase, a number, and a symbol.")}</span></div>
        <div className="field"><label htmlFor={`${prefix}-confirm`}>{t("Confirm Temporary Password")}</label>
          <input id={`${prefix}-confirm`} type="password" autoComplete="new-password" minLength={8} maxLength={128} required disabled={busy} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></div>
        <div className="field field--wide"><label htmlFor={`${prefix}-current`}>{t("Your Current Password")}</label>
          <input id={`${prefix}-current`} type="password" autoComplete="current-password" maxLength={1024} required disabled={busy} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} />
          <span className="field__help">{t("Share the temporary password through a secure channel.")}</span></div>
        {error && <p role="alert" className="field--wide field__help--error">{error}</p>}
        <div className="teams-actions field--wide"><button type="button" className="button button--secondary" disabled={busy} onClick={close}>{t("Cancel")}</button>
          <button type="submit" className="button button--primary" disabled={busy}>{busy ? t("Saving…") : t("Reset Password")}</button></div>
      </form>
    </ModalDialog>
  </>;
}
