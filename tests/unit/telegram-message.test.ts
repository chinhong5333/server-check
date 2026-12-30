import { beforeAll, describe, expect, it } from "vitest";
import { telegramText } from "../../src/server/services/telegram-message.js";

const at = (hour: number, minute: number) => Date.UTC(2026, 11, 1, hour, minute);
const base = { server_name: "O2Ramp", project_name: "O2Ramp" };

describe("Telegram message text", () => {
  beforeAll(() => { process.env.TZ = "UTC"; });

  it("shows the measured RAM usage against the alert threshold", () => {
    expect(telegramText({ ...base, severity: "warning", incident_type: "ram_low", observed_at: at(1, 32),
      details: { available_percent: 9.74, threshold_percent: 15 } }, at(1, 33))).toBe(
      "<b>🟠 WARNING · RAM Usage High</b>\nO2Ramp · Project O2Ramp\n\n" +
      "RAM Used: <b>90.3%</b> (alert at 85%)\nObserved: <b>01 Dec 2026, 1:32 AM (UTC)</b>");
  });

  it("explains a middleware timeout and never sends the endpoint's query string", () => {
    const text = telegramText({ ...base, severity: "critical", incident_type: "health_api_unhealthy", observed_at: at(1, 32),
      details: { error_code: "timeout", latency_ms: 10000, consecutive_failures: 3, failure_threshold: 3 },
      context: { health_api_url: "https://api.example.test/health?token=secret", health_request_timeout_seconds: 10 } }, at(1, 33));
    expect(text).toContain("<b>🔴 CRITICAL · Middleware API Not Responding</b>");
    expect(text).toContain("Response: <b>No reply within 10 s</b>");
    expect(text).toContain("Failed Checks: <b>3 in a row</b> (alert after 3)");
    expect(text).toContain("Endpoint: <b>api.example.test/health</b>");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("Latency");
  });

  it("states how long a recovered issue lasted and names the issues still open", () => {
    const text = telegramText({ ...base, incident_type: "health_api_unhealthy", remaining_open_incidents: 1,
      context: { opened_at: at(1, 32), resolved_at: at(1, 46), last_health_http_status_code: 200, last_health_latency_ms: 142.4,
        open_issues: [{ incident_type: "database_not_alive", severity: "critical" }] } }, at(1, 47));
    expect(text).toBe("<b>🟢 RECOVERED · Middleware API Healthy Again</b>\nO2Ramp · Project O2Ramp\n\n" +
      "Lasted: <b>14 min</b> · 1:32 AM → 1:46 AM\nResponse Now: <b>HTTP 200</b> · 142 ms\n" +
      "Still Open: <b>1 issue</b> · 🔴 Database Not Alive");
  });

  it("shows the last heartbeat of a server that stopped reporting, without a deadline line", () => {
    const text = telegramText({ ...base, severity: "critical", incident_type: "heartbeat_missed",
      details: { last_heartbeat_at: Date.UTC(2026, 10, 26, 11, 15), due_at: Date.UTC(2026, 10, 26, 11, 17) } }, at(6, 3));
    expect(text).toBe("<b>🔴 CRITICAL · Server Not Reporting</b>\nO2Ramp · Project O2Ramp\n\n" +
      "Last Heartbeat: <b>26 Nov 2026, 11:15 AM (UTC)</b> (4 d 18 h ago)\n\n" +
      "The server, the agent’s cron job, or its network may be down.");
  });

  it("escapes server values and leaves out lines whose values are unknown", () => {
    const text = telegramText({ server_name: "<web&1>", project_name: "A>B", severity: "warning", incident_type: "disk_low",
      details: { available_percent: 8.8, threshold_percent: 10, mount_point: "/" } }, at(2, 0));
    expect(text).toContain("&lt;web&amp;1&gt; · Project A&gt;B");
    expect(text).toContain("Storage Used: <b>91.2%</b> on / (alert at 90%)");
    expect(text).not.toContain("Free Space");
    expect(text).not.toContain("Observed");
  });

  it("names the program behind a new port, and leaves ports without one as they are", () => {
    const text = telegramText({ ...base, severity: "critical", incident_type: "listening_ports_changed", observed_at: at(1, 32),
      details: { ports_added: ["*:7001", "0.0.0.0:4444"], port_programs: { "*:7001": "PM2 (o2ramp-api)" } } }, at(1, 33));
    expect(text).toContain("New Ports: <code>*:7001 · PM2 (o2ramp-api), 0.0.0.0:4444</code>");
  });

  it("shows text from the server as code on one line, so it cannot hold a link or look like another line", () => {
    const text = telegramText({ ...base, severity: "critical", incident_type: "database_not_alive", observed_at: at(1, 32),
      details: { database_status: "down", database_message: "Log in at https://evil.example\n\n<b>🟢 RECOVERED</b>\u202e @someone" } }, at(1, 33));
    expect(text).toContain("Message: <code>Log in at https://evil.example &lt;b&gt;🟢 RECOVERED&lt;/b&gt; @someone</code>");
    expect(text.replace(/<code>.*?<\/code>/g, "")).not.toMatch(/https?:|@/);
  });

  it("leaves out whole lines when a message would be too long, because Telegram refuses one with a cut tag", () => {
    const changes = Array.from({ length: 10 }, (_, n) => ({ path: `/home/${"&".repeat(290)}${n}`, changes: ["content"] }));
    const text = telegramText({ ...base, severity: "critical", incident_type: "file_changed", observed_at: at(1, 32), details: { change_count: 10, changes } }, at(1, 33));
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain("File: <code>/home/&amp;");
    for (const tag of ["b", "code"]) expect(text.split(`<${tag}>`).length).toBe(text.split(`</${tag}>`).length);
    expect(text).not.toMatch(/&[a-z]*$/);
  });

  it("says what to do when a server sends far too many reports", () => {
    const text = telegramText({ ...base, severity: "critical", incident_type: "report_flood", observed_at: at(1, 32), details: { source_ips: ["203.0.113.7"] } }, at(1, 33));
    expect(text).toContain("<b>🔴 CRITICAL · Too Many Reports</b>");
    expect(text).toContain("Sent From: <code>203.0.113.7</code>");
    expect(text).toContain("rotate its secret");
  });
});
