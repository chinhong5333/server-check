import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { buildAgentSetup } from "../../src/client/lib/agent-setup";

const link = "https://monitor.example.test/install/synthetic-token";
it.each(["*/1 * * * *", "*/2 * * * *", "0 * * * *"])("keeps the configured %s schedule when regenerating the one-line command", schedule => {
  const result = buildAgentSetup(`${schedule} /bin/sh '/opt/server-check/original.sh'`, "/root/myfile.sh");
  expect(result.error).toBeNull(); expect(result.filename).toBe("myfile.sh");
  expect(result.cronEntry).toBe(`${schedule} /bin/sh '/root/myfile.sh'`);
  const command = result.commands!.install(link);
  expect(command).toContain("chmod 700 '/root/myfile.sh' &&");
  expect(command).toContain("grep -F -x -v --");
  expect(command.endsWith("| crontab - && /bin/sh '/root/myfile.sh'")).toBe(true);
  expect(command).not.toMatch(/[\r\n]/); expect(command).not.toContain("original.sh");
});
it.each(["/root/unsafe;touch-attacker.sh", "/root/first\nsecond.sh"])("rejects unsafe script path %s instead of creating a runnable command", scriptPath => {
  const result = buildAgentSetup("*/2 * * * * /bin/sh '/opt/original.sh'", scriptPath);
  expect(result.commands).toBeNull(); expect(result.error).toContain("absolute Linux path");
});
it("fails clearly for an unsupported generated cron contract", () => {
  expect(buildAgentSetup("99 * * * * evil-command", "/root/myfile.sh").commands).toBeNull();
});
const shell = "C:\\Program Files\\Git\\bin\\sh.exe";
it.skipIf(!existsSync(shell))("installs over an old script against a fake download and crontab, keeps other jobs, and leaves the old script alone when the download fails", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "server-check-setup-"));
  const linux = (value: string) => value.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`).replaceAll("\\", "/");
  try {
    const bin=path.join(directory,"bin"),script=path.join(directory,"agent.sh"),served=path.join(directory,"served.sh"),cron=path.join(directory,"cron.txt"),runs=path.join(directory,"runs.txt");mkdirSync(bin);
    writeFileSync(served,"#!/bin/sh\nprintf 'ran\\n' >> \"$SETUP_TEST_RUNS\"\n");writeFileSync(script,"old script");writeFileSync(`${script}.new`,"left by a broken download");
    writeFileSync(path.join(bin,"curl"),`#!/bin/sh\necho called >> "$SETUP_TEST_RUNS.curl"\n[ "$1 $2 $4" = "-fsS -o ${link}" ] && [ -z "$SETUP_TEST_OFFLINE" ] && cp "$SETUP_TEST_SERVED" "$3"\n`);
    writeFileSync(path.join(bin,"crontab"),"#!/bin/sh\nif [ \"$1\" = '-l' ]; then cat \"$SETUP_TEST_CRON\"; else cat > \"$SETUP_TEST_CRON.incoming\" && mv \"$SETUP_TEST_CRON.incoming\" \"$SETUP_TEST_CRON\"; fi\n");chmodSync(path.join(bin,"crontab"),0o700);
    const original="17 * * * * echo retained\n";writeFileSync(cron,original);
    const generated=buildAgentSetup("*/2 * * * * /bin/sh '/opt/original.sh'",linux(script));expect(generated.commands).not.toBeNull();
    const command=`export PATH='${linux(bin)}':"$PATH"; chmod 700 '${linux(bin)}'/*; ${generated.commands!.install(link)}`;
    const env={...process.env,SETUP_TEST_CRON:linux(cron),SETUP_TEST_SERVED:linux(served),SETUP_TEST_RUNS:linux(runs)};
    expect(spawnSync(shell,["-c",command],{env:{...env,SETUP_TEST_OFFLINE:"1"},encoding:"utf8"}).status).not.toBe(0);
    expect(existsSync(`${runs}.curl`)).toBe(true);rmSync(`${runs}.curl`);
    expect(readFileSync(script,"utf8")).toBe("old script");expect(readFileSync(cron,"utf8")).toBe(original);
    expect(spawnSync(shell,["-c",command],{env,encoding:"utf8"}).status).toBe(0);
    expect(readFileSync(script,"utf8")).toBe(readFileSync(served,"utf8"));
    expect(spawnSync(shell,["-c",command],{env,encoding:"utf8"}).status).toBe(0);
    // A folder that cannot be written to must fail before the download, or the one-time link would be wasted.
    rmSync(`${runs}.curl`);
    const blocked=buildAgentSetup("*/2 * * * * /bin/sh '/opt/original.sh'",`${linux(directory)}/missing/agent.sh`).commands!.install(link);
    expect(spawnSync(shell,["-c",`export PATH='${linux(bin)}':"$PATH"; ${blocked}`],{env,encoding:"utf8"}).status).not.toBe(0);
    expect(existsSync(`${runs}.curl`)).toBe(false);
    const lines=readFileSync(cron,"utf8").split("\n");expect(lines).toContain(original.trim());expect(lines.filter(line=>line===generated.cronEntry)).toHaveLength(1);
    expect(readFileSync(runs,"utf8").trim().split("\n")).toHaveLength(2);
  } finally {
    const resolved=path.resolve(directory),prefix=path.resolve(tmpdir())+path.sep+"server-check-setup-";
    if(!resolved.startsWith(prefix))throw new Error("Unsafe setup fixture cleanup.");rmSync(resolved,{recursive:true,force:true});
  }
}, 20_000); // starts several real shells
