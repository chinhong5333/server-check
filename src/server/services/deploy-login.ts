import { BlockList, isIP } from "node:net";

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
 * @param ranges The `actions` list from https://api.github.com/meta, in CIDR form.
 */
export function isGithubRunnerIp(ip: string, ranges: readonly string[]): boolean {
  const list = new BlockList();
  for (const range of ranges) {
    const [network = "", prefix = ""] = range.split("/");
    const version = isIP(network);
    if (version && /^\d{1,3}$/.test(prefix)) list.addSubnet(network, Number(prefix), version === 4 ? "ipv4" : "ipv6");
  }
  return list.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6");
}
