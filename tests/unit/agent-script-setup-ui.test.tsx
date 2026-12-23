// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../../src/client/api", () => ({ apiFetch: api }));
import { AgentScriptSetup } from "../../src/client/components/AgentScriptSetup";

const installation = { agent_id: "synthetic", script_filename: "original.sh", script: "#!/bin/sh\n# synthetic only\n", crontab_entry: "* * * * * /bin/sh '/root/original.sh'", credential_shown_once: true as const, install_link_ttl_minutes: 15 };
const url = "https://monitor.example.test/install/synthetic-token";
let status: { status: string; first_report_at: number | null };
let clicked: string[];
const posts = () => api.mock.calls.filter(([, init]) => init?.method === "POST");
const show = (props: Partial<Parameters<typeof AgentScriptSetup>[0]> = {}) => render(<AgentScriptSetup installation={installation} agentName="agent-01" projectName="Production" {...props} />);
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function generateLink() { fireEvent.click(screen.getByRole("button", { name: "Generate Link" })); await wait(0); }

beforeEach(() => {
  vi.useFakeTimers();
  status = { status: "ready", first_report_at: null };
  clicked = [];
  api.mockReset();
  api.mockImplementation(async (_path: string, init?: RequestInit) => init?.method === "POST" ? { link_id: `link-${posts().length}`, url, expires_in_ms: 600_000 } : status);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.download); });
  Object.assign(URL, { createObjectURL: () => "blob:synthetic", revokeObjectURL: () => undefined });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("generates a link only when asked, then shows one command that keeps the old script until the download worked", async () => {
  show();
  expect(screen.getByText("agent-01")).toBeInTheDocument();
  expect(screen.getByText("Production")).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "One-Line Install" })).toHaveTextContent("The link works once, for 15 minutes.");
  await wait(10_000);
  expect(api).not.toHaveBeenCalled();
  await generateLink();
  expect(api).toHaveBeenCalledWith("/api/v1/agents/synthetic/install-links", { method: "POST", body: JSON.stringify({ script: installation.script }) });
  expect(screen.getByRole("heading", { name: "One-Line Install" })).toHaveFocus();
  const command = screen.getByLabelText("One-Line Install Command").textContent!;
  expect(command.startsWith(`(umask 077; rm -f '/root/original.sh.new' && : > '/root/original.sh.new' && curl -fsS -o '/root/original.sh.new' '${url}') && rm -f '/root/original.sh' && mv '/root/original.sh.new' '/root/original.sh' && chmod 700 `)).toBe(true);
  expect(command).toMatch(/\| crontab - && \/bin\/sh '\/root\/original.sh'$/);
  expect(screen.getByText("· Expires In 10:00")).toBeInTheDocument();
  await wait(18_000);
  expect(screen.getByText("· Expires In 9:42")).toBeInTheDocument();
});

it.each(["success", "failure"])("preserves %s feedback and copies the exact install command", async outcome => {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = outcome === "success" ? vi.fn().mockResolvedValue(undefined) : vi.fn().mockRejectedValue(new Error("Synthetic clipboard failure"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    show(); await generateLink();
    fireEvent.click(screen.getByRole("button", { name: "Copy Install Command" })); await wait(0);
    expect(screen.getByRole("button", { name: outcome === "success" ? "Copied" : "Copy Failed" })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(screen.getByLabelText("One-Line Install Command").textContent);
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("keeps the live link when Change edits the path", async () => {
  show(); await generateLink();
  fireEvent.click(screen.getByRole("button", { name: "Change Script Path" }));
  const field = screen.getByRole("textbox", { name: "Script Path" });
  expect(field).toHaveFocus();
  expect(screen.getByRole("region", { name: "Link Ready" })).toHaveTextContent("Expires in 10:00");
  fireEvent.change(field, { target: { value: "/opt/renamed.sh" } });
  fireEvent.click(screen.getByRole("button", { name: "Next: Run On Server" }));
  expect(screen.getByLabelText("Script Path")).toHaveTextContent("/opt/renamed.sh");
  expect(screen.getByLabelText("One-Line Install Command")).toHaveTextContent(`'/opt/renamed.sh.new' '${url}'`);
  expect(screen.getByLabelText("One-Line Install Command")).not.toHaveTextContent("original.sh");
  expect(posts()).toHaveLength(1);
});

it("follows the download and the first report, then stops asking", async () => {
  show(); await generateLink();
  status = { status: "used", first_report_at: null }; await wait(3_000);
  expect(screen.getByRole("status")).toHaveTextContent("Script Downloaded");
  expect(screen.queryByRole("button", { name: "Copy Install Command" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Change Script Path" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
  api.mockRejectedValueOnce(new Error("Connection lost")); await wait(3_000);
  expect(screen.getByRole("status")).toHaveTextContent("Script Downloaded");
  status = { status: "used", first_report_at: Date.now() }; await wait(3_000);
  expect(screen.getByRole("status")).toHaveTextContent("Agent Installed");
  expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
  const calls = api.mock.calls.length; await wait(30_000);
  expect(api.mock.calls).toHaveLength(calls);
});

it("asks the server as soon as the countdown ends, so a last-second download is not shown as expired", async () => {
  show();
  api.mockResolvedValueOnce({ link_id: "link-1", url, expires_in_ms: 601_000 });
  await generateLink(); await wait(600_500);
  status = { status: "used", first_report_at: null }; await wait(600); await wait(1);
  expect(screen.getByRole("status")).toHaveTextContent("Script Downloaded");
});

it("shows a countdown of an hour or more with hours", async () => {
  show();
  api.mockResolvedValueOnce({ link_id: "link-1", url, expires_in_ms: 86_400_000 });
  await generateLink(); await wait(18_000);
  expect(screen.getByText("· Expires In 23:59:42")).toBeInTheDocument();
});

it("offers a new link after the old one expired", async () => {
  show(); await generateLink();
  await wait(600_000);
  expect(screen.getByRole("status")).toHaveTextContent("Link Expired");
  expect(screen.queryByRole("button", { name: "Copy Install Command" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "New Link" })); await wait(0);
  expect(screen.getByRole("status")).toHaveTextContent("Works Once");
  expect(screen.getByRole("heading", { name: "One-Line Install" })).toHaveFocus();
  expect(posts()).toHaveLength(2);
});

it("stays on step 1 with the reason when a link cannot be generated", async () => {
  show();
  api.mockRejectedValueOnce(new Error("This script is no longer current."));
  await generateLink();
  expect(screen.getByRole("alert")).toHaveTextContent("This script is no longer current.");
  expect(screen.getByRole("button", { name: "Generate Link" })).toBeEnabled();
});

it("lists every manual command in order and downloads the file only when asked, without a link", () => {
  show({ compact: true });
  fireEvent.change(screen.getByRole("textbox", { name: "Script Path" }), { target: { value: "/root/myfile.sh" } });
  fireEvent.click(screen.getByRole("button", { name: "Set Up Manually" }));
  expect(clicked).toEqual([]);
  expect(screen.getByRole("heading", { name: "Manual Setup" })).toHaveFocus();
  const items = within(screen.getAllByRole("list").at(-1)!).getAllByRole("listitem");
  expect(items).toHaveLength(5);
  ["rm -f '/root/myfile.sh'", "/root/myfile.sh", "chmod 700 '/root/myfile.sh'", "| crontab -", "/bin/sh '/root/myfile.sh'"].forEach((text, index) => expect(items[index]).toHaveTextContent(text));
  expect(items.map((item) => item.textContent!.includes("Optional"))).toEqual([true, false, false, false, false]);
  fireEvent.click(screen.getByRole("button", { name: "Download Script" }));
  expect(clicked).toEqual(["myfile.sh"]);
  fireEvent.click(screen.getByRole("button", { name: "Download Again" }));
  expect(clicked).toHaveLength(2);
  expect(screen.getByText("View Script").parentElement).not.toHaveAttribute("open");
  fireEvent.click(screen.getByText("View Script"));
  expect(screen.getByLabelText("Replacement Agent Script")).toHaveTextContent("synthetic only");
  expect(api).not.toHaveBeenCalled();
});

it.each(["", "/root/unsafe;command.sh"])("blocks both methods for an invalid path %s and allows recovery", scriptPath => {
  show();
  const input = screen.getByRole("textbox", { name: "Script Path" });
  fireEvent.change(input, { target: { value: scriptPath } });
  expect(input).toHaveAccessibleDescription(/absolute Linux path ending in .sh/);
  expect(screen.getByRole("button", { name: "Generate Link" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Set Up Manually" })).toBeDisabled();
  fireEvent.change(input, { target: { value: "/root/recovered.sh" } });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Generate Link" })).toBeEnabled();
});

it("still saves the one-time script when the generated cron line is unusable", () => {
  show({ installation: { ...installation, crontab_entry: "invalid" } });
  expect(screen.getByRole("alert")).toHaveTextContent("generated cron schedule is unsupported");
  expect(screen.getByRole("button", { name: "Generate Link" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Download Script" }));
  expect(clicked).toEqual(["original.sh"]);
  expect(screen.getByRole("textbox", { name: "Script Path" })).toBeInTheDocument();
});

it("closes from step 2 only after Done Setup is held for 2 seconds", () => {
  const onDone = vi.fn();
  show({ onDone });
  expect(screen.queryByRole("button", { name: /^Done Setup/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Set Up Manually" }));
  const done = screen.getByRole("button", { name: /^Done Setup/ });
  expect(done).toHaveAccessibleDescription("Press and hold for 2 seconds to close.");
  fireEvent.pointerDown(done, { button: 0 });
  act(() => { vi.advanceTimersByTime(1900); });
  expect(done).toHaveTextContent("Keep Holding…");
  fireEvent.pointerUp(done);
  act(() => { vi.advanceTimersByTime(500); });
  expect(onDone).not.toHaveBeenCalled();
  fireEvent.keyDown(done, { key: "Enter" });
  act(() => { vi.advanceTimersByTime(2000); });
  expect(onDone).toHaveBeenCalledOnce();
});
