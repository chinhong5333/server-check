import { List, X } from "lucide-react";
import { useRef, useState } from "react";
import { portProgramLabel, type PortProcess } from "../../shared/security";
import { t } from "../i18n";
import { LastCheckBadge } from "./LastCheckBadge";
import { ModalDialog } from "./ModalDialog";

type Filter = "all" | "public" | "local" | "ftp";
interface Row { listener: string; address: string; port: string; local: boolean }

/** Well-known services, shown as a hint when the agent did not report the program (before agent 1.7.0, or not run as root). */
const SERVICES: Record<string, string> = { "21": "FTP", "22": "SSH", "80": "HTTP", "443": "HTTPS", "3306": "MySQL", "5432": "PostgreSQL", "6379": "Redis" };

/** Splits "address:port" from the agent (IPv6 comes as "[::]:22") into its parts, sorted by port then address. */
function splitListeners(listeners: string[]): Row[] {
  return listeners.map((entry) => {
    const at = entry.lastIndexOf(":");
    const address = (at > 0 ? entry.slice(0, at) : entry).replace(/^\[(.*)\]$/, "$1");
    return { listener: entry, address, port: at > 0 ? entry.slice(at + 1) : "—", local: address.startsWith("127.") || address === "::1" };
  }).sort((a, b) => Number(a.port) - Number(b.port) || a.address.localeCompare(b.address));
}

/** Button under the Open Ports count; opens every listening address and port in a filterable table. FTP (21) is tinted red.
 * checkedAt is when the report with these ports arrived; processes names the program behind each address (agent 1.7.0+). */
export function ListeningPortsButton({ listeners, processes = [], checkedAt }: { listeners: string[]; processes?: PortProcess[]; checkedAt: number }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); setFilter("all"); };

  const rows = splitListeners(listeners);
  const programs = new Map(processes.map((entry) => [entry.listener, portProgramLabel(entry)]));
  const service = (row: Row) => programs.get(row.listener) ?? SERVICES[row.port] ?? null;
  const matches = (row: Row, each: Filter) => each === "all" || (each === "ftp" ? row.port === "21" : row.local === (each === "local"));
  const count = (each: Filter) => rows.filter((row) => matches(row, each)).length;
  const filters: [Filter, string][] = [["all", t("All")], ["public", t("Public")], ["local", t("Local Only")],
    ...(count("ftp") ? [["ftp", t("FTP")] as [Filter, string]] : [])];
  const shown = rows.filter((row) => matches(row, filter));

  return <>
    <button ref={trigger} type="button" className="button button--secondary agent-security__check-action" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <List aria-hidden="true" />{t("View Ports")}
    </button>
    <ModalDialog id="listening-ports" open={open} labelledBy="listening-ports-title" restoreFocusTo={trigger.current} onDismiss={close}
      dialogClassName="agent-dialog--security-hint agent-dialog--compact" surfaceClassName="agent-dialog__surface form-surface">
      <div className="section-heading"><div><h2 id="listening-ports-title">{t("Listening Ports")}</h2></div>
        <button data-dialog-initial-focus className="icon-button" type="button" aria-label={t("Close")} onClick={close}><X aria-hidden="true" /></button></div>
      <div className="agent-security__files-toolbar">
        <div className="agent-security__files-filters" role="group" aria-label={t("Filter Ports")}>
          {filters.map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value}
            className={`agent-security__files-filter${value === "ftp" ? " agent-security__files-filter--changed" : ""}`} onClick={() => setFilter(value)}>
            {label}<span>{count(value)}</span></button>)}
        </div>
        <div className="agent-security__files-side"><LastCheckBadge at={checkedAt} />
          <p className="agent-security__files-total">{t("Total {0} Ports", rows.length)}</p></div>
      </div>
      <div className="watched-files__scroll">
        <table className="agent-security__files agent-security__ports">
          <thead><tr><th scope="col">{t("Port")}</th><th scope="col">{t("Address")}<span className="agent-security__port-under-label"> · {t("Service")}</span></th><th scope="col">{t("Exposure")}</th><th scope="col">{t("Service")}</th></tr></thead>
          <tbody>{shown.map((row) => <tr key={`${row.address}:${row.port}`} className={row.port === "21" ? "is-changed" : undefined}>
            <td><div className="agent-security__file-name"><code>{row.port}</code>
              {row.port === "21" && <span className="agent-security__file-change">{t("FTP")}</span>}</div></td>
            {/* Phones hide the Service column and show the service under the address instead. */}
            <td><code>{row.address}</code>{service(row) && <span className="agent-security__port-under">{service(row)}</span>}</td>
            <td><span className={`agent-security__file-group agent-security__file-group--${row.local ? "local" : "public"}`}>{row.local ? t("Local Only") : t("Public")}</span></td>
            <td>{service(row) ? <span className="agent-security__port-service" title={service(row)!}>{service(row)}</span> : "—"}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </ModalDialog>
  </>;
}
