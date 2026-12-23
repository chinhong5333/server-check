import { ArrowLeft, Link2 } from "lucide-react";
import { useCallback, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { agentSetupSettingsSchema, MAX_INSTALL_LINK_MINUTES, type AgentSetupSettings } from "../../shared/contracts";
import { hasPermission } from "../../shared/permissions";
import { apiFetch } from "../api";
import { useAuth } from "../auth/AuthProvider";
import { ErrorState, InlineLoader, PageSkeleton } from "../components/Feedback";
import { useToast } from "../components/ToastProvider";
import { useApiResource } from "../hooks/useApiResource";
import { t } from "../i18n";

const ENDPOINT = "/api/v1/settings/agent-setup";
const SUGGESTED_MINUTES = [5, 10, 15, 30, 60];

/** Platform setting for the agent setup window: how long a one-time install link works. */
export function AgentSetupSettingsPage() {
  const { user } = useAuth();
  const loadSettings = useCallback(() => apiFetch<AgentSetupSettings>(ENDPOINT), []);
  const resource = useApiResource("agent-setup-settings", loadSettings);

  return (
    <div className="page-stack">
      <div className="settings-page-intro">
      {hasPermission(user, "view_projects") && <Link className="back-link" to="/projects"><ArrowLeft aria-hidden="true" />{" "}{t("Back To Projects")}</Link>}
      <header className="page-header">
        <div>
          <p className="page-context">{t("Platform")}</p>
          <h1>{t("Agent Setup")}</h1>
          <p>{t("Settings for installing agents on servers.")}</p>
        </div>
        <Link2 aria-hidden="true" />
      </header>
      </div>

      {resource.status === "loading" ? <PageSkeleton rows={2} /> : resource.status === "error" || !resource.data ? (
        <ErrorState title={t("Couldn't Load Platform Settings")} message={resource.error?.message ?? t("Try again.")} onRetry={resource.reload} />
      ) : <InstallLinkForm savedMinutes={resource.data.install_link_ttl_minutes} />}
    </div>
  );
}

function InstallLinkForm({ savedMinutes }: { savedMinutes: number }) {
  const { showToast } = useToast();
  const [saved, setSaved] = useState(savedMinutes);
  const [text, setText] = useState(String(savedMinutes));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const minutes = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  const valid = agentSetupSettingsSchema.safeParse({ install_link_ttl_minutes: minutes }).success;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true); setError(null);
    try {
      await apiFetch<void>(ENDPOINT, { method: "PATCH", body: JSON.stringify({ install_link_ttl_minutes: minutes }) });
      setSaved(minutes);
      showToast({ tone: "success", message: t("Link expiry saved.") });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("The link expiry could not be saved. Try again."));
    } finally { setSaving(false); }
  };

  return (
    <section className="form-surface account-password" aria-labelledby="install-link-title">
      <div className="section-heading"><div><h2 id="install-link-title">{t("One-Line Install Link")}</h2>
        <p>{t("Each link works once. An unused link stops working after this time.")}</p></div></div>
      <form className="form-grid" onSubmit={(event) => void submit(event)}>
        <div className="field field--wide"><label htmlFor="install-link-minutes">{t("Link Expires After (Minutes)")}</label>
          <input id="install-link-minutes" inputMode="numeric" autoComplete="off" maxLength={6} value={text} disabled={saving}
            aria-invalid={!valid} aria-describedby="install-link-help" onChange={(event) => setText(event.target.value)} />
          <div className="agent-security__files-filters install-link-suggestions" role="group" aria-label={t("Suggested Times")}>
            {SUGGESTED_MINUTES.map((option) => <button key={option} className="agent-security__files-filter" type="button" disabled={saving}
              aria-pressed={minutes === option} onClick={() => setText(String(option))}>{t("{0} minutes", option)}</button>)}
          </div>
          <span className={`field__help${valid ? "" : " field__help--error"}`} id="install-link-help" role={valid ? undefined : "alert"}>
            {valid ? t("Applies to new links only.") : t("Enter a whole number from 1 to {0}.", MAX_INSTALL_LINK_MINUTES)}</span></div>
        {error ? <p className="field__help field__help--error field--wide" role="alert">{error}</p> : null}
        <div className="field--wide teams-actions"><button className="button button--primary" type="submit" disabled={saving || !valid || minutes === saved}>
          {saving ? <InlineLoader label={t("Saving")} /> : t("Save")}</button></div>
      </form>
    </section>
  );
}
