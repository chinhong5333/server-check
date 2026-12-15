import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { changePasswordBodySchema } from "../../shared/contracts";
import { hasPermission } from "../../shared/permissions";
import { ApiError, apiFetch } from "../api";
import { useAuth } from "../auth/AuthProvider";
import { InlineLoader } from "../components/Feedback";
import { useToast } from "../components/ToastProvider";
import { t } from "../i18n";

/** Change Password page. With `required`, it is the only screen a user sees until they replace a reset or flagged password. */
export function AccountPage({ required = false }: { required?: boolean }) {
  const { user, restore, logout } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const input = changePasswordBodySchema.safeParse({ current_password: currentPassword, new_password: newPassword });
    if (!input.success || newPassword !== confirmation) {
      setError(newPassword !== confirmation ? t("The new passwords do not match.") : t("Use a different password with 8–128 characters, uppercase, lowercase, a number, and a symbol."));
      return;
    }
    setPending(true);
    setError(null);
    try {
      await apiFetch<void>("/api/v1/auth/password", { method: "POST", body: JSON.stringify(input.data) });
      setCurrentPassword(""); setNewPassword(""); setConfirmation("");
      await restore();
      showToast({ tone: "success", message: t("Password changed. Sign in with your new password.") });
      navigate("/login", { replace: true });
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t("The password could not be changed. Try again."));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="page-stack">
      <div className="settings-page-intro">
      {!required && hasPermission(user, "view_projects") && <Link className="back-link" to="/projects"><ArrowLeft aria-hidden="true" />{" "}{t("Back To Projects")}</Link>}
      <header className="page-header"><div><h1>{t("Change Password")}</h1><p>{user?.email}</p></div></header>
      </div>
      <section className="form-surface account-password" aria-labelledby="change-password-title">
        <div className="section-heading"><div><h2 id="change-password-title">{t("Change Password")}</h2>
          <p>{t("Changing your password signs you out on every device.")}</p></div></div>
        {required && <div className="form-banner form-banner--warning" role="note">
          <strong>{t("Password Change Required")}</strong>
          <p>{t("An administrator requires you to choose a new password before you continue.")}</p>
        </div>}
        <form className="form-grid" onSubmit={(event) => void submit(event)}>
          <div className="field field--wide"><label htmlFor="current-password">{t("Current Password")}</label>
            <input id="current-password" type="password" autoComplete="current-password" required maxLength={1024}
              aria-describedby={error ? "password-change-error" : undefined}
              value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} /></div>
          <div className="field"><label htmlFor="new-password">{t("New Password")}</label>
            <input id="new-password" type="password" autoComplete="new-password" required minLength={8} maxLength={128}
              aria-describedby={error ? "new-password-help password-change-error" : "new-password-help"} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} />
            <span className="field__help" id="new-password-help">{t("Use 8–128 characters with uppercase, lowercase, a number, and a symbol.")}</span></div>
          <div className="field"><label htmlFor="confirm-password">{t("Confirm New Password")}</label>
            <input id="confirm-password" type="password" autoComplete="new-password" required maxLength={128}
              aria-describedby={error ? "password-change-error" : undefined}
              value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /></div>
          {error ? <p ref={errorRef} tabIndex={-1} id="password-change-error" className="field__help field__help--error field--wide" role="alert">{error}</p> : null}
          <div className="field--wide teams-actions"><button className="button button--primary" disabled={pending} type="submit">
            {pending ? <InlineLoader label={t("Changing Password")} /> : t("Change Password")}</button>
            {required && <button className="button button--secondary" disabled={pending} type="button" onClick={() => void logout().then(() => navigate("/login", { replace: true }))}>{t("Sign Out")}</button>}</div>
        </form>
      </section>
    </div>
  );
}
