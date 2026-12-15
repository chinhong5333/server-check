import { ShieldAlert, X } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { requirePasswordChangeBodySchema } from "../../shared/contracts";
import { apiFetch } from "../api";
import { ModalDialog } from "./ModalDialog";
import { t } from "../i18n";

/** Signs out every other account and requires each to choose a new password at next sign-in. */
export function RequirePasswordChangeButton({ onSaved }: { onSaved: (affectedCount: number) => void }) {
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  function close() {
    if (busy) return;
    setOpen(false); setCurrentPassword(""); setError("");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const parsed = requirePasswordChangeBodySchema.safeParse({ current_password: currentPassword });
    if (!parsed.success) { setError(t("Enter your current password.")); return; }
    setBusy(true); setError("");
    try {
      const result = await apiFetch<{ affected_count: number }>("/api/v1/admins/password-change-requirement", { method: "POST", body: JSON.stringify(parsed.data) });
      setBusy(false); setOpen(false); setCurrentPassword(""); onSaved(result.affected_count);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("Could not require a password change."));
      setBusy(false);
    }
  }
  return <>
    <button ref={trigger} type="button" className="button button--secondary" aria-haspopup="dialog" aria-controls="require-password-change-dialog" onClick={() => setOpen(true)}><ShieldAlert aria-hidden="true" />{t("Require Password Change")}</button>
    <ModalDialog id="require-password-change-dialog" open={open} labelledBy="require-password-change-title" describedBy="require-password-change-description" restoreFocusTo={trigger.current} onDismiss={close} surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><div><h2 id="require-password-change-title">{t("Require Password Change")}</h2>
        <p id="require-password-change-description">{t("Applies to every team member except you.")}</p></div>
        <button type="button" className="icon-button" aria-label={t("Close Password Change Requirement")} disabled={busy} onClick={close}><X aria-hidden="true" /></button></div>
      <form className="form-grid" onSubmit={(event) => void submit(event)}>
        <div className="field--wide form-banner form-banner--warning" role="note">
          <strong>{t("Everyone Else Is Signed Out Now")}</strong>
          <p>{t("Each member must sign in with their current password and choose a new one before doing anything else. You stay signed in; change your own password on the Change Password page.")}</p>
        </div>
        <div className="field field--wide"><label htmlFor="require-password-change-current">{t("Your Current Password")}</label>
          <input data-dialog-initial-focus id="require-password-change-current" type="password" autoComplete="current-password" maxLength={1024} required disabled={busy} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} /></div>
        {error && <p role="alert" className="field--wide field__help--error">{error}</p>}
        <div className="teams-actions field--wide"><button type="button" className="button button--secondary" disabled={busy} onClick={close}>{t("Cancel")}</button>
          <button type="submit" className="button button--primary" disabled={busy}>{busy ? t("Saving…") : t("Require Password Change")}</button></div>
      </form>
    </ModalDialog>
  </>;
}
