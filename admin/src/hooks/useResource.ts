import { useCallback, useEffect, useRef, useState } from "react";

export type Resource<T> = {
  data: T | null;
  loading: boolean;
  error: string;
  retry: () => void;
  refresh: () => void;
  setData: (updater: T | ((previous: T | null) => T | null)) => void;
};

/**
 * 资源三态 + 重试 + 代际守卫：慢响应回来时代际已变则丢弃，
 * 不再让每个视图手写 generation ref。
 */
export function useResource<T>(fetcher: () => Promise<T>, deps: unknown[] = []): Resource<T> {
  const [data, setDataState] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const load = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true);
    setError("");
    try {
      const result = await fetcherRef.current();
      if (generation.current !== current) return;
      setDataState(result);
      setLoading(false);
    } catch (e) {
      if (generation.current !== current) return;
      setError((e as Error).message);
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      generation.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  const setData = useCallback((updater: T | ((previous: T | null) => T | null)) => {
    setDataState((previous) =>
      typeof updater === "function" ? (updater as (p: T | null) => T | null)(previous) : updater,
    );
  }, []);

  return { data, loading, error, retry: load, refresh: load, setData };
}