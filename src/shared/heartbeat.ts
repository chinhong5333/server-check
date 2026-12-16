/**
 * Slack added to the interval before a report counts as overdue. A report always lands a few seconds after its minute:
 * cron starts the script, the script runs its checks, then the request travels. Without slack those reports opened a
 * "Heartbeat overdue" incident that closed again within a second.
 */
export const HEARTBEAT_GRACE_SECONDS = 30;

/** When a report received at receivedAt stops being current. The server and every screen use this one rule. */
export function heartbeatDeadline(receivedAt: number, intervalSeconds: number): number {
  if (!Number.isFinite(receivedAt) || receivedAt < 0) {
    throw new Error("receivedAt must be a non-negative finite timestamp.");
  }
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 1) {
    throw new Error("intervalSeconds must be a positive integer.");
  }
  return receivedAt + (intervalSeconds + HEARTBEAT_GRACE_SECONDS) * 1000;
}

export function isHeartbeatOverdue(
  now: number,
  receivedAt: number,
  intervalSeconds: number
): boolean {
  return now >= heartbeatDeadline(receivedAt, intervalSeconds);
}
