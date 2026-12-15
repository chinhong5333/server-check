import { BellOff, FileClock, TriangleAlert, Users } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { apiFetch } from "../api";
import { HoldConfirmButton } from "./HoldConfirmButton";
import { ModalDialog } from "./ModalDialog";
import { t } from "../i18n";

/** Puts the agent name, in bold, where a translated sentence has {0}. */
function withName(template: string, agentName: string): ReactNode {
  const [before, after = ""] = t(template, "\u0001").split("\u0001");
  return <>{before}<strong>{agentName}</strong>{after}</>;
}

export function CancelPendingTelegram({ agentId, agentName, onCancelled }: {
  agentId: string; agentName: string; onCancelled: () => void;
}) {
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  async function cancelPending() {
    if (busy || step !== 2) return;
    setBusy(true); setError("");
    try {
      const result = await apiFetch<{ cancelled_count: number }>(`/api/v1/agents/${encodeURIComponent(agentId)}/telegram-deliveries/cancel-pending`,
        { method: "POST", body: JSON.stringify({ confirm: true }) });
      setMessage(t("{0} pending Telegram messages cancelled.", result.cancelled_count));
      setStep(0); onCancelled();
    } catch (cause) { setError(cause instanceof Error ? cause.message : t("Could not cancel pending messages.")); }
    finally { setBusy(false); }
  }
  return <>
    <button ref={trigger} type="button" className="button button--secondary pending-clear__button" aria-haspopup="dialog"
      onClick={() => { setStep(1); setError(""); setMessage(""); }}><BellOff aria-hidden="true" />{t("Clear Pending Messages")}</button>
    {message && <p role="status" className="pending-clear__status">{message}</p>}
    <ModalDialog id="cancel-pending-telegram" open={step > 0} labelledBy="cancel-pending-title"
      describedBy="cancel-pending-description" restoreFocusTo={trigger.current} surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><h2 id="cancel-pending-title">{step === 1 ? t("Clear Pending Telegram Messages") : t("Confirm Cancellation")}</h2></div>
      <div className="form-grid">
        {step === 1 ? <div id="cancel-pending-description" className="confirm-step__message field--wide">
          <p className="confirm-step__lead">{withName("Cancel every queued Telegram message for {0}?", agentName)}</p>
          <ul className="confirm-step__points">
            <li><FileClock aria-hidden="true" />{t("Delivery logs stay in History Records.")}</li>
            <li><Users aria-hidden="true" />{t("Other agents and future alerts are not affected.")}</li>
          </ul>
        </div> : <div id="cancel-pending-description" className="confirm-step__warning field--wide" role="note">
          <TriangleAlert aria-hidden="true" />
          <p><strong>{t("This cannot be undone.")}</strong> {withName("Every pending message for {0} stops retrying. A message already being sent may still arrive.", agentName)}</p>
        </div>}
        {error && <p role="alert" className="field--wide field__help--error">{error}</p>}
        <button data-dialog-initial-focus type="button" className="button button--secondary" disabled={busy} onClick={() => setStep(0)}>{t("Keep Messages")}</button>
        {step === 1 ? <button type="button" className="button button--danger" onClick={() => setStep(2)}>{t("Continue")}</button>
          : <HoldConfirmButton label={t("Confirm Clear Pending")} busy={busy} busyLabel={t("Cancelling Messages")} onConfirm={() => void cancelPending()} />}
      </div>
    </ModalDialog>
  </>;
}
