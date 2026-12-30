// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentDirectoryProject } from "../../src/shared/contracts";

const state = vi.hoisted(() => ({ api: vi.fn(), draw: vi.fn(), png: vi.fn() }));
vi.mock("../../src/client/auth/AuthProvider", () => ({ useAuth: () => ({ status: "authenticated", user: { role: "admin", permissions: [], email: "admin@example.test" }, logout: vi.fn() }) }));
vi.mock("../../src/client/projects/ProjectProvider", () => ({
  ProjectProvider: ({ children }: { children: ReactNode }) => children,
  useProjects: () => ({ projects: [], selectedProject: null, status: "success", refreshFailures: 0, reloadProjects: vi.fn() })
}));
vi.mock("../../src/client/hooks/useMediaQuery", () => ({ useMediaQuery: () => true }));
vi.mock("../../src/client/api", async (original) => ({ ...await original<typeof import("../../src/client/api")>(), apiFetch: state.api }));
vi.mock("../../src/client/lib/status-image", async (original) => ({
  ...await original<typeof import("../../src/client/lib/status-image")>(), drawStatusImage: state.draw, canvasPng: state.png
}));
import { App } from "../../src/client/App";
import { AppShell } from "../../src/client/components/AppShell";
import { ToastProvider } from "../../src/client/components/ToastProvider";
import { wrapText } from "../../src/client/lib/status-image";

const agent = (id: string, status: "healthy" | "critical", probable_cause: string | null = null) =>
  ({ id, server_name: id, status, probable_cause, last_heartbeat_at: null, maintenance: null });
const directory: AgentDirectoryProject[] = [
  { id: "p1", name: "Shop", maintenance: null, agents: [agent("shop-api", "critical", "nginx is inactive"), agent("shop-db", "healthy")] },
  { id: "p2", name: "Blog", maintenance: null, agents: [agent("blog-web", "healthy")] }
];
const open = (path = "/agent-view") => render(<MemoryRouter initialEntries={[path]}><ToastProvider><App /></ToastProvider></MemoryRouter>);
const lastDrawn = () => state.draw.mock.calls.at(-1)![1];
const setClipboard = (clipboard: unknown) => Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });

beforeEach(() => {
  for (const mock of Object.values(state)) mock.mockReset();
  state.api.mockImplementation(async (path: string) => path === "/api/v1/agents" ? directory : { telegram_group_url: null, telegram_group_enabled: false });
  state.draw.mockResolvedValue(undefined);
  state.png.mockReturnValue(new Blob(["png"], { type: "image/png" }));
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: (entries: unknown[]) => void) {}
    observe() { this.callback([{ contentRect: { width: 712 } }]); }
    disconnect() {}
  });
  vi.stubGlobal("ClipboardItem", class { constructor(public data: Record<string, Promise<Blob>>) {} });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); setClipboard(undefined); });

describe("Agent View", () => {
  it("is reached from the sidebar and lists every agent under its project", async () => {
    open("/projects");
    const views = screen.getByRole("navigation", { name: "Views" });
    expect(within(views).getByRole("link", { name: "Project View" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(views).getByRole("link", { name: "Agent View" }));
    expect(await screen.findByText("Total 3 Agents")).toBeInTheDocument();
    expect(within(views).getByRole("link", { name: "Agent View" })).toHaveAttribute("aria-current", "page");
    expect(within(views).getByRole("link", { name: "Project View" })).not.toHaveAttribute("aria-current");
    const shop = screen.getByRole("region", { name: "Shop" });
    for (const count of ["1 Critical", "1 Healthy"]) expect(within(shop).getByText(count)).toBeInTheDocument();
    expect(within(shop).getByRole("link", { name: "shop-api Critical nginx is inactive Never Reported" })).toHaveAttribute("href", "/projects/p1/agents/shop-api");
  });

  it.each([
    ["/projects/p1/agents/shop-api", true],
    ["/projects/p1", true],
    ["/projects/new", false]
  ])("hides both views only inside a project: %s", (path, hidden) => {
    render(<MemoryRouter initialEntries={[path]}><ToastProvider><AppShell>Page</AppShell></ToastProvider></MemoryRouter>);
    for (const name of ["Project View", "Agent View"]) {
      const link = screen.queryByRole("link", { name });
      if (hidden) expect(link).not.toBeInTheDocument();
      else expect(link).toHaveAttribute("href");
    }
  });

  it("filters, matches project names, and offers a way back from an empty result", async () => {
    open("/agent-view?agent_filter=attention");
    await screen.findByText("shop-api");
    expect(screen.queryByText("shop-db")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "All Agents (3)" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "blog" } });
    expect(screen.getByText("blog-web")).toBeInTheDocument();
    expect(screen.queryByText("shop-api")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nothing" } });
    expect(screen.getByRole("button", { name: "Export" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Clear Search And Filter" }));
    expect(screen.getByText("shop-db")).toBeInTheDocument();
  });

  it("opens the export with nothing picked, follows the picks, and copies the image", async () => {
    setClipboard({ write: async (items: { data: Record<string, Promise<Blob>> }[]) => { await items[0].data["image/png"]; } });
    open("/agent-view?agent_filter=attention");
    fireEvent.click(await screen.findByRole("button", { name: "Export" }));
    expect(screen.getByText("0 of 3 agents picked")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "None" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Copy Image" })).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: /^shop-api/ }));
    expect(screen.getByText("1 of 3 agents picked")).toBeInTheDocument();
    expect(lastDrawn()).toMatchObject({ projects: [{ name: "Shop", agents: [{ server_name: "shop-api", cause: "nginx is inactive" }] }] });
    expect(state.draw.mock.calls.at(-1)![2]).toBe(680);
    expect((screen.getByRole("checkbox", { name: /^Shop/ }) as HTMLInputElement).indeterminate).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /^Blog/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Show Probable Cause" }));
    expect(lastDrawn().projects.map((project: { name: string }) => project.name)).toEqual(["Shop", "Blog"]);
    expect(lastDrawn().projects[0].agents[0].cause).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Copy Image" }));
    expect(await screen.findByRole("button", { name: "Image Copied" })).toBeInTheDocument();
    expect(state.png).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "None" }));
    expect(screen.getByRole("button", { name: "Copy Image" })).toBeDisabled();
    expect(screen.getByText("No Agents Picked")).toBeInTheDocument();
  });

  it("points to the download when the browser cannot copy images", async () => {
    setClipboard(undefined);
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Export" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Quick Pick" })).getByRole("button", { name: "All" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy Image" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Use Download PNG instead."));
  });

  it("wraps image text at words and breaks only words that are too long", () => {
    const measure = (text: string) => text.length;
    expect(wrapText("nginx is inactive", 9, measure)).toEqual(["nginx is", "inactive"]);
    expect(wrapText("a-very-long-server", 7, measure)).toEqual(["a-very-", "long-se", "rver"]);
    expect(wrapText("late again", 6, measure, 3)).toEqual(["", "late", "again"]);
  });
});
