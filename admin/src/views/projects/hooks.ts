import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 异步动作 busy 锁：run(fn) 期间 busy=true 防连点；结束（成功或失败）后自动
 * 复位。锁集中在主视图，面板随选项卡卸载重挂也不会让在途动作被重复触发。
 */
export function useBusy() {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = useCallback(async (task: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await task();
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, run };
}

/** useBusy 的句柄类型：busy 状态 + run 防连点包装。 */
export type BusyLock = ReturnType<typeof useBusy>;

/** 媒体查询（邮箱式分栏断点：≤860px 左列收成顶部「项目 ▾」菜单）。 */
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

/**
 * Ctrl/Cmd+S 提交快捷键（吸收自独立编辑器）。
 * 始终 preventDefault 拦下浏览器「保存网页」；disabled（busy / 无可提交
 * 内容）时只拦截不触发。回调经 ref 读取最新值，监听器只挂一次。
 */
export function useSaveShortcut(onSave: () => void, disabled = false) {
  const latest = useRef({ onSave, disabled });
  latest.current = { onSave, disabled };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (!latest.current.disabled) latest.current.onSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/** 可选正文字号（px）；默认 14。 */
export const EDITOR_FONT_SIZES: readonly number[] = [12, 13, 14, 16, 18];
const FONT_STORAGE_KEY = "k-editor-font";
const FONT_DEFAULT = 14;

/**
 * 编辑器字号设置（吸收自独立编辑器的 A−/A＋），localStorage 持久。
 * 内容编辑与项目文件编辑共用同一个键；存储不可用时静默降级为会话内设置。
 */
export function useEditorFontSize() {
  const [fontSize, setFontSize] = useState<number>(() => {
    try {
      const value = Number(localStorage.getItem(FONT_STORAGE_KEY));
      return EDITOR_FONT_SIZES.includes(value) ? value : FONT_DEFAULT;
    } catch {
      return FONT_DEFAULT;
    }
  });

  function changeFontSize(value: number) {
    if (!EDITOR_FONT_SIZES.includes(value)) return;
    setFontSize(value);
    try {
      localStorage.setItem(FONT_STORAGE_KEY, String(value));
    } catch {
      // 存储被禁用时不阻塞编辑，字号仅本次会话生效。
    }
  }

  return { fontSize, changeFontSize };
}
