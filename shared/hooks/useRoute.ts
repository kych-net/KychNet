import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 路径路由（完全重构版，弃 hash）：base 之下的 pathname 即视图 key。
 * 浏览器前进/后退经过离开守卫；守卫拒绝时回拨历史索引。
 */
export function useRoute(base: string, initial: string, canLeave: () => Promise<boolean>) {
  const read = useCallback(() => {
    const path = window.location.pathname.replace(/\/+$/, "");
    const prefix = base.replace(/\/+$/, "");
    const rest = path.startsWith(prefix) ? path.slice(prefix.length) : "";
    return rest.replace(/^\//, "") || initial;
  }, [base, initial]);

  const [route, setRoute] = useState(read);
  const indexRef = useRef(0);
  const restoringRef = useRef(false);
  const routeRef = useRef(route);
  routeRef.current = route;

  useEffect(() => {
    window.history.replaceState({ kIndex: 0 }, "", `${base.replace(/\/+$/, "")}/${routeRef.current}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    async function onPop(event: PopStateEvent) {
      if (restoringRef.current) {
        restoringRef.current = false;
        return;
      }
      const next = read();
      const state = event.state as { kIndex?: number } | null;
      const nextIndex = typeof state?.kIndex === "number" ? state.kIndex : null;
      if (next === routeRef.current) return;
      if (!(await canLeave())) {
        if (nextIndex !== null && nextIndex !== indexRef.current) {
          restoringRef.current = true;
          window.history.go(indexRef.current - nextIndex);
        } else {
          window.history.pushState({ kIndex: indexRef.current }, "", `${base.replace(/\/+$/, "")}/${routeRef.current}`);
        }
        return;
      }
      if (nextIndex !== null) indexRef.current = nextIndex;
      setRoute(next);
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [read, canLeave, base]);

  const navigate = useCallback(
    async (next: string) => {
      if (next === routeRef.current) return true;
      if (!(await canLeave())) return false;
      indexRef.current += 1;
      window.history.pushState({ kIndex: indexRef.current }, "", `${base.replace(/\/+$/, "")}/${next}`);
      setRoute(next);
      window.scrollTo({ top: 0 });
      return true;
    },
    [canLeave, base],
  );

  return { route, navigate };
}