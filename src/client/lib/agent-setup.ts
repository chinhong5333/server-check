import { t } from "../i18n";
const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** Builds every install command from the canonical generated cron schedule and a safe absolute script path. */
export function buildAgentSetup(crontabEntry: string, scriptPath: string) {
  const path = scriptPath.trim();
  if (!/^\/[A-Za-z0-9._/-]+\.sh$/.test(path) || path.length > 1024 || path.slice(1).split("/").some(part => !part || part === "." || part === ".." || part.length > 255)) {
    return { filename: null, cronEntry: null, commands: null, error: t("Use an absolute Linux path ending in .sh. Use letters, numbers, dots, hyphens, underscores, and slashes only.") };
  }
  const filename = path.slice(path.lastIndexOf("/") + 1);
  const schedule = crontabEntry.match(/^((?:\*|\*\/(?:1|2|3|4|5|6|10|12|15|20|30)|0) \* \* \* \*) \/bin\/sh [^\r\n]+$/)?.[1];
  if (!schedule) return { filename, cronEntry: null, commands: null, error: t("The generated cron schedule is unsupported. Generate the agent script again.") };
  const quotedPath = shellQuote(path), cron = `${schedule} /bin/sh ${quotedPath}`, quotedCron = shellQuote(cron);
  const commands = {
    /** Manual Setup only, before the upload. */
    delete: `rm -f ${quotedPath}`,
    permissions: `chmod 700 ${quotedPath}`,
    cron: `(crontab -l 2>/dev/null | grep -F -x -v -- ${quotedCron}; printf '%s\\n' ${quotedCron}) | crontab -`,
    run: `/bin/sh ${quotedPath}`
  };
  const quotedDownload = shellQuote(`${path}.new`);
  /**
   * One line for the whole install. The empty file comes first: in a folder this user cannot write to, it stops there and the one-time link stays unused.
   * The old script goes only after the new one has arrived, so a failed download leaves a running agent alone.
   */
  const install = (linkUrl: string) => `(umask 077; rm -f ${quotedDownload} && : > ${quotedDownload} && curl -fsS -o ${quotedDownload} ${shellQuote(linkUrl)}) && ${commands.delete} && mv ${quotedDownload} ${quotedPath}`
    + ` && ${commands.permissions} && ${commands.cron} && ${commands.run}`;
  return { filename, cronEntry: cron, error: null, commands: { ...commands, install } };
}
