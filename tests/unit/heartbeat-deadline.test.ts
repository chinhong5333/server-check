import { describe, expect, it } from "vitest";
import { heartbeatDeadline, isHeartbeatOverdue } from "../../src/shared/heartbeat.js";

describe("heartbeat deadline", () => {
  it("gives a report 30 seconds of slack after the interval, then marks it overdue", () => {
    const receivedAt = Date.UTC(2026, 8, 1, 12, 0, 0);
    expect(heartbeatDeadline(receivedAt, 120)).toBe(Date.UTC(2026, 8, 1, 12, 2, 30));
    // A normal report lands a few seconds after its minute.
    expect(isHeartbeatOverdue(Date.UTC(2026, 8, 1, 12, 2, 5), receivedAt, 120)).toBe(false);
    expect(isHeartbeatOverdue(Date.UTC(2026, 8, 1, 12, 2, 29), receivedAt, 120)).toBe(false);
    expect(isHeartbeatOverdue(Date.UTC(2026, 8, 1, 12, 2, 30), receivedAt, 120)).toBe(true);
  });

  it("resets the full interval from every received heartbeat", () => {
    const nextHeartbeat = Date.UTC(2026, 8, 1, 12, 1, 20);
    expect(heartbeatDeadline(nextHeartbeat, 120)).toBe(Date.UTC(2026, 8, 1, 12, 3, 50));
  });
});
