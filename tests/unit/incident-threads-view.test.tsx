// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { IncidentThreads } from "../../src/client/components/IncidentThreads";
import type { AgentIncidentLog, TelegramDeliverySummary } from "../../src/shared/contracts";

afterEach(cleanup);

const OPENED = 1_788_252_000_000;
const incidents: AgentIncidentLog[] = [{
  id: "incident-1", agent_id: "agent-1", server_name: "atlas-web-01", incident_type: "telemetry_invalid", status: "resolved",
  opened_at: OPENED, resolved_at: OPENED + 120_000, probable_cause: "Agent online; telemetry payload invalid", severity: "warning",
  details: { reason: "schema" }, last_notification_at: null, created_at: OPENED, updated_at: OPENED + 120_000
}];
const deliveries: TelegramDeliverySummary[] = [{
  id: "delivery-1", incident_id: "incident-1", event_type: "opened", incident_type: "telemetry_invalid",
  probable_cause: "Agent online; telemetry payload invalid", status: "failed", attempt_count: 10,
  queued_at: OPENED + 60_000, next_attempt_at: OPENED + 60_000, sent_at: null, last_error: "Telegram returned error 401."
}];

describe("IncidentThreads", () => {
  it("shows each incident as a thread with its Telegram messages, filters by attention, and opens the raw log", async () => {
    render(<IncidentThreads incidents={incidents} deliveries={deliveries} />);

    const history = screen.getByRole("region", { name: "History Records" });
    const thread = within(history).getByRole("button", { name: /Telemetry Invalid.*1 Failed/ });
    fireEvent.click(thread);
    expect(thread).toHaveAttribute("aria-expanded", "true");
    const steps = within(history).getByRole("list", { name: "Telemetry Invalid Timeline" });
    expect(within(steps).getByText("Incident Opened")).toBeInTheDocument();
    expect(within(steps).getByText("Telegram Alert")).toBeInTheDocument();
    expect(within(steps).getByText("10 Attempts · No More Retries")).toBeInTheDocument();
    expect(within(steps).getByText("Telegram returned error 401.")).toBeInTheDocument();
    expect(within(steps).getByText("After 2 Minutes")).toBeInTheDocument();

    const needsAttention = within(history).getByRole("button", { name: /Needs Attention\s*1/ });
    fireEvent.click(needsAttention);
    expect(needsAttention).toHaveAttribute("aria-pressed", "true");
    expect(within(history).getByRole("button", { name: /Telemetry Invalid/ })).toBeInTheDocument();

    const rawLogButton = within(history).getByRole("button", { name: "View Last Raw Log" });
    fireEvent.click(rawLogButton);
    const dialog = screen.getByRole("dialog", { name: "Incident Raw Log" });
    expect(dialog.querySelector("code")?.textContent).toContain('"reason": "schema"');
    fireEvent.click(within(dialog).getByRole("button", { name: "Close Incident Raw Log" }));
    await waitFor(() => expect(rawLogButton).toHaveFocus());
  });
});
