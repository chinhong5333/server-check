import type { AgentIncidentLog, TelegramDeliverySummary } from "../../shared/contracts";

/** One incident with every Telegram message queued for it, oldest message first. */
export interface IncidentThread {
  incident: AgentIncidentLog;
  deliveries: TelegramDeliverySummary[];
  /** Still open, or a Telegram message failed or is still waiting to send. */
  needsAttention: boolean;
}

export interface ThreadDay {
  key: string;
  /** Start of that local day, in epoch milliseconds. */
  date: number;
  threads: IncidentThread[];
}

const DELIVERY_STATUS_ORDER = ["failed", "pending", "sent", "cancelled"] as const;

function startOfLocalDay(value: number): number {
  const day = new Date(value);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

/** Message counts per delivery status, most urgent first, leaving out statuses with no messages. */
export function deliveryCounts(deliveries: TelegramDeliverySummary[]) {
  return DELIVERY_STATUS_ORDER
    .map((status) => ({ status, count: deliveries.filter((delivery) => delivery.status === status).length }))
    .filter(({ count }) => count > 0);
}

/**
 * Joins Telegram messages to their incident by `incident_id`, then groups the threads by local day, newest first.
 * `unmatched` counts messages whose incident is outside the loaded incident list.
 */
export function buildIncidentThreads(
  incidents: AgentIncidentLog[],
  deliveries: TelegramDeliverySummary[],
  { attentionOnly = false }: { attentionOnly?: boolean } = {}
): { days: ThreadDay[]; unmatched: number } {
  const byIncident = new Map<string, TelegramDeliverySummary[]>();
  for (const delivery of deliveries) {
    const list = byIncident.get(delivery.incident_id) ?? [];
    list.push(delivery);
    byIncident.set(delivery.incident_id, list);
  }
  const knownIds = new Set(incidents.map((incident) => incident.id));
  const unmatched = deliveries.filter((delivery) => !knownIds.has(delivery.incident_id)).length;

  const days: ThreadDay[] = [];
  for (const incident of [...incidents].sort((a, b) => b.opened_at - a.opened_at)) {
    const own = (byIncident.get(incident.id) ?? []).slice().sort((a, b) => a.queued_at - b.queued_at);
    const needsAttention = incident.status === "open" || own.some((delivery) => delivery.status === "failed" || delivery.status === "pending");
    if (attentionOnly && !needsAttention) continue;
    const date = startOfLocalDay(incident.opened_at);
    let day = days[days.length - 1];
    if (!day || day.date !== date) {
      day = { key: String(date), date, threads: [] };
      days.push(day);
    }
    day.threads.push({ incident, deliveries: own, needsAttention });
  }
  return { days, unmatched };
}
