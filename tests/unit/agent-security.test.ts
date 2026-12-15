import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { telemetryPayloadSchema } from "../../src/shared/contracts.js";
import { DEFAULT_SECURITY_CHECKS, type LoginIpStatus, type SecurityReport } from "../../src/shared/security.js";
import { generateAgentScript } from "../../src/server/services/agent-script.js";
import { alertingEvents, compareWatchedFiles, evaluateSecurityReport, readSecurityState, scriptBodyForIntegrity, type SecurityState } from "../../src/server/services/security.js";
import { sha256 } from "../../src/server/security/crypto.js";

const NOW = 1_800_000_000_000;
const SCRIPT_BODY = "#!/bin/sh\necho synthetic\n";
const noIps = new Map<string, LoginIpStatus>();
const DAY_AGO = NOW - 86_400_000;
const authKeys = { path: "/root/.ssh/authorized_keys", group: "system" as const, inode: "1100", size_bytes: 400, modified_at: DAY_AGO, changed_at: DAY_AGO, mode: "600", uid: 0, gid: 0 };
const envFile = { path: "/opt/app/.env", group: "secret" as const, inode: "1201", size_bytes: 512, modified_at: NOW - 86_400_000, changed_at: NOW - 86_400_000, mode: "600", uid: 0, gid: 0 };
const sshKey = { path: "/root/.ssh/id_ed25519", group: "secret" as const, inode: "1202", size_bytes: 411, modified_at: NOW - 86_400_000, changed_at: NOW - 86_400_000, mode: "600", uid: 0, gid: 0 };

function report(overrides: Partial<SecurityReport> = {}): SecurityReport {
  return {
    // Answers the challenge issued by baseline() below.
    integrity: { script_sha256: sha256(SCRIPT_BODY), challenge_response: sha256("0".repeat(64) + SCRIPT_BODY) },
    cloud_assist: { installed: true, task_ids: ["t-hzold0001"], script_line_count: 1 },
    logins: [],
    login_history: null,
    listening_ports: ["0.0.0.0:22", "0.0.0.0:443"],
    watched_files: { scanned_at: NOW - 60_000, files: [authKeys, envFile, sshKey] },
    ...overrides
  };
}

/** Runs the first (baseline) report, then returns the state the second report is compared with. */
function baseline(first = report()): SecurityState {
  return evaluateSecurityReport(readSecurityState(null), first, SCRIPT_BODY, noIps, NOW - 60_000, "0".repeat(64)).state;
}

describe("security report rules", () => {
  it("records a baseline on the first report without raising events", () => {
    const result = evaluateSecurityReport(readSecurityState(null), report({
      logins: [{ at: NOW - 1000, ip: "198.51.100.7", user: "root", method: "publickey" }]
    }), SCRIPT_BODY, noIps, NOW);
    expect(result.events).toEqual([]);
    expect(result.state.pre_monitoring_task_count).toBe(1);
    expect(result.state.integrity_status).toBe("verified");
    expect(result.challenge).toMatch(/^[0-9a-f]{64}$/);
  });

  it("raises a Cloud Assistant event for a task ID it has not seen", () => {
    const result = evaluateSecurityReport(baseline(), report({ cloud_assist: { installed: true, task_ids: ["t-hzold0001", "t-hznew0002"], script_line_count: 2 } }),
      SCRIPT_BODY, noIps, NOW);
    expect(result.events.map((event) => event.type)).toEqual(["cloud_assist_task"]);
    expect(result.events[0]!.details).toMatchObject({ task_ids: ["t-hznew0002"] });
  });

  it("saves the IPs already in the server's logs as unsafe without an alert, then stops asking for history", () => {
    const state = baseline();
    expect(state.login_history_at).toBeNull();
    const result = evaluateSecurityReport(state, report({
      login_history: [{ ip: "::ffff:192.0.2.10", user: "root", count: 40, first_at: NOW - 86_400_000, last_at: NOW - 5000 }],
      logins: [{ at: NOW - 1000, ip: "192.0.2.10", user: "root", method: "publickey" }]
    }), SCRIPT_BODY, noIps, NOW);
    expect(result.events).toEqual([]);
    expect(result.loginIpUpdates[0]).toMatchObject({ ip: "192.0.2.10", status: "unsafe", source: "history", count: 40 });
    expect(result.wantLoginHistory).toBe(false);
  });

  it("alerts on new and unsafe IPs, and stays quiet for learned and safe ones", () => {
    const logins = [{ at: NOW - 4000, ip: "192.0.2.10", user: "root", method: "publickey" },
      { at: NOW - 3000, ip: "203.0.113.24", user: "deploy", method: "publickey" },
      { at: NOW - 2000, ip: "::ffff:198.51.100.7", user: "root", method: "password" },
      { at: NOW - 1000, ip: "198.51.100.66", user: "root", method: "password" }];
    const known = new Map<string, LoginIpStatus>([["192.0.2.10", "learned"], ["203.0.113.24", "safe"], ["198.51.100.66", "unsafe"]]);
    const result = evaluateSecurityReport(baseline(), report({ logins }), SCRIPT_BODY, known, NOW);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ type: "unknown_login", probableCause: "SSH login from an IP marked unsafe (198.51.100.66)",
      details: { ips: ["198.51.100.7", "198.51.100.66"], unsafe_ips: ["198.51.100.66"], login_count: 2 } });
    expect(result.loginIpUpdates.map((update) => update.status)).toEqual(["new", "new", "new", "new"]);
  });

  it("raises a port event naming the newly opened port", () => {
    const result = evaluateSecurityReport(baseline(), report({ listening_ports: ["0.0.0.0:22", "0.0.0.0:443", "0.0.0.0:4444"] }), SCRIPT_BODY, noIps, NOW);
    expect(result.events).toEqual([{ type: "listening_ports_changed", probableCause: "New listening port: 0.0.0.0:4444",
      details: { ports_added: ["0.0.0.0:4444"], ports_removed: [] } }]);
  });

  it("drops alerts for a check that is off but still moves its baseline, so turning it back on stays quiet", () => {
    const opened = evaluateSecurityReport(baseline(), report({ listening_ports: ["0.0.0.0:22", "0.0.0.0:443", "0.0.0.0:4444"],
      cloud_assist: { installed: true, task_ids: ["t-hzold0001", "t-hznew0002"], script_line_count: 2 } }), SCRIPT_BODY, noIps, NOW);
    const portsOff = { ...DEFAULT_SECURITY_CHECKS, listening_ports: false };
    expect(alertingEvents(opened.events, portsOff).map((event) => event.type)).toEqual(["cloud_assist_task"]);
    expect(opened.state.listening_ports).toEqual(["0.0.0.0:22", "0.0.0.0:443", "0.0.0.0:4444"]);
    const unchanged = evaluateSecurityReport(opened.state, report({ listening_ports: ["0.0.0.0:22", "0.0.0.0:443", "0.0.0.0:4444"],
      cloud_assist: { installed: true, task_ids: ["t-hzold0001", "t-hznew0002"], script_line_count: 2 } }), SCRIPT_BODY, noIps, NOW + 60_000);
    expect(alertingEvents(unchanged.events, DEFAULT_SECURITY_CHECKS)).toEqual([]);
  });

  it("verifies the script hash and the challenge answer, and flags a tampered script", () => {
    const state = baseline();
    const good = evaluateSecurityReport(state, report({ integrity: { script_sha256: sha256(SCRIPT_BODY),
      challenge_response: sha256("0".repeat(64) + SCRIPT_BODY) } }), SCRIPT_BODY, noIps, NOW);
    expect(good.state.integrity_status).toBe("verified");
    expect(good.events).toEqual([]);

    const forged = evaluateSecurityReport(state, report({ integrity: { script_sha256: sha256(SCRIPT_BODY), challenge_response: sha256("forged") } }),
      SCRIPT_BODY, noIps, NOW);
    expect(forged.events.map((event) => event.type)).toEqual(["agent_script_modified"]);

    const edited = evaluateSecurityReport(readSecurityState(null), report({ integrity: { script_sha256: sha256("#!/bin/sh\nexit 0\n"), challenge_response: null } }),
      SCRIPT_BODY, noIps, NOW);
    expect(edited.state.integrity_status).toBe("modified");
    expect(edited.events[0]).toMatchObject({ type: "agent_script_modified" });
  });

  it("raises one file event naming each edited, re-permissioned, added or removed file", () => {
    const result = evaluateSecurityReport(baseline(), report({ watched_files: { scanned_at: NOW, files: [authKeys,
      { ...envFile, size_bytes: 530, modified_at: NOW - 1000, changed_at: NOW - 1000, mode: "644" },
      { path: "/etc/cron.d/backdoor", group: "system", inode: "1300", size_bytes: 90, modified_at: NOW - 500, changed_at: NOW - 500, mode: "600", uid: 33, gid: 33 }
    ] } }), SCRIPT_BODY, noIps, NOW);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ type: "file_changed", details: { change_count: 3, changes: [
      { path: "/opt/app/.env", group: "secret", changes: ["content", "permissions"] },
      { path: "/root/.ssh/id_ed25519", group: "secret", changes: ["removed"] },
      { path: "/etc/cron.d/backdoor", group: "system", changes: ["added"] }] } });
  });

  it("flags a swapped file and a reset modified time, and stays quiet when nothing changed", () => {
    const state = baseline();
    expect(evaluateSecurityReport(state, report(), SCRIPT_BODY, noIps, NOW).events).toEqual([]);
    const result = evaluateSecurityReport(state, report({ watched_files: { scanned_at: NOW, files: [
      { ...authKeys, inode: "9999" }, envFile, { ...sshKey, changed_at: NOW - 1000 }] } }), SCRIPT_BODY, noIps, NOW);
    expect(result.events[0]!.details).toMatchObject({ changes: [
      { path: "/root/.ssh/authorized_keys", changes: ["replaced"] }, { path: "/root/.ssh/id_ed25519", changes: ["metadata"] }] });
  });

  const stat = (group: "system" | "secret", size = 10) => ({ group, inode: "1", size_bytes: size, modified_at: NOW, changed_at: NOW, mode: "644", uid: 0, gid: 0 });

  it("never alerts on files deploys and pm2 rewrite, even from agents that still report them", () => {
    const before = { "/opt/app/.env": stat("secret"), "/root/.pm2/dump.pm2": stat("secret"), "/opt/app/ecosystem.config.cjs": stat("secret") };
    const after = { "/opt/app/.env": stat("secret", 20), "/root/.pm2/dump.pm2": stat("secret", 20), "/opt/app/ecosystem.config.cjs": stat("secret", 20),
      "/etc/systemd/system/multi-user.target.wants/nginx.service": stat("system") };
    expect(compareWatchedFiles(before, after)).toEqual([]);
  });

  it("alerts on a new system file and an edited secret file, but not when a secret file appears or is only touched", () => {
    const before = { "/root/.ssh/id_ed25519": stat("secret"), "/root/.my.cnf": stat("secret") };
    const after = { "/root/.ssh/id_ed25519": stat("secret", 20), "/root/.my.cnf": { ...stat("secret"), changed_at: NOW + 1 },
      "/root/.aws/credentials": stat("secret"), "/etc/cron.d/miner": stat("system") };
    expect(compareWatchedFiles(before, after)).toEqual([
      { path: "/root/.ssh/id_ed25519", group: "secret", changes: ["content"] },
      { path: "/etc/cron.d/miner", group: "system", changes: ["added"] }]);
  });
});

const shell = existsSync("/bin/sh") ? "/bin/sh" : existsSync("C:\\Program Files\\Git\\bin\\sh.exe") ? "C:\\Program Files\\Git\\bin\\sh.exe" : null;

describe.runIf(shell)("generated agent security report", () => {
  it("sends a valid security report whose script hash matches the server's integrity copy", async () => {
    const script = generateAgentScript({ agentId: "00000000-0000-4000-8000-0000000000aa", projectName: "Project Atlas", agentName: "atlas-web-01",
      credential: "ag_00000000-0000-4000-8000-0000000000aa.synthetic", centralApiUrl: "http://127.0.0.1:9/api/v1/agent/heartbeats",
      healthApiUrl: null, healthRequestTimeoutSeconds: 5 });
    const folder = mkdtempSync(join(tmpdir(), "server-check-agent-"));
    const file = join(folder, "server-check-atlas.sh");
    writeFileSync(file, script);
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn(shell!, [file, "--dry-run"], { stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
        child.on("error", reject);
        child.on("close", () => resolve(output));
      });
      const payload = telemetryPayloadSchema.parse(JSON.parse(stdout.trim().split("\n").at(-1)!));
      expect(payload.agent_version).toBe("1.6.0");
      expect(payload.security?.integrity?.script_sha256).toBe(sha256(scriptBodyForIntegrity(script)));
      expect(payload.security?.login_history).toBeNull();
      expect(payload.security?.watched_files.files).toBeInstanceOf(Array);
      expect(stdout).not.toContain("synthetic");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 60_000);
});
