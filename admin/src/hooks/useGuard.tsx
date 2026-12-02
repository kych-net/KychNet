import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";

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
