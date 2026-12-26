import { Copy, Download, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentDirectoryProject } from "../../shared/contracts";
import { formatCount } from "../lib/format";
import { canvasPng, drawStatusImage, STATUS_IMAGE_MAX_WIDTH, type StatusImageContent } from "../lib/status-image";
import { agentStateCauseText } from "./AgentStateDisplay";
import { ModalDialog } from "./ModalDialog";
import { statusConfig } from "./StatusBadge";
import { t } from "../i18n";

interface ExportStatusImageProps {
  projects: AgentDirectoryProject[];
  /** When the shown data was received; printed on the image. */
  capturedAt: number;
  onClose: () => void;
}

const DIALOG_ID = "export-status-image";

export function ExportStatusImage({ open, restoreFocusTo, ...content }: ExportStatusImageProps & { open: boolean; restoreFocusTo: HTMLElement | null }) {
  return <ModalDialog id={DIALOG_ID} open={open} labelledBy={`${DIALOG_ID}-title`} restoreFocusTo={restoreFocusTo} onDismiss={content.onClose}
    dialogClassName="agent-dialog--export-image" surfaceClassName="agent-dialog__surface form-surface export-image">
    <ExportStatusImageForm {...content} />
  </ModalDialog>;
}

/** Mounted only while the dialog is open, so every opening starts with nothing picked. */
function ExportStatusImageForm({ projects, capturedAt, onClose }: ExportStatusImageProps) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [showCause, setShowCause] = useState(true);
  const [step, setStep] = useState<"pick" | "preview">("pick");
  const [done, setDone] = useState<"copied" | "downloaded" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const previewRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef<Promise<void>>(Promise.resolve());

  const allAgents = projects.flatMap((project) => project.agents);
  const pickedCount = allAgents.filter((agent) => picked.has(agent.id)).length;
  const isPicked = (ids: string[]) => ids.length === pickedCount && ids.every((id) => picked.has(id));
  const setAgents = (ids: string[], on: boolean) => setPicked((previous) => {
    const next = new Set(previous);
    for (const id of ids) if (on) next.add(id); else next.delete(id);
    return next;
  });

  // Compared as text: the page refetches every few seconds, and unchanged data must not redraw or reset "Image Copied".
  const contentKey = JSON.stringify({
    projects: projects.map((project) => ({
      id: project.id, name: project.name,
      agents: project.agents.filter((agent) => picked.has(agent.id)).map((agent) => ({
        id: agent.id, server_name: agent.server_name, status: agent.status,
        cause: showCause ? agentStateCauseText(agent.status, agent.probable_cause) : null
      }))
    })).filter((project) => project.agents.length > 0),
    captured_at: Math.floor(capturedAt / 60_000) * 60_000
  } satisfies StatusImageContent);
  const content = useMemo(() => JSON.parse(contentKey) as StatusImageContent, [contentKey]);

  useLayoutEffect(() => {
    const preview = previewRef.current;
    if (!preview) return;
    const fit = (available: number) => setWidth(Math.min(STATUS_IMAGE_MAX_WIDTH, Math.floor(available)));
    // Measured at once as well: the observer reports later, and a copy made before that would be blank.
    fit(preview.clientWidth);
    const observer = new ResizeObserver(([entry]) => fit(entry.contentRect.width));
    observer.observe(preview);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setDone(null);
    setError(null);
    const canvas = canvasRef.current;
    if (!canvas || width === 0) return;
    let current = true;
    drawing.current = drawStatusImage(canvas, content, width, () => current);
    drawing.current.catch(() => { if (current) setError(t("This browser can't create the image. Try another browser.")); });
    return () => { current = false; };
  }, [content, width]);

  const png = async () => {
    await drawing.current;
    if (!canvasRef.current) throw new Error("The image is not ready.");
    return canvasPng(canvasRef.current);
  };

  const copy = async () => {
    setError(null);
    try {
      // The clipboard gets the pending image, not a finished one: Safari allows copying only directly on the click.
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png() })]);
      setDone("copied");
    } catch {
      setError(t("This browser can't copy images here. Use Download PNG instead."));
    }
  };

  const download = async () => {
    setError(null);
    try {
      const url = URL.createObjectURL(await png());
      const link = document.createElement("a");
      const time = new Date(capturedAt);
      const two = (value: number) => String(value).padStart(2, "0");
      link.href = url;
      link.download = `service-status-${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())}-${two(time.getHours())}${two(time.getMinutes())}.png`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setDone("downloaded");
    } catch {
      setError(t("This browser can't create the image. Try another browser."));
    }
  };

  const quickPicks = [
    { label: t("All"), ids: allAgents.map((agent) => agent.id) },
    { label: t("Attention"), ids: allAgents.filter((agent) => agent.status !== "healthy").map((agent) => agent.id) },
    { label: t("None"), ids: [] }
  ];
  const nothingPicked = pickedCount === 0;
  const exportDisabled = nothingPicked || width === 0;

  return <>
    <div className="section-heading">
      <div><h2 id={`${DIALOG_ID}-title`}>{t("Export")}</h2></div>
      <button className="icon-button" type="button" data-dialog-initial-focus aria-label={t("Close Export")} onClick={onClose}><X aria-hidden="true" /></button>
    </div>
    <div className="export-image__body">
      <div className="roster-filters export-image__steps" role="group" aria-label={t("Export Step")}>
        <button type="button" aria-pressed={step === "pick"} onClick={() => setStep("pick")}>{t("Pick Agents")}</button>
        <button type="button" aria-pressed={step === "preview"} onClick={() => setStep("preview")}>{t("Preview")}</button>
      </div>
      <div className="export-image__pick" data-active={step === "pick"}>
        <div className="roster-filters" role="group" aria-label={t("Quick Pick")}>
          {quickPicks.map(({ label, ids }) => <button key={label} type="button" aria-pressed={isPicked(ids) && (ids.length > 0 || label === t("None"))} onClick={() => setPicked(new Set(ids))}>{label}</button>)}
        </div>
        <div className="export-image__list">
          {projects.map((project) => {
            const ids = project.agents.map((agent) => agent.id);
            const count = ids.filter((id) => picked.has(id)).length;
            const all = count === ids.length;
            return <fieldset key={project.id}>
              <legend className="visually-hidden">{project.name}</legend>
              <label className="export-image__project">
                <input type="checkbox" checked={all} ref={(input) => { if (input) input.indeterminate = count > 0 && !all; }}
                  onChange={() => setAgents(ids, !all)} />
                <span title={project.name}>{project.name}</span><small className="numeric">{count}/{ids.length}</small>
              </label>
              {project.agents.map((agent) => {
                const config = statusConfig[agent.status];
                return <label key={agent.id} className="export-image__agent" data-status={agent.status}>
                  <input type="checkbox" checked={picked.has(agent.id)} onChange={(event) => setAgents([agent.id], event.target.checked)} />
                  <span title={agent.server_name}>{agent.server_name}</span><config.icon role="img" aria-label={config.label} />
                </label>;
              })}
            </fieldset>;
          })}
        </div>
        <label className="export-image__option"><input type="checkbox" checked={showCause} onChange={(event) => setShowCause(event.target.checked)} />{t("Show Probable Cause")}</label>
      </div>
      <div className="export-image__preview" data-active={step === "preview"}>
        <div ref={previewRef}>
          {nothingPicked ? <div className="export-image__empty" role="status"><h3>{t("No Agents Picked")}</h3><p>{t("Pick at least one agent to build the image.")}</p></div> : null}
          <canvas ref={canvasRef} hidden={nothingPicked} role="img"
            aria-label={t("Image Preview: status of {0} agents", formatCount(pickedCount))} />
        </div>
      </div>
    </div>
    <div className="export-image__footer">
      {error ? <p className="export-image__error" role="alert">{error}</p>
        : <p role="status">{t("{0} of {1} agents picked", formatCount(pickedCount), formatCount(allAgents.length))}</p>}
      <button className="button button--secondary" type="button" disabled={exportDisabled} onClick={() => void download()}>
        <Download aria-hidden="true" />{done === "downloaded" ? t("PNG Downloaded") : t("Download PNG")}</button>
      <button className="button button--primary" type="button" disabled={exportDisabled} onClick={() => void copy()}>
        <Copy aria-hidden="true" />{done === "copied" ? t("Image Copied") : t("Copy Image")}</button>
    </div>
  </>;
}
