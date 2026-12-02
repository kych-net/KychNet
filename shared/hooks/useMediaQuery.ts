import { useEffect, useRef, useState } from "react";

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** 轮询：间隔毫秒；enabled 为 false 时停表。回调引用变化不重启计时。 */
export function usePolling(callback: () => void, intervalMs: number, enabled = true) {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => ref.current(), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs, enabled]);
}