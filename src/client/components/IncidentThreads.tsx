import { Activity, ChevronRight, Database, FileJson, HardDrive, Link2, RotateCcw, Server, TriangleAlert, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { AgentIncidentLog, TelegramDeliverySummary } from "../../shared/contracts";
import { formatServerUptime } from "../../shared/uptime";
import { buildIncidentThreads, deliveryCounts, type IncidentThread } from "../lib/incident-threads";
import { durationLabel, formatCount, formatIdentifierLabel, formatTime } from "../lib/format";
import { CancelPendingTelegram } from "./CancelPendingTelegram";
import { CopyButton } from "./CopyButton";
import { compactDate } from "./DateTimeStamp";
import { ModalDialog } from "./ModalDialog";
import { t } from "../i18n";

const COUNT_LABELS = { failed: "{0} Failed", pending: "{0} Pending", sent: "{0} Sent", cancelled: "{0} Cancelled" } as const;
const DAY_MS = 86_400_000;

/** Icon tile for an incident, chosen from the incident type identifier. */
function incidentTile(type: string) {
  if (type.includes("heartbeat")) return { Icon: Activity, tone: "warning" };
  if (type.includes("database")) return { Icon: Database, tone: "critical" };
  if (type.includes("middleware")) return { Icon: Link2, tone: "violet" };
  if (type.includes("restart")) return { Icon: RotateCcw, tone: "accent" };
  if (/ram|memory|disk|storage|load|cpu|resource/.test(type)) return { Icon: HardDrive, tone: "violet" };
  if (/service|apache|nginx/.test(type)) return { Icon: Server, tone: "critical" };
  return { Icon: TriangleAlert, tone: "warning" };
}

function dayLabel(date: number): string {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (date === today.getTime()) return t("Today");
  if (date === today.getTime() - DAY_MS) return t("Yesterday");
  return compactDate(date);
}

/** Clock time, with the date in front when it falls on another day than `day`. */
function stepTime(value: number, day: number): string {
  const sameDay = value - day >= 0 && value - day < DAY_MS;
  return sameDay ? formatTime(value) : `${compactDate(value)} ${formatTime(value)}`;
}

/** Step time cell: the date sits on its own line above the clock time when the step is on another day. */
function StepTime({ value, day }: { value: number | null; day: number }) {
  if (value === null) return <span className="thread-step__time" />;
  const sameDay = value - day >= 0 && value - day < DAY_MS;
  return (
    <span className="thread-step__time">
      {sameDay ? null : <><span className="thread-step__date">{compactDate(value)}</span>{" "}</>}
      {formatTime(value)}
    </span>
  );
}

/** Timeline marker; the connector line and arrow below it point to the next step. */
function StepMarker() {
  return <span className="thread-step__dot" aria-hidden="true"><span className="thread-step__arrow" /></span>;
}

function DeliveryCounts({ deliveries }: { deliveries: TelegramDeliverySummary[] }) {
  const counts = deliveryCounts(deliveries);
  if (counts.length === 0) return <span className="incident-thread__muted">{t("No Telegram Message")}</span>;
  return <>{counts.map(({ status, count }) => (
    <span key={status} className={`telegram-delivery-state telegram-delivery-state--${status}`}>{t(COUNT_LABELS[status], formatCount(count))}</span>
  ))}</>;
}

function deliveryDetail(delivery: TelegramDeliverySummary, day: number): string {
  if (delivery.status === "sent" && delivery.sent_at !== null) return t("Delivered {0}", stepTime(delivery.sent_at, day));
  if (delivery.status === "failed") return t("{0} Attempts · No More Retries", formatCount(delivery.attempt_count));
  if (delivery.status === "pending") return t("{0} Attempts · Next Attempt {1}", formatCount(delivery.attempt_count), stepTime(delivery.next_attempt_at, day));
  return t("Not Sent");
}

function ThreadSteps({ thread, id, onRawLog }: { thread: IncidentThread; id: string; onRawLog: (trigger: HTMLButtonElement) => void }) {
  const { incident, deliveries } = thread;
  const day = new Date(incident.opened_at).setHours(0, 0, 0, 0);
  const duration = incident.resolved_at === null ? null
    : formatServerUptime(Math.max(0, Math.round((incident.resolved_at - incident.opened_at) / 1000)), durationLabel, "");
  return (
    <div className="incident-thread__body" id={id}>
      <ol className="thread-steps" aria-label={t("{0} Timeline", formatIdentifierLabel(incident.incident_type))}>
        <li className="thread-step thread-step--opened">
          <StepTime value={incident.opened_at} day={day} />
          <StepMarker />
          <div className="thread-step__content"><strong>{t("Incident Opened")}</strong><p>{t(incident.probable_cause)}</p></div>
        </li>
        {deliveries.map((delivery) => (
          <li key={delivery.id} className={`thread-step thread-step--${delivery.status}`}>
            <StepTime value={delivery.queued_at} day={day} />
            <StepMarker />
            <div className="thread-step__content">
              <div className="thread-step__line">
                <strong>{delivery.event_type === "opened" ? t("Telegram Alert") : t("Telegram Recovery")}</strong>
                <span className={`telegram-delivery-state telegram-delivery-state--${delivery.status}`}>{formatIdentifierLabel(delivery.status)}</span>
                <span className="incident-thread__muted">{deliveryDetail(delivery, day)}</span>
              </div>
              {delivery.last_error ? <p className={delivery.status === "cancelled" ? "thread-step__note" : "thread-step__error"}>{t(delivery.last_error)}</p> : null}
            </div>
          </li>
        ))}
        <li className={`thread-step thread-step--${incident.resolved_at === null ? "open" : "resolved"}`}>
          <StepTime value={incident.resolved_at} day={day} />
          <StepMarker />
          <div className="thread-step__content">
            {incident.resolved_at === null
              ? <strong>{t("Still Open")}</strong>
              : <div className="thread-step__line"><strong>{t("Resolved")}</strong>{duration ? <span className="incident-thread__muted">{t("After {0}", duration)}</span> : null}</div>}
          </div>
        </li>
      </ol>
      <div className="incident-thread__actions">
        <button className="button button--secondary" type="button" aria-haspopup="dialog" aria-controls="incident-raw-log"
          onClick={(event) => onRawLog(event.currentTarget)}>
          <FileJson aria-hidden="true" />
          {t("View Last Raw Log")}
        </button>
      </div>
    </div>
  );
}

function ThreadRow({ thread, expanded, onToggle, controls }: {
  thread: IncidentThread; expanded: boolean; onToggle: () => void; controls: string;
}) {
  const { incident, deliveries } = thread;
  const { Icon, tone } = incidentTile(incident.incident_type);
  const failed = deliveries.some((delivery) => delivery.status === "failed");
  return (
    <button className={`incident-thread__row${failed ? " incident-thread__row--failed" : ""}`} type="button"
      aria-expanded={expanded} aria-controls={controls} onClick={onToggle}>
      <ChevronRight className="incident-thread__chevron" aria-hidden="true" />
      <span className={`status-tile status-tile--sm status-tile--${tone}`} aria-hidden="true"><Icon /></span>
      <span className="incident-thread__title">
        <strong>{formatIdentifierLabel(incident.incident_type)}</strong>
        <span className="incident-thread__cause">{t(incident.probable_cause)}</span>
      </span>
      <span className="incident-thread__delivery"><DeliveryCounts deliveries={deliveries} /></span>
      {/* The date shows only on phones, where the time shares the chips row; wider screens read it from the day heading. */}
      <span className="incident-thread__time numeric"><span className="incident-thread__date">{compactDate(incident.opened_at)} </span>{formatTime(incident.opened_at)}</span>
    </button>
  );
}

export function IncidentThreads({ incidents, deliveries, cancellation }: {
  incidents: AgentIncidentLog[];
  deliveries: TelegramDeliverySummary[];
  cancellation?: { agentId: string; agentName: string; onCancelled: () => void };
}) {
  const [attentionOnly, setAttentionOnly] = useState(false);
  /** Height of the list box while All shows; Needs Attention keeps it, so switching filters never resizes the box. */
  const scrollRef = useRef<HTMLDivElement>(null);
  const [allHeight, setAllHeight] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const rawLogTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [selectedIncident, setSelectedIncident] = useState<AgentIncidentLog | null>(null);
  const { days, unmatched } = useMemo(() => buildIncidentThreads(incidents, deliveries, { attentionOnly }), [incidents, deliveries, attentionOnly]);
  const attentionCount = useMemo(
    () => buildIncidentThreads(incidents, deliveries, { attentionOnly: true }).days.reduce((total, day) => total + day.threads.length, 0),
    [incidents, deliveries]
  );
  const toggle = (key: string) => setExpanded((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const openRawLog = (incident: AgentIncidentLog) => (trigger: HTMLButtonElement) => {
    rawLogTriggerRef.current = trigger;
    setSelectedIncident(incident);
  };
  const rawLog = selectedIncident ? JSON.stringify(selectedIncident, null, 2) : "";

  const renderThread = (thread: IncidentThread) => {
    const key = `thread-${thread.incident.id}`;
    const open = expanded.has(key);
    return (
      <li key={key} className={`incident-thread${thread.needsAttention ? " incident-thread--attention" : ""}`}>
        <ThreadRow thread={thread} expanded={open} onToggle={() => toggle(key)} controls={`${key}-body`} />
        {open ? <ThreadSteps thread={thread} id={`${key}-body`} onRawLog={openRawLog(thread.incident)} /> : null}
      </li>
    );
  };

  return (
    <section className="incident-threads data-surface" aria-labelledby="agent-history-records-title">
      <div className="section-heading incident-threads__heading">
        <div>
          <h2 id="agent-history-records-title">{t("History Records")}</h2>
        </div>
        <div className="incident-threads__actions">
          <div className="incident-threads__filter" role="group" aria-label={t("Filter History Records")}>
            <button type="button" aria-pressed={!attentionOnly} onClick={() => setAttentionOnly(false)}>
              {t("All")} <span className="numeric">{formatCount(incidents.length)}</span>
            </button>
            <button type="button" aria-pressed={attentionOnly} onClick={() => {
              if (!attentionOnly) setAllHeight(scrollRef.current?.offsetHeight ?? null);
              setAttentionOnly(true);
            }}>
              {t("Needs Attention")} <span className="numeric">{formatCount(attentionCount)}</span>
            </button>
          </div>
          {cancellation ? <CancelPendingTelegram {...cancellation} /> : null}
        </div>
      </div>

      {/* Records scroll inside a box with a fixed minimum height, so the page keeps its shape as the list grows or empties. */}
      <div ref={scrollRef} className="incident-threads__scroll" tabIndex={0} role="region" aria-label={t("History Records List")}
        style={attentionOnly && allHeight ? { minHeight: allHeight } : undefined}>
      {days.length === 0 ? (
        <p className="quiet-message incident-threads__empty">
          {attentionOnly ? t("Nothing needs attention: every incident is resolved and no Telegram message failed or is waiting.") : t("No incidents have been recorded for this agent.")}
        </p>
      ) : days.map((day) => (
        <section key={day.key} className="incident-threads__day" aria-labelledby={`history-day-${day.key}`}>
          <h3 id={`history-day-${day.key}`} className="incident-threads__day-title">
            {dayLabel(day.date)}
            {dayLabel(day.date) === compactDate(day.date) ? null : <span className="numeric">{compactDate(day.date)}</span>}
          </h3>
          <ol className="incident-threads__list">{day.threads.map(renderThread)}</ol>
        </section>
      ))}

      {unmatched > 0 ? (
        <p className="quiet-message incident-threads__empty">{t("{0} Telegram messages belong to older incidents that are not listed here.", formatCount(unmatched))}</p>
      ) : null}
      </div>

      <ModalDialog
        id="incident-raw-log"
        open={selectedIncident !== null}
        labelledBy="incident-raw-log-title"
        describedBy="incident-raw-log-description"
        dialogClassName="agent-dialog--raw-log"
        surfaceClassName="agent-dialog__surface form-surface raw-log-dialog"
        restoreFocusTo={rawLogTriggerRef.current}
      >
        {selectedIncident ? (
          <>
            <div className="section-heading">
              <div>
                <h2 id="incident-raw-log-title">{t("Incident Raw Log")}</h2>
                <p id="incident-raw-log-description">
                  {t("Complete normalized record for {0}.", selectedIncident.incident_type.replaceAll("_", " "))}
                </p>
              </div>
              <button data-dialog-initial-focus className="icon-button" type="button" aria-label={t("Close Incident Raw Log")}
                onClick={() => setSelectedIncident(null)}>
                <X aria-hidden="true" />
              </button>
            </div>
            <div className="code-surface raw-log-dialog__code">
              <div className="code-surface__header">
                <strong>{selectedIncident.id}.json</strong>
                <CopyButton value={rawLog} label={t("Copy Raw Log")} />
              </div>
              <pre tabIndex={0}><code>{rawLog}</code></pre>
            </div>
          </>
        ) : null}
      </ModalDialog>
    </section>
  );
}
