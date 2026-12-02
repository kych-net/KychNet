import { useState } from "react";

/** 可选正文字号（px）；默认 14 与 CodeEditor 缺省一致。 */
export const EDITOR_FONT_SIZES: readonly number[] = [12, 13, 14, 16, 18];
const STORAGE_KEY = "k-editor-font";
const DEFAULT_SIZE = 14;

/**
 * 编辑器字号设置（吸收自独立编辑器的 A−/A＋），localStorage 持久。
 * 内容编辑与项目文件编辑共用同一个键；存储不可用时静默降级为会话内设置。
 */
export function useEditorFontSize() {
  const [fontSize, setFontSize] = useState<number>(() => {
    try {
      const value = Number(localStorage.getItem(STORAGE_KEY));
      return EDITOR_FONT_SIZES.includes(value) ? value : DEFAULT_SIZE;
    } catch {
      return DEFAULT_SIZE;
    }
  });

  function changeFontSize(value: number) {
    if (!EDITOR_FONT_SIZES.includes(value)) return;
    setFontSize(value);
    try {
      localStorage.setItem(STORAGE_KEY, String(value));
    } catch {
      // 存储被禁用时不阻塞编辑，字号仅本次会话生效。
    }
  }

  return { fontSize, changeFontSize };
}