import { CircleAlert, FileText, Folder, KeyRound, Search, X } from "lucide-react";
import { useRef, useState } from "react";
import type { AgentSecurityResponse } from "../../shared/security";
import { formatBytes, formatDateTime } from "../lib/format";
import { t } from "../i18n";
import { LastCheckBadge } from "./LastCheckBadge";
import { ModalDialog } from "./ModalDialog";

type WatchedFile = NonNullable<AgentSecurityResponse["report"]>["watched_files"]["files"][number];
type SecurityEvent = AgentSecurityResponse["open_events"][number];
type FileChange = "added" | "removed" | "replaced" | "content" | "permissions" | "owner" | "metadata";
type Filter = "all" | "system" | "secret" | "changed";
export type FileChanges = Map<string, { group: WatchedFile["group"]; changes: FileChange[] }>;

const CHANGE_LABELS: Record<FileChange, () => string> = {
  added: () => t("Added"), removed: () => t("Removed"), replaced: () => t("Replaced"), content: () => t("Content"),
  permissions: () => t("Permissions"), owner: () => t("Owner"), metadata: () => t("Touched")
};

/** Changes from the open file_changed alert, by path. They stay marked until someone acknowledges the alert. */
export function openFileChanges(events: SecurityEvent[]): FileChanges {
  const details = events.find((event) => event.incident_type === "file_changed")?.details as { changes?: unknown } | null | undefined;
  const result: FileChanges = new Map();
  if (!Array.isArray(details?.changes)) return result;
  for (const entry of details.changes as { path?: unknown; group?: unknown; changes?: unknown }[]) {
    if (typeof entry?.path !== "string" || !Array.isArray(entry.changes)) continue;
    const known = entry.changes.filter((change): change is FileChange => typeof change === "string" && change in CHANGE_LABELS);
    result.set(entry.path, { group: entry.group === "secret" ? "secret" : "system", changes: [...new Set([...(result.get(entry.path)?.changes ?? []), ...known])] });
  }
  return result;
}

const owner = (id: number) => (id === 0 ? "root" : String(id));

function splitPath(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf("/");
  return { dir: path.slice(0, at + 1), name: path.slice(at + 1) };
}

interface Row { path: string; group: WatchedFile["group"]; file: WatchedFile | null; changes: FileChange[] }

/** Rows under one heading: the changed files first, then one group per folder. */
interface RowGroup { key: string; label: string; changed: boolean; rows: Row[] }

function groupRows(rows: Row[]): RowGroup[] {
  const changed = rows.filter((row) => row.changes.length > 0);
  const folders = new Map<string, Row[]>();
  for (const row of rows) {
    if (row.changes.length) continue;
    const { dir } = splitPath(row.path);
    folders.set(dir, [...(folders.get(dir) ?? []), row]);
  }
  return [
    ...(changed.length ? [{ key: "changed", label: t("Changed Since Last Check"), changed: true, rows: changed }] : []),
    ...[...folders].sort(([a], [b]) => a.localeCompare(b)).map(([dir, list]) => ({ key: dir, label: dir, changed: false, rows: list }))
  ];
}

/**
 * Button beside the Watched Files count; opens every watched file in a dialog. Files changed since the open alert come
 * first under their own red heading, with what changed named on the file and the changed cells highlighted; a removed
 * file keeps its row there. Every other file sits under its folder, so a long folder path shows once.
 * @param checkedAt When the report with these files arrived; the agent checks every listed file each minute.
 * @param scannedAt When the agent last searched the disk for new secret files, about once an hour; null until it has.
 */
export function WatchedFilesButton({ files, changes, checkedAt, scannedAt }: { files: WatchedFile[]; changes: FileChanges; checkedAt: number; scannedAt: number | null }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); setFilter("all"); setQuery(""); };

  const present = new Set(files.map((file) => file.path));
  const rows: Row[] = [
    ...files.map((file) => ({ path: file.path, group: file.group, file, changes: changes.get(file.path)?.changes ?? [] })),
    ...[...changes].filter(([path]) => !present.has(path)).map(([path, entry]) => ({ path, group: entry.group, file: null, changes: entry.changes }))
  ].sort((a, b) => a.path.localeCompare(b.path));

  const count = (each: Filter) => each === "all" ? files.length : each === "changed" ? rows.filter((row) => row.changes.length).length
    : files.filter((file) => file.group === each).length;
  const filters: [Filter, string][] = [["all", t("All")], ["system", t("System")], ["secret", t("Secret")],
    ...(count("changed") ? [["changed", t("Changed")] as [Filter, string]] : [])];
  const needle = query.trim().toLowerCase();
  const shown = rows.filter((row) => (filter === "all" || (filter === "changed" ? row.changes.length > 0 : row.group === filter))
    && (!needle || row.path.toLowerCase().includes(needle)));
  const groups = groupRows(shown);
  const marks = (row: Row, ...kinds: FileChange[]) => row.changes.some((change) => kinds.includes(change)) ? "is-changed" : undefined;

  return <>
    <button ref={trigger} type="button" className="button button--secondary agent-security__check-action" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <FileText aria-hidden="true" />{t("View Files")}
    </button>
    <ModalDialog id="watched-files" open={open} labelledBy="watched-files-title" restoreFocusTo={trigger.current} onDismiss={close}
      dialogClassName="agent-dialog--security-hint agent-dialog--security-files agent-dialog--compact" surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><div><h2 id="watched-files-title">{t("Watched Files")}</h2></div>
        <button data-dialog-initial-focus className="icon-button" type="button" aria-label={t("Close")} onClick={close}><X aria-hidden="true" /></button></div>
      <div className="watched-files__toolbar">
        <div className="watched-files__filters" role="group" aria-label={t("Filter Files")}>
          {filters.map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value}
            className={value === "changed" ? "watched-files__filter--changed" : undefined} onClick={() => setFilter(value)}>
            {label}<span className="numeric">{count(value)}</span></button>)}
        </div>
        <LastCheckBadge at={checkedAt} detail={scannedAt === null ? undefined : t("Last Search For New Secret Files {0}", formatDateTime(scannedAt))} />
        <label className="watched-files__search">
          <Search aria-hidden="true" />
          <span className="visually-hidden">{t("Find A File Or Folder")}</span>
          <input type="search" value={query} placeholder={t("Find a file or folder")} onChange={(event) => setQuery(event.target.value)} />
        </label>
      </div>
      <div className="watched-files__scroll">
        {groups.length === 0 ? <p className="watched-files__empty" role="status">{needle ? t("No watched file matches {0}.", query.trim()) : t("No files in this filter.")}</p>
          : <table className="watched-files__table">
          <thead><tr><th scope="col">{t("Name")}</th><th scope="col">{t("Permissions")}</th><th scope="col">{t("Owner")}</th>
            <th scope="col">{t("Size")}</th><th scope="col">{t("Last Modified")}</th></tr></thead>
          {groups.map((group) => <tbody key={group.key} className={group.changed ? "watched-files__group watched-files__group--changed" : "watched-files__group"}>
            <tr className="watched-files__group-head"><th colSpan={5} scope="rowgroup">
              {group.changed ? <CircleAlert aria-hidden="true" /> : <Folder aria-hidden="true" />}
              {group.changed ? <span>{group.label}</span> : <code>{group.label}</code>}
              <span className="watched-files__count numeric">{group.rows.length}</span>
            </th></tr>
            {group.rows.map((row) => {
              const { dir, name } = splitPath(row.path);
              const removed = row.changes.includes("removed");
              return <tr key={row.path} className={`watched-files__row${row.changes.length ? " is-changed" : ""}${removed ? " is-removed" : ""}`}>
                <td title={row.path} className="watched-files__name">
                  <div><code className={removed ? "is-removed" : undefined}>{name}</code>
                    {row.changes.map((change) => <span key={change} className="watched-files__badge watched-files__badge--change">{CHANGE_LABELS[change]()}</span>)}
                    {row.group === "secret" ? <span className="watched-files__badge watched-files__badge--secret"><KeyRound aria-hidden="true" />{t("Secret")}</span> : null}</div>
                  {group.changed ? <code className="watched-files__dir">{dir}</code> : null}
                </td>
                <td className={marks(row, "permissions")} data-label={t("Permissions")}><code>{row.file?.mode ?? "—"}</code></td>
                <td className={marks(row, "owner")} data-label={t("Owner")}><code>{row.file ? `${owner(row.file.uid)}:${owner(row.file.gid)}` : "—"}</code></td>
                <td className={marks(row, "content", "replaced", "added")}>{row.file ? formatBytes(row.file.size_bytes) : "—"}</td>
                <td className={marks(row, "content", "replaced", "added", "metadata")}>{row.file ? formatDateTime(row.file.modified_at) : "—"}</td>
              </tr>;
            })}
          </tbody>)}
        </table>}
      </div>
    </ModalDialog>
  </>;
}
