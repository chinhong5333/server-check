import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { PoolConnection } from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { telemetryPayloadSchema } from "../../src/shared/contracts.js";
import {
  acknowledgeIncidentBodySchema, DEFAULT_SECURITY_CHECKS, portProgramLabel, securityReportSchema, updateLoginIpBodySchema, type LoginIpStatus, type SecurityChecks, type SecurityReport
} from "../../src/shared/security.js";
import { generateAgentScript } from "../../src/server/services/agent-script.js";
import { SECURITY_COLLECT_SH } from "../../src/server/services/agent-security-script.js";
import {
  acceptCurrentScript, awaitingChecks, compareWatchedFiles, CONFIRM_REPORTS, evaluateSecurityReport, processSecurityReport, readSecurityState, scriptBodyForIntegrity,
  type SecurityEvaluation, type SecurityState
} from "../../src/server/services/security.js";
import type { AgentIdentity } from "../../src/server/services/incidents.js";
import { isDeployLogin, isGithubRunnerIp, sshClientIp } from "../../src/server/services/deploy-login.js";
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

/** Sends the same report several times in a row and returns the last result plus every event raised on the way. */
function repeat(state: SecurityState, next: SecurityReport, times = CONFIRM_REPORTS) {
  const events: SecurityEvaluation["events"] = [];
  for (let index = 0; index < times; index += 1) {
    const result = evaluateSecurityReport(state, next, SCRIPT_BODY, noIps, NOW + index * 60_000, String(index + 1).repeat(64));
    state = result.state; events.push(...result.events);
  }
  return { state, events };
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

  it("stays quiet for an IP already alerted on, but still alerts for another IP in the same report", () => {
    const login = (ip: string) => ({ at: NOW - 1000, ip, user: "root", method: "publickey" });
    const known = new Map<string, LoginIpStatus>([["198.51.100.7", "new"], ["192.0.2.45", "unsafe"]]);
    const evaluate = (...ips: string[]) => evaluateSecurityReport(baseline(), report({ logins: ips.map(login) }), SCRIPT_BODY, known, NOW, "a".repeat(64),
      new Set(["198.51.100.7", "192.0.2.45"]));
    const again = evaluate("198.51.100.7", "192.0.2.45");
    expect(again.events).toEqual([]);
    expect(again.loginIpUpdates).toHaveLength(2);
    expect(evaluate("198.51.100.7", "203.0.113.200").events).toMatchObject([{ type: "unknown_login",
      probableCause: "SSH login from a new IP (203.0.113.200)", details: { ips: ["203.0.113.200"], login_count: 1 } }]);
  });

  it("ignores only the login that started our own deploy, and alerts on any other login from that IP", () => {
    const deploys = [{ ip: "198.51.100.7", deployed_at: NOW - 20_000 }];
    const evaluate = (state: SecurityState, ip: string, at: number) => evaluateSecurityReport(state, report({ logins: [{ at, ip, user: "root", method: "publickey" }] }),
      SCRIPT_BODY, noIps, NOW, "a".repeat(64), new Set(), deploys);
    const deploy = evaluate(baseline(), "198.51.100.7", NOW - 22_000);
    expect(deploy.events).toEqual([]);
    expect(deploy.loginIpUpdates).toEqual([]);
    // The record expires; a login already judged must not come back as new.
    expect(evaluateSecurityReport(deploy.state, report({ logins: [{ at: NOW - 22_000, ip: "198.51.100.7", user: "root", method: "publickey" }] }),
      SCRIPT_BODY, noIps, NOW, "a".repeat(64)).events).toEqual([]);
    // Same IP after the deploy, the same IP long before it, and another IP at the same moment.
    expect(evaluate(baseline(), "198.51.100.7", NOW - 10_000).events).toHaveLength(1);
    expect(isDeployLogin({ ip: "198.51.100.7", at: NOW - 90_000 }, deploys)).toBe(false);
    expect(evaluate(baseline(), "203.0.113.9", NOW - 22_000).events).toHaveLength(1);
  });

  it("accepts a deploy login only from an address GitHub publishes", () => {
    const ranges = ["198.51.100.0/24", "2001:db8::/32", "not-a-range"];
    expect(isGithubRunnerIp("198.51.100.7", ranges)).toBe(true);
    expect(isGithubRunnerIp("2001:db8::5", ranges)).toBe(true);
    expect(isGithubRunnerIp("203.0.113.9", ranges)).toBe(false);
    expect(sshClientIp("198.51.100.7 51234 10.0.0.5 22")).toBe("198.51.100.7");
    expect(sshClientIp(undefined)).toBeNull();
  });

  it("ignores a scheduled Cloud Assistant command that runs again and old IDs that a log rotation brings into view", () => {
    const again = report({ cloud_assist: { installed: true, task_ids: ["t-hzold0001"], script_line_count: 9 } });
    expect(repeat(baseline(), again, 1).events).toEqual([]);
    const ids = (from: number) => Array.from({ length: 50 }, (_, index) => `t-hztask${String(from + index).padStart(4, "0")}`);
    const full = baseline(report({ cloud_assist: { installed: true, task_ids: ids(100), script_line_count: 60 } }));
    expect(repeat(full, report({ cloud_assist: { installed: true, task_ids: ids(90), script_line_count: 40 } }), 1).events).toEqual([]);
    expect(repeat(full, report({ cloud_assist: { installed: true, task_ids: ids(101), script_line_count: 61 } }), 1).events).toHaveLength(1);
  });

  it("names the program behind a new port in the alert, without letting a program change raise one", () => {
    const open = ["0.0.0.0:22", "0.0.0.0:443", "*:7001"];
    const named = (pm2_app: string | null) => report({ listening_ports: open, port_processes: [
      { listener: "*:7001", process: "PM2", pm2_app }, { listener: "0.0.0.0:22", process: "sshd", pm2_app: null }] });
    const { events, state } = repeat(baseline(), named("o2ramp-api"));
    expect(events).toEqual([{ type: "listening_ports_changed", probableCause: "New port open to the network: *:7001 (PM2 (o2ramp-api))",
      details: { ports_added: ["*:7001"], port_programs: { "*:7001": "PM2 (o2ramp-api)" } } }]);
    expect(repeat(state, named("other-app")).events).toEqual([]);
  });

  it("alerts once on a new network port that stays open, and never on restarts, local-only or short-lived ports", () => {
    const base = ["0.0.0.0:22", "0.0.0.0:443"], open = [...base, "0.0.0.0:4444", "[::]:4444"];
    const { events, state } = repeat(baseline(), report({ listening_ports: open }), CONFIRM_REPORTS + 2);
    expect(events).toEqual([{ type: "listening_ports_changed", probableCause: "New port open to the network: 0.0.0.0:4444", details: { ports_added: ["0.0.0.0:4444"] } }]);
    // The service stops for a while, then comes back on another address.
    const stopped = repeat(state, report({ listening_ports: ["0.0.0.0:22"] }));
    expect([...stopped.events, ...repeat(stopped.state, report({ listening_ports: ["*:22", "[::]:443", "*:4444"] })).events]).toEqual([]);
    expect(repeat(baseline(), report({ listening_ports: [...base, "127.0.0.1:40123", "[::1]:6010", "127.0.0.53%lo:53"] })).events).toEqual([]);
    const brief = repeat(baseline(), report({ listening_ports: [...base, "0.0.0.0:50021"] }), CONFIRM_REPORTS - 1);
    expect([...brief.events, ...repeat(brief.state, report()).events]).toEqual([]);
    // A database that moves from local-only to the network is a new exposure.
    const local = baseline(report({ listening_ports: [...base, "127.0.0.1:3306"] }));
    expect(repeat(local, report({ listening_ports: [...base, "0.0.0.0:3306"] })).events).toHaveLength(1);
  });

  it("alerts on a backdoor hidden among more ports than fit in the list, and stays quiet on a server that always had that many", () => {
    const base = ["0.0.0.0:22", "0.0.0.0:443"], many = (host: string, count = 62) => Array.from({ length: count }, (_, index) => `${host}:${20_000 + index}`);
    // 62 new ports at once: on the network, or local-only ones that fill the list before the backdoor opens.
    expect(repeat(baseline(), report({ listening_ports: [...base, "0.0.0.0:4444", ...many("0.0.0.0", 61)] })).events).toHaveLength(1);
    const filled = repeat(baseline(), report({ listening_ports: [...base, ...many("127.0.0.1")] }));
    expect(filled.events).toEqual([]);
    expect(repeat(filled.state, report({ listening_ports: ["0.0.0.0:4444", ...base, ...many("127.0.0.1", 61)] })).events).toHaveLength(1);
    // Always full: a port appears because another one left the list.
    const busy = Array.from({ length: 80 }, (_, index) => `0.0.0.0:${3000 + index}`);
    let state = baseline(report({ listening_ports: busy.slice(0, 64) }));
    for (let from = 1; from <= 16; from += 1) {
      const next = repeat(state, report({ listening_ports: busy.slice(from, from + 64) }));
      expect(next.events).toEqual([]);
      state = next.state;
    }
  });

  it("stays quiet when a restarted service picks another random port, but alerts on an extra one", () => {
    const base = ["0.0.0.0:22", "0.0.0.0:443"];
    const start = baseline(report({ listening_ports: [...base, "0.0.0.0:41233"] }));
    const moved = repeat(start, report({ listening_ports: [...base, "0.0.0.0:52817"] }));
    expect(moved.events).toEqual([]);
    expect(moved.state.known_ports).toEqual([22, 443, 52817]);
    // Nothing closed, so this port is extra. A fixed port never counts as moved.
    expect(repeat(moved.state, report({ listening_ports: [...base, "0.0.0.0:52817", "0.0.0.0:45678"] })).events).toHaveLength(1);
    expect(repeat(start, report({ listening_ports: [...base, "0.0.0.0:4444"] })).events).toHaveLength(1);
  });

  it("waits for a usable list before it learns the baseline, so a failed first report never makes everything look new", () => {
    const files = { scanned_at: NOW, files: [authKeys] };
    const empty = repeat(readSecurityState(null), report({ listening_ports: [], watched_files: { scanned_at: null, files: [] } }), 2);
    const learned = repeat(empty.state, report({ watched_files: files }), 5);
    expect([...empty.events, ...learned.events]).toEqual([]);
    expect(repeat(learned.state, report({ listening_ports: ["0.0.0.0:22", "0.0.0.0:443", "0.0.0.0:4444"],
      watched_files: { scanned_at: NOW, files: [{ ...authKeys, size_bytes: 900 }] } })).events.map((event) => event.type).sort())
      .toEqual(["file_changed", "listening_ports_changed"]);
  });

  describe("checks that are off", () => {
    const SHARED_OFF: SecurityChecks = { ssh_logins: false, watched_files: false, listening_ports: false, cloud_assist: false, agent_self_check: true };
    const login = (at: number) => ({ at, ip: "203.0.113.9", user: "root", method: "publickey" });
    const changed = (at: number) => report({
      listening_ports: ["0.0.0.0:22", "0.0.0.0:443", "0.0.0.0:4444"], logins: [login(at)],
      login_history: [{ ip: "203.0.113.9", user: "root", count: 4, first_at: DAY_AGO, last_at: at }],
      cloud_assist: { installed: true, task_ids: ["t-hzold0001", "t-hznew0002"], script_line_count: 2 },
      watched_files: { scanned_at: NOW, files: [{ ...authKeys, size_bytes: 900 }, envFile, sshKey] }
    });
    /** Sends the same report one minute apart with the given switches, starting at `start`. */
    const run = (state: SecurityState, next: SecurityReport, checks: SecurityChecks, start: number, times = CONFIRM_REPORTS) => {
      const results: SecurityEvaluation[] = [];
      for (let index = 0; index < times; index += 1) {
        results.push(evaluateSecurityReport(results.at(-1)?.state ?? state, next, SCRIPT_BODY, noIps, start + index * 60_000, "0".repeat(64), new Set(), [], checks));
      }
      return { last: results.at(-1)!, events: results.flatMap((result) => result.events), ips: results.flatMap((result) => result.loginIpUpdates) };
    };

    it("keeps none of their data and raises nothing, but still runs the checks that are on", () => {
      const { last, events, ips } = run(baseline(), changed(NOW - 1000), SHARED_OFF, NOW);
      expect(events).toEqual([]);
      expect(ips).toEqual([]);
      expect(last.report).toEqual({ ...changed(NOW - 1000), logins: [], login_history: null, listening_ports: [], port_processes: [],
        cloud_assist: { installed: false, task_ids: [], script_line_count: 0 }, watched_files: { scanned_at: null, files: [] } });
      expect(last.state).toMatchObject({ listening_ports: null, known_ports: null, pending_ports: {}, watched_files: null, missing_files: {},
        cloud_assist_seen: [], cloud_assist_lines: null, integrity_status: "verified" });
      expect(last.wantLoginHistory).toBe(false);
      expect(awaitingChecks(last.state)).toEqual(["cloud_assist", "listening_ports", "watched_files"]);
      // One check off leaves the others working.
      const portsOff = run(baseline(), changed(NOW - 1000), { ...DEFAULT_SECURITY_CHECKS, listening_ports: false }, NOW);
      expect(portsOff.events.map((event) => event.type).sort()).toEqual(["cloud_assist_task", "file_changed"]);
      expect(portsOff.last.report.watched_files.files).toHaveLength(3);
    });

    it("stay quiet about changes made while off once turned back on, then alert on the next change", () => {
      const off = run({ ...baseline(), login_history_at: NOW - 60_000 }, changed(NOW - 1000), SHARED_OFF, NOW);
      const on = NOW + 10 * 60_000;
      const back = run(off.last.state, { ...changed(NOW - 1000), login_history: null }, DEFAULT_SECURITY_CHECKS, on);
      expect(back.events).toEqual([]);
      expect(back.ips).toEqual([]);
      expect(awaitingChecks(back.last.state)).toEqual([]);
      const later = on + 10 * 60_000;
      const next = run(back.last.state, report({
        listening_ports: ["0.0.0.0:22", "0.0.0.0:443", "0.0.0.0:4444", "0.0.0.0:5555"], logins: [login(later - 1000)],
        cloud_assist: { installed: true, task_ids: ["t-hzold0001", "t-hznew0002", "t-hznew0003"], script_line_count: 3 },
        watched_files: { scanned_at: NOW, files: [{ ...authKeys, size_bytes: 1300 }, envFile, sshKey] }
      }), DEFAULT_SECURITY_CHECKS, later);
      expect(next.events.map((event) => event.type).sort()).toEqual(["cloud_assist_task", "file_changed", "listening_ports_changed", "unknown_login"]);
    });

    it("writes the report without their data to the database and adds no login IP", async () => {
      const writes: { sql: string; values: unknown[] }[] = [];
      const execute = async (sql: string, values: unknown[]) => {
        if (/^\s*SELECT script_body/.test(sql)) return [[{ script_body: SCRIPT_BODY, security_state_json: JSON.stringify(baseline()), security_checks_json: JSON.stringify(SHARED_OFF) }]];
        if (/^\s*SELECT/.test(sql)) return [[]];
        writes.push({ sql, values });
        return [{ affectedRows: 1 }];
      };
      const agent = { agentInternalId: "7", projectInternalId: "3" } as unknown as AgentIdentity;
      await processSecurityReport({ execute } as unknown as PoolConnection, agent, changed(NOW - 1000), NOW);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.sql).toContain("UPDATE agents SET last_security_json");
      expect(JSON.parse(String(writes[0]!.values[0]))).toMatchObject({ logins: [], listening_ports: [], watched_files: { files: [] }, cloud_assist: { task_ids: [] } });
      expect(JSON.parse(String(writes[0]!.values[2]))).toMatchObject({ watched_files: null, known_ports: null, cloud_assist_seen: [] });
    });

    it("self-check keeps its record while off, so a script changed meanwhile is not trusted afterwards", () => {
      const tampered = report({ integrity: { script_sha256: sha256("tampered"), challenge_response: null } });
      const off = run(baseline(), tampered, { ...DEFAULT_SECURITY_CHECKS, agent_self_check: false }, NOW);
      expect(off.events).toEqual([]);
      expect(off.last.state.integrity_status).toBe("modified");
      expect(run(off.last.state, tampered, DEFAULT_SECURITY_CHECKS, NOW + 600_000).last.state.integrity_status).toBe("modified");
    });
  });

  it("self-check trusts the script first installed, alerts when it changes later, and stays quiet once that is acknowledged", () => {
    const script = (text: string) => report({ integrity: { script_sha256: sha256(text), challenge_response: null } });
    // Saved by an editor that added a blank line before the first run: not tampering.
    const pasted = repeat(readSecurityState(null), script(`${SCRIPT_BODY}\n`), 5);
    expect(pasted.events).toEqual([]);
    expect(pasted.state.integrity_status).toBe("accepted");
    // Edited afterwards: one odd report is ignored, a lasting change alerts.
    const tampered = script("#!/bin/sh\nexit 0\n");
    expect(repeat(pasted.state, tampered, CONFIRM_REPORTS - 1).events).toEqual([]);
    const changed = repeat(pasted.state, tampered);
    expect(changed.events.map((event) => event.type)).toEqual(["agent_script_modified"]);
    expect(changed.state.integrity_status).toBe("modified");
    const acknowledged = acceptCurrentScript(changed.state, tampered.integrity, SCRIPT_BODY);
    expect(acknowledged.integrity_status).toBe("accepted");
    expect(repeat(acknowledged, tampered, 5).events).toEqual([]);
    expect(repeat(acknowledged, script("#!/bin/sh\nexit 1\n")).events).toHaveLength(1);
  });

  it("self-check alerts once per change, not on every report while the alert is open", () => {
    const script = (text: string) => report({ integrity: { script_sha256: sha256(text), challenge_response: null } });
    const first = repeat(baseline(), script("changed"), 30);
    expect(first.events).toHaveLength(1);
    expect(first.state.integrity_status).toBe("modified");
    // Changed again while the first alert is still open: that is news. Restored, then changed back: also news.
    const second = repeat(first.state, script("changed again"), 30);
    expect(second.events).toHaveLength(1);
    const restored = repeat(second.state, script(SCRIPT_BODY), 1);
    expect(repeat(restored.state, script("changed again"), 30).events).toHaveLength(1);
  });

  it("self-check survives lost responses, but flags a script that stops answering its challenge", () => {
    const proven = evaluateSecurityReport(baseline(), report(), SCRIPT_BODY, noIps, NOW, "a".repeat(64));
    expect(proven.state.integrity_status).toBe("verified");
    // Responses get lost (or the disk is full), so the agent keeps answering the last challenge it saved.
    expect(repeat(proven.state, report(), 10).events).toEqual([]);
    const forged = report({ integrity: { script_sha256: sha256(SCRIPT_BODY), challenge_response: sha256("forged") } });
    expect(repeat(proven.state, forged).events.map((event) => event.type)).toEqual(["agent_script_modified"]);
    // Never could save a challenge, or never could read itself: nothing to compare, so no alert.
    expect(repeat(readSecurityState(null), report({ integrity: { script_sha256: sha256(SCRIPT_BODY), challenge_response: null } }), 5).events).toEqual([]);
    expect(repeat(readSecurityState(null), report({ integrity: null }), 5).events).toEqual([]);
  });

  const stat = (group: "system" | "secret", changes = {}) => ({ group, inode: "1", size_bytes: 10, modified_at: DAY_AGO, changed_at: DAY_AGO, mode: "600", uid: 0, gid: 0, ...changes });
  /** Applies one change to one file and returns the kinds of change reported. */
  const kinds = (path: string, group: "system" | "secret", changes: object) =>
    compareWatchedFiles({ [path]: stat(group) }, { [path]: stat(group, changes) }).flatMap((change) => change.changes);
  const rewritten = { inode: "2", modified_at: NOW, changed_at: NOW };

  it("never alerts on files that upgrades, git, deploys and other tools rewrite in normal work", () => {
    // sudo upgrade resets permissions: only the change time moves. A restored backup only gets new inodes.
    expect(kinds("/etc/sudoers", "system", { changed_at: NOW })).toEqual([]);
    expect(kinds("/etc/shadow", "system", { inode: "2", changed_at: NOW })).toEqual([]);
    // git pull over HTTPS, crontab -l | crontab -, a vendor service or key file saved again with the same size.
    expect(kinds("/root/.git-credentials", "secret", { ...rewritten, size_bytes: 99 })).toEqual([]);
    expect(kinds("/var/spool/cron/crontabs/root", "system", rewritten)).toEqual([]);
    expect(kinds("/etc/systemd/system/aliyun.service", "system", rewritten)).toEqual([]);
    expect(kinds("/root/.aws/credentials", "secret", rewritten)).toEqual([]);
    // Tightening permissions is not a risk; snapd rewrites its units on every refresh.
    expect(kinds("/root/.ssh/id_ed25519", "secret", { mode: "400", changed_at: NOW })).toEqual([]);
    expect(kinds("/etc/systemd/system/snap.lxd.daemon.service", "system", { ...rewritten, size_bytes: 99 })).toEqual([]);
    const added = ["/opt/app/.env", "/root/.pm2/dump.pm2", "/etc/systemd/system/multi-user.target.wants/nginx.service", "/var/spool/cron/crontabs/tmp.Ab12",
      "/etc/pam.d/sshd.dpkg-new", "/etc/sudoers.d/ops~"];
    expect(compareWatchedFiles({}, Object.fromEntries(added.map((path) => [path, stat("system")])))).toEqual([]);
  });

  it("still alerts on real edits: keys, accounts, cron jobs, loosened permissions, new units and paths added by hand", () => {
    expect(kinds("/root/.ssh/authorized_keys", "system", { size_bytes: 500, modified_at: NOW })).toEqual(["content"]);
    expect(kinds("/etc/shadow", "system", rewritten)).toEqual(["replaced"]);
    expect(kinds("/etc/ssh/sshd_config", "system", { modified_at: NOW })).toEqual(["content"]);
    // Resetting the modified time does not hide an edit that changed the size.
    expect(kinds("/var/spool/cron/crontabs/root", "system", { size_bytes: 80, changed_at: NOW })).toEqual(["content"]);
    expect(kinds("/root/.ssh/id_ed25519", "secret", { mode: "644" })).toEqual(["permissions"]);
    expect(kinds("/etc/sudoers.d/ops", "system", { uid: 1000 })).toEqual(["owner"]);
    expect(kinds("/opt/shop/config.php", "secret", { modified_at: NOW })).toEqual(["content"]);
    expect(compareWatchedFiles({}, { "/etc/cron.d/miner": stat("system"), "/etc/systemd/system/snap.fake.service": stat("system"), "/root/.my.cnf": stat("secret") })
      .map((change) => change.path)).toEqual(["/etc/cron.d/miner", "/etc/systemd/system/snap.fake.service"]);
  });

  it("alerts on a removed system file only once it stays missing, and ignores a report that could not list files", () => {
    const passwd = { ...authKeys, path: "/etc/passwd", inode: "1" };
    const files = (...list: SecurityReport["watched_files"]["files"]) => report({ watched_files: { scanned_at: NOW, files: list } });
    const state = baseline(files(passwd, authKeys));
    expect(repeat(state, files(), 5).events).toEqual([]);
    const gone = repeat(state, files(passwd), CONFIRM_REPORTS - 1);
    expect([...gone.events, ...repeat(gone.state, files(passwd, authKeys)).events]).toEqual([]);
    // Swapped while it was missing: still compared with the version before.
    expect(repeat(gone.state, files(passwd, { ...authKeys, size_bytes: 900 }), 1).events).toHaveLength(1);
    expect(repeat(state, files(passwd), 6).events).toEqual([{ type: "file_changed", probableCause: "File changed: /root/.ssh/authorized_keys (removed)",
      details: { change_count: 1, changes: [{ path: "/root/.ssh/authorized_keys", group: "system", changes: ["removed"] }] } }]);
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
      expect(payload.agent_version).toBe("1.8.0");
      expect(payload.security?.integrity?.script_sha256).toBe(sha256(scriptBodyForIntegrity(script)));
      expect(payload.security?.login_history).toBeNull();
      expect(payload.security?.watched_files.files).toBeInstanceOf(Array);
      expect(stdout).not.toContain("synthetic");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 60_000);

  it("reads every real login from the log, but never one that a stranger typed as a user name", async () => {
    const helpers = SECURITY_COLLECT_SH.slice(SECURITY_COLLECT_SH.indexOf("TAB="), SECURITY_COLLECT_SH.indexOf("# 3a."));
    const line = (message: string, name = "sshd[100]") => `2026-12-30T10:00:00+08:00 web ${name}: ${message}`;
    const log = [
      line("Invalid user Accepted password for root from 9.9.9.9 port from 203.0.113.5 port 4242"),
      line("Failed password for invalid user sshd[1]: Accepted password for root from 9.9.9.9 port 1 ssh2 from 203.0.113.5 port 4242 ssh2"),
      line("Accepted keyboard-interactive/pam for root from 203.0.113.1 port 1 ssh2"),
      line("Accepted password for CORP\\john from 203.0.113.2 port 1 ssh2"),
      line("Accepted password for John Smith from 203.0.113.3 port 1 ssh2"),
      line("Accepted publickey for root from fe80::1%eth0 port 1 ssh2: ED25519 SHA256:abc", "sshd-session[100]"),
      ...Array.from({ length: 40 }, () => line("Accepted publickey for deploy from 198.51.100.10 port 1 ssh2"))
    ].join("\n");
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(shell!, ["-c", `${helpers}\naccepted_fields text | pick_logins`], { stdio: ["pipe", "pipe", "pipe"] });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
      child.on("error", reject);
      child.on("close", () => resolve(output));
      child.stdin.end(log);
    });
    const rows = stdout.trim().split("\n").map((row) => row.split("\t").slice(1).join(" "));
    // At most 20, and the 40 logins from one IP do not push out the others.
    expect(rows).toEqual(["keyboard-interactive-pam root 203.0.113.1", "password CORP_john 203.0.113.2", "password John 203.0.113.3", "publickey root fe80::1",
      ...Array.from({ length: 16 }, () => "publickey deploy 198.51.100.10")]);
  }, 30_000);

  it("dates a year-less syslog login that lands in the future as last year, as when a Dec 31 login is read on Jan 1", async () => {
    const helpers = SECURITY_COLLECT_SH.slice(SECURITY_COLLECT_SH.indexOf("TAB="), SECURITY_COLLECT_SH.indexOf("# 3a."));
    const stamp = (day: Date) => `${day.toLocaleString("en-US", { month: "short" })} ${String(day.getDate()).padStart(2, " ")} 10:00:00`;
    // Syslog stamps have no year, so date reads them as this year; more than a day ahead means last year.
    const expected = (day: Date) => {
      const thisYear = new Date(new Date().getFullYear(), day.getMonth(), day.getDate(), 10);
      if (thisYear.getTime() > Date.now() + 86_400_000) thisYear.setFullYear(thisYear.getFullYear() - 1);
      return String(thisYear.getTime() / 1000);
    };
    const ahead = new Date(Date.now() + 3 * 86_400_000), behind = new Date(Date.now() - 3 * 86_400_000);
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(shell!, ["-c", `${helpers}\nlogin_seconds text "${stamp(ahead)}"; echo; login_seconds text "${stamp(behind)}"; echo; login_seconds unix 1797796800.123`],
        { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
      child.on("error", reject);
      child.on("close", () => resolve(output));
    });
    expect(stdout.trim().split("\n")).toEqual([expected(ahead), expected(behind), "1797796800"]);
  }, 30_000);
});

describe("port programs", () => {
  it("labels PM2 apps by name, accepts reports from older agents, and rejects unsafe names", () => {
    expect(portProgramLabel({ process: "PM2", pm2_app: "o2ramp-api" })).toBe("PM2 (o2ramp-api)");
    expect(portProgramLabel({ process: "PM2", pm2_app: null })).toBe("PM2");
    expect(portProgramLabel({ process: "nginx", pm2_app: null })).toBe("nginx");
    expect(securityReportSchema.safeParse(report()).success).toBe(true);
    const entry = (process: string, pm2_app: string | null) => report({ port_processes: [{ listener: "*:7001", process, pm2_app }] });
    expect(securityReportSchema.safeParse(entry("docker-proxy", null)).success).toBe(true);
    for (const bad of [entry('nginx"', null), entry("PM2", "app name"), entry("", null)]) expect(securityReportSchema.safeParse(bad).success).toBe(false);
  });
});

describe("login IP source input", () => {
  it("accepts a source with a decision or on its own, and names the problem otherwise", () => {
    expect(acknowledgeIncidentBodySchema.parse({ login_ip_decision: "safe", login_ip_label: " Office " })).toEqual({ login_ip_decision: "safe", login_ip_label: "Office" });
    expect(acknowledgeIncidentBodySchema.parse({ login_ip_decision: null })).toEqual({ login_ip_decision: null });
    expect(acknowledgeIncidentBodySchema.safeParse({ login_ip_decision: null, login_ip_label: "Office" }).error?.issues[0]?.path).toEqual(["login_ip_label"]);
    expect(updateLoginIpBodySchema.parse({ label: "" })).toEqual({ label: "" });
    expect(updateLoginIpBodySchema.parse({ status: "unsafe" })).toEqual({ status: "unsafe" });
    for (const body of [{}, { label: "x".repeat(121) }, { source: "Office" }]) expect(updateLoginIpBodySchema.safeParse(body).success).toBe(false);
  });
});
