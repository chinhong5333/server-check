import type { AgentSummary } from "../../shared/contracts";
import { DEFAULT_AGENT_CHECKS } from "../../shared/contracts";
import { isHeartbeatOverdue } from "../../shared/heartbeat";
import { statusClock } from "../lib/status-clock";
import { checkPresentation } from "./AgentHealthChecks";
import { t } from "../i18n";

/** Aligned check/status table; absence and stale reports never imply health. */
export function AgentRosterChecks({ agent, fetchedAt }: { agent: AgentSummary; fetchedAt?: number | null }) {
  const checks = agent.checks ?? DEFAULT_AGENT_CHECKS;
  const asOf = statusClock(fetchedAt);
  const stale = agent.status === "stale" || agent.last_metrics_at === null || agent.last_heartbeat_at === null
    || isHeartbeatOverdue(asOf, agent.last_metrics_at, agent.heartbeat_interval_seconds)
    || isHeartbeatOverdue(asOf, agent.last_heartbeat_at, agent.heartbeat_interval_seconds);
  const items = [
    { name: "Apache", enabled: checks.apache, status: agent.service_health?.apache.status },
    { name: "Nginx", enabled: checks.nginx, status: agent.service_health?.nginx.status },
    { name: "Middleware API", enabled: checks.middleware_api, status: agent.health_outcome ?? undefined },
    { name: "Database", enabled: checks.middleware_api,
      status: agent.database_status == null ? undefined : agent.database_status.toLowerCase() === "alive" ? "healthy" : "unhealthy" }
  ];
  return <table className="agent-roster-checks" aria-label={t("Health Checks For {0}", agent.server_name)}>
    <tbody>
    {items.map((item) => {
      const view = checkPresentation(item.enabled, item.status, stale);
      const label = item.name === "Database" && item.enabled && !item.status ? t("Not Reported") : view.label;
      return <tr key={item.name} className={`agent-roster-check agent-roster-check--${view.tone}${!item.enabled ? " agent-roster-check--off" : item.status === "not_installed" ? " agent-roster-check--not-installed" : ""}`}>
        <th scope="row" aria-label={t(item.name)} title={t(item.name)}>{item.name === "Middleware API" ? "API" : t(item.name)}</th><td><span><view.Icon aria-hidden="true" />{label}</span></td>
      </tr>;
    })}
    </tbody>
  </table>;
}
