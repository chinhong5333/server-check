import type { AgentStatus } from "../../shared/contracts";
import { compactDate } from "../components/DateTimeStamp";
import { statusConfig } from "../components/StatusBadge";
import { formatCount } from "./format";
import { t } from "../i18n";

/** Worst first, the order the API lists agents in. */
export const AGENT_STATUS_ORDER: readonly AgentStatus[] = ["critical", "security_alert", "warning", "stale", "new", "healthy"];

export interface StatusImageContent {
  projects: { id: string; name: string; agents: { id: string; server_name: string; status: AgentStatus; cause: string | null }[] }[];
  /** When the shown data was received, Unix milliseconds. */
  captured_at: number;
}

export const STATUS_IMAGE_MAX_WIDTH = 680;
/** Below this width the columns stack, so the image stays readable in a phone chat. */
const STACK_BELOW = 560;
/** Safari drops canvases above 16.7 million pixels; other browsers fail above 16384 px on one side. */
const MAX_PIXELS = 16_000_000;
const MAX_SIDE = 16_000;

/* The image is always dark, also while the page is light, so these repeat the dark theme values of tokens.css. */
const COLOR = {
  surface: "#171A1E", rule: "#30343B", muted: "#9AA2AE", ink2: "#BEC4CE", ink: "#E6E8EC", accent: "#3166DD", accentInk: "#FFFFFF",
  band: "#24282F", bandTitle: "#EEF0F3",
  success: "#5FC79A", warning: "#EDB457", warningSurface: "rgb(237 180 87 / 0.1)", error: "#F08680", errorSurface: "rgb(240 134 128 / 0.11)"
};
const TONE: Record<AgentStatus, { text: string; surface: string | null }> = {
  critical: { text: COLOR.error, surface: COLOR.errorSurface },
  security_alert: { text: COLOR.error, surface: COLOR.errorSurface },
  warning: { text: COLOR.warning, surface: COLOR.warningSurface },
  stale: { text: COLOR.muted, surface: null },
  new: { text: COLOR.muted, surface: null },
  healthy: { text: COLOR.success, surface: null }
};

/* Lucide shapes (24 × 24) of the brand mark and of each icon in statusConfig; a canvas cannot draw a React component. */
const CIRCLE = "M2 12a10 10 0 1 0 20 0a10 10 0 1 0 -20 0";
const BRAND_ICON = "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2";
const STATUS_ICON: Record<AgentStatus, string> = {
  healthy: `${CIRCLE}M16 9l-5.5 5.5L8 12`,
  warning: "M21.73 18l-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01",
  critical: `${CIRCLE}M15 9l-6 6M9 9l6 6`,
  security_alert: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM12 8v4M12 16h.01",
  stale: "M16.247 7.761a6 6 0 0 1 0 8.478M19.075 4.933a10 10 0 0 1 0 14.134M4.925 19.067a10 10 0 0 1 0-14.134M7.753 16.239a6 6 0 0 1 0-8.478M10 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0",
  new: "M10.1 2.182a10 10 0 0 1 3.8 0M13.9 21.818a10 10 0 0 1-3.8 0M17.609 3.721a10 10 0 0 1 2.69 2.7M2.182 13.9a10 10 0 0 1 0-3.8M20.279 17.609a10 10 0 0 1-2.7 2.69M21.818 10.1a10 10 0 0 1 0 3.8M3.721 6.391a10 10 0 0 1 2.7-2.69M6.391 20.279a10 10 0 0 1-2.69-2.7"
};

/**
 * Splits text into lines no wider than maxWidth, breaking inside a word only when the word alone is too wide.
 * firstIndent is the space already used on the first line.
 */
export function wrapText(text: string, maxWidth: number, measure: (part: string) => number, firstIndent = 0): string[] {
  const lines: string[] = [];
  let line = "";
  let room = maxWidth - firstIndent;
  const breakLine = () => { lines.push(line); line = ""; room = maxWidth; };
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const joined = line ? `${line} ${word}` : word;
    if (measure(joined) <= room) { line = joined; continue; }
    if (line || room < maxWidth) breakLine();
    for (const character of word) {
      if (line && measure(line + character) > room) breakLine();
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Evens out the lines so the last one never holds a single leftover word, like CSS text-wrap: balance. */
function balanceText(text: string, maxWidth: number, measure: (part: string) => number): string[] {
  let best = wrapText(text, maxWidth, measure);
  if (best.length < 2) return best;
  for (let width = maxWidth - 4; width > maxWidth / 2; width -= 4) {
    const next = wrapText(text, width, measure);
    if (next.length > best.length) break;
    best = next;
  }
  return best;
}

/** Lays the image out from top to bottom and returns its height. Nothing is drawn unless paint is true. */
function layout(context: CanvasRenderingContext2D, content: StatusImageContent, width: number, paint: boolean): number {
  const styles = getComputedStyle(document.documentElement);
  const body = styles.getPropertyValue("--font-body").trim() || "sans-serif";
  const mono = styles.getPropertyValue("--font-mono").trim() || "monospace";
  const stacked = width < STACK_BELOW;
  const pad = stacked ? 18 : 24;
  const right = width - pad;
  const inner = right - pad;
  const nameFont = `500 13px ${mono}`;
  const strongFont = `700 13px ${body}`;
  const causeFont = `400 12px ${body}`;

  const measure = (font: string) => (part: string) => { context.font = font; return context.measureText(part).width; };
  /** Draws one line with its box top at y; the text is centred in lineHeight the way CSS does it. */
  const text = (value: string, x: number, y: number, lineHeight: number, font: string, color: string, align: CanvasTextAlign = "left") => {
    if (!paint) return;
    context.font = font;
    context.fillStyle = color;
    context.textAlign = align;
    const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = context.measureText(value);
    context.fillText(value, x, y + (lineHeight - ascent - descent) / 2 + ascent);
  };
  const icon = (path: string, x: number, y: number, size: number, color: string, stroke = 2.2) => {
    if (!paint) return;
    context.save();
    context.translate(x, y);
    context.scale(size / 24, size / 24);
    context.strokeStyle = color;
    context.lineWidth = stroke;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.stroke(new Path2D(path));
    context.restore();
  };
  const fill = (x: number, y: number, w: number, h: number, color: string) => {
    if (!paint) return;
    context.fillStyle = color;
    context.fillRect(x, y, w, h);
  };

  // Header: brand mark, title and the time the data was received.
  let y = pad;
  if (paint) {
    context.fillStyle = COLOR.accent;
    context.beginPath();
    context.roundRect(pad, y + 3, 36, 36, 9);
    context.fill();
  }
  icon(BRAND_ICON, pad + 8, y + 11, 20, COLOR.accentInk, 2.4);
  text(t("Service Status"), pad + 48, y, 24, `800 19px ${body}`, COLOR.ink);
  text("Server Monitor", pad + 48, y + 24, 19, `400 13px ${body}`, COLOR.ink2);
  const moment = new Date(content.captured_at);
  const date = `${compactDate(content.captured_at)}, ${new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(moment)}`;
  const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "shortOffset" }).formatToParts(moment).find((part) => part.type === "timeZoneName")?.value ?? "";
  const dateFont = `600 13px ${body}`;
  if (stacked) {
    y += 43 + 10;
    text(date, pad, y, 19, dateFont, COLOR.ink);
    text(zone, pad + measure(dateFont)(date) + 8, y, 19, `500 12px ${body}`, COLOR.muted);
    y += 19;
  } else {
    text(date, right, y + 3, 19, dateFont, COLOR.ink, "right");
    text(zone, right, y + 22, 17, `500 12px ${body}`, COLOR.muted, "right");
    y += 43;
  }
  y += 16;
  fill(pad, y, inner, 1, COLOR.rule);
  y += 1 + 14;

  // Agents in this image, then the count per status, worst first.
  const picked = content.projects.flatMap((project) => project.agents);
  const total = t(picked.length === 1 ? "Total {0} Agent" : "Total {0} Agents", formatCount(picked.length));
  text(total, pad, y, 19, strongFont, COLOR.ink);
  let x = pad + measure(strongFont)(total) + 18;
  for (const status of AGENT_STATUS_ORDER) {
    const count = picked.filter((agent) => agent.status === status).length;
    if (count === 0) continue;
    const label = `${formatCount(count)} ${statusConfig[status].label}`;
    const itemWidth = 21 + measure(strongFont)(label);
    if (x > pad && x + itemWidth > right) { x = pad; y += 19 + 6; }
    icon(STATUS_ICON[status], x, y + 2, 15, TONE[status].text);
    text(label, x + 21, y, 19, strongFont, TONE[status].text);
    x += itemWidth + 18;
  }
  y += 19 + 2;

  // One bordered block per project.
  const nameX = pad + 13 + 15 + 10;
  const contentRight = right - 13;
  const free = contentRight - nameX - 98 - 20;
  const nameWidth = stacked ? contentRight - nameX : free / 2.22;
  const statusX = nameX + nameWidth + 10;
  const causeX = statusX + 98 + 10;
  for (const project of content.projects) {
    y += 14;
    const top = y;
    const title = wrapText(project.name, contentRight - pad - 13, measure(strongFont));
    const rows = project.agents.map((agent) => {
      const name = wrapText(agent.server_name, nameWidth, measure(nameFont));
      const label = statusConfig[agent.status].label;
      const cause = agent.cause === null ? []
        : stacked ? wrapText(`· ${agent.cause}`, nameWidth, measure(causeFont), measure(strongFont)(`${label} `))
          : balanceText(agent.cause, contentRight - causeX, measure(causeFont));
      const height = stacked ? 14 + name.length * 18 + Math.max(1, cause.length) * 19
        : 14 + Math.max(name.length * 18, 19, cause.length * 17);
      return { agent, name, label, cause, height };
    });
    const bandHeight = 14 + title.length * 19;
    const blockHeight = 2 + bandHeight + rows.reduce((sum, row) => sum + 1 + row.height, 0);
    if (paint) {
      context.save();
      context.beginPath();
      context.roundRect(pad, top, inner, blockHeight, 8);
      context.clip();
    }
    fill(pad, top, inner, 1 + bandHeight, COLOR.band);
    title.forEach((line, index) => text(line, pad + 13, top + 8 + index * 19, 19, strongFont, COLOR.bandTitle));
    y = top + 1 + bandHeight;
    for (const { agent, name, label, cause, height } of rows) {
      const tone = TONE[agent.status];
      fill(pad, y, inner, 1, COLOR.rule);
      y += 1;
      if (tone.surface) fill(pad, y, inner, height, tone.surface);
      if (stacked) {
        icon(STATUS_ICON[agent.status], pad + 13, y + 9, 15, tone.text);
        name.forEach((line, index) => text(line, nameX, y + 7 + index * 18, 18, nameFont, COLOR.ink));
        const second = y + 7 + name.length * 18;
        text(label, nameX, second, 19, strongFont, tone.text);
        const indent = measure(strongFont)(`${label} `);
        cause.forEach((line, index) => text(line, nameX + (index === 0 ? indent : 0), second + index * 19, 19, causeFont, COLOR.ink2));
      } else {
        const middle = y + height / 2;
        icon(STATUS_ICON[agent.status], pad + 13, middle - 7.5, 15, tone.text);
        name.forEach((line, index) => text(line, nameX, middle - name.length * 9 + index * 18, 18, nameFont, COLOR.ink));
        text(label, statusX, middle - 9.5, 19, strongFont, tone.text);
        cause.forEach((line, index) => text(line, causeX, middle - cause.length * 8.5 + index * 17, 17, causeFont, COLOR.ink2));
      }
      y += height;
    }
    if (paint) {
      context.restore();
      context.strokeStyle = COLOR.rule;
      context.lineWidth = 1;
      context.beginPath();
      context.roundRect(pad + 0.5, top + 0.5, inner - 1, blockHeight - 1, 7.5);
      context.stroke();
    }
    y = top + blockHeight;
  }

  return Math.ceil(y + pad);
}

/** Draws the image on the canvas at twice its CSS size, so what the preview shows is exactly what gets sent. */
export async function drawStatusImage(canvas: HTMLCanvasElement, content: StatusImageContent, width: number, isCurrent: () => boolean): Promise<void> {
  // The canvas does not wait for web fonts by itself; text drawn too early would use a fallback font.
  await Promise.all([400, 500, 600, 700, 800].map((weight) => document.fonts.load(`${weight} 13px "Plus Jakarta Sans"`))
    .concat(document.fonts.load('500 13px "IBM Plex Mono"')));
  if (!isCurrent()) return;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser cannot draw images.");
  const height = layout(context, content, width, false);
  const scale = Math.min(2, Math.sqrt(MAX_PIXELS / (width * height)), MAX_SIDE / height);
  canvas.width = Math.floor(width * scale);
  canvas.height = Math.floor(height * scale);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  context.scale(scale, scale);
  context.fillStyle = COLOR.surface;
  context.fillRect(0, 0, width, height);
  layout(context, content, width, true);
}

/** Encodes at once. canvas.toBlob waits for idle time, which took up to 7 seconds in Chromium. */
export function canvasPng(canvas: HTMLCanvasElement): Blob {
  const base64 = canvas.toDataURL("image/png").split(",")[1];
  return new Blob([Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))], { type: "image/png" });
}
