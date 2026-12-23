/* Hallmark · Cobalt operational UI · two-step setup, one-line link or manual · existing tokens and one-time-secret lifecycle */
import { ArrowLeft, ArrowRight, Check, CircleCheck, Clock, Download, FolderOpen, Link2, Pencil, RefreshCw, Server, TriangleAlert, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import type { AgentInstallationResponse } from "../../shared/contracts";
import { useInstallLink, type InstallLinkState } from "../hooks/useInstallLink";
import { buildAgentSetup } from "../lib/agent-setup";
import { formatTime } from "../lib/format";
import { CopyButton } from "./CopyButton";
import { InlineLoader } from "./Feedback";
import { HOLD_CONFIRM_SECONDS, HoldConfirmButton } from "./HoldConfirmButton";
import { WizardSteps } from "./WizardSteps";
import { t } from "../i18n";

/**
 * Two steps: 1. choose the Script Path and the method, 2. run it on the server.
 * One-Line Install gives the server a one-time link to download the script itself; Manual Setup downloads the file here and lists each command.
 * Every command follows the Script Path; the embedded credential never changes.
 */
export function AgentScriptSetup({ installation, agentName, projectName, compact = false, onDone }: {
  installation: AgentInstallationResponse; agentName: string; projectName?: string; compact?: boolean;
  /** Closes the setup once the agent is installed; shown on the Run On Server step. */
  onDone?: () => void;
}) {
  const [scriptPath, setScriptPath] = useState(`/root/${installation.script_filename}`);
  const pathInputId = useId();
  const setup = buildAgentSetup(installation.crontab_entry, scriptPath);
  const [step, setStep] = useState<1 | 2>(1);
  const [method, setMethod] = useState<"link" | "manual">("link");
  const [downloaded, setDownloaded] = useState(false);
  const link = useInstallLink(installation.agent_id, installation.script);
  const heading = useRef<HTMLHeadingElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  /** Set by Change on step 2: going back focuses the path field instead of the heading. */
  const focusPath = useRef(false);
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) { firstRender.current = false; return; }
    if (focusPath.current) { focusPath.current = false; pathInput.current?.focus(); pathInput.current?.select(); return; }
    heading.current?.focus();
  }, [step, link.id]);

  function download() {
    const url = URL.createObjectURL(new Blob([installation.script], { type: "text/x-shellscript" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = setup.filename ?? installation.script_filename;
    document.body.append(anchor); anchor.click(); anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setDownloaded(true);
  }
  // Without a usable cron line there are no commands to show, but the one-time script can still be saved from step 1.
  const downloadOnly = setup.filename !== null && !setup.commands;
  async function startLink() {
    if (await link.generate()) { setMethod("link"); setStep(2); }
  }
  const changeButton = <button className="button button--secondary agent-setup-small-button" type="button" aria-label={t("Change Script Path")}
    onClick={() => { focusPath.current = true; setStep(1); }}><Pencil aria-hidden="true" />{t("Change")}</button>;
  const linkLive = link.state === "ready";
  const linkInstalled = method === "link" && link.state === "installed";

  return <div className="agent-script-setup">
    <p className="agent-setup-agent"><Server aria-hidden="true" /><strong>{agentName}</strong>{projectName ? <span>{projectName}</span> : null}</p>
    <WizardSteps steps={[{ title: t("Choose Method") }, { title: t("Run On Server") }]} current={step === 2 && linkInstalled ? 2 : step - 1} label={t("Agent Setup Progress")} />

    {step === 1 ? <>
      <h3 ref={heading} tabIndex={-1} className="visually-hidden">{t("Choose Method")}</h3>
      <div className="field agent-setup-path-field">
        <label htmlFor={pathInputId}>{t("Script Path")}</label>
        <span className="agent-setup-path-field__input"><FolderOpen aria-hidden="true" />
          <input ref={pathInput} id={pathInputId} name="script_path" type="text" value={scriptPath} placeholder="/root/myfile.sh" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={1024}
            aria-invalid={Boolean(setup.error)} aria-describedby={setup.error ? `${pathInputId}-error` : undefined} onChange={event => setScriptPath(event.target.value)} /></span>
        {setup.error && <p id={`${pathInputId}-error`} className="field__help field__help--error" role="alert">{setup.error}</p>}
      </div>
      <div className="agent-setup-methods">
        {linkLive ? <SetupMethod icon={Clock} title={t("Link Ready")} text={<>{t("Works once. Expires in")} <strong>{link.timeLeft}</strong></>}>
          <button className="button button--primary" type="button" disabled={Boolean(setup.error)} onClick={() => { setMethod("link"); setStep(2); }}>{t("Next: Run On Server")}<ArrowRight aria-hidden="true" /></button>
        </SetupMethod> : <SetupMethod icon={Link2} title={t("One-Line Install")} badge={t("Recommended")}
          text={<>{t("The server downloads the script.")}<br />{installation.install_link_ttl_minutes === 1 ? t("The link works once, for 1 minute.") : t("The link works once, for {0} minutes.", installation.install_link_ttl_minutes)}</>}>
          <button className="button button--primary" type="button" disabled={Boolean(setup.error) || link.busy} onClick={() => void startLink()}>
            {link.busy ? <InlineLoader label={t("Generating Link")} /> : <>{t("Generate Link")}<ArrowRight aria-hidden="true" /></>}</button>
        </SetupMethod>}
        <SetupMethod icon={Download} title={t("Manual Setup")} text={<>{t("Download the file, upload it yourself,")}<br />{t("and run each command.")}</>}>
          <button className="button button--secondary" type="button" disabled={setup.filename === null || link.busy} onClick={downloadOnly ? download : () => { setMethod("manual"); setStep(2); }}>
            {downloadOnly ? <><Download aria-hidden="true" />{t("Download Script")}</> : <>{t("Set Up Manually")}<ArrowRight aria-hidden="true" /></>}</button>
        </SetupMethod>
      </div>
      {link.error ? <p className="field__help field__help--error" role="alert">{link.error}</p> : linkLive ? <p className="field__help">{t("Changing the path keeps this link.")}</p> : null}
    </> : null}

    {step === 2 && method === "link" && setup.commands && link.url ? <>
      <SetupModeHeading ref={heading} icon={Link2} title={t("One-Line Install")} />
      <section className="code-surface agent-setup-command"><div className="code-surface__header"><strong>{t("Script Path")}</strong>
        {link.state === "used" || link.state === "installed" ? null : changeButton}</div>
        <pre tabIndex={0} aria-label={t("Script Path")}><code>{scriptPath.trim()}</code></pre></section>
      <div className="agent-setup-run">
        <section className={`code-surface agent-setup-command${linkLive ? "" : " agent-setup-command--spent"}`}><div className="code-surface__header"><strong>{t("Run As Root")}</strong>
          {linkLive ? <CopyButton value={setup.commands.install(link.url)} label={t("Copy Install Command")} /> : null}</div>
          <pre tabIndex={0} aria-label={t("One-Line Install Command")}><code>{setup.commands.install(link.url)}</code></pre></section>
        <LinkStatus state={link.state} timeLeft={link.timeLeft} firstReportAt={link.firstReportAt}>
          {link.state === "expired" ? <button className="button button--secondary agent-setup-small-button" type="button" disabled={link.busy} onClick={() => void link.generate()}>
            {link.busy ? <InlineLoader label={t("Generating Link")} /> : <><RefreshCw aria-hidden="true" />{t("New Link")}</>}</button> : null}
        </LinkStatus>
        {link.error ? <p className="field__help field__help--error" role="alert">{link.error}</p> : null}
      </div>
    </> : null}

    {step === 2 && method === "manual" && setup.commands ? <>
      <SetupModeHeading ref={heading} icon={Download} title={t("Manual Setup")} />
      <ol className="agent-setup-list">
        <SetupCommand number={1} optional title={t("Delete The Old Script If It Exists")} copyLabel={t("Copy Delete Command")} value={setup.commands.delete} />
        <li><div className="agent-setup-list__title"><span className="agent-setup-list__number" aria-hidden="true">2</span>
          <strong>{t("Upload The File To This Path")}</strong><span className="agent-setup-list__wide">{changeButton}</span>
          <button className={`button ${downloaded ? "button--secondary agent-setup-small-button" : "button--primary agent-setup-download"}`} type="button"
            aria-label={downloaded ? t("Download Again") : t("Download Script")} onClick={download}><Download aria-hidden="true" /><span>{downloaded ? t("Download Again") : t("Download")}</span></button></div>
          <div className="code-surface"><pre tabIndex={0} aria-label={t("Script Path")}><code>{scriptPath.trim()}</code></pre></div></li>
        <SetupCommand number={3} title={t("Set File Permissions")} copyLabel={t("Copy Permissions Command")} value={setup.commands.permissions} />
        <SetupCommand number={4} title={t("Register The Cron Job")} copyLabel={t("Copy Cron Command")} value={setup.commands.cron} />
        <SetupCommand number={5} title={t("Run And Report To Central Server")} copyLabel={t("Copy Run Command")} value={setup.commands.run} />
      </ol>
      <details className="agent-setup-disclosure"><summary>{t("View Script")}</summary>
        <div className="code-surface"><div className="code-surface__header"><strong>{setup.filename}</strong><CopyButton value={installation.script} label={t("Copy Script")} /></div>
          <pre tabIndex={0} aria-label={compact ? t("Replacement Agent Script") : t("Generated Agent Script")}><code>{installation.script}</code></pre></div>
      </details>
    </> : null}

    {step === 2 ? <div className="agent-setup-footer">
      {linkInstalled ? <span /> : <button className="button button--secondary" type="button" onClick={() => setStep(1)}><ArrowLeft aria-hidden="true" />{t("Back")}</button>}
      {onDone ? <HoldConfirmButton tone="primary" lockSeconds={0} icon={<Check aria-hidden="true" />} label={t("Done Setup")}
        description={t("Press and hold for {0} seconds to close.", HOLD_CONFIRM_SECONDS)} onConfirm={onDone} /> : null}
    </div> : null}
  </div>;
}

/** One way to install: what it does, and the one button that starts it. */
function SetupMethod({ icon: Icon, title, badge, text, children }: { icon: LucideIcon; title: string; badge?: string; text: ReactNode; children: ReactNode }) {
  return <section className="agent-setup-method" aria-label={title}>
    <span className="status-tile status-tile--accent" aria-hidden="true"><Icon /></span>
    <div className="agent-setup-method__text"><div className="agent-setup-method__title"><strong>{title}</strong>{badge ? <span className="agent-setup-method__badge">{badge}</span> : null}</div><p>{text}</p></div>
    {children}
  </section>;
}

/** Names the method picked on step 1, with the same icon. */
function SetupModeHeading({ icon: Icon, title, ref }: { icon: LucideIcon; title: string; ref: Ref<HTMLHeadingElement> }) {
  return <h3 ref={ref} tabIndex={-1} className="agent-setup-mode"><span className="status-tile status-tile--accent" aria-hidden="true"><Icon /></span>{title}</h3>;
}

function SetupCommand({ number, title, optional, copyLabel, value }: { number: number; title: string; optional?: boolean; copyLabel: string; value: string }) {
  return <li><div className="agent-setup-list__title"><span className="agent-setup-list__number" aria-hidden="true">{number}</span>
    <strong>{title}{optional ? <> <span className="agent-setup-method__badge agent-setup-method__badge--neutral">{t("Optional")}</span></> : null}</strong>
    <CopyButton value={value} label={copyLabel} /></div>
    <div className="code-surface"><pre tabIndex={0} aria-label={title}><code>{value}</code></pre></div></li>;
}

/** What the link is doing now. Only the state is announced; the countdown would be read out every second. */
function LinkStatus({ state, timeLeft, firstReportAt, children }: { state: InstallLinkState; timeLeft: string; firstReportAt: number | null; children: ReactNode }) {
  const [Icon, tone, title, detail] = state === "installed" ? [CircleCheck, "success", t("Agent Installed"), t("First Report Received At {0}", formatTime(firstReportAt))] as const
    : state === "used" ? [Clock, "info", t("Script Downloaded"), t("Waiting For The First Report")] as const
    : state === "expired" ? [TriangleAlert, "warning", t("Link Expired"), t("It Was Not Used")] as const
    : [Clock, "info", t("Works Once"), t("Expires In {0}", timeLeft)] as const;
  return <div className={`agent-setup-link-status agent-setup-link-status--${tone}`}><Icon aria-hidden="true" />
    <p><strong role="status">{title}</strong> <span>· {detail}</span></p>{children}</div>;
}
