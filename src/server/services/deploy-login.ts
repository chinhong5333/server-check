import { BlockList, isIP } from "node:net";
import { z } from "zod";

/** One recorded deploy: the IP that logged in, and when the deploy script reported it. */
export interface DeployLogin { ip: string; deployed_at: number }

/** The deploy script starts right after its SSH login, so only a login this shortly before the record belongs to it. */
const LOGIN_TO_RECORD_MS = 60_000;

export function isDeployLogin(login: { ip: string; at: number }, deploys: readonly DeployLogin[]): boolean {
  return deploys.some((deploy) => deploy.ip === login.ip && login.at <= deploy.deployed_at && login.at >= deploy.deployed_at - LOGIN_TO_RECORD_MS);
}

/** SSH_CONNECTION is "client_ip client_port server_ip server_port"; returns the client IP, or null outside an SSH session. */
export function sshClientIp(sshConnection: string | undefined): string | null {
  const ip = sshConnection?.split(" ")[0] ?? "";
  return isIP(ip) ? ip : null;
}

/**
 * True when GitHub publishes the IP as one of its Actions runners. The deploy script is public, so without this anyone
 * holding a stolen deploy key could run it from their own machine to keep their login quiet.
 * @param ranges The list from fetchGithubRunnerRanges.
 */
export function isGithubRunnerIp(ip: string, ranges: readonly string[]): boolean {
  return githubRunnerMatcher(ranges)(ip);
}

function githubRunnerMatcher(ranges: readonly string[]): (ip: string) => boolean {
  const list = new BlockList();
  for (const range of ranges) {
    const [network = "", prefix = ""] = range.split("/");
    const version = isIP(network);
    if (version && /^\d{1,3}$/.test(prefix)) list.addSubnet(network, Number(prefix), version === 4 ? "ipv4" : "ipv6");
  }
  return (ip) => list.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6");
}

/** The addresses GitHub publishes for its Actions runners, in CIDR form. */
export async function fetchGithubRunnerRanges(): Promise<string[]> {
  const response = await fetch("https://api.github.com/meta", { headers: { "User-Agent": "node" }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`GitHub address list returned HTTP ${response.status}`);
  return z.object({ actions: z.array(z.string()) }).parse(await response.json()).actions;
}

const REFRESH_MS = 86_400_000;
const RETRY_MS = 600_000;
/** A page never waits longer than this for the first download; the list is there on its next load. */
const FIRST_WAIT_MS = 1500;
let matcher: ((ip: string) => boolean) | null = null;
let nextDownloadAt = 0;
let download: Promise<void> | null = null;

/** Checks an IP against GitHub's list, downloaded at most once a day. Until a download works, no IP matches. */
export async function getGithubRunnerCheck(): Promise<(ip: string) => boolean> {
  if (!download && Date.now() >= nextDownloadAt) {
    download = fetchGithubRunnerRanges()
      .then((ranges) => { matcher = githubRunnerMatcher(ranges); nextDownloadAt = Date.now() + REFRESH_MS; })
      .catch(() => { nextDownloadAt = Date.now() + RETRY_MS; })
      .finally(() => { download = null; });
  }
  if (!matcher && download) await Promise.race([download, new Promise((resolve) => setTimeout(resolve, FIRST_WAIT_MS).unref())]);
  return matcher ?? (() => false);
}
