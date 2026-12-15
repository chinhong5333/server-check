import { Bell, CircleX, Link2, TriangleAlert } from "lucide-react";
import { formatLoadAverage, formatPercent } from "../lib/format";
import { t } from "../i18n";

/** The agent's alert policy, named as the API returns it. A missing value means the server did not send it. */
export interface AlertThresholdSettings {
  ram_available_threshold_percent?: number;
  disk_available_threshold_percent?: number;
  load_5_per_core_threshold?: number;
  middleware_failure_threshold?: number;
  middleware_failure_count?: number;
}

/** Latest readings the thresholds are compared with. Null means not reported. */
export interface AlertThresholdReadings {
  ram_utilization_percent: number | null;
  storage_utilization_percent: number | null;
  load_5: number | null;
  cpu_count: number | null;
}

type State = "ok" | "near" | "over" | "missing" | "off";

interface Item {
  key: "ram" | "storage" | "load" | "middleware";
  label: string;
  value: string;
  limit: string;
  rule: string;
  state: State;
  headroom: string | null;
  meter: { fill: number; tick: number; label: string } | null;
}

/** Percentage points below the limit at which a usage reading is flagged Near Limit. */
const NEAR_PERCENT_POINTS = 5;
/** Share of the load limit at which the load reading is flagged Near Limit. */
const NEAR_LOAD_RATIO = 0.9;

const valid = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);
const clamp = (value: number) => Math.min(100, Math.max(0, value));

function usageItem(key: "ram" | "storage", label: string, used: number | null, availableThreshold: number | undefined): Item {
  const limit = valid(availableThreshold) ? 100 - availableThreshold : null;
  const state: State = !valid(used) || limit === null ? "missing"
    : used >= limit ? "over" : limit - used < NEAR_PERCENT_POINTS ? "near" : "ok";
  return {
    key, label, state,
    value: formatPercent(used),
    limit: formatPercent(limit),
    rule: limit === null ? t("Not Reported") : t("Alert When Used ≥ {0}", formatPercent(limit)),
    headroom: valid(used) && limit !== null ? formatPercent(Math.max(0, limit - used)) : null,
    meter: valid(used) && limit !== null
      ? { fill: clamp(used), tick: limit, label: t("{0} used, alert at {1}", formatPercent(used), formatPercent(limit)) }
      : null
  };
}

function loadItem(load: number | null, perCore: number | undefined, cpuCount: number | null): Item {
  const limit = valid(perCore) && valid(cpuCount) && cpuCount > 0 ? perCore * cpuCount : null;
  const state: State = !valid(load) || limit === null ? "missing"
    : load >= limit ? "over" : load >= limit * NEAR_LOAD_RATIO ? "near" : "ok";
  // The limit sits at 80% of the bar so a reading above it still has room to show.
  const scale = limit === null ? null : Math.max(limit * 1.25, valid(load) ? load : 0);
  return {
    key: "load", label: t("Load Average (5 Min)"), state,
    value: formatLoadAverage(load),
    limit: formatLoadAverage(limit),
    // Same shape as the RAM and storage rules: the limit first, then how it is worked out from the per-core setting.
    rule: !valid(perCore) ? t("Not Reported")
      : limit !== null ? t("Alert When Load ≥ {0} · {1} Per Core × {2} Cores", formatLoadAverage(limit), formatLoadAverage(perCore), cpuCount!)
      : t("Alert When Load ≥ {0} Per Core", formatLoadAverage(perCore)),
    headroom: valid(load) && limit !== null ? formatLoadAverage(Math.max(0, limit - load)) : null,
    meter: valid(load) && limit !== null && scale
      ? { fill: clamp(load * 100 / scale), tick: limit * 100 / scale, label: t("Load {0}, alert at {1}", formatLoadAverage(load), formatLoadAverage(limit)) }
      : null
  };
}

function middlewareItem(count: number | undefined, threshold: number | undefined, monitored: boolean): Item {
  const known = valid(count) && valid(threshold) && threshold > 0;
  const state: State = !monitored ? "off" : !known ? "missing" : count >= threshold ? "over" : count > 0 ? "near" : "ok";
  return {
    key: "middleware", label: t("Middleware Failures"), state,
    value: monitored && valid(count) ? String(count) : "--",
    limit: valid(threshold) ? String(threshold) : "--",
    rule: valid(threshold) ? t("Alert After {0} In A Row", threshold) : t("Not Reported"),
    headroom: known ? t("{0} Checks Left", Math.max(0, threshold - count)) : null,
    meter: null
  };
}

function Outlook({ item }: { item: Item }) {
  if (item.state === "off") return <span>{t("Not Monitored")}</span>;
  if (item.state === "missing") return <span>{t("Awaiting Data")}</span>;
  if (item.state === "over") return <span className="alert-threshold__flag alert-threshold__flag--over"><CircleX aria-hidden="true" />{t("Over Limit")}</span>;
  if (item.state === "near") return <span className="alert-threshold__flag"><TriangleAlert aria-hidden="true" />
    {item.key === "middleware" ? item.headroom : t("Near Limit · {0}", item.headroom ?? "--")}</span>;
  return null;
}

export function AgentAlertThresholds({ settings, readings, middlewareMonitored }: {
  settings: AlertThresholdSettings; readings: AlertThresholdReadings; middlewareMonitored: boolean;
}) {
  const items = [
    usageItem("ram", t("RAM Utilization"), readings.ram_utilization_percent, settings.ram_available_threshold_percent),
    usageItem("storage", t("Storage Utilization"), readings.storage_utilization_percent, settings.disk_available_threshold_percent),
    loadItem(readings.load_5, settings.load_5_per_core_threshold, readings.cpu_count),
    middlewareItem(settings.middleware_failure_count, settings.middleware_failure_threshold, middlewareMonitored)
  ];
  const failureThreshold = settings.middleware_failure_threshold;
  const failureCount = middlewareMonitored && valid(settings.middleware_failure_count) ? settings.middleware_failure_count : 0;
  return (
    <section className="agent-health-panel agent-alert-thresholds" aria-labelledby="agent-alert-thresholds-title">
      <header className="agent-health-panel__header">
        <div className="agent-health-panel__identity"><Bell aria-hidden="true" /><h3 id="agent-alert-thresholds-title">{t("Alert Thresholds")}</h3></div>
      </header>
      <ul className="agent-alert-thresholds__list">
        {items.map(item => (
          <li key={item.key} className={`alert-threshold alert-threshold--${item.state}`} data-series={item.key} aria-label={item.label}>
            <div className="alert-threshold__top">
              <span className="alert-threshold__label">
                {item.key === "middleware" ? <Link2 aria-hidden="true" /> : <span className="alert-threshold__dot" aria-hidden="true" />}{item.label}
              </span>
              <span className="alert-threshold__value"><strong>{item.value}</strong> / {item.limit}</span>
            </div>
            {item.key === "middleware" ? (valid(failureThreshold) && failureThreshold > 0
              ? <div className="alert-threshold__segments" role="img"
                aria-label={t("{0} of {1} consecutive failures", failureCount, failureThreshold)}>
                {Array.from({ length: Math.min(failureThreshold, 10) }, (_, index) =>
                  <i key={index} className={index < failureCount ? "is-filled" : undefined} />)}
              </div> : null)
              : item.meter ? <div className="alert-threshold__meter" role="img" aria-label={item.meter.label}>
                <i style={{ width: `${item.meter.fill}%` }} /><b style={{ insetInlineStart: `${item.meter.tick}%` }} />
              </div> : <div className="alert-threshold__meter" aria-hidden="true" />}
            <div className="alert-threshold__foot"><span>{item.rule}</span><Outlook item={item} /></div>
          </li>
        ))}
      </ul>
    </section>
  );
}
