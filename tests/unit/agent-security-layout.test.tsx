// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSecurityResponse } from "../../src/shared/security";


const apiFetch = vi.fn();
vi.mock("../../src/client/api", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

const { AgentSecurity } = await import("../../src/client/components/AgentSecurity");
const { LoginIpList } = await import("../../src/client/components/LoginIpList");
const { ToastProvider } = await import("../../src/client/components/ToastProvider");

const agentId = "00000000-0000-4000-8000-000000000001";
const now = Date.now();
const security: AgentSecurityResponse = {
  report: {
    received_at: now, integrity: null, cloud_assist: { installed: false, task_ids: [], script_line_count: 0 }, logins: [], login_history: null,
    listening_ports: ["0.0.0.0:22", "127.0.0.1:3306", "0.0.0.0:443"],
    watched_files: { scanned_at: now, files: [{ path: "/etc/passwd", group: "system", inode: "1", size_bytes: 1, modified_at: now, changed_at: now, mode: "644", uid: 0, gid: 0 }] }
  },
  integrity_status: "verified", monitoring_since: now, pre_monitoring_task_count: 0,
  open_events: [{ id: "e1", incident_type: "unknown_login", severity: "critical", probable_cause: "SSH login from a new IP (198.51.100.7)",
    details: { ips: ["198.51.100.7"] }, opened_at: now, updated_at: now }],
  login_history_learned_at: now,
  login_ips: [{ id: "ip1", ip_address: "198.51.100.7", country_code: "MY", known_source: null, status: "new", source: "login", label: "", login_count: 1, last_user: "root",
    first_seen_at: now, last_seen_at: now, reviewed_at: null }],
  checks: { ssh_logins: true, watched_files: true, listening_ports: true, cloud_assist: true, agent_self_check: true },
  awaiting_checks: []
};

function renderList() {
  render(<ToastProvider><LoginIpList agentId={agentId} loginIps={[]} learnedAt={now} canManage onChanged={() => undefined}
    status={{ label: "Known IPs Only", tone: "healthy", Icon: () => null }} lastLogin={null} /></ToastProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Add IP Manually" }));
  return screen.getByRole("dialog", { name: "Add IP Manually" });
}

beforeEach(() => apiFetch.mockReset());
afterEach(cleanup);

describe("Security Checks C2 layout", () => {
  it("shows a verdict per group and the unknown IP ready to acknowledge", async () => {
    apiFetch.mockResolvedValue(security);
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    const integrity = await screen.findByRole("region", { name: "Server Integrity" });
    expect(within(integrity).queryByRole("heading", { name: "Server Integrity" })).not.toBeInTheDocument();
    expect(within(integrity).queryByText("3 of 4 Passing")).not.toBeInTheDocument();
    const access = screen.getByRole("region", { name: "Access" });
    expect(within(access).queryByText("Who logged in over SSH?")).not.toBeInTheDocument();
    expect(within(access).getByRole("button", { name: "Acknowledge 198.51.100.7" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Acknowledge Login From New IP" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("1 Security Alert Needs Review");
  });

  it("puts each card's status pill on its own line below the title row", async () => {
    apiFetch.mockResolvedValue(security);
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    const files = await screen.findByRole("region", { name: "Watched Files" });
    expect(within(files).getByText("Unchanged")).toHaveClass("agent-security__check-status");
    expect(files.querySelector(".agent-security__check-head .status")).toBeNull();
  });

  it("marks a check that is off as Not Monitored, shows no data for it, and offers Turn On", async () => {
    apiFetch.mockResolvedValue({ ...security, checks: { ...security.checks, listening_ports: false } });
    const onTurnOn = vi.fn();
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage onTurnOn={onTurnOn} /></ToastProvider>);
    const ports = await screen.findByRole("region", { name: "Open Ports" });
    expect(ports).toHaveClass("agent-security__check--off");
    expect(within(ports).getByText("Not Monitored")).toBeInTheDocument();
    expect(within(ports).getByText("Not Saved")).toBeInTheDocument();
    expect(within(ports).queryByRole("button", { name: "View Ports" })).not.toBeInTheDocument();
    expect(within(ports).getByText("No Alerts While Off")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Watched Files" })).not.toHaveClass("agent-security__check--off");
    fireEvent.click(within(ports).getByRole("button", { name: "Turn On" }));
    expect(onTurnOn).toHaveBeenCalledTimes(1);
  });

  it("keeps the Self-Check result while it is off, and explains the SSH Logins panel", async () => {
    apiFetch.mockResolvedValue({ ...security, login_history_learned_at: null, checks: { ...security.checks, agent_self_check: false, ssh_logins: false } });
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    const selfCheck = await screen.findByRole("region", { name: "Agent Self-Check" });
    expect(within(selfCheck).getByText("Unchanged")).toBeInTheDocument();
    expect(within(selfCheck).getByText("Recorded, No Alerts")).toBeInTheDocument();
    const access = screen.getByRole("region", { name: "Access" });
    expect(within(access).getByText("Logins from this agent are not saved. No alerts or Telegram messages.")).toBeInTheDocument();
    expect(within(access).queryByText(/^Learning the IPs/)).not.toBeInTheDocument();
  });

  it("turns the Self-Check card red while a server sends too many reports, although its script is unchanged", async () => {
    const flood = { id: "r1", incident_type: "report_flood" as const, severity: "critical" as const, probable_cause: "", opened_at: now, updated_at: now, details: { source_ips: ["203.0.113.7"] } };
    apiFetch.mockResolvedValue({ ...security, open_events: [flood] });
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    const selfCheck = await screen.findByRole("region", { name: "Agent Self-Check" });
    expect(selfCheck).toHaveClass("agent-security__check--critical");
    expect(within(selfCheck).getByText("Unchanged")).toBeInTheDocument();
    expect(within(selfCheck).getAllByText("Too Many Reports")[0]).toHaveClass("agent-security__check-status");
  });

  it("waits for the first report of a check that was just turned on instead of showing an empty result", async () => {
    apiFetch.mockResolvedValue({ ...security, report: { ...security.report!, listening_ports: [] }, awaiting_checks: ["cloud_assist", "listening_ports"] });
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    const ports = await screen.findByRole("region", { name: "Open Ports" });
    expect(within(ports).getAllByText("Awaiting Data")).toHaveLength(2);
    expect(within(ports).queryByText("No Changes")).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Cloud Assistant" })).queryByText("Not Installed")).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Watched Files" })).getByText("Unchanged")).toBeInTheDocument();
  });

  it("gives every check one short line and keeps the long text in its dialogs", async () => {
    apiFetch.mockResolvedValue({ ...security, integrity_status: "accepted", report: { ...security.report!, watched_files: { ...security.report!.watched_files, scanned_at: now } } });
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    const selfCheck = await screen.findByRole("region", { name: "Agent Self-Check" });
    for (const name of ["Cloud Assistant", "Watched Files", "Open Ports", "Agent Self-Check"]) {
      expect(screen.getByRole("region", { name }).querySelectorAll(".agent-security__detail")).toHaveLength(1);
    }
    expect(within(selfCheck).getByText("Differs From Generated Copy")).toBeInTheDocument();
    expect(selfCheck).not.toHaveTextContent(/Integrity/);
    fireEvent.click(within(selfCheck).getByRole("button", { name: "Show Self-Check Guide" }));
    expect(screen.getByRole("dialog", { name: "Self-Check Guide" })).toHaveTextContent(/has not changed since it was first seen/);
    fireEvent.click(screen.getByRole("button", { name: "View Files" }));
    const searched = within(screen.getByRole("dialog", { name: "Watched Files" })).getByTitle(/^Last Check .+ · Last Search For New Secret Files /);
    expect(searched.querySelector("[aria-hidden] strong")?.parentElement).toHaveTextContent(/^.+ · \w{3} \d{1,2}, \d{1,2}:\d{2}\s[AP]M$/);
  });
});

describe("Watched Files", () => {
  it("groups files by folder under changed files, which come first with what changed, and finds files by name", async () => {
    const report = security.report!;
    const file = report.watched_files.files[0]!;
    const files = [{ ...file, path: "/root/.ssh/id_ed25519", group: "secret" as const }, file, { ...file, path: "/opt/app/.env", group: "secret" as const, mode: "600" }];
    const changed = { id: "f1", incident_type: "file_changed" as const, severity: "critical" as const, probable_cause: "", opened_at: now, updated_at: now,
      details: { changes: [{ path: "/opt/app/.env", group: "secret", changes: ["content", "permissions"] }, { path: "/etc/sudoers.d/old", group: "system", changes: ["removed"] }] } };
    apiFetch.mockResolvedValue({ ...security, open_events: [changed], report: { ...report, watched_files: { ...report.watched_files, files } } });
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "View Files" }));
    const dialog = screen.getByRole("dialog", { name: "Watched Files" });
    expect(within(dialog).getByRole("button", { name: /^All\s*3$/ })).toHaveAttribute("aria-pressed", "true");
    const fileRows = () => within(dialog).getAllByRole("row").filter((row) => row.classList.contains("watched-files__row"));
    expect(fileRows().map((row) => within(row).getAllByRole("cell")[0]!.getAttribute("title")))
      .toEqual(["/etc/sudoers.d/old", "/opt/app/.env", "/etc/passwd", "/root/.ssh/id_ed25519"]);
    expect(within(dialog).getAllByRole("rowheader").map((heading) => heading.textContent))
      .toEqual(["Changed Since Last Check2", "/etc/1", "/root/.ssh/1"]);
    const env = fileRows()[1]!;
    expect(within(env).getByText("Content")).toBeInTheDocument();
    expect(within(env).getByText("Secret")).toBeInTheDocument();
    expect(within(env).getByText("600").closest("td")).toHaveClass("is-changed");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Changed/ }));
    expect(fileRows()).toHaveLength(2);
    fireEvent.click(within(dialog).getByRole("button", { name: /^All\s*3$/ }));
    fireEvent.change(within(dialog).getByRole("searchbox", { name: "Find A File Or Folder" }), { target: { value: "id_" } });
    expect(fileRows().map((row) => within(row).getAllByRole("cell")[0]!.getAttribute("title"))).toEqual(["/root/.ssh/id_ed25519"]);
  });
});

describe("Listening Ports", () => {
  it("lists ports sorted by number with the total on top and flags FTP when port 21 listens", async () => {
    const report = { ...security.report!, listening_ports: ["0.0.0.0:443", "[::]:21", "127.0.0.1:3306", "0.0.0.0:22"] };
    apiFetch.mockResolvedValue({ ...security, report });
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "View Ports" }));
    const dialog = screen.getByRole("dialog", { name: "Listening Ports" });
    expect(within(dialog).getByText("Total 4 Ports")).toBeInTheDocument();
    expect(within(dialog).getByTitle(/^Last Check [^·]+$/)).toBeInTheDocument();
    const rows = within(dialog).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getAllByRole("cell")[0]!.textContent)).toEqual(["21FTP", "22", "443", "3306"]);
    expect(rows[0]).toHaveClass("is-changed");
    expect(within(rows[3]!).getByText("Local Only")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: /^FTP/ }));
    expect(within(dialog).getAllByRole("row")).toHaveLength(2);
  });
});

describe("Listening Ports programs", () => {
  it("shows the PM2 app or program behind a port, and the well-known service when the agent did not say", async () => {
    const report = { ...security.report!, listening_ports: ["0.0.0.0:22", "*:7001", "0.0.0.0:80"],
      port_processes: [{ listener: "*:7001", process: "PM2", pm2_app: "o2ramp-api" }, { listener: "0.0.0.0:80", process: "nginx", pm2_app: null }] };
    apiFetch.mockResolvedValue({ ...security, report });
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "View Ports" }));
    const rows = within(screen.getByRole("dialog", { name: "Listening Ports" })).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getAllByRole("cell")[3]!.textContent)).toEqual(["SSH", "nginx", "PM2 (o2ramp-api)"]);
    expect(within(rows[2]!).getByTitle("PM2 (o2ramp-api)")).toBeInTheDocument();
  });
});

describe("SSH login IP list", () => {
  it("sorts both lists by IP number, login count, country or source, with blanks last", () => {
    const base = { ...security.login_ips[0]!, last_user: null };
    const entries = [
      { ...base, id: "a", ip_address: "10.0.0.10", login_count: 2, country_code: "SG", label: "", known_source: null },
      { ...base, id: "b", ip_address: "10.0.0.2", login_count: 9, country_code: null, label: "Office", known_source: null },
      { ...base, id: "c", ip_address: "2001:db8::1", login_count: 5, country_code: "MY", label: "", known_source: "github" as const }
    ];
    render(<ToastProvider><LoginIpList agentId={agentId} loginIps={entries} learnedAt={now} canManage onChanged={() => undefined}
      status={{ label: "Needs Review", tone: "warning", Icon: () => null }} lastLogin={null} /></ToastProvider>);
    const sort = screen.getByRole("combobox", { name: "Sort IPs" });
    const order = () => [...document.querySelectorAll(".agent-security__ip-list code")].map((ip) => ip.textContent);
    expect(order()).toEqual(["10.0.0.10", "10.0.0.2", "2001:db8::1"]);
    for (const [value, expected] of [["ip", ["10.0.0.2", "10.0.0.10", "2001:db8::1"]], ["logins", ["10.0.0.2", "2001:db8::1", "10.0.0.10"]],
      ["country", ["2001:db8::1", "10.0.0.10", "10.0.0.2"]], ["source", ["2001:db8::1", "10.0.0.2", "10.0.0.10"]]] as const) {
      fireEvent.change(sort, { target: { value } });
      expect(order()).toEqual(expected);
    }
  });

  it("counts IPs from the server's logs as Unknown until someone decides, and shows a dash for no source", async () => {
    const historyIp = { ...security.login_ips[0]!, id: "ip2", ip_address: "192.0.2.10", status: "unsafe" as const, source: "history" as const };
    apiFetch.mockResolvedValue({ ...security, open_events: [], login_ips: [historyIp] });
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    const access = await screen.findByRole("region", { name: "Access" });
    // Short text: user@IP, where, how often, when. The rest stays in the tooltip.
    const details = within(access).getByTitle(/From Server Logs, Not Reviewed · root/);
    expect(details).toHaveTextContent(/^root@192\.0\.2\.10\s?Malaysia\s?1 Login · \w{3} \d{1,2}, \d{1,2}:\d{2}\s[AP]M$/);
    fireEvent.click(within(access).getByRole("button", { name: "Show SSH Logins Guide" }));
    expect(screen.getByRole("dialog", { name: "SSH Logins Guide" })).toHaveTextContent(/start as Unknown/);
    expect(within(access).getByRole("button", { name: "Acknowledge 192.0.2.10" })).toBeInTheDocument();
    expect(within(access).getByRole("button", { name: "Mark 192.0.2.10 Unsafe" })).toBeInTheDocument();
    expect(within(access).getByText("Unknown", { selector: ".agent-security__ip-status" })).toHaveClass("status--warning");
    expect(within(access).getByText("No Known Source").parentElement).toHaveTextContent("-");
  });

  it("filters both lists from the header search, highlights the match and clears again", () => {
    const base = { ...security.login_ips[0]!, known_source: null, label: "" };
    const entries = [...Array.from({ length: 6 }, (_, index) => ({ ...base, id: `a${index}`, ip_address: `192.0.2.${index + 1}` })),
      { ...base, id: "b", ip_address: "198.51.100.48" }, { ...base, id: "c", ip_address: "198.51.100.9", status: "safe" as const, reviewed_at: now },
      { ...base, id: "d", ip_address: "203.0.113.24", last_user: null, label: "Office VPN", status: "safe" as const, reviewed_at: now }];
    const { container } = render(<ToastProvider><LoginIpList agentId={agentId} loginIps={entries} learnedAt={now} canManage onChanged={() => undefined}
      status={{ label: "Needs Review", tone: "warning", Icon: () => null }} lastLogin={null} /></ToastProvider>);
    const listed = () => [...container.querySelectorAll(".agent-security__ip-list code")].map((code) => code.textContent);
    const search = within(screen.getByRole("search")).getByRole("searchbox", { name: "Search IP Or Country" });
    fireEvent.change(search, { target: { value: " 198.51 " } });
    expect(listed()).toEqual(["root@198.51.100.9", "root@198.51.100.48"]);
    expect(container.querySelector(".agent-security__ip-list mark")).toHaveTextContent(/^198\.51$/);
    expect(screen.getByRole("heading", { name: "Acknowledged IPs 1 Of 2" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Detected IPs 1 Of 7" })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "root@198.51.100.9" } });
    expect(listed()).toEqual(["root@198.51.100.9"]);
    // Nobody has logged in from this IP yet, so it stands alone.
    fireEvent.change(search, { target: { value: "office" } });
    expect(listed()).toEqual(["203.0.113.24"]);
    expect(screen.getByText("No IPs Match office")).toBeInTheDocument();
    expect(screen.getByText("7 IPs are hidden by the search.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear Search" }));
    expect(search).toHaveValue("");
    expect(listed()).toHaveLength(9);
  });

  it("asks for an optional source before acknowledging the IP of a login alert", async () => {
    apiFetch.mockImplementation((_path: string, init?: RequestInit) => Promise.resolve(init?.method === "POST" ? { login_ip_count: 1, resolved_alert_count: 0 } : security));
    render(<ToastProvider><AgentSecurity agentId={agentId} canManage /></ToastProvider>);
    const open = await screen.findByRole("button", { name: "Acknowledge IP 198.51.100.7" });
    const posts = () => apiFetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init!.body)));
    fireEvent.click(open);
    const dialog = () => screen.getByRole("dialog", { name: "Acknowledge IP" });
    expect(dialog()).toHaveTextContent("198.51.100.7");
    expect(posts()).toEqual([]);
    fireEvent.change(within(dialog()).getByLabelText("Source (Optional)"), { target: { value: " Office VPN " } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Acknowledge IP" }));
    await waitFor(() => expect(posts()).toEqual([{ login_ip_decision: "safe", login_ip_label: "Office VPN" }]));
    fireEvent.click(open);
    expect(within(dialog()).getByLabelText("Source (Optional)")).toHaveValue("");
    fireEvent.click(within(dialog()).getByRole("button", { name: "Acknowledge IP" }));
    await waitFor(() => expect(posts()[1]).toEqual({ login_ip_decision: "safe" }));
  });

  it("shows the typed source above the match and edits it from the list", async () => {
    const onChanged = vi.fn();
    apiFetch.mockResolvedValue({ resolved_alert_count: 0 });
    const entry = { ...security.login_ips[0]!, label: "Office VPN", known_source: "github" as const };
    const view = (canManage: boolean) => <ToastProvider><LoginIpList agentId={agentId} loginIps={[entry]} learnedAt={now} canManage={canManage} onChanged={onChanged}
      status={{ label: "Needs Review", tone: "warning", Icon: () => null }} lastLogin={null} /></ToastProvider>;
    const { container, rerender } = render(view(true));
    const edit = screen.getByRole("button", { name: "Edit Source For 198.51.100.7" });
    expect([...container.querySelectorAll(".agent-security__ip-list .agent-security__ip-source-text")].map((line) => line.textContent)).toEqual(["Office VPN", "GitHub"]);
    fireEvent.click(edit);
    const dialog = screen.getByRole("dialog", { name: "Edit Source" });
    const field = within(dialog).getByLabelText("Source (Optional)");
    expect(field).toHaveValue("Office VPN");
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(apiFetch).toHaveBeenCalledWith(`/api/v1/agents/${agentId}/login-ips/ip1`, { method: "PATCH", body: JSON.stringify({ label: "" }) });
    rerender(view(false));
    expect(screen.queryByRole("button", { name: /Edit Source/ })).not.toBeInTheDocument();
    expect(screen.getByText("Office VPN")).toBeInTheDocument();
  });

  it("says it is learning the SSH logs only while the agent can report them", () => {
    const view = (reporting: boolean) => <ToastProvider><LoginIpList agentId={agentId} loginIps={[]} learnedAt={null} reporting={reporting} canManage
      onChanged={() => undefined} status={{ label: "Awaiting Data", tone: "new", Icon: () => null }} lastLogin={null} /></ToastProvider>;
    const { rerender } = render(view(true));
    expect(screen.getByText(/^Learning the IPs already in this server/)).toBeInTheDocument();
    rerender(view(false));
    expect(screen.queryByText(/^Learning the IPs/)).not.toBeInTheDocument();
  });

  it("shows a dash when the country is not known, with the full words on hover", () => {
    const { container } = render(<ToastProvider><LoginIpList agentId={agentId} loginIps={[{ ...security.login_ips[0]!, country_code: null }]} learnedAt={now} canManage
      onChanged={() => undefined} status={{ label: "Needs Review", tone: "warning", Icon: () => null }} lastLogin={null} /></ToastProvider>);
    const badge = container.querySelector(".agent-security__ip-list .agent-security__ip-country")!;
    expect(badge).toHaveAttribute("title", "Unknown Location");
    expect(badge.querySelector("[aria-hidden]")).toHaveTextContent(/^-$/);
  });

  it("labels an IP by the decision: Unknown before one, then Unsafe or Ack'd", () => {
    const base = { ...security.login_ips[0]!, known_source: null };
    const entries = [{ ...base, id: "a", status: "new" as const, reviewed_at: null }, { ...base, id: "b", status: "unsafe" as const, reviewed_at: null },
      { ...base, id: "c", status: "unsafe" as const, reviewed_at: now }, { ...base, id: "d", status: "safe" as const, reviewed_at: now }];
    const { container } = render(<ToastProvider><LoginIpList agentId={agentId} loginIps={entries} learnedAt={now} canManage onChanged={() => undefined}
      status={{ label: "Needs Review", tone: "warning", Icon: () => null }} lastLogin={null} /></ToastProvider>);
    const badges = [...container.querySelectorAll(".agent-security__ip-list .agent-security__ip-status")].map((badge) => badge.textContent);
    expect(container.querySelector(".agent-security__ip-list .status--healthy")).toHaveAttribute("title", "Acknowledged");
    expect(badges.sort()).toEqual(["Ack'd", "Unknown", "Unknown", "Unsafe"]);
  });

  it("removes an IP with one click after the question, with no hold step", async () => {
    const onChanged = vi.fn();
    apiFetch.mockResolvedValue(undefined);
    render(<ToastProvider><LoginIpList agentId={agentId} loginIps={security.login_ips} learnedAt={now} canManage onChanged={onChanged}
      status={{ label: "Known IPs Only", tone: "healthy", Icon: () => null }} lastLogin={null} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Remove 198.51.100.7" }));
    const dialog = screen.getByRole("dialog", { name: "Remove IP Address" });
    expect(dialog).toHaveTextContent("198.51.100.7");
    expect(apiFetch).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(apiFetch).toHaveBeenCalledWith(`/api/v1/agents/${agentId}/login-ips/ip1`, { method: "DELETE" });
  });

  it("offers Show All for a group longer than five IPs and toggles it", () => {
    const many = Array.from({ length: 7 }, (_, index) => ({ ...security.login_ips[0]!, id: `ip${index}`, ip_address: `192.0.2.${index + 1}` }));
    render(<ToastProvider><LoginIpList agentId={agentId} loginIps={many} learnedAt={now} canManage onChanged={() => undefined}
      status={{ label: "Needs Review", tone: "warning", Icon: () => null }} lastLogin={null} /></ToastProvider>);
    const toggle = screen.getByRole("button", { name: "Show All 7" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toHaveAttribute("data-collapsed");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Show Less" })).toHaveAttribute("aria-expanded", "true");
    const list = document.getElementById(toggle.getAttribute("aria-controls")!);
    expect(list).not.toHaveAttribute("data-collapsed");
    expect(list).toHaveAttribute("data-expanded");
  });

  it("opens each list in a dialog from its phone button, with every row, search and a close button", () => {
    const base = security.login_ips[0]!;
    const entries = [base, { ...base, id: "ip2", ip_address: "192.0.2.9", country_code: "US" },
      { ...base, id: "ip3", ip_address: "203.0.113.24", status: "safe" as const, reviewed_at: now }];
    render(<ToastProvider><LoginIpList agentId={agentId} loginIps={entries} learnedAt={now} canManage onChanged={() => undefined}
      status={{ label: "Needs Review", tone: "warning", Icon: () => null }} lastLogin={null} /></ToastProvider>);
    const sheet = document.getElementById(`login-ips-sheet-${agentId}`)!;
    const detectedButton = screen.getByRole("button", { name: /^Detected IPs Need A Decision/ });
    expect(sheet).not.toHaveAttribute("open");

    fireEvent.click(detectedButton);
    expect(sheet).toHaveAttribute("open");
    expect(within(sheet).getByRole("heading", { name: /Detected IPs/ })).toHaveTextContent("2");
    expect(within(sheet).getAllByRole("button", { name: /^Acknowledge / })).toHaveLength(2);
    const search = within(sheet).getByRole("searchbox", { name: "Search IP Or Country" });
    fireEvent.change(search, { target: { value: "united" } });
    expect(within(sheet).getAllByRole("button", { name: /^Acknowledge / }).map((button) => button.getAttribute("aria-label"))).toEqual(["Acknowledge 192.0.2.9"]);
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(within(sheet).getByText("No IPs Match zzz")).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(sheet).not.toHaveAttribute("open");

    fireEvent.click(screen.getByRole("button", { name: /^Acknowledged IPs Never Alert/ }));
    expect(within(sheet).getByRole("heading", { name: /Acknowledged IPs/ })).toHaveTextContent("1");
    expect(within(sheet).getByText("@203.0.113.24")).toBeInTheDocument();
    expect(within(sheet).getByRole("searchbox")).toHaveValue("");
  });
});

describe("IP country data credit", () => {
  it("credits each country data source under the list with a link that opens safely in a new tab", () => {
    renderList();
    for (const [name, href] of [["ip-location-db", "https://github.com/sapics/ip-location-db"], ["DB-IP", "https://db-ip.com"],
      ["IPLocate.io", "https://www.iplocate.io"]] as const) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
      expect(link.parentElement).toHaveTextContent(/^IP address data powered by/);
    }
  });
});

describe("Add IP Manually", () => {
  it("opens the form in a modal dialog instead of inline", () => {
    const dialog = renderList();
    expect(within(dialog).getByLabelText("IP Address")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close Add IP Manually" }));
    expect(screen.queryByRole("dialog", { name: "Add IP Manually" })).not.toBeInTheDocument();
  });

  it("posts the canonical body and closes the dialog", async () => {
    apiFetch.mockResolvedValue({ id: "new", resolved_alert_count: 0 });
    const dialog = renderList();
    fireEvent.change(within(dialog).getByLabelText("IP Address"), { target: { value: "203.0.113.24" } });
    fireEvent.change(within(dialog).getByLabelText("Source (Optional)"), { target: { value: "Office VPN" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add IP" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add IP Manually" })).not.toBeInTheDocument());
    expect(apiFetch).toHaveBeenCalledWith(`/api/v1/agents/${agentId}/login-ips`,
      { method: "POST", body: JSON.stringify({ ip_address: "203.0.113.24", label: "Office VPN", status: "safe" }) });
  });

  it("blocks an IP that is already in the list, including its IPv4-mapped form", () => {
    render(<ToastProvider><LoginIpList agentId={agentId} loginIps={security.login_ips} learnedAt={now} canManage onChanged={() => undefined}
      status={{ label: "Needs Review", tone: "warning", Icon: () => null }} lastLogin={null} /></ToastProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Add IP Manually" }));
    const dialog = screen.getByRole("dialog", { name: "Add IP Manually" });
    fireEvent.change(within(dialog).getByLabelText("IP Address"), { target: { value: "::FFFF:198.51.100.7" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add IP" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("This IP address is already in the list.");
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("keeps the dialog open with an error for an invalid IP", () => {
    const dialog = renderList();
    fireEvent.change(within(dialog).getByLabelText("IP Address"), { target: { value: "not-an-ip" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add IP" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Enter a valid IPv4 or IPv6 address.");
    expect(apiFetch).not.toHaveBeenCalled();
  });
});
