import { useCallback, useEffect, useRef, useState } from "react";

export type CanLeave = () => Promise<boolean>;
const selectionKeys = ["page", "project", "ref", "file"];

function readRoute(url: URL, base: string, initial: string): string {
  const params = url.searchParams;
  if (params.get("project")) return "projects";
  if (params.get("page")) return "contents";
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch {}
  return (path.startsWith(base) ? path.slice(base.length).replace(/\/+$/, "") : "") || initial;
}

function selection(url: URL, base: string, initial: string) {
  return JSON.stringify([readRoute(url, base, initial), ...selectionKeys.map(key => url.searchParams.get(key))]);
}

export function useNav(base: string, initial: string, canLeave: CanLeave) {
  const [url, setUrl] = useState(() => new URL(location.href));
  const current = useRef(url);
  const index = useRef<number>(history.state?.adminIndex ?? 0);
  const restoring = useRef(false);
  const popGeneration = useRef(0);

  const commit = useCallback((next: URL, replace = false) => {
    if (!replace) index.current += 1;
    const state = { ...history.state, adminIndex: index.current };
    if (replace) history.replaceState(state, "", next);
    else history.pushState(state, "", next);
    current.current = next;
    setUrl(next);
  }, []);

  const normalize = useCallback((route: string) => {
    const next = new URL(current.current);
    next.pathname = base + route;
    if (next.href !== current.current.href || history.state?.adminIndex == null) commit(next, true);
  }, [base, commit]);

  useEffect(() => {
    normalize(readRoute(current.current, base, initial));
    async function onPop(event: PopStateEvent) {
      if (restoring.current) {
        restoring.current = false;
        return;
      }
      const generation = ++popGeneration.current;
      const next = new URL(location.href);
      const nextIndex = event.state?.adminIndex as number | undefined;
      const changed = selection(next, base, initial) !== selection(current.current, base, initial);
      const allowed = !changed || await canLeave();
      if (generation !== popGeneration.current) return;
      if (!allowed) {
        if (nextIndex !== undefined && nextIndex !== index.current) {
          restoring.current = true;
          history.go(index.current - nextIndex);
        } else {
          commit(current.current);
        }
        return;
      }
      index.current = nextIndex ?? index.current;
      const route = readRoute(next, base, initial);
      next.pathname = base + route;
      commit(next, true);
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [base, initial, canLeave, commit, normalize]);

  const navigate = useCallback(async (route: string) => {
    if (route === readRoute(current.current, base, initial)) return true;
    if (!(await canLeave())) return false;
    const next = new URL(current.current);
    next.pathname = base + route;
    for (const key of selectionKeys) next.searchParams.delete(key);
    commit(next);
    return true;
  }, [base, initial, canLeave, commit]);

  const updateSelection = useCallback((route: string, values: Record<string, string | undefined>, replace = false) => {
    if (route !== readRoute(current.current, base, initial)) return;
    const next = new URL(current.current);
    for (const key of selectionKeys) {
      const value = values[key];
      if (value) next.searchParams.set(key, value);
      else next.searchParams.delete(key);
    }
    if (next.href !== current.current.href) commit(next, replace);
  }, [base, initial, commit]);

  return { route: readRoute(url, base, initial), params: url.searchParams, navigate, normalize, updateSelection };
}
