import { useEffect, useState } from "react";
import type { InstallLinkResponse, InstallLinkStatusResponse } from "../../shared/contracts";
import { apiFetch } from "../api";
import { t } from "../i18n";

const POLL_INTERVAL_MS = 3_000;

interface InstallLink {
  id: string; url: string;
  /** Counted from the moment the link arrived, on this device's own clock. */
  deadline: number;
  status: InstallLinkStatusResponse["status"];
  firstReportAt: number | null;
}
/** `used`: the server downloaded the script. `installed`: the agent has also reported since. */
export type InstallLinkState = "none" | "ready" | "used" | "installed" | "expired";

/** Creates an agent's one-time install link and follows it until the agent reports or the link expires. */
export function useInstallLink(agentId: string, script: string) {
  const [link, setLink] = useState<InstallLink | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endpoint = `/api/v1/agents/${encodeURIComponent(agentId)}/install-links`;

  const secondsLeft = link ? Math.max(0, Math.ceil((link.deadline - now) / 1000)) : 0;
  const state: InstallLinkState = !link ? "none"
    : link.status === "used" ? link.firstReportAt === null ? "used" : "installed"
    : link.status === "ready" && secondsLeft > 0 ? "ready" : "expired";

  useEffect(() => {
    if (state !== "ready") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [state]);

  // The server has the last word: a download in the final second still counts, even after the countdown here reached zero.
  const linkId = link?.id;
  const following = link !== null && link.status !== "expired" && link.firstReportAt === null;
  const countingDown = state === "ready";
  useEffect(() => {
    if (!linkId || !following) return;
    const controller = new AbortController();
    let timer = 0;
    const check = async () => {
      try {
        const next = await apiFetch<InstallLinkStatusResponse>(`${endpoint}/${linkId}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setLink((current) => current?.id === linkId ? { ...current, status: next.status, firstReportAt: next.first_report_at } : current);
      } catch { /* A missed check only delays the update; the next one follows. */ }
      if (!controller.signal.aborted) timer = window.setTimeout(check, POLL_INTERVAL_MS);
    };
    timer = window.setTimeout(check, countingDown ? POLL_INTERVAL_MS : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [linkId, following, countingDown, endpoint]);

  /** Replaces any earlier link. Resolves to true when the new link is ready. */
  async function generate(): Promise<boolean> {
    if (busy) return false;
    setBusy(true); setError(null);
    try {
      const created = await apiFetch<InstallLinkResponse>(endpoint, { method: "POST", body: JSON.stringify({ script }) });
      const receivedAt = Date.now();
      setNow(receivedAt);
      setLink({ id: created.link_id, url: created.url, deadline: receivedAt + created.expires_in_ms, status: "ready", firstReportAt: null });
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("The link could not be generated. Try again."));
      return false;
    } finally { setBusy(false); }
  }

  const clock = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(secondsLeft / 3600), minutes = Math.floor(secondsLeft / 60) % 60;
  return {
    state, id: linkId, url: link?.url ?? null, firstReportAt: link?.firstReportAt ?? null, busy, error, generate,
    timeLeft: `${hours ? `${hours}:${clock(minutes)}` : minutes}:${clock(secondsLeft % 60)}`
  };
}
