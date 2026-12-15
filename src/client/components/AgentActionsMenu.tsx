import { MoreHorizontal } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { t } from "../i18n";

/** Native light-dismiss action disclosure; no write is performed by opening this control. */
export function AgentActionsMenu({ name, children }: { name: string; children: ReactNode }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // Tapping ⋯ while the menu is open first light-dismisses it, then the same tap's click would reopen it;
  // remember the state at pointerdown so that tap only closes.
  const openAtPointerDown = useRef(false);
  // The menu is fixed to the viewport, so a scroll would leave it floating away from ⋯; close it instead.
  useEffect(() => {
    if (!open) return;
    const close = () => panel.current?.hidePopover();
    window.addEventListener("scroll", close, { capture: true, passive: true });
    window.addEventListener("resize", close);
    return () => { window.removeEventListener("scroll", close, { capture: true }); window.removeEventListener("resize", close); };
  }, [open]);
  return <>
    <button ref={trigger} className="icon-button" type="button" data-agent-actions
      aria-label={t("More Actions For {0}", name)} aria-expanded={open} aria-controls={id}
      onPointerDown={() => { openAtPointerDown.current = panel.current?.matches(":popover-open") ?? false; }}
      onClick={() => {
        if (!panel.current || !trigger.current) return;
        const wasOpen = openAtPointerDown.current;
        openAtPointerDown.current = false;
        if (wasOpen || panel.current.matches(":popover-open")) { if (panel.current.matches(":popover-open")) panel.current.hidePopover(); return; }
        panel.current.showPopover();
        const anchor = trigger.current.getBoundingClientRect();
        const popup = panel.current.getBoundingClientRect();
        panel.current.style.left = `${Math.max(8, Math.min(anchor.right - popup.width, window.innerWidth - popup.width - 8))}px`;
        panel.current.style.top = `${anchor.bottom + popup.height + 8 > window.innerHeight ? Math.max(8, anchor.top - popup.height - 8) : anchor.bottom + 8}px`;
        panel.current.querySelector<HTMLElement>("a[href], button:not([hidden])")?.focus();
      }}><MoreHorizontal aria-hidden="true" /></button>
    <div ref={panel} id={id} popover="auto" className="agent-actions-popover" role="group"
      aria-label={t("Actions For {0}", name)}
      onToggle={() => setOpen(panel.current?.matches(":popover-open") ?? false)}
      onKeyDown={(event) => {
        if (event.key === "Escape") { panel.current?.hidePopover(); trigger.current?.focus(); }
      }}
      onClick={(event) => { if ((event.target as HTMLElement).closest("a, button")) panel.current?.hidePopover(); }}>
      {children}
    </div>
  </>;
}
