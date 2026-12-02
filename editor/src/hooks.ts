import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type User } from "@admin/api";
import { useBusy } from "@shared/hooks/useBusy";
import { useToast } from "@shared/ui/Toast";
import { errText } from "./project/types";

// 媒体查询统一走共享原语层；这里 re-export 保持既有 import 路径可用。
export { useMediaQuery, usePolling } from "@shared/hooks/useMediaQuery";

function initialTheme(): "light" | "dark" {
  try {
    // 与管理端 / 内容站共用同一个主题键；旧编辑器键只作一次性迁移来源。
    const saved = localStorage.getItem("kych-net-theme") ?? localStorage.getItem("kychnet-editor-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // 存储被禁用时仍可使用默认主题。
  }
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** 主题：kych-net-theme 持久化 + 旧键一次性迁移 + data-theme 落地。 */
export function useTheme() {
  const [theme, setTheme] = useState<"light" | "dark">(initialTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("kych-net-theme", theme);
      localStorage.removeItem("kychnet-editor-theme");
    } catch {
      // 主题偏好写入失败不影响编辑器使用。
    }
  }, [theme]);
  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === "dark" ? "light" : "dark"));
  }, []);
  return { theme, toggleTheme };
}

/**
 * 会话门状态：undefined=验证中，null=未登录，User=已登录。
 * 网络/服务器错误与 401 区分开，前者给重试入口。
 */
export function useSession() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [authError, setAuthError] = useState("");
  const [authAttempt, setAuthAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setAuthError("");
    api
      .me(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setUser(value);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) setUser(null);
        else {
          setUser(undefined);
          setAuthError(error instanceof Error ? error.message : "无法连接服务器");
        }
      });
    return () => controller.abort();
  }, [authAttempt]);

  const retry = useCallback(() => setAuthAttempt((value) => value + 1), []);
  return { user, setUser, authError, retry };
}

// 可视视口：移动端软键盘弹出时 visualViewport 收缩，据此把编辑区与工具栏
// 顶到键盘上方，避免遮挡。不支持 visualViewport 的环境退化为 innerHeight。
export function useVisualViewport() {
  const [vp, setVp] = useState(() => ({
    height: typeof window !== "undefined" ? window.innerHeight : 0,
    offsetTop: 0,
  }));
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) {
      const onResize = () => setVp({ height: window.innerHeight, offsetTop: 0 });
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }
    const update = () => setVp({ height: vv.height, offsetTop: vv.offsetTop });
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  return vp;
}

/**
 * 异步动作统一入口：共享 useBusy 防重复提交，结果经 useToast 反馈。
 * 失败弹 danger toast（不依赖动作自身 try/catch），成功可选弹 ok toast。
 * 返回是否真正执行且成功；被 busy 挡下时返回 false。
 */
export function useAction() {
  const { busy, run } = useBusy();
  const toast = useToast();

  const act = useCallback(
    async (task: () => Promise<void>, success?: string): Promise<boolean> => {
      let started = false;
      let ok = false;
      await run(async () => {
        started = true;
        try {
          await task();
          ok = true;
        } catch (e) {
          toast(errText(e), "danger");
        }
      });
      if (started && ok && success) toast(success, "ok");
      return started && ok;
    },
    [run, toast],
  );

  return { busy, act };
}

export type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "error";

const AUTOSAVE_DELAY = 1600;
/** 单份草稿最多 512 KiB，避免一次写入挤占整个 localStorage 配额。 */
export const MAX_DRAFT_BYTES = 512 * 1024;

/**
 * 防抖自动保存 + localStorage 草稿兜底。
 *
 * `dirty` 由调用方按「路径 / 格式 / 发布状态 / 正文」整体快照与上次保存结果
 * 比较得出，所以这些字段任一变化都会触发保存，状态点也会显示「待保存」。
 * 返回状态、最近一次失败信息与手动保存函数。
 */
export function useAutosave(
  save: () => Promise<string>,
  draftKey: string | null,
  body: string,
  dirty: boolean,
  draftData: string | undefined,
  snapshot: string,
) {
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState("");
  const [draftError, setDraftError] = useState("");
  const timer = useRef<number | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  // 串行保存：同一时刻只允许一个请求在飞。保存期间又有新编辑时只记一个
  // 「待保存」标记，当前请求完成后再存最新一次——并发保存会让慢请求把
  // 较新的内容覆盖回旧版本。
  const inFlight = useRef(false);
  const pending = useRef(false);
  const latestSnapshot = useRef(snapshot);
  latestSnapshot.current = snapshot;

  const clearTimer = useCallback(() => {
    if (timer.current) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const flush = useCallback(async () => {
    clearTimer();
    if (inFlight.current) {
      pending.current = true;
      return;
    }
    inFlight.current = true;
    setStatus("saving");
    try {
      do {
        pending.current = false;
        const saved = await saveRef.current();
        pending.current = latestSnapshot.current !== saved;
      } while (pending.current);
      setStatus("saved");
      setError("");
      setDraftError("");
      if (draftKey) {
        try {
          localStorage.removeItem(draftKey);
        } catch {
          // 保存已成功；存储不可用时不能让清理失败伪装成保存失败。
        }
      }
    } catch (e) {
      setStatus("error");
      setError(errText(e));
    } finally {
      inFlight.current = false;
    }
  }, [clearTimer, draftKey]);

  // 草稿兜底：只在有未保存改动时写本地，刷新/崩溃后还能恢复。
  // 超限或配额不足时明确提示，不再声称「改动已留在本机」。
  const persistDraft = useCallback(() => {
    if (!draftKey || !dirty) return;
    const value = draftData ?? body;
    try {
      if (new TextEncoder().encode(value).byteLength > MAX_DRAFT_BYTES) {
        setDraftError(`草稿超过 ${Math.round(MAX_DRAFT_BYTES / 1024)} KiB，未写入本机`);
        return;
      }
      localStorage.setItem(draftKey, value);
      setDraftError("");
    } catch {
      setDraftError("本机存储空间不足或不可用，草稿未保存");
    }
  }, [body, dirty, draftData, draftKey]);

  useEffect(() => {
    persistDraft();
  }, [persistDraft]);

  // 有待保存内容时排程自动保存；dirty 归零（刚保存完）则取消计时器。
  useEffect(() => {
    if (!dirty) {
      clearTimer();
      return;
    }
    setStatus((current) => (current === "saving" ? current : "dirty"));
    clearTimer();
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void flush();
    }, AUTOSAVE_DELAY);
    return clearTimer;
  }, [body, dirty, flush, snapshot, clearTimer]);

  return {
    status,
    error,
    draftError,
    flush,
    persistDraft,
    clearError: useCallback(() => setError(""), []),
    clearDraftError: useCallback(() => setDraftError(""), []),
  };
}