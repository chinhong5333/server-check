// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentHeartbeatSummary } from "../../src/client/components/AgentHeartbeatSummary";
const now = Date.UTC(2026, 8, 6, 8, 0, 0);
const agent = { status: "healthy" as const, probable_cause: null, last_heartbeat_at: now - 20 * 60000,
  heartbeat_interval_seconds: 3600, agent_version: "1.3.0" };
describe("Merged heartbeat summary", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });
  it("explains the ten-minute missing-heartbeat timeout without promising a Telegram send time", () => {
    render(<AgentHeartbeatSummary agent={{ ...agent, last_heartbeat_at: now - 60000, heartbeat_interval_seconds: 600 }} help={null} />);
    expect(screen.getByText("Last Heartbeat Received")).toBeInTheDocument();
    expect(screen.getByText("Alert If No Heartbeat For")).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent("9 Minutes 30 Seconds");
    expect(screen.queryByText(/If no heartbeat is received for/)).not.toBeInTheDocument();
    expect(screen.queryByText(/This timeout applies only/)).not.toBeInTheDocument();
  });
  it("explains why a 20-minute-old report is healthy under a one-hour interval", () => {
    render(<AgentHeartbeatSummary agent={agent} help={null} />);
    expect(screen.getByText("Healthy")).toBeInTheDocument();
    expect(screen.getByText("Receiving Heartbeats")).toBeInTheDocument();
    expect(screen.getByText("20 Minutes Ago")).toBeInTheDocument();
    expect(screen.getByText("1 Hour")).toBeInTheDocument();
    expect(screen.getByText("Time Until Marked Overdue")).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent("40 Minutes 30 Seconds");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole("timer")).toHaveTextContent("40 Minutes 29 Seconds");
  });
  it("uses heartbeat freshness even if newer metrics exist", () => {
    const stale = { ...agent, heartbeat_interval_seconds: 120, last_metrics_at: now };
    render(<AgentHeartbeatSummary agent={stale} help={null} />);
    expect(screen.getByText("Critical")).toBeInTheDocument();
    expect(screen.queryByText("Healthy")).not.toBeInTheDocument();
    expect(screen.getByText("Heartbeat Overdue")).toBeInTheDocument();
    expect(screen.getByText("Overdue By")).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent("17 Minutes 30 Seconds");
  });
  it("shows last reported OS uptime and never advances it while the sample becomes stale", () => {
    render(<AgentHeartbeatSummary agent={{ ...agent, last_heartbeat_at: now, heartbeat_interval_seconds: 120,
      uptime_seconds: 90061, uptime_received_at: now - 149000 }} help={null} />);
    expect(screen.getByRole("article", { name: "Server Uptime" })).toHaveTextContent("1 Day 1 Hour 1 Minute");
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByRole("article", { name: "Server Uptime" })).toHaveTextContent("Stale");
    expect(screen.getByRole("article", { name: "Server Uptime" })).toHaveTextContent("1 Day 1 Hour 1 Minute");
  });
  it("shows an unavailable uptime state when no valid report has populated it", () => {
    render(<AgentHeartbeatSummary agent={agent} help={null}/>);
    expect(screen.getByRole("article", { name: "Server Uptime" })).toHaveTextContent("Not Available");
    expect(screen.getByText("Awaiting a valid uptime report.")).toBeInTheDocument();
  });
  it("crosses the deadline without a reload and resets when a heartbeat arrives", () => {
    const timely = { ...agent, last_heartbeat_at: now - 149000, heartbeat_interval_seconds: 120 };
    const view = render(<AgentHeartbeatSummary agent={timely} help={null} />);
    expect(screen.getByRole("timer")).toHaveTextContent(/^1 Second$/);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText("Heartbeat Overdue")).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent(/^0 Seconds$/);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole("timer")).toHaveTextContent(/^1 Second$/);
    view.rerender(<AgentHeartbeatSummary agent={{ ...timely, last_heartbeat_at: Date.now() }} help={null} />);
    expect(screen.getByText("Receiving Heartbeats")).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent("2 Minutes 30 Seconds");
  });
  it("names an open security alert, and lets a missed heartbeat outrank it", () => {
    const alerting = { ...agent, status: "security_alert" as const, probable_cause: "SSH login from a new IP (198.51.100.7)" };
    const view = render(<AgentHeartbeatSummary agent={alerting} help={null} />);
    expect(screen.getAllByText("Security Alert")).toHaveLength(2);
    expect(screen.getByText("SSH login from a new IP (198.51.100.7)")).toBeInTheDocument();
    expect(screen.getByText("Needs Review")).toBeInTheDocument();
    view.rerender(<AgentHeartbeatSummary agent={{ ...alerting, heartbeat_interval_seconds: 120 }} help={null} />);
    expect(screen.getByText("Critical")).toBeInTheDocument();
    expect(screen.queryByText("Security Alert")).not.toBeInTheDocument();
  });
  it("does not hide a failing health check when the heartbeat is on time", () => {
    render(<AgentHeartbeatSummary agent={{ ...agent, status: "critical", probable_cause: "The middleware API did not return HTTP 200" }} help={null} />);
    expect(screen.getByText("Critical")).toBeInTheDocument();
    expect(screen.queryByText("Requires Attention")).not.toBeInTheDocument();
    expect(screen.getByText("The middleware API did not return HTTP 200")).toBeInTheDocument();
    expect(screen.getByText("Time Until Marked Overdue")).toBeInTheDocument();
    expect(screen.queryByText("Receiving Heartbeats")).not.toBeInTheDocument();
  });
  it("shows a suppressed middleware warning with diagnostics and no queued alert", () => {
    render(<AgentHeartbeatSummary agent={{ ...agent, status: "warning",
      probable_cause: "Middleware API check failed (1/2); waiting for consecutive failures before alerting",
      middleware_failure_count: 1, middleware_failure_threshold: 2,
      service_health: { apache: { service_name: "apache2", status: "active" },
        nginx: { service_name: "nginx", status: "disabled" }, middleware_api: { checked_at: now,
          outcome: "unhealthy", http_status_code: null, latency_ms: 30002, error_code: "timeout", error_message: null } }
    }} help={null} />);
    expect(screen.getByText("Warning")).toBeInTheDocument();
    expect(screen.getByText("Middleware API Check Failed")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 consecutive failures recorded. The next successful check will reset this count.")).toBeInTheDocument();
    expect(screen.getByText("Timeout · No HTTP Response · 30 s")).toBeInTheDocument();
    expect(screen.getByText("No Alert Queued")).toBeInTheDocument();
  });
  it("shows a critical middleware failure after the consecutive threshold is reached", () => {
    render(<AgentHeartbeatSummary agent={{ ...agent, status: "critical",
      probable_cause: "The middleware API did not return HTTP 200",
      middleware_failure_count: 2, middleware_failure_threshold: 2,
      service_health: { apache: { service_name: "apache2", status: "active" },
        nginx: { service_name: "nginx", status: "disabled" }, middleware_api: { checked_at: now,
          outcome: "unhealthy", http_status_code: 503, latency_ms: 412, error_code: "http_status_error", error_message: null } }
    }} help={null} />);
    expect(screen.getByText("Critical")).toBeInTheDocument();
    expect(screen.getByText("Middleware API Unhealthy")).toBeInTheDocument();
    expect(screen.getByText("2 of 2 consecutive failures reached the alert threshold.")).toBeInTheDocument();
    expect(screen.getByText("Http Status Error · HTTP 503 · 412 ms")).toBeInTheDocument();
    expect(screen.getByText("Alert Queued")).toBeInTheDocument();
  });
  it("does not report a missed heartbeat from data older than the refresh it is waiting for", () => {
    const fetchedAt = now;
    const timely = { ...agent, last_heartbeat_at: now - 20_000, heartbeat_interval_seconds: 120 };
    const view = render(<AgentHeartbeatSummary agent={timely} fetchedAt={fetchedAt} help={null} />);
    act(() => { vi.advanceTimersByTime(600_000); });
    expect(screen.getByText("Receiving Heartbeats")).toBeInTheDocument();
    expect(screen.queryByText("No Heartbeat Received")).not.toBeInTheDocument();
    expect(screen.queryByText("Alert Queued")).not.toBeInTheDocument();

    view.rerender(<AgentHeartbeatSummary agent={timely} fetchedAt={Date.now()} help={null} />);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText("Heartbeat Overdue")).toBeInTheDocument();
    expect(screen.getByText("No Heartbeat Received")).toBeInTheDocument();
  });
  it("does not invent a due time before the first heartbeat", () => {
    render(<AgentHeartbeatSummary agent={{ ...agent, status: "new", last_heartbeat_at: null }} help={null} />);
    expect(screen.getAllByText("Awaiting Data")).toHaveLength(2);
    expect(screen.getByText("No Heartbeat Received")).toBeInTheDocument();
    expect(screen.getByText("Waiting For First Heartbeat")).toBeInTheDocument();
    expect(screen.queryByRole("timer")).not.toBeInTheDocument();
    expect(document.querySelector(".agent-heartbeat-summary__countdown")).toBeNull();
  });
  it("drains a decorative countdown bar toward the deadline and refills on a new heartbeat", () => {
    const timely = { ...agent, last_heartbeat_at: now - 30000, heartbeat_interval_seconds: 120 };
    const view = render(<AgentHeartbeatSummary agent={timely} help={null} />);
    const bar = () => document.querySelector(".agent-heartbeat-summary__countdown")!;
    expect(bar()).toHaveAttribute("aria-hidden", "true");
    expect(bar().className).toBe("agent-heartbeat-summary__countdown");
    expect(bar().firstElementChild).toHaveStyle({ transform: "scaleX(0.8)" });
    act(() => { vi.advanceTimersByTime(90000); });
    expect(bar()).toHaveClass("agent-heartbeat-summary__countdown--low");
    act(() => { vi.advanceTimersByTime(30000); });
    expect(bar()).toHaveClass("agent-heartbeat-summary__countdown--overdue");
    expect(bar().firstElementChild).toHaveStyle({ transform: "scaleX(0)" });
    view.rerender(<AgentHeartbeatSummary agent={{ ...timely, last_heartbeat_at: Date.now() }} help={null} />);
    expect(bar().firstElementChild).toHaveStyle({ transform: "scaleX(1)" });
  });
});
