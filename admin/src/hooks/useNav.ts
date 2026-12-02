import { useCallback, useEffect, useRef, useState } from "react";

export type CanLeave = () => Promise<boolean>;

function decodePath(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** 路径路由 + 离开守卫 + 浏览器前进后退。 */
export function useNav(base: string, initial: string, canLeave: CanLeave) {
  const read = useCallback(() => {
    const path = decodePath(location.pathname).replace(/\/+$/, "");
    const prefix = decodePath(base).replace(/\/+$/, "");
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : "";
    return rest.replace(/^\//, "") || initial;
  }, [base, initial]);

  const [route, setRoute] = useState(read);
  const idx = useRef(0);
  const restoring = useRef(false);
  const routeRef = useRef(route);
  routeRef.current = route;

  useEffect(() => {
    history.replaceState({ k: 0 }, "", `${base.replace(/\/+$/, "")}/${routeRef.current}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    async function onPop(e: PopStateEvent) {
      if (restoring.current) { restoring.current = false; return; }
      const next = read();
      const st = e.state as { k?: number } | null;
      const nextIdx = typeof st?.k === "number" ? st.k : null;
      if (next === routeRef.current) return;
      if (!(await canLeave())) {
        if (nextIdx !== null && nextIdx !== idx.current) {
          restoring.current = true;
          history.go(idx.current - nextIdx);
        } else {
          history.pushState({ k: idx.current }, "", `${base.replace(/\/+$/, "")}/${routeRef.current}`);
        }
        return;
      }
      if (nextIdx !== null) idx.current = nextIdx;
      setRoute(next);
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [read, canLeave, base]);

  const navigate = useCallback(async (next: string) => {
    if (next === routeRef.current) return true;
    if (!(await canLeave())) return false;
    idx.current += 1;
    history.pushState({ k: idx.current }, "", `${base.replace(/\/+$/, "")}/${next}`);
    setRoute(next);
    window.scrollTo({ top: 0 });
    return true;
  }, [canLeave, base]);

  return { route, navigate };
}
