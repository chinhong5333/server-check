import { z } from "zod";
import { loadConfig } from "../config.js";
import { closePool, getPool } from "../db.js";
import { isGithubRunnerIp, sshClientIp } from "../services/deploy-login.js";
import { normalizeIp } from "../services/security.js";

/**
 * Run by scripts/update-production.sh before anything else: tells the SSH Logins check that the login which started this
 * deploy is our own. Prints what it did and never fails the deploy; when in doubt it records nothing, so the login alerts.
 * The output lands in the public Actions log, so it never names an address, host or database detail.
 */
async function main(): Promise<string> {
  const ip = sshClientIp(process.env.SSH_CONNECTION);
  if (!ip) return "Not started over SSH; no deploy login to record.";
  const deployedAt = Date.now();
  const response = await fetch("https://api.github.com/meta", { headers: { "User-Agent": "server-check" }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`GitHub address list returned HTTP ${response.status}`);
  const { actions } = z.object({ actions: z.array(z.string()) }).parse(await response.json());
  if (!isGithubRunnerIp(ip, actions)) return "This deploy was not started by GitHub Actions; its login alerts like any other.";
  await getPool(loadConfig()).execute(
    "INSERT INTO deploy_logins (ip_address, deployed_at, created_at, updated_at, is_delete) VALUES (?, ?, ?, ?, 0)",
    [normalizeIp(ip), deployedAt, deployedAt, deployedAt]);
  return "Recorded this deploy's SSH login.";
}

main()
  .then((message) => process.stdout.write(`${message}\n`))
  .catch((error) => process.stdout.write(`Could not record this deploy's SSH login (${error instanceof Error ? error.name : "unknown error"}), so it may alert.\n`))
  .finally(closePool);
