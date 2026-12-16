import { CircleAlert, CircleCheck, CircleDashed, CircleX } from "lucide-react";
import type { AgentSummary } from "../../shared/contracts";
import { DEFAULT_SECURITY_CHECKS, type SecurityCheckKey } from "../../shared/security";
import { t } from "../i18n";

/** Short chip name and full check name, in the order the agent page shows the checks. */
const CHECKS: readonly [key: SecurityCheckKey, short: string, name: string][] = [
  ["ssh_logins", "SSH", "SSH Logins"], ["watched_files", "Files", "Watched Files"], ["listening_ports", "Ports", "Open Ports"],
  ["cloud_assist", "Cloud", "Cloud Assistant"], ["agent_self_check", "Self-Check", "Agent Self-Check"]
];

/**
 * Roster Security column: one chip per check, the same chips as Health Checks; a check that is off shows dashed.
 * There is no summary pill: the red chips show an alert, and the agent's own status reads Security Alert.
 */
export function AgentRosterSecurity({ agent }: { agent: AgentSummary }) {
  const security = agent.security;
  if (!security) return <span className="status status--new roster-security__summary"><CircleDashed aria-hidden="true" />{t("Needs Agent 1.6.0")}</span>;
  const checks = agent.security_checks ?? DEFAULT_SECURITY_CHECKS;
  const items = CHECKS.map(([key, short, name]) => {
    const alerts = security.open_alerts[key] ?? 0;
    const view = !checks[key] ? { tone: "new", label: t("Not Monitored"), Icon: CircleDashed }
      : alerts > 0 ? { tone: "critical", label: alerts === 1 ? t("1 Alert") : t("{0} Alerts", alerts), Icon: CircleX }
      : security.warnings.includes(key) ? { tone: "warning", label: t("Warning"), Icon: CircleAlert }
      : { tone: "healthy", label: t("Passing"), Icon: CircleCheck };
    return { key, short, name, ...view };
  });
  return <div className="roster-security">
    <table className="agent-roster-checks agent-roster-checks--security" aria-label={t("Security Checks For {0}", agent.server_name)}>
      <tbody>{items.map((item) => <tr key={item.key} className={`agent-roster-check agent-roster-check--${item.tone}${checks[item.key] ? "" : " agent-roster-check--off"}`}>
        <th scope="row" aria-label={t(item.name)} title={t(item.name)}>{t(item.short)}</th>
        <td><span><item.Icon aria-hidden="true" />{item.label}</span></td>
      </tr>)}</tbody>
    </table>
  </div>;
}
