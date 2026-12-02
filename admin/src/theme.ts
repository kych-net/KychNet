export type Theme = "light" | "dark";

// 与内容站、短链页共用同一个主题键：在一处切换，全站观感一致。
const STORAGE_KEY = "kych-net-theme";

export function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "light" || saved === "dark") {
      return saved;
    }
  } catch {}
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {}
}

const SKIN_KEY = "kych-net-skin";

/** 内容端额外主题（雾雨/彩虹）；null 表示晨昏。 */
export function readSkin(): string | null {
  try {
    const saved = localStorage.getItem(SKIN_KEY);
    if (saved === "wuyu" || saved === "caihong") return saved;
  } catch {}
  return null;
}

export function applySkin(skin: string | null) {
  if (skin) {
    document.documentElement.dataset.skin = skin;
    document.documentElement.dataset.theme = skin === "caihong" ? "light" : "dark";
  } else {
    delete document.documentElement.dataset.skin;
    document.documentElement.dataset.theme = readTheme();
  }
}

/** 跨标签同步：内容端切主题/皮肤后，管理端即时跟随。 */
export function syncThemeFromStorage() {
  applySkin(readSkin());
  if (!readSkin()) applyTheme(readTheme());
}
