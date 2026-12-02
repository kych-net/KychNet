import { useEffect, useRef, type ReactNode } from "react";

const FOCUSABLE = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

type Props = {
  open: boolean;
  onClose: () => void;
  label: string;
  children: ReactNode;
  initialFocus?: string;
  wide?: boolean;
};

/** 模态基座 v2：焦点陷阱、Esc、遮罩点击、关闭回焦。 */
export function Dialog({ open, onClose, label, children, initialFocus, wide }: Props) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const first = initialFocus
      ? panel?.querySelector<HTMLElement>(initialFocus)
      : panel?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? panel)?.focus();

    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const nodes = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [],
      ).filter((node) => node.getClientRects().length > 0);
      if (nodes.length === 0) {
        event.preventDefault();
        panelRef.current?.focus();
        return;
      }
      const firstNode = nodes[0];
      const lastNode = nodes[nodes.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (active === firstNode || !active || !nodes.includes(active)) {
          event.preventDefault();
          lastNode.focus();
        }
      } else if (active === lastNode || !active || !nodes.includes(active)) {
        event.preventDefault();
        firstNode.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [open, onClose, initialFocus]);

  if (!open) return null;
  return (
    <div className="k-backdrop" onMouseDown={onClose}>
      <div
        ref={panelRef}
        className={wide ? "k-dialog k-dialog-wide" : "k-dialog"}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}