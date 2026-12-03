import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";

/* ============ 控件 ============ */
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "danger" | "ghost" | "default"; size?: "sm" | "md" };
export function Btn({ variant = "default", size = "md", className = "", ...rest }: BtnProps) {
  return <button type="button" className={`btn btn-${variant} ${size === "sm" ? "btn-sm" : ""} ${className}`.trim()} {...rest} />;
}

export function Lbl({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <label className="lbl"><span>{label}</span>{children}{hint && <span className="hint">{hint}</span>}</label>;
}

export function Inp({ className = "", ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`inp ${className}`.trim()} {...rest} />;
}
export function Sel({ className = "", ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={`inp ${className}`.trim()} {...rest} />;
}
export function Txt({ className = "", ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={`inp ${className}`.trim()} {...rest} />;
}
export function Ck({ label, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: ReactNode }) {
  return <label className="ck"><input type="checkbox" {...rest} /><span>{label}</span></label>;
}

/* ============ 徽标/骨架/空态 ============ */
export function Badge({ tone = "", style, children }: { tone?: "ok" | "warn" | "danger" | "accent" | ""; style?: React.CSSProperties; children: ReactNode }) {
  return <span className={`badge ${tone ? `badge-${tone}` : ""}`.trim()} style={style}>{children}</span>;
}
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return <div className="sk" role="status" aria-label="加载中">{Array.from({ length: rows }, (_, i) => <span key={i} className="sk-line" />)}</div>;
}
export function EmptyState({ title, hint, action }: { title: ReactNode; hint?: ReactNode; action?: ReactNode }) {
  return <div className="state state-empty"><strong>{title}</strong>{hint && <p className="muted" style={{fontSize:13}}>{hint}</p>}{action}</div>;
}
export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return <div className="state state-error" role="alert"><span>{message}</span>{onRetry && <Btn size="sm" onClick={onRetry}>重试</Btn>}</div>;
}

/* ============ 弹窗（焦点陷阱+Esc+回焦） ============ */
const FOCUSABLE = ["button:not([disabled])", "input:not([disabled])", "select:not([disabled])", "textarea:not([disabled])", "a[href]", '[tabindex]:not([tabindex="-1"])'].join(",");
export function Modal({ open, onClose, label, children, wide, danger }: { open: boolean; onClose: () => void; label: string; children: ReactNode; wide?: boolean; danger?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const p = ref.current;
    (p?.querySelector<HTMLElement>(FOCUSABLE) ?? p)?.focus();
    function onKey(e: KeyboardEvent) {
      const dialogs = document.querySelectorAll(".modal");
      if (dialogs[dialogs.length - 1] !== ref.current) return;
      if (e.key === "Escape") { e.preventDefault(); close.current(); return; }
      if (e.key !== "Tab") return;
      const nodes = Array.from(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(n => n.getClientRects().length > 0);
      if (!nodes.length) { e.preventDefault(); ref.current?.focus(); return; }
      const a = document.activeElement as HTMLElement | null;
      if (e.shiftKey) { if (a === nodes[0] || !a || !nodes.includes(a)) { e.preventDefault(); nodes[nodes.length - 1].focus(); } }
      else if (a === nodes[nodes.length - 1] || !a || !nodes.includes(a)) { e.preventDefault(); nodes[0].focus(); }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const o = opener.current; opener.current = null;
      if (o && document.contains(o)) o.focus();
    };
  }, [open]);
  if (!open) return null;
  return (
    <div className="backdrop" onMouseDown={onClose}>
      <div ref={ref} className={`modal ${wide ? "modal-wide" : ""} ${danger ? "modal-danger" : ""}`.trim()} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} onMouseDown={e => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

/* ============ 菜单（键盘模型） ============ */
export function MenuPop({ open, onClose, label, children }: { open: boolean; onClose: () => void; label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    function onDown(e: MouseEvent) { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); }
    function onKey(e: KeyboardEvent) { if (e.key === "Escape") { e.preventDefault(); onClose(); } }
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      const o = opener.current; opener.current = null;
      if (o && document.contains(o)) o.focus();
    };
  }, [open, onClose]);
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const nodes = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    if (!nodes.length) return;
    const a = document.activeElement as HTMLElement | null;
    const i = a ? nodes.indexOf(a) : -1;
    let n = -1;
    switch (e.key) {
      case "ArrowDown": n = i < 0 ? 0 : (i + 1) % nodes.length; break;
      case "ArrowUp": n = i < 0 ? nodes.length - 1 : (i - 1 + nodes.length) % nodes.length; break;
      case "Home": n = 0; break;
      case "End": n = nodes.length - 1; break;
      case "Tab": onClose(); return;
      default: return;
    }
    e.preventDefault(); nodes[n]?.focus();
  }
  if (!open) return null;
  return <div ref={ref} className="menu-pop" role="menu" aria-label={label} onKeyDown={onKeyDown}>{children}</div>;
}

/* ============ 选项卡（roving） ============ */
export type TabItem<K extends string> = { key: K; label: ReactNode };
export function Tabs<K extends string>({ items, value, onChange, label }: { items: TabItem<K>[]; value: K; onChange: (k: K) => void; label: string }) {
  const refs = useRef(new Map<K, HTMLButtonElement>());
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const i = items.findIndex(it => it.key === value);
    let n = -1;
    switch (e.key) {
      case "ArrowRight": case "ArrowDown": n = (i + 1) % items.length; break;
      case "ArrowLeft": case "ArrowUp": n = (i - 1 + items.length) % items.length; break;
      case "Home": n = 0; break;
      case "End": n = items.length - 1; break;
      default: return;
    }
    e.preventDefault();
    const k = items[n].key; onChange(k); refs.current.get(k)?.focus();
  }
  return (
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {items.map(it => (
        <button key={it.key} ref={n => { if (n) refs.current.set(it.key, n); else refs.current.delete(it.key); }}
          type="button" role="tab" aria-selected={it.key === value} tabIndex={it.key === value ? 0 : -1}
          className={it.key === value ? "tab on" : "tab"} onClick={() => onChange(it.key)}>
          {it.label}
        </button>
      ))}
    </div>
  );
}

/* ============ Toast ============ */
type ToastTone = "ok" | "danger" | "info";
type Toast = { id: number; tone: ToastTone; text: string };
const ToastCtx = createContext<((text: string, tone?: ToastTone) => void) | null>(null);
export function useToast() {
  const push = useContext(ToastCtx);
  if (!push) throw new Error("useToast 必须在 ToastProvider 内");
  return push;
}
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const timers = useRef(new Map<number, number>());
  const dismiss = useCallback((id: number) => {
    const t = timers.current.get(id); if (t) clearTimeout(t);
    timers.current.delete(id);
    setToasts(l => l.filter(x => x.id !== id));
  }, []);
  const push = useCallback((text: string, tone: ToastTone = "info") => {
    const id = ++seq.current;
    setToasts(l => [...l.slice(-3), { id, tone, text }]);
    timers.current.set(id, window.setTimeout(() => dismiss(id), 4000));
  }, [dismiss]);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite" aria-label="通知">
        {toasts.map(t => (
          <div key={t.id} className={`toast toast-${t.tone}`}>
            <span>{t.text}</span>
            <button type="button" className="toast-close" aria-label="关闭" onClick={() => dismiss(t.id)}>×</button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/* ============ 确认/输入弹窗 ============ */
type ConfirmReq = { kind: "confirm"; msg: string; title?: string; okLabel?: string; cancelLabel?: string; danger?: boolean; resolve: (ok: boolean) => void };
type PromptReq = { kind: "prompt"; msg: string; title?: string; label?: string; initial?: string; placeholder?: string; okLabel?: string; cancelLabel?: string; validate?: (v: string) => string | null; resolve: (v: string | null) => void };
const ConfirmCtx = createContext<((msg: string, o?: Partial<ConfirmReq>) => Promise<boolean>) | null>(null);
const PromptCtx = createContext<((msg: string, o?: Partial<PromptReq>) => Promise<string | null>) | null>(null);
export function useConfirm() {
  const fn = useContext(ConfirmCtx); if (!fn) throw new Error("useConfirm"); return fn;
}
export function usePrompt() {
  const fn = useContext(PromptCtx); if (!fn) throw new Error("usePrompt"); return fn;
}
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [req, setReq] = useState<(ConfirmReq | PromptReq) | null>(null);
  const reqRef = useRef<(ConfirmReq | PromptReq) | null>(null);
  const [val, setVal] = useState("");
  const [err, setErr] = useState("");
  const supersede = useCallback(() => {
    const p = reqRef.current; if (!p) return;
    reqRef.current = null;
    if (p.kind === "confirm") p.resolve(false); else p.resolve(null);
  }, []);
  const ask = useCallback(async (msg: string, o: Partial<ConfirmReq> = {}) => {
    return new Promise<boolean>(resolve => {
      supersede();
      const r: ConfirmReq = { kind: "confirm", msg, resolve, ...o } as ConfirmReq;
      reqRef.current = r; setErr(""); setReq(r);
    });
  }, [supersede]);
  const askP = useCallback(async (msg: string, o: Partial<PromptReq> = {}) => {
    return new Promise<string | null>(resolve => {
      supersede();
      const r: PromptReq = { kind: "prompt", msg, resolve, ...o } as PromptReq;
      reqRef.current = r; setVal(o.initial ?? ""); setErr(""); setReq(r);
    });
  }, [supersede]);
  const settle = (ok: boolean) => {
    const r = reqRef.current; reqRef.current = null; setReq(null);
    if (r?.kind === "confirm") r.resolve(ok);
  };
  const cancelP = () => {
    const r = reqRef.current; reqRef.current = null; setReq(null);
    if (r?.kind === "prompt") r.resolve(null);
  };
  const submitP = () => {
    const r = reqRef.current; if (!r || r.kind !== "prompt") return;
    const m = r.validate?.(val) ?? null;
    if (m) { setErr(m); return; }
    reqRef.current = null; setReq(null); r.resolve(val);
  };
  return (
    <ConfirmCtx.Provider value={ask}>
      <PromptCtx.Provider value={askP}>
        {children}
        {req?.kind === "confirm" && (
          <Modal open onClose={() => settle(false)} label={req.title ?? "请确认"} danger={req.danger}>
            <h3 className="modal-title">{req.title ?? "请确认"}</h3>
            <p className="modal-msg">{req.msg}</p>
            <div className="modal-acts">
              <Btn onClick={() => settle(false)}>{req.cancelLabel ?? "取消"}</Btn>
              <Btn variant={req.danger ? "danger" : "primary"} onClick={() => settle(true)}>{req.okLabel ?? "确定"}</Btn>
            </div>
          </Modal>
        )}
        {req?.kind === "prompt" && (
          <Modal open onClose={cancelP} label={req.title ?? "请输入"}>
            <form onSubmit={e => { e.preventDefault(); submitP(); }}>
              <h3 className="modal-title">{req.title ?? "请输入"}</h3>
              <p className="modal-msg">{req.msg}</p>
              <Lbl label={req.label ?? "输入"}>
                <Inp value={val} placeholder={req.placeholder} aria-invalid={err ? true : undefined} onChange={e => { setVal(e.target.value); if (err) setErr(""); }} />
                {err && <span className="hint" style={{ color: "var(--danger)" }}>{err}</span>}
              </Lbl>
              <div className="modal-acts">
                <Btn onClick={cancelP}>{req.cancelLabel ?? "取消"}</Btn>
                <Btn variant="primary" type="submit">{req.okLabel ?? "确定"}</Btn>
              </div>
            </form>
          </Modal>
        )}
      </PromptCtx.Provider>
    </ConfirmCtx.Provider>
  );
}

/* ============ 命令面板 ============ */
export type Cmd = { id: string; label: string; hint?: string; run: () => void };
const RECENT_KEY = "cmdk-recent";
function readRecent(): string[] {
  try { const r = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]"); return Array.isArray(r) ? r.filter(i => typeof i === "string").slice(0, 5) : []; } catch { return []; }
}
function pushRecent(id: string) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...readRecent().filter(i => i !== id)].slice(0, 5))); } catch {}
}
export function CmdK({ open, onClose, cmds }: { open: boolean; onClose: () => void; cmds: Cmd[] }) {
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => { if (open) { setQ(""); setIdx(0); setRecent(readRecent()); } }, [open]);
  const ordered = useMemo(() => {
    const rc = recent.map(id => cmds.find(c => c.id === id)).filter((c): c is Cmd => c != null);
    return [...rc, ...cmds.filter(c => !recent.includes(c.id))];
  }, [cmds, recent]);
  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase(); if (!s) return ordered;
    return ordered.filter(c => `${c.label} ${c.hint ?? ""}`.toLowerCase().includes(s));
  }, [ordered, q]);
  useEffect(() => { setIdx(i => Math.min(i, Math.max(0, filtered.length - 1))); }, [filtered.length]);
  function run(c: Cmd) { pushRecent(c.id); onClose(); c.run(); }
  return (
    <Modal open={open} onClose={onClose} label="命令面板" wide>
      <div className="cmdk" onKeyDown={e => {
        if (e.key === "ArrowDown") { e.preventDefault(); setIdx(i => (i + 1) % Math.max(1, filtered.length)); }
        else if (e.key === "ArrowUp") { e.preventDefault(); setIdx(i => (i - 1 + filtered.length) % Math.max(1, filtered.length)); }
        else if (e.key === "Enter") { e.preventDefault(); filtered[idx] && run(filtered[idx]); }
      }}>
        <Inp className="cmdk-inp" value={q} placeholder="输入命令…" aria-label="搜索命令" onChange={e => setQ(e.target.value)} autoFocus />
        <div className="cmdk-list" role="listbox" aria-label="命令">
          {!q.trim() && recent.length > 0 && <p className="cmdk-recent">最近使用</p>}
          {filtered.length === 0 && <EmptyState title="没有匹配的命令" />}
          {filtered.map((c, i) => (
            <button key={c.id} type="button" role="option" aria-selected={i === idx}
              className={`cmdk-item ${i === idx ? "on" : ""}`} onMouseEnter={() => setIdx(i)} onClick={() => run(c)}>
              <span>{c.label}</span>{c.hint && <small>{c.hint}</small>}
            </button>
          ))}
        </div>
        <p className="cmdk-foot">↑↓ 选择 · Enter 执行 · Esc 关闭</p>
      </div>
    </Modal>
  );
}
