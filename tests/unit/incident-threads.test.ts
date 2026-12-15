import { describe, expect, it } from "vitest";
import type { AgentIncidentLog, TelegramDeliverySummary } from "../../src/shared/contracts";
import { buildIncidentThreads } from "../../src/client/lib/incident-threads";

const DAY = new Date(2026, 11, 10, 0, 0, 0).getTime();
const HOUR = 3_600_000;

function incident(id: string, openedAt: number, overrides: Partial<AgentIncidentLog> = {}): AgentIncidentLog {
  return {
    id, agent_id: "agent-1", server_name: "atlas-web-01", incident_type: "heartbeat_missed", status: "resolved",
    opened_at: openedAt, resolved_at: openedAt + 60_000, probable_cause: "Heartbeat overdue", severity: "warning",
    details: {}, last_notification_at: null, created_at: openedAt, updated_at: openedAt, ...overrides
  };
}

function delivery(id: string, incidentId: string, queuedAt: number, status: TelegramDeliverySummary["status"]): TelegramDeliverySummary {
  return {
    id, incident_id: incidentId, event_type: "opened", incident_type: "heartbeat_missed", probable_cause: "Heartbeat overdue",
    status, attempt_count: status === "failed" ? 10 : 0, queued_at: queuedAt, next_attempt_at: queuedAt, sent_at: null, last_error: null
  };
}

describe("buildIncidentThreads", () => {
  it("joins messages to their incident by incident_id and lists every incident by day, newest first", () => {
    const incidents = [
      incident("hb-1", DAY + 15 * HOUR),
      incident("hb-2", DAY + 16 * HOUR),
      incident("tel-1", DAY - 6 * HOUR, { incident_type: "telemetry_invalid", probable_cause: "Agent online; telemetry payload invalid" }),
      incident("hb-3", DAY - 7 * HOUR)
    ];
    const deliveries = [
      delivery("d-2", "tel-1", DAY - 5 * HOUR, "failed"),
      delivery("d-1", "tel-1", DAY - 5.5 * HOUR, "failed"),
      delivery("d-3", "hb-1", DAY + 15 * HOUR, "cancelled")
    ];

    const { days, unmatched } = buildIncidentThreads(incidents, deliveries);

    expect(unmatched).toBe(0);
    expect(days.map((day) => day.date)).toEqual([DAY, DAY - 24 * HOUR]);
    expect(days[0].threads.map((thread) => thread.incident.id)).toEqual(["hb-2", "hb-1"]);
    expect(days[1].threads.map((thread) => thread.incident.id)).toEqual(["tel-1", "hb-3"]);
    const [failedThread, quietThread] = days[1].threads;
    expect(failedThread.needsAttention).toBe(true);
    expect(failedThread.deliveries.map((item) => item.id)).toEqual(["d-1", "d-2"]);
    expect(quietThread.needsAttention).toBe(false);
  });

  it("keeps only open or failing threads when filtered and counts messages of unlisted incidents", () => {
    const incidents = [
      incident("open-1", DAY + HOUR, { status: "open", resolved_at: null }),
      incident("quiet-1", DAY + 2 * HOUR),
      incident("pending-1", DAY + 3 * HOUR)
    ];
    const deliveries = [delivery("d-1", "pending-1", DAY + 3 * HOUR, "pending"), delivery("d-old", "older-incident", DAY - HOUR, "sent")];

    const { days, unmatched } = buildIncidentThreads(incidents, deliveries, { attentionOnly: true });

    expect(unmatched).toBe(1);
    expect(days[0].threads.map((thread) => thread.incident.id)).toEqual(["pending-1", "open-1"]);
  });
});
