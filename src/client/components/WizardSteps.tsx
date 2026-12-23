import { Check, CircleCheck, type LucideIcon } from "lucide-react";
import type { CSSProperties } from "react";
import { t } from "../i18n";

export interface WizardStep { title: string; hint?: string; icon?: LucideIcon }

/**
 * Numbered progress for a multi-step modal; finished steps show a check. Shares the Agent Register step styling.
 * `bar` draws one short segment per step with the current step named underneath, for narrow single-column modals.
 */
export function WizardSteps({ steps, current, label, variant = "chevron" }: {
  steps: readonly WizardStep[]; current: number; label: string; variant?: "chevron" | "bar";
}) {
  if (variant === "bar") {
    // Each step names itself: done steps show a tick, the current and later ones their number. Same look as the Manage tabs.
    return <ol className="step-tabs" aria-label={label} style={{ "--wizard-steps": steps.length } as CSSProperties}>
      {steps.map((step, index) => {
        const state = index < current ? "done" : index === current ? "current" : "upcoming";
        return <li key={step.title} className="step-tabs__item" aria-current={state === "current" ? "step" : undefined} data-state={state}>
          {state === "done" ? <CircleCheck aria-hidden="true" /> : <span className="step-tabs__number" aria-hidden="true">{index + 1}</span>}
          {step.icon ? <step.icon aria-hidden="true" className="step-tabs__icon" /> : null}
          <span className="step-tabs__label">{step.title}</span>
          {state === "done" ? <span className="visually-hidden"> ({t("Done")})</span> : null}
        </li>;
      })}
    </ol>;
  }
  return <ol className="agent-setup-steps wizard-steps" aria-label={label} style={{ "--wizard-steps": steps.length } as CSSProperties}>
    {steps.map((step, index) => <li key={step.title} aria-current={index === current ? "step" : undefined}
      data-state={index < current ? "done" : index === current ? "current" : "upcoming"}>
      <span className="agent-setup-steps__marker" aria-hidden="true">{index < current ? <Check /> : index + 1}</span>
      <span className="agent-setup-steps__text"><strong>{step.title}</strong>{step.hint ? <small>{step.hint}</small> : null}</span>
    </li>)}
  </ol>;
}
