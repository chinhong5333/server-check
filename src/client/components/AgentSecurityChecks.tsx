import { ChevronDown, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { SecurityChecks, SecurityCheckKey } from "../../shared/security";
import { t } from "../i18n";

/** The five security checks, in the order the agent detail page shows them. */
export const SECURITY_CHECK_OPTIONS: readonly [key: SecurityCheckKey, label: string, description: string][] = [
  ["ssh_logins", "SSH Logins", "Alerts on a login from an unknown or unsafe IP."],
  ["watched_files", "Watched Files", "Alerts when a system or secret file changes."],
  ["listening_ports", "Open Ports", "Alerts when a new port opens to the network."],
  ["cloud_assist", "Cloud Assistant", "Alerts when an Alibaba Cloud command runs as root."],
  ["agent_self_check", "Agent Self-Check", "Alerts when the installed script is changed."]
];

/** On/off switches for the security checks. Off stops alerts and saving; the agent keeps reporting, so no new script is needed. */
export function AgentSecurityChecks({ value, onChange, disabled = false, help }: {
  value: SecurityChecks; onChange: (value: SecurityChecks) => void; disabled?: boolean; help?: string;
}) {
  return (
    <fieldset className="form-section field--wide" disabled={disabled}>
      <legend>{t("Security Checks")}</legend>
      <div className="script-check-options">
        {SECURITY_CHECK_OPTIONS.map(([key, label, description]) => (
          <label className="script-check-option" key={key}>
            <input type="checkbox" checked={value[key]} onChange={(event) => onChange({ ...value, [key]: event.target.checked })} />
            <span><strong>{t(label)}</strong><small>{t(description)}</small></span>
          </label>
        ))}
      </div>
      {help ? <p className="field__help">{help}</p> : null}
    </fieldset>
  );
}

/** A titled box that opens and closes; Health Checks and Security Checks share it so they look the same. Starts open. */
export function CheckGroup({ id, title, Icon, children }: { id: string; title: string; Icon: LucideIcon; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="check-group" aria-labelledby={`${id}-toggle`}>
      <h3 className="check-group__heading">
        <button id={`${id}-toggle`} type="button" className="check-group__toggle" aria-expanded={open} aria-controls={`${id}-body`}
          onClick={() => setOpen(!open)}>
          <Icon aria-hidden="true" /><span>{title}</span><ChevronDown aria-hidden="true" className="check-group__chevron" />
        </button>
      </h3>
      <div id={`${id}-body`} className="check-group__body" hidden={!open}>{children}</div>
    </section>
  );
}
