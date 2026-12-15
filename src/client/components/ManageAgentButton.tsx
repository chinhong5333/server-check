import { Settings, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DEFAULT_AGENT_CHECKS, type AgentEditableInput, type AgentSummary } from "../../shared/contracts";
import { DEFAULT_SECURITY_CHECKS } from "../../shared/security";
import { apiFetch } from "../api";
import { AgentForm, type SettingsSection } from "./AgentForm";
import { ModalDialog } from "./ModalDialog";
import { ErrorState, PageSkeleton } from "./Feedback";
import { t } from "../i18n";

/**
 * @param openChecks Changes each time a Turn On link asks for the modal; opens it on the Checks tab.
 */
export function ManageAgentButton({ agentId, projectId, agentName, onSaved, openChecks = 0 }: {
  agentId: string; projectId: string; agentName: string; onSaved: () => void; openChecks?: number;
}) {
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<SettingsSection>("server");
  const [settings, setSettings] = useState<AgentSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const base = `/api/v1/projects/${encodeURIComponent(projectId)}/agents`;
  useEffect(() => {
    if (openChecks === 0) return;
    setSection("checks"); setSettings(null); setError(null); setLoading(true); setOpen(true);
  }, [openChecks]);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true); setSettings(null); setError(null);
    void apiFetch<AgentSummary[]>(base, { signal: controller.signal }).then((agents) => {
      if (controller.signal.aborted) return;
      const found = agents.find((agent) => agent.id === agentId);
      if (!found) throw new Error(t("The agent is no longer available."));
      setSettings(found);
    }).catch((cause) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t("Could not load agent settings."));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, base, agentId, version]);

  async function save(values: AgentEditableInput) {
    if (saving || !settings) return;
    setSaving(true); setError(null);
    try {
      await apiFetch<void>(`${base}/${encodeURIComponent(agentId)}`, { method: "PUT", body: JSON.stringify(values) });
      setOpen(false); onSaved();
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("Could not save agent settings.")); }
    finally { setSaving(false); }
  }
  return <>
    <button ref={trigger} className="button button--secondary" type="button" aria-haspopup="dialog"
      aria-controls="manage-agent-dialog" onClick={() => { setSection("server"); setSettings(null); setError(null); setLoading(true); setOpen(true); }}><Settings aria-hidden="true" />{t("Manage")}</button>
    <ModalDialog id="manage-agent-dialog" open={open} labelledBy="manage-agent-title" dialogClassName="agent-dialog--agent-form agent-dialog--stacked"
      surfaceClassName="agent-dialog__surface form-surface" restoreFocusTo={trigger.current}>
      <div className="section-heading"><h2 id="manage-agent-title">{t("Manage {0}", agentName)}</h2>
        <button data-dialog-initial-focus className="icon-button" type="button" aria-label={t("Close Agent Settings")} disabled={saving} onClick={() => setOpen(false)}><X aria-hidden="true" /></button></div>
      {loading ? <PageSkeleton rows={3} /> : settings ? <AgentForm key={settings.id} initialValues={settings}
        checks={{ initial: settings.checks ?? { ...DEFAULT_AGENT_CHECKS }, middlewareUrlSaved: settings.health_api_url !== null,
          security: settings.security_checks ?? { ...DEFAULT_SECURITY_CHECKS } }} initialSection={section}
        submitting={saving} submitLabel={t("Save Changes")} submittingLabel={t("Saving Changes")} error={error} onSubmit={(values) => void save(values)} />
        : error ? <ErrorState title={t("Couldn't Load Agent Settings")} message={error} onRetry={() => setVersion((value) => value + 1)} /> : null}
    </ModalDialog>
  </>;
}
