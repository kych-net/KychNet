import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";

type Toast = { id: number; tone: "ok" | "danger" | "info"; text: string };
type Push = (text: string, tone?: Toast["tone"]) => void;

const ToastContext = createContext<Push | null>(null);

export function useToast(): Push {
  const push = useContext(ToastContext);
  if (!push) throw new Error("useToast 必须在 ToastProvider 内");
  return push;
}

/** 全局 toast 区：aria-live、悬停暂停倒计时、可手动关闭。 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const timers = useRef(new Map<number, { left: number; started: number; handle: number }>());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer) window.clearTimeout(timer.handle);
    timers.current.delete(id);
    setToasts((list) => list.filter((t) => t.id !== id));
  }, []);

  const arm = useCallback((id: number, ms: number) => {
    const handle = window.setTimeout(() => dismiss(id), ms);
    timers.current.set(id, { left: ms, started: Date.now(), handle });
  }, [dismiss]);

  const push = useCallback<Push>((text, tone = "info") => {
    const id = ++seq.current;
    setToasts((list) => [...list.slice(-3), { id, tone, text }]);
    arm(id, 4200);
  }, [arm]);

  function pause(id: number) {
    const timer = timers.current.get(id);
    if (!timer) return;
    window.clearTimeout(timer.handle);
    timer.left = Math.max(600, timer.left - (Date.now() - timer.started));
  }

  function resume(id: number) {
    const timer = timers.current.get(id);
    if (!timer) return;
    timer.started = Date.now();
    timer.handle = window.setTimeout(() => dismiss(id), timer.left);
  }

  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="k-toasts" aria-live="polite" aria-label="通知">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`k-toast k-toast-${toast.tone}`}
            onMouseEnter={() => pause(toast.id)}
            onMouseLeave={() => resume(toast.id)}
          >
            <span>{toast.text}</span>
            <button type="button" className="k-toast-close" aria-label="关闭通知" onClick={() => dismiss(toast.id)}>
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}