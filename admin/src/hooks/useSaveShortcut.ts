import { useEffect, useRef } from "react";

/**
 * Ctrl/Cmd+S 保存快捷键（吸收自独立编辑器 EditorShell）。
 * 始终 preventDefault 拦下浏览器「保存网页」；disabled（busy / 加载中 /
 * 无可提交内容）时只拦截不触发。回调经 ref 读取最新值，监听器只挂一次。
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