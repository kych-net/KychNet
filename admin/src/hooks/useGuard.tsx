import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

type Guard = () => boolean | Promise<boolean>;
type Ctx = { setGuard: (g: Guard | null) => void; canLeave: () => Promise<boolean>; dirty: boolean; setDirty: (d: boolean) => void };
const GuardCtx = createContext<Ctx | null>(null);
export function useGuardCtx() {
  const v = useContext(GuardCtx); if (!v) throw new Error("useGuardCtx"); return v;
}

export function GuardProvider({ children }: { children: ReactNode }) {
  const ref = useRef<Guard | null>(null);
  const [dirty, setDirtyState] = useState(false);
  const setGuard = useCallback((g: Guard | null) => { ref.current = g; if (!g) setDirtyState(false); }, []);
  const canLeave = useCallback(async () => {
    const g = ref.current; if (!g) return true;
    try { return await g(); } catch { return false; }
  }, []);
  const setDirty = useCallback((d: boolean) => setDirtyState(d), []);
  return <GuardCtx.Provider value={{ setGuard, canLeave, dirty, setDirty }}>{children}</GuardCtx.Provider>;
}

/** 注册离开守卫 + beforeunload；dirty 时顶栏显示徽标。 */
export function useLeaveGuard(guard: () => boolean) {
  const { setGuard, setDirty } = useGuardCtx();
  const dirtyRef = useRef(false); dirtyRef.current = guard();
  useEffect(() => { setDirty(dirtyRef.current); }, [dirtyRef.current, setDirty]);
  useEffect(() => { setGuard(() => true); return () => setGuard(null); }, [setGuard]);
  useEffect(() => {
    if (!dirtyRef.current) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirtyRef.current]);
}
