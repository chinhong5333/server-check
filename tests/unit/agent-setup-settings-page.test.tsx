// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../../src/client/api", async (original) => ({ ...await original<typeof import("../../src/client/api")>(), apiFetch: api }));
vi.mock("../../src/client/auth/AuthProvider", () => ({ useAuth: () => ({ user: { role: "admin", permissions: [] } }) }));
import { ToastProvider } from "../../src/client/components/ToastProvider";
import { AgentSetupSettingsPage } from "../../src/client/pages/AgentSetupSettingsPage";
afterEach(cleanup);

it("loads the link expiry and saves only a changed value", async () => {
  api.mockImplementation(async (_path: string, init?: RequestInit) => init?.method === "PATCH" ? undefined : { install_link_ttl_minutes: 10 });
  render(<MemoryRouter><ToastProvider><AgentSetupSettingsPage /></ToastProvider></MemoryRouter>);
  const input = await screen.findByLabelText("Link Expires After (Minutes)");
  expect(input).toHaveValue("10");
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  for (const value of ["", "0", "1441", "7.5", "abc"]) {
    fireEvent.change(input, { target: { value } });
    expect(input).toHaveAccessibleDescription("Enter a whole number from 1 to 1440.");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  }
  fireEvent.click(screen.getByRole("button", { name: "30 minutes" }));
  expect(input).toHaveValue("30");
  expect(screen.getByRole("button", { name: "30 minutes" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.change(input, { target: { value: "45" } });
  expect(screen.getByRole("button", { name: "30 minutes" })).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/settings/agent-setup", { method: "PATCH", body: JSON.stringify({ install_link_ttl_minutes: 45 }) }));
  expect(await screen.findByText("Link expiry saved.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
});
