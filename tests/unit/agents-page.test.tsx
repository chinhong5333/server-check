// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSummary, ProjectSummary } from "../../src/shared/contracts";

const { apiFetchMock, projectFixture, authFixture } = vi.hoisted(() => ({
  authFixture: { role: "admin", permissions: [] as string[] },
  apiFetchMock: vi.fn(),
  projectFixture: {
    id: "project-1",
    name: "Project Atlas",
    slug: "project-atlas",
    ram_available_threshold_percent: 15,
    disk_available_threshold_percent: 10,
    load_5_per_core_threshold: 1,
    heartbeat_interval_seconds: 120,
    healthy_agents: 1,
    new_agents: 0,
    warning_agents: 0,
    critical_agents: 0,
    security_alert_agents: 0,
    stale_agents: 1
  } satisfies ProjectSummary
}));

vi.mock("../../src/client/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/client/api")>();
  return { ...actual, apiFetch: apiFetchMock };
});

vi.mock("../../src/client/projects/ProjectProvider", () => ({
  useProjects: () => ({
    selectedProject: projectFixture,
    status: "success",
    error: null,
    reloadProjects: vi.fn()
  })
}));

vi.mock("../../src/client/auth/AuthProvider", () => ({
  useAuth: () => ({
    user: { id: "user-1", email: "operator@example.com", role: authFixture.role, permissions: authFixture.permissions },
    logout: vi.fn()
  })
}));

vi.mock("../../src/client/hooks/useMediaQuery", () => ({
  useMediaQuery: () => true
}));

import { InstallAgentPage } from "../../src/client/pages/InstallAgentPage";
import { AppShell } from "../../src/client/components/AppShell";
import { ToastProvider } from "../../src/client/components/ToastProvider";
import { holdToConfirm } from "./helpers/hold-confirm";

const agents: AgentSummary[] = [
  {
    id: "agent-1",
    server_name: "atlas-web-01",
    health_api_url: "https://atlas.example.com/api/health",
    status: "healthy",
    probable_cause: null,
    last_heartbeat_at: 1_788_252_764_000,
    last_metrics_at: 1_788_252_764_000,
    agent_version: "1.1.0",
    ram_available_percent: 44,
    disk_available_percent: 62,
    load_5_per_core: 0.4,
    latest_load_5: 0.76,
    health_outcome: "healthy",
    health_http_status_code: 200,
    health_latency_ms: 42,
    ram_available_threshold_percent: 15,
    disk_available_threshold_percent: 10,
    load_5_per_core_threshold: 1.5,
    heartbeat_interval_seconds: 120,
    telegram_alert_cooldown_seconds: 900
  },
  {
    id: "agent-2",
    server_name: "atlas-worker-01",
    health_api_url: "https://worker.atlas.example.com/health",
    status: "new",
    probable_cause: "Awaiting first heartbeat",
    last_heartbeat_at: null,
    last_metrics_at: null,
    agent_version: null,
    ram_available_percent: null,
    disk_available_percent: null,
    load_5_per_core: null,
    latest_load_5: null,
    health_outcome: null,
    health_http_status_code: null,
    health_latency_ms: null,
    ram_available_threshold_percent: 20,
    disk_available_threshold_percent: 12,
    load_5_per_core_threshold: 2,
    heartbeat_interval_seconds: 300,
    telegram_alert_cooldown_seconds: 1800
  }
];

const replacementInstallation = {
  agent_id: "agent-1",
  script_filename: "server-check-atlas-web-renamed.sh",
  script: "#!/bin/sh\n# protected replacement\n",
  crontab_entry: "* * * * * /bin/sh '/root/server-check-atlas-web-renamed.sh'",
  credential_shown_once: true as const
};

function renderAgentsPage(path = "/projects/project-1/agents") {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <InstallAgentPage />
      </MemoryRouter>
    </ToastProvider>
  );
}

function renderNavigableAgentsPage() {
  return render(<ToastProvider><MemoryRouter initialEntries={["/projects/project-1/agents"]}>
    <Routes>
      <Route path="/projects/project-1/agents" element={<InstallAgentPage />} />
      <Route path="/projects/project-1/agents/:agentId" element={<p>Agent Detail Opened</p>} />
    </Routes>
  </MemoryRouter></ToastProvider>);
}

function prepareActions(name: string) {
  const panel = screen.getByLabelText(`Actions For ${name}`);
  let open = false;
  Object.assign(panel, {
    showPopover: () => { open = true; panel.style.display = "block"; },
    hidePopover: () => { open = false; panel.style.display = "none"; }
  });
  vi.spyOn(panel, "matches").mockImplementation(() => open);
}

/** Row actions live in the More menu; open it and return the named action. */
async function rowAction(name: string, action: string) {
  await screen.findByText(name);
  prepareActions(name);
  fireEvent.click(screen.getByRole("button", { name: `More Actions For ${name}` }));
  return screen.getByRole("button", { name: action });
}

describe("project-scoped agents page", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    authFixture.role = "admin";
    authFixture.permissions = [];
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("opens agent details when a non-interactive row cell is clicked", async () => {
    apiFetchMock.mockResolvedValue(agents);
    renderNavigableAgentsPage();
    fireEvent.click(await screen.findByText("56.0%"));
    expect(await screen.findByText("Agent Detail Opened")).toBeInTheDocument();
  });

  it("keeps row navigation separate from opening More and Edit", async () => {
    apiFetchMock.mockResolvedValue(agents);
    renderNavigableAgentsPage();
    await screen.findByText("atlas-web-01");
    prepareActions("atlas-web-01");
    fireEvent.click(screen.getByRole("button", { name: "More Actions For atlas-web-01" }));
    expect(screen.queryByText("Agent Detail Opened")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit atlas-web-01" }));
    expect(await screen.findByRole("dialog", { name: "Edit atlas-web-01" })).toBeInTheDocument();
    expect(screen.queryByText("Agent Detail Opened")).not.toBeInTheDocument();
  });

  it("lets a view-only member open details through the View menu item", async () => {
    authFixture.role = "sub_admin";
    authFixture.permissions = ["view_projects"];
    apiFetchMock.mockResolvedValue(agents);
    renderNavigableAgentsPage();
    await screen.findByText("atlas-web-01");
    prepareActions("atlas-web-01");
    fireEvent.click(screen.getByRole("button", { name: "More Actions For atlas-web-01" }));
    const view = screen.getByRole("link", { name: "View atlas-web-01" });
    expect(view).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Edit atlas-web-01" })).not.toBeInTheDocument();
    fireEvent.click(view);
    expect(await screen.findByText("Agent Detail Opened")).toBeInTheDocument();
  });

  it("filters the inventory by health and search and recovers from no matching agents", async () => {
    apiFetchMock.mockResolvedValue(agents);
    renderAgentsPage();
    await screen.findByRole("heading", { name: "Registered Agents" });
    fireEvent.click(screen.getByRole("button", { name: "Healthy Agents (1)" }));
    expect(screen.getByText("atlas-web-01")).toBeInTheDocument();
    expect(screen.queryByText("atlas-worker-01")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search Agents" }), { target: { value: "missing" } });
    expect(screen.getByText("No Matching Agents")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear Filters" }));
    expect(screen.getByText("atlas-worker-01")).toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Search Agents" });
    fireEvent.change(search, { target: { value: "all" } });
    expect(search).toHaveValue("all");
    expect(screen.getByText("No Matching Agents")).toBeInTheDocument();
    fireEvent.change(search, { target: { value: " WORKER " } });
    fireEvent.click(screen.getByRole("button", { name: "Agents Needing Attention (1)" }));
    expect(screen.getByText("atlas-worker-01")).toBeInTheDocument();
    expect(screen.queryByText("atlas-web-01")).not.toBeInTheDocument();
    expect(screen.getByText("1 Of 2 Agents")).toBeInTheDocument();
  });

  it("uses canonical project workspace navigation instead of a global project selector", async () => {
    apiFetchMock.mockResolvedValue({ telegram_group_url: "https://t.me/+exampleGroup", telegram_group_enabled: true });
    render(
      <MemoryRouter initialEntries={["/projects/project-1/agents"]}>
        <AppShell><p>Workspace content</p></AppShell>
      </MemoryRouter>
    );

    expect(screen.queryByRole("navigation", { name: "Global" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Projects", exact: true })).not.toBeInTheDocument();
    const projectNavigation = screen.getByRole("navigation", { name: "Project workspace for Project Atlas" });
    const settingsLink = screen.getByRole("link", { name: "Settings" });
    const currentProjectLabel = screen.getByText("Current Project");
    const overviewLink = within(projectNavigation).getByRole("link", { name: "Overview" });
    const projectSelector = screen.getByRole("link", {
      name: "Switch Project: Project Atlas"
    });

    expect(screen.getByRole("link", { name: /Server Monitor\s*Internal Operations/ })).toHaveAttribute("href", "/projects");
    expect(screen.queryByRole("link", { name: "All projects" })).not.toBeInTheDocument();
    expect(settingsLink).toHaveAttribute("href", "/settings");
    expect(overviewLink).toHaveAttribute(
      "href",
      "/projects/project-1"
    );
    expect(projectSelector).toHaveAttribute("href", "/projects");
    expect(projectSelector).toHaveAttribute("title", "Switch Project");
    const accountLink = screen.getByRole("link", { name: "Account Settings: operator@example.com" });
    expect(accountLink).toHaveAttribute("href", "/settings/password");
    expect(accountLink).toHaveTextContent("operator@example.com");
    expect(screen.queryByRole("link", { name: "Account Settings", exact: true })).not.toBeInTheDocument();
    expect(settingsLink).toHaveClass("icon-button");
    expect(settingsLink.parentElement).toContainElement(screen.getByRole("group", { name: "Theme" }));
    expect(currentProjectLabel.compareDocumentPosition(overviewLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Agents/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Incidents" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Project setting" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
    const alertLink = await screen.findByRole("link", { name: "Open Telegram Alerts" });
    expect(alertLink).toHaveAttribute("href", "https://t.me/+exampleGroup");
    expect(alertLink.nextElementSibling).toHaveClass("sidebar__bottom");
  });
  it("shows edit actions without delete or rotation for a scoped sub-admin", async () => {
    authFixture.role="sub_admin";authFixture.permissions=["view_projects","edit_agent_settings"];
    apiFetchMock.mockResolvedValue(agents);
    renderAgentsPage();
    await screen.findByRole("heading",{name:"Registered Agents"});
    expect(screen.getByRole("button",{name:"Register Agent"})).toBeInTheDocument();
    expect(screen.getByLabelText("Edit atlas-web-01")).toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Rotate atlas-web-01 Access Secret"})).not.toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Delete atlas-web-01"})).not.toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Rename Project"})).not.toBeInTheDocument();
    expect(screen.queryByRole("button",{name:"Delete Project"})).not.toBeInTheDocument();
  });

  it("shows one project with its agent roster before registration", async () => {
    apiFetchMock.mockResolvedValue(agents);

    renderAgentsPage();

    expect(
      await screen.findByRole("heading", { level: 1, name: "Operations Overview" })
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Project summary")).not.toBeInTheDocument();
    prepareActions("Project Atlas");
    fireEvent.click(screen.getByRole("button", { name: "More Actions For Project Atlas" }));
    expect(screen.getByRole("button", { name: "Rename Project" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete Project" })).toBeInTheDocument();
    expect(screen.queryByText("Open incidents")).not.toBeInTheDocument();
    expect(screen.queryByText("RAM alert below")).not.toBeInTheDocument();
    expect(screen.getAllByText("RAM")).toHaveLength(2);
    expect(screen.getByText("56.0%")).toBeInTheDocument();
    expect(screen.getAllByText("Disk")).toHaveLength(2);
    expect(screen.getByText("38.0%")).toBeInTheDocument();
    expect(screen.getAllByText("Load")).toHaveLength(2);
    expect(screen.getByText("0.40")).toBeInTheDocument();
    expect(screen.queryByText("0.4x")).not.toBeInTheDocument();
    expect(screen.queryByText("CPU Load")).not.toBeInTheDocument();
    expect(screen.queryByText("1 project")).not.toBeInTheDocument();
    expect(screen.queryByText("many agents")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Registered Agents" })).toBeInTheDocument();
    const rosterTable = screen.getByRole("table", { name: /Current status, resource usage/ });
    const rosterHead = within(rosterTable.querySelector("thead")!);
    expect(rosterTable).toHaveClass("agent-roster-table");
    expect(screen.getByRole("columnheader", { name: "Agent Name" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Server" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All Agents (2)" })).toBeInTheDocument();
    expect(screen.queryByText("Select an agent to inspect its metrics and incidents.")).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Resource Use" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Activity" })).not.toBeInTheDocument();
    expect(rosterHead.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "Status And Problem",
      "Agent Name",
      "Resource Use",
      "Health Checks",
      "Security Checks",
      "Actions",
    ]);
    expect(screen.queryByRole("columnheader", { name: "Application API" })).not.toBeInTheDocument();
    expect(screen.getByText("atlas-web-01")).toBeInTheDocument();
    expect(screen.getByText("atlas-worker-01")).toBeInTheDocument();
    expect(screen.queryByText("No active condition")).not.toBeInTheDocument();
    expect(screen.getByText("Awaiting first heartbeat")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View Agent Detail For atlas-web-01" })).toHaveAttribute(
      "href",
      "/projects/project-1/agents/agent-1"
    );
    expect(screen.getByLabelText("Edit atlas-web-01")).toBeInTheDocument();
    expect(screen.getByLabelText("Rotate atlas-web-01 Access Secret")).toHaveAttribute(
      "aria-haspopup",
      "dialog"
    );
    expect(screen.getByLabelText("Delete atlas-web-01")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View Agent Detail For atlas-web-01" })).toHaveAttribute(
      "title",
      "View Agent Detail"
    );
    expect(screen.getByLabelText("Edit atlas-web-01")).toHaveAttribute(
      "aria-haspopup",
      "dialog"
    );
    expect(screen.getByLabelText("Delete atlas-web-01")).toHaveAttribute(
      "aria-haspopup",
      "dialog"
    );
    expect(screen.queryByRole("heading", { name: "Register Agent" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Register Agent" }));

    expect(screen.getByRole("dialog", { name: "Register Agent" })).toHaveClass("agent-dialog--agent-form");
    expect(screen.getByRole("heading", { name: "Register Agent" })).toBeInTheDocument();
    expect(
      screen.getByText("The new agent will belong to Project Atlas.")
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Health timeout (seconds)")).not.toBeInTheDocument();
    const serverDetailsGroup = screen.getByRole("group", { name: "Server Details" });
    const serverNameField = screen.getByLabelText("Server Name");
    expect(within(serverDetailsGroup).queryByLabelText("Middleware API URL")).not.toBeInTheDocument();
    expect(serverNameField.parentElement?.parentElement).toHaveClass("form-section__grid");
    const thresholdsGroup = screen.getByRole("group", { name: "Resource Thresholds" });
    const heartbeatGroup = screen.getByRole("group", { name: "Alert Timing" });
    // Guided registration: each section is its own step panel; only the first step starts active.
    expect(thresholdsGroup.closest(".agent-settings-panels")).toBe(heartbeatGroup.closest(".agent-settings-panels"));
    expect(serverDetailsGroup.closest("[data-active]")).toHaveAttribute("data-active", "true");
    expect(thresholdsGroup.closest("[data-active]")).toHaveAttribute("data-active", "false");
    expect(screen.getByLabelText("RAM Usage Threshold (%)")).toHaveValue("85");
    expect(screen.getByLabelText("Storage Usage Threshold (%)")).toHaveValue("90");
    expect(screen.getByLabelText("Load Per Core Threshold")).toHaveValue("1.5");
    expect(screen.getByLabelText("Alert If No Heartbeat For")).toHaveValue("120");
    expect(screen.getByLabelText("Issue Alert Interval")).toHaveValue("900");
    expect(screen.getByLabelText("Recovery Interval")).toHaveValue("30");
    expect(screen.getByText("Minimum gap between repeat alerts for the same issue.")).toBeInTheDocument();
    expect(screen.getByText("Alerts at or above this RAM usage.")).toBeInTheDocument();
    expect(screen.getByText("Alerts at or above this storage usage.")).toBeInTheDocument();
    expect(screen.getByText("Five-minute load divided by logical CPU count.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("Server Name")).toHaveFocus());
    const registrationDialog = screen.getByRole("dialog", { name: "Register Agent" });
    const cancelEvent = new Event("cancel", { bubbles: true, cancelable: true });
    fireEvent(registrationDialog, cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    fireEvent.click(registrationDialog);
    expect(screen.getByRole("dialog", { name: "Register Agent" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next: Thresholds" }));
    expect(screen.getByText("Enter a server name.")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Agent Registration Progress" })).getAllByRole("listitem")[0]).toHaveAttribute("aria-current", "step");
    fireEvent.click(screen.getByRole("button", { name: "Close Registration" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Register Agent" })).toHaveFocus());
  });

  it("warns when the last heartbeat exceeds the agent interval", async () => {
    vi.spyOn(Date, "now").mockReturnValue((agents[0].last_heartbeat_at ?? 0) + 151_000);
    apiFetchMock.mockResolvedValue([
      {
        ...agents[0],
        status: "critical",
        probable_cause: "Heartbeat overdue"
      }
    ]);

    renderAgentsPage();

    const row = await screen.findByRole("row", { name: /atlas-web-01/i });
    expect(within(row).getByText("Critical")).toBeInTheDocument();
    expect(within(row).getByText("Heartbeat overdue")).toBeInTheDocument();
    expect(within(row).getByText("Overdue")).toBeInTheDocument();
    expect(within(row).queryByText(/heartbeat interval · 2 mins/i)).not.toBeInTheDocument();
    expect(within(row).queryByText("HTTP 200 · 42 ms")).not.toBeInTheDocument();
  });

  it("explains the empty relationship and offers the first registration", async () => {
    apiFetchMock.mockResolvedValue([]);

    renderAgentsPage();

    expect(await screen.findByText("No Registered Agents")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register First Agent" })).toBeInTheDocument();
  });

  it("confirms agent registration with a toast", async () => {
    apiFetchMock.mockImplementation((_path, init) =>
      init?.method === "POST" ? Promise.resolve(replacementInstallation) : Promise.resolve(agents)
    );

    renderAgentsPage();

    fireEvent.click(await screen.findByRole("button", { name: "Register Agent" }));
    fireEvent.change(screen.getByLabelText("Server Name"), {
      target: { value: "atlas-api-01" }
    });
    expect(screen.queryByLabelText("Middleware API URL")).not.toBeInTheDocument();
    for (const step of ["Next: Thresholds", "Next: Alert Timing", "Next: Checks"]) fireEvent.click(screen.getByRole("button", { name: step }));
    expect(within(screen.getByRole("list", { name: "Agent Registration Progress" })).getAllByRole("listitem")[3]).toHaveAttribute("aria-current", "step");
    fireEvent.change(screen.getByLabelText("Middleware API URL"), {
      target: { value: "https://api.atlas.example.com/health" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Generate Script" }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/v1/projects/project-1/agent-installations",
        {
          method: "POST",
          body: JSON.stringify({
            server_name: "atlas-api-01",
            health_api_url: "https://api.atlas.example.com/health",
            checks: { apache: true, nginx: false, middleware_api: true },
            security_checks: { ssh_logins: true, watched_files: true, listening_ports: true, cloud_assist: true, agent_self_check: true },
            ram_available_threshold_percent: 15,
            disk_available_threshold_percent: 10,
            load_5_per_core_threshold: 1.5,
            heartbeat_interval_seconds: 120,
            telegram_alert_cooldown_seconds: 900,
            telegram_recovery_cooldown_seconds: 30,
            middleware_failure_threshold: 2
          })
        }
      )
    );
    expect(await screen.findByRole("dialog", { name: "Agent Registered" })).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Notifications" })).getByRole("status")
    ).toHaveTextContent("Agent registered. Save the generated script.");
  });

  it("opens the two-step setup modal and requires two confirmations before discarding the one-time secret", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiFetchMock.mockImplementation((_path, init) =>
      init?.method === "POST" ? Promise.resolve(replacementInstallation) : Promise.resolve(agents)
    );

    renderAgentsPage();

    fireEvent.click(await screen.findByRole("button", { name: "Register Agent" }));
    fireEvent.change(screen.getByLabelText("Server Name"), { target: { value: "atlas-api-01" } });
    for (const step of ["Next: Thresholds", "Next: Alert Timing", "Next: Checks"]) fireEvent.click(screen.getByRole("button", { name: step }));
    fireEvent.change(screen.getByLabelText("Middleware API URL"), {
      target: { value: "https://api.atlas.example.com/health" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Generate Script" }));

    expect(await screen.findByRole("dialog", { name: "Agent Registered" })).toBeInTheDocument();
    expect(document.querySelector(".agent-roster-surface")).not.toBeNull();
    const backButton = screen.getByRole("button", { name: "Close Agent Setup" });
    expect(screen.queryByRole("textbox", { name: "Script Path" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next: Run Setup" }));
    expect(screen.getByLabelText("One-Line Setup Command")).toHaveTextContent("chmod 700 '/root/server-check-atlas-web-renamed.sh'");
    expect(screen.getByRole("button", { name: "Copy Setup Command" })).toBeInTheDocument();

    fireEvent.click(backButton);
    expect(screen.getByRole("dialog", { name: "Leave the Access Secret Page?" })).toBeInTheDocument();
    expect(screen.getByText(/cannot open this access secret or generated script again/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "I Saved The Script — Continue" }));
    expect(screen.getByRole("dialog", { name: "Confirm Leaving the Access Secret Page" })).toBeInTheDocument();
    expect(screen.getByText(/cannot be reopened/i)).toBeInTheDocument();

    holdToConfirm(screen.getByRole("button", { name: "Close Page And Return To Overview" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Operations Overview" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Agent Registered" })).not.toBeInTheDocument();
  });

  it("updates agent settings without rotating its secret", async () => {
    apiFetchMock.mockImplementation((_path, init) =>
      init?.method === "PUT" ? Promise.resolve(undefined) : Promise.resolve(agents)
    );

    renderAgentsPage();

    fireEvent.click(await rowAction("atlas-web-01", "Edit atlas-web-01"));
    expect(
      screen.getByRole("dialog", { name: "Edit atlas-web-01" })
    ).toHaveClass("agent-dialog--agent-form");
    const nameInput = screen.getByLabelText("Server Name");
    expect(nameInput).toHaveValue("atlas-web-01");
    expect(screen.getByLabelText("RAM Usage Threshold (%)")).toHaveValue("85");
    expect(screen.getByLabelText("Storage Usage Threshold (%)")).toHaveValue("90");
    expect(screen.queryByLabelText("Middleware API URL")).not.toBeInTheDocument();
    expect(screen.queryByText(/saving keeps the current access secret/i)).not.toBeInTheDocument();
    fireEvent.change(nameInput, { target: { value: "atlas-web-renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/v1/projects/project-1/agents/agent-1",
        {
          method: "PUT",
          body: JSON.stringify({
            server_name: "atlas-web-renamed",
            ram_available_threshold_percent: 15,
            disk_available_threshold_percent: 10,
            load_5_per_core_threshold: 1.5,
            heartbeat_interval_seconds: 120,
            telegram_alert_cooldown_seconds: 900,
            telegram_recovery_cooldown_seconds: 30,
            middleware_failure_threshold: 2,
            checks: { apache: true, nginx: false, middleware_api: true },
            security_checks: { ssh_logins: true, watched_files: true, listening_ports: true, cloud_assist: true, agent_self_check: true }
          })
        }
      )
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit atlas-web-01" })).not.toBeInTheDocument());
    expect(screen.queryByRole("heading", { level: 1, name: "Agent updated" })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Notifications" })).getByRole("status")
    ).toHaveTextContent("Agent settings saved. Access secret unchanged.");
  });

  it("restores focus after closing the edit modal", async () => {
    apiFetchMock.mockResolvedValue(agents);

    renderAgentsPage();

    fireEvent.click(await rowAction("atlas-web-01", "Edit atlas-web-01"));
    await waitFor(() => expect(screen.getByLabelText("Server Name")).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: "Close Edit Form" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "More Actions For atlas-web-01" })).toHaveFocus());
  });

  it("opens the requested agent rotation setup without rotating automatically", async () => {
    apiFetchMock.mockResolvedValue(agents);
    renderAgentsPage("/projects/project-1?rotate_agent=agent-1");
    expect(await screen.findByRole("dialog", { name: "Rotate Access Secret For atlas-web-01?" })).toBeInTheDocument();
    expect(screen.getByLabelText("Middleware API URL")).toHaveValue("https://atlas.example.com/api/health");
    expect(apiFetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Close Access Secret Rotation" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("rejects a rotation shortcut for an agent outside the selected project", async () => {
    apiFetchMock.mockResolvedValue(agents);
    renderAgentsPage("/projects/project-1?rotate_agent=missing-agent");
    expect(await screen.findByText("The selected agent is no longer available in this project.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(apiFetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("does not open rotation shortcuts for non-admin users", async () => {
    authFixture.role = "operator"; apiFetchMock.mockResolvedValue(agents);
    renderAgentsPage("/projects/project-1?rotate_agent=agent-1");
    await screen.findByRole("heading", { name: "Registered Agents" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(apiFetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("rotates an agent secret only through explicit confirmation", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiFetchMock.mockImplementation((_path, init) =>
      init?.method === "POST" ? Promise.resolve(replacementInstallation) : Promise.resolve(agents)
    );

    renderAgentsPage();

    fireEvent.click(await rowAction("atlas-web-01", "Rotate atlas-web-01 Access Secret"));
    expect(screen.getByRole("dialog", { name: "Rotate Access Secret For atlas-web-01?" })).toBeInTheDocument();
    expect(screen.getByLabelText("Middleware API URL")).toHaveValue("https://atlas.example.com/api/health");
    expect(screen.getByText(/current script will stop authenticating immediately/i)).toBeInTheDocument();
    holdToConfirm(screen.getByRole("button", { name: "Rotate And Generate Script" }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/v1/projects/project-1/agents/agent-1/credential-rotation",
        {
          method: "POST",
          body: JSON.stringify({ health_api_url: "https://atlas.example.com/api/health", checks: { apache: true, nginx: false, middleware_api: true } })
        }
      )
    );
    expect(await screen.findByRole("dialog", { name: "Access Secret Rotated" })).toBeInTheDocument();
    expect(screen.getByText(/old secret revoked/i)).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Notifications" })).getByRole("status")
    ).toHaveTextContent("Access secret rotated. Install the replacement script.");
  });

  it("keeps the saved Middleware API URL when its check is turned off for a replacement", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiFetchMock.mockImplementation((_path, init) => init?.method === "POST" ? Promise.resolve(replacementInstallation) : Promise.resolve(agents));
    renderAgentsPage();
    fireEvent.click(await rowAction("atlas-web-01", "Rotate atlas-web-01 Access Secret"));
    fireEvent.click(screen.getByRole("checkbox", { name: /^Middleware API/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^Nginx/ }));
    expect(screen.queryByLabelText("Middleware API URL")).not.toBeInTheDocument();
    holdToConfirm(screen.getByRole("button", { name: "Rotate And Generate Script" }));
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/v1/projects/project-1/agents/agent-1/credential-rotation", {
        method: "POST", body: JSON.stringify({ health_api_url: "https://atlas.example.com/api/health", checks: { apache: true, nginx: true, middleware_api: false } })
      }
    ));
  });

  it("requires confirmation before deleting and revoking an agent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiFetchMock.mockImplementation((_path, init) =>
      init?.method === "DELETE" ? Promise.resolve(undefined) : Promise.resolve(agents)
    );

    renderAgentsPage();

    fireEvent.click(await rowAction("atlas-web-01", "Delete atlas-web-01"));
    expect(
      screen.getByRole("dialog", { name: "Delete atlas-web-01?" })
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Delete atlas-web-01?" })).toBeInTheDocument();
    expect(screen.getByText(/access secret will stop working immediately/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    const closeDeleteButton = screen.getByRole("button", { name: "Close Deletion Confirmation" });
    await waitFor(() => expect(closeDeleteButton).toHaveFocus());
    fireEvent.click(closeDeleteButton);
    const moreButton = screen.getByRole("button", { name: "More Actions For atlas-web-01" });
    await waitFor(() => expect(moreButton).toHaveFocus());
    fireEvent.click(moreButton);
    fireEvent.click(screen.getByRole("button", { name: "Delete atlas-web-01" }));
    holdToConfirm(screen.getByRole("button", { name: "Delete Agent" }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/v1/projects/project-1/agents/agent-1",
        { method: "DELETE" }
      )
    );
    expect(
      within(screen.getByRole("region", { name: "Notifications" })).getByRole("status")
    ).toHaveTextContent("Agent deleted. Access revoked.");
  });
});
