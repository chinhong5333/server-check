import { Clock3 } from "lucide-react";
import { formatCompactDateTime, formatDateTime, formatRelativeTime } from "../lib/format";
import { t } from "../i18n";

/**
 * When the agent last checked what a security dialog lists: how long ago, then the time.
 * @param at When the server received the report the list comes from.
 * @param detail Extra sentence for the hover text, after the full time.
 */
export function LastCheckBadge({ at, detail }: { at: number; detail?: string }) {
  const full = [t("Last Check {0}", formatDateTime(at)), detail].filter(Boolean).join(" · ");
  return <p className="last-check-badge" title={full}>
    <Clock3 aria-hidden="true" /><span className="visually-hidden">{full}</span>
    <span aria-hidden="true"><strong>{formatRelativeTime(at, Date.now(), "narrow")}</strong> · {formatCompactDateTime(at)}</span></p>;
}
