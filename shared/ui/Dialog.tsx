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
  /** 打开时优先聚焦的元素选择器；默认首个可聚焦元素。 */
  initialFocus?: string;
  danger?: boolean;
};

/** 模态基座：焦点陷阱、Esc 关闭、关闭后焦点归还、遮罩点击关闭。 */
export function Dialog({ open, onClose, label, children, initialFocus, danger }: Props) {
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
    <div className="ui-backdrop" onMouseDown={onClose}>
      <div
        ref={panelRef}
        className={danger ? "ui-dialog ui-danger" : "ui-dialog"}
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