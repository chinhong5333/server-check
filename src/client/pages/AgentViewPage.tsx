import { ImageDown, Search } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { AgentDirectoryEntry, AgentDirectoryProject } from "../../shared/contracts";
import { apiFetch } from "../api";
import { agentStateCauseText } from "../components/AgentStateDisplay";
import { ExportStatusImage } from "../components/ExportStatusImage";
import { EmptyState, ErrorState, PageSkeleton } from "../components/Feedback";
import { MaintenanceIcon } from "../components/MaintenanceIcon";
import { NotificationGroupBar } from "../components/NotificationGroup";
import { statusConfig } from "../components/StatusBadge";
import { FAST_REFRESH_INTERVAL_MS, useApiResource } from "../hooks/useApiResource";
import { formatCount, formatRelativeTime } from "../lib/format";
import { statusClock } from "../lib/status-clock";
import { t } from "../i18n";

const loadDirectory = () => apiFetch<AgentDirectoryProject[]>("/api/v1/agents");
const needsAttention = (agent: AgentDirectoryEntry) => agent.status !== "healthy";

// Most urgent first, for the counts beside each project name.
const STATUS_ORDER = ["security_alert", "critical", "warning", "stale", "new", "healthy"] as const satisfies readonly AgentDirectoryEntry["status"][];

const FILTERS: Record<string, (agent: AgentDirectoryEntry) => boolean> = {
  all: () => true,
  attention: needsAttention,
  healthy: (agent) => !needsAttention(agent),
  maintenance: (agent) => agent.maintenance !== null
};

export function AgentViewPage() {
  const { data, status, error, fetchedAt, reload } = useApiResource("agent-directory", loadDirectory, { refreshIntervalMs: FAST_REFRESH_INTERVAL_MS });
  const [searchParams, setSearchParams] = useSearchParams();
  const [exportOpen, setExportOpen] = useState(false);
  const exportButton = useRef<HTMLButtonElement>(null);

  if (status === "loading") return <PageSkeleton rows={8} />;
  if (status === "error" || data === null || fetchedAt === null) {
    return <ErrorState title={t("Couldn't Load Agents")} message={error?.message ?? t("Check the central API and try again.")} onRetry={reload} />;
  }

  const search = searchParams.get("agent_search") ?? "";
  const requestedFilter = searchParams.get("agent_filter") ?? "all";
  const filter = Object.hasOwn(FILTERS, requestedFilter) ? requestedFilter : "all";
  const setQuery = (key: "agent_search" | "agent_filter", value: string) => setSearchParams((previous) => {
    const next = new URLSearchParams(previous);
    if (value && !(key === "agent_filter" && value === "all")) next.set(key, value); else next.delete(key);
    return next;
  }, { replace: true });

  const term = search.trim().toLocaleLowerCase();
  const agents = data.flatMap((project) => project.agents);
  // A matching project name keeps all of its agents.
  const visible = data.map((project) => ({
    ...project,
    agents: project.agents.filter((agent) => FILTERS[filter](agent)
      && (project.name.toLocaleLowerCase().includes(term) || agent.server_name.toLocaleLowerCase().includes(term)))
  })).filter((project) => project.agents.length > 0);
  const asOf = statusClock(fetchedAt);

  return (
    <div className="page-stack agent-view">
      <NotificationGroupBar />
      <header className="page-header">
        <div>
          <nav className="page-breadcrumb" aria-label={t("Breadcrumb")}>
            <ol>
              <li>Server Monitor</li>
              <li aria-current="page">{t("Agents")}</li>
            </ol>
          </nav>
          <div className="projects-page__title">
            <h1>{t("Agents")}</h1>
            {agents.length > 0 ? <span className="numeric section-count">
              {t(agents.length === 1 ? "Total {0} Agent" : "Total {0} Agents", formatCount(agents.length))}
            </span> : null}
          </div>
        </div>
        {agents.length > 0 ? <div className="agent-view__toolbar">
          <label className="roster-search"><Search aria-hidden="true" />
            <span className="visually-hidden">{t("Search Projects Or Agents")}</span>
            <input type="search" placeholder={t("Search Projects Or Agents")} value={search} maxLength={120}
              onChange={(event) => setQuery("agent_search", event.target.value)} />
          </label>
          <div className="roster-filters" role="group" aria-label={t("Filter Agents By Health")}>
            {[
              { key: "all", label: t("All"), accessible: t("All Agents") },
              { key: "attention", label: t("Attention"), accessible: t("Agents Needing Attention") },
              { key: "healthy", label: t("Healthy"), accessible: t("Healthy Agents") },
              { key: "maintenance", label: t("Maintenance"), accessible: t("Agents In Maintenance") }
            ].map(({ key, label, accessible }) => {
              const count = agents.filter(FILTERS[key]).length;
              return <button key={key} type="button" aria-label={`${accessible} (${count})`} aria-pressed={filter === key}
                onClick={() => setQuery("agent_filter", key)}>{label}<span className="numeric">{formatCount(count)}</span></button>;
            })}
          </div>
          <button ref={exportButton} className="button button--primary" type="button" aria-haspopup="dialog" aria-controls="export-status-image"
            disabled={visible.length === 0} onClick={() => setExportOpen(true)}><ImageDown aria-hidden="true" />{t("Export")}</button>
        </div> : null}
      </header>

      {agents.length === 0 ? <EmptyState title={t("No Agents Yet")} message={t("Open a project and register an agent to see it here.")}
        action={<Link className="button button--primary" to="/projects">{t("View Projects")}</Link>} />
        : visible.length === 0 ? <EmptyState title={t("No Matching Agents")} message={t("No project or agent matches this search and filter.")}
          action={<button className="button button--secondary" type="button" onClick={() => setSearchParams({}, { replace: true })}>{t("Clear Search And Filter")}</button>} />
          : <section className="data-surface agent-directory" aria-label={t("All Agents By Project")}>
            <div className="agent-directory__columns" aria-hidden="true">
              <span>{t("Agent")}</span><span>{t("Status")}</span><span>{t("Probable Cause")}</span><span>{t("Last Heartbeat")}</span>
            </div>
            {visible.map((project) => <DirectoryProject key={project.id} project={project} asOf={asOf} />)}
          </section>}

      <ExportStatusImage open={exportOpen} restoreFocusTo={exportButton.current} projects={data} capturedAt={fetchedAt}
        onClose={() => setExportOpen(false)} />
    </div>
  );
}

function DirectoryProject({ project, asOf }: { project: AgentDirectoryProject; asOf: number }) {
  const projectPath = `/projects/${encodeURIComponent(project.id)}`;
  return <section className="agent-directory__project" aria-labelledby={`agent-directory-${project.id}`}>
    <div className="agent-directory__heading">
      <div className="entity-name"><h2 id={`agent-directory-${project.id}`}><Link to={projectPath}>{project.name}</Link></h2>
        <MaintenanceIcon maintenance={project.maintenance} /></div>
      <ul className="agent-directory__counts">
        {STATUS_ORDER.map((status) => {
          const count = project.agents.filter((agent) => agent.status === status).length;
          const { icon: Icon, label } = statusConfig[status];
          return count > 0 ? <li key={status} data-status={status}><Icon aria-hidden="true" />{`${formatCount(count)} ${label}`}</li> : null;
        })}
      </ul>
    </div>
    <ul className="agent-directory__agents">
      {project.agents.map((agent) => {
        const config = statusConfig[agent.status];
        const cause = agentStateCauseText(agent.status, agent.probable_cause);
        // The spaces keep the link's accessible name readable; the grid ignores them.
        return <li key={agent.id}><Link className="agent-directory__agent" data-status={agent.status} to={`${projectPath}/agents/${encodeURIComponent(agent.id)}`}>
          <span className="agent-directory__name">{agent.server_name}
            {agent.maintenance?.scope === "agent" ? <MaintenanceIcon maintenance={agent.maintenance} /> : null}</span>{" "}
          <span className="agent-directory__state"><strong className="status"><config.icon aria-hidden="true" />{config.label}</strong>{" "}<span className="agent-directory__cause">{cause}</span></span>{" "}
          <span className="agent-directory__heartbeat numeric" title={agent.last_heartbeat_at === null ? undefined : new Date(agent.last_heartbeat_at).toISOString()}>
            {agent.last_heartbeat_at === null ? t("Never Reported") : formatRelativeTime(agent.last_heartbeat_at, asOf, "narrow")}</span>
        </Link></li>;
      })}
    </ul>
  </section>;
}
