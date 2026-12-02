import { useCallback, useEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { CodeEditor } from "@admin/components/CodeEditor";
import type { PageLink } from "@admin/components/editorCompletions";
import { api, type Content, type ContentFormat } from "@admin/api";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { Toolbar } from "./Toolbar";
import { Preview } from "./Preview";
import { Modal } from "./Modal";
import { useConfirm } from "./confirm";
import { MAX_DRAFT_BYTES, useAutosave, type SaveStatus } from "./hooks";

const FORMATS: ContentFormat[] = ["markdown", "html", "typst", "wikidot", "css", "svg"];
const STATUS_TEXT: Record<SaveStatus, string> = {
  idle: "就绪",
  dirty: "待保存",
  saving: "保存中…",
  saved: "已保存",
  error: "保存失败",
};

type NewDraft = {
  slug: string;
  format: ContentFormat;
  published: boolean;
  body: string;
};

function draftKeyFor(page: Content, userId: string): string | null {
  return `kychnet-editor-draft:${userId}:${page.id || "new"}`;
}

function readNewDraft(page: Content, key: string): NewDraft & { restored: boolean; error: string } {
  const fallback: NewDraft = {
    slug: page.slug,
    format: page.format,
    published: page.published,
    body: page.body,
  };
  if (page.id) return { ...fallback, restored: false, error: "" };
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return { ...fallback, restored: false, error: "" };
    if (new TextEncoder().encode(raw).byteLength > MAX_DRAFT_BYTES) {
      return { ...fallback, restored: false, error: "本机草稿超过大小限制，未恢复" };
    }
    const value = JSON.parse(raw) as Partial<NewDraft>;
    if (
      typeof value.slug !== "string" ||
      typeof value.body !== "string" ||
      typeof value.published !== "boolean" ||
      !FORMATS.includes(value.format as ContentFormat)
    ) {
      localStorage.removeItem(key);
      return { ...fallback, restored: false, error: "本机草稿格式无效，已清除" };
    }
    return {
      slug: value.slug,
      format: value.format as ContentFormat,
      published: value.published,
      body: value.body,
      restored: true,
      error: "",
    };
  } catch {
    return { ...fallback, restored: false, error: "无法读取本机草稿" };
  }
}

/**
 * 页面编辑器外壳。
 *
 * 实例由父组件按「打开动作」保持稳定：自动保存只更新 page 属性，不会重建
 * 本组件，因此光标 / undo / 输入内容在首次保存后仍然保留。
 * 未保存判定的快照覆盖 路径 / 格式 / 发布状态 / 正文，任一变化都会触发保存。
 */
export function EditorShell({
  page,
  pages,
  onBack,
  onSaved,
  userId,
  theme,
  onToggleTheme,
}: {
  page: Content;
  pages: PageLink[];
  onBack: () => void;
  onSaved: (item: Content) => void;
  userId: string;
  theme: "light" | "dark";
  onToggleTheme: () => void;
}) {
  const isDesktop = useMediaQuery("(min-width: 900px)");
  const draftKey = draftKeyFor(page, userId);

  // 首次挂载时读一次本地草稿。已有页兼容旧的纯正文格式；新页保存完整设置。
  const [initial] = useState<NewDraft & { restored: boolean; error: string }>(() => {
    if (!page.id) return readNewDraft(page, draftKey!);
    const fallback: NewDraft = {
      slug: page.slug,
      format: page.format,
      published: page.published,
      body: page.body,
    };
    try {
      const raw = localStorage.getItem(draftKey!);
      if (raw === null) return { ...fallback, restored: false, error: "" };
      if (new TextEncoder().encode(raw).byteLength > MAX_DRAFT_BYTES) {
        return { ...fallback, restored: false, error: "本机草稿超过大小限制，未恢复" };
      }
      if (raw === page.body) {
        localStorage.removeItem(draftKey!);
        return { ...fallback, restored: false, error: "" };
      }
      return { ...fallback, body: raw, restored: true, error: "" };
    } catch {
      return { ...fallback, restored: false, error: "无法读取本机草稿" };
    }
  });

  const [body, setBody] = useState(initial.body);
  const [format, setFormat] = useState<ContentFormat>(initial.format ?? page.format);
  const [slug, setSlug] = useState(initial.slug ?? page.slug);
  const [published, setPublished] = useState(initial.published ?? page.published);
  const [restored, setRestored] = useState(initial.restored);
  const [initialDraftError, setInitialDraftError] = useState(initial.error);
  const [view, setView] = useState<EditorView | null>(null);
  const [previewOn, setPreviewOn] = useState(isDesktop);
  const [focus, setFocus] = useState(false);
  const [fontSize, setFontSize] = useState(isDesktop ? 14 : 16);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [errorHidden, setErrorHidden] = useState(false);
  // 上次保存成功的快照：路径 / 格式 / 发布状态 / 正文任一变化都算「待保存」。
  const [savedSignature, setSavedSignature] = useState(() =>
    JSON.stringify({
      slug: page.slug,
      format: page.format,
      published: page.published,
      body: page.body,
    }),
  );
  const { confirm, confirmNode } = useConfirm();

  const signature = JSON.stringify({ slug, format, published, body });
  const dirty = signature !== savedSignature;

  const save = useCallback(async () => {
    const sent = signature;
    const res = await api.saveContent({
      id: page.id || undefined,
      slug,
      format,
      body,
      // 必须原样传回：后端把「缺省」解释为置空，漏传会清掉已有的自定义 head。
      head: page.head ?? "",
      published,
      message: "",
    });
    setSavedSignature(sent);
    setRestored(false);
    onSaved(res.item);
    return sent;
  }, [page.id, page.head, slug, format, body, published, signature, onSaved]);

  const newDraftData = page.id
    ? undefined
    : JSON.stringify({ slug, format, published, body } satisfies NewDraft);
  const { status, error, draftError, flush, persistDraft, clearDraftError } = useAutosave(
    save,
    draftKey,
    body,
    dirty,
    newDraftData,
    signature,
  );
  const storageError = initialDraftError || draftError;

  const clearDraft = useCallback(async () => {
    if (status === "saving") return;
    const ok = await confirm({
      title: "清除本地草稿？",
      body: "将放弃本机保存的改动并恢复为服务端内容，此操作不可撤销。",
      confirmText: "清除草稿",
      danger: true,
    });
    if (!ok) return;
    try {
      if (draftKey) localStorage.removeItem(draftKey);
      setBody(page.body);
      setSlug(page.slug);
      setFormat(page.format);
      setPublished(page.published);
      setSavedSignature(JSON.stringify({
        slug: page.slug,
        format: page.format,
        published: page.published,
        body: page.body,
      }));
      setRestored(false);
      setInitialDraftError("");
      clearDraftError();
    } catch {
      setInitialDraftError("无法清除本机草稿，请检查浏览器存储设置");
    }
  }, [status, confirm, draftKey, page, clearDraftError]);

  // 新的保存失败重新弹出横幅（用户手动关掉过也要再提示）。
  useEffect(() => {
    if (error) setErrorHidden(false);
  }, [error]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void flush();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flush]);

  // 未保存就关闭 / 刷新标签页时让浏览器确认。
  const unsaved = dirty || status === "saving" || status === "error";
  useEffect(() => {
    if (!unsaved) return;
    const handler = (event: BeforeUnloadEvent) => {
      persistDraft();
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [unsaved, persistDraft]);

  const requestBack = useCallback(async () => {
    if (dirty || status === "saving") {
      const ok = await confirm({
        title: "离开编辑器？",
        body: storageError
          ? "还有未保存的改动，且本机草稿保存失败。离开可能丢失改动，请先重试保存。"
          : "还有未保存的改动。本地草稿会保留在本机，下次打开这一页可以恢复。",
        confirmText: "离开",
        danger: true,
      });
      if (!ok) return;
    }
    onBack();
  }, [dirty, status, storageError, confirm, onBack]);

  const split = previewOn && isDesktop;
  const previewFrameRef = useRef<HTMLIFrameElement | null>(null);

  // 编辑器 → 预览的滚动同步：按滚动比例映射。两侧排版高度不同，按比例是
  // 误差最小的做法；预览重绘后（iframe 重新加载）重新对齐一次。
  useEffect(() => {
    if (!split || !view) return;
    const scroller = view.scrollDOM;
    const frame = previewFrameRef.current;
    let raf = 0;

    const normalizeHeading = (text: string) =>
      text.replace(/^#{1,6}\s+/, "").replace(/[`*_~]/g, "").trim();

    // 用全部标题建 行号 → 预览纵坐标 的分段线性映射：比整体比例准，
    // 又不会像「最近两个标题」那样在跨节时跳。
    let lineMap: { lines: number[]; ys: number[] } | null = null;

    const buildLineMap = (doc: Document) => {
      const nodes = Array.from(doc.querySelectorAll("h1,h2,h3,h4,h5,h6"));
      if (!nodes.length) return null;
      const src = view.state.doc;
      const scrollTop = doc.documentElement.scrollTop;
      const lines: number[] = [];
      const ys: number[] = [];
      let cursor = 0;
      for (let n = 1; n <= src.lines; n++) {
        const text = src.line(n).text;
        if (!/^#{1,6}\s+\S/.test(text)) continue;
        const label = normalizeHeading(text);
        for (let i = cursor; i < nodes.length; i++) {
          if (normalizeHeading(nodes[i].textContent ?? "") === label) {
            lines.push(n);
            ys.push(nodes[i].getBoundingClientRect().top + scrollTop);
            cursor = i + 1;
            break;
          }
        }
      }
      return lines.length >= 2 ? { lines, ys } : null;
    };

    const previewYForLine = (doc: Document, map: { lines: number[]; ys: number[] }, line: number): number => {
      const { lines, ys } = map;
      const last = lines.length - 1;
      const root = doc.documentElement;
      const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight);
      if (line <= lines[0]) {
        const t = lines[0] > 1 ? (line - 1) / (lines[0] - 1) : 0;
        return Math.max(0, ys[0]) * Math.min(1, Math.max(0, t));
      }
      if (line >= lines[last]) {
        const total = Math.max(1, view.state.doc.lines - lines[last]);
        const t = Math.min(1, Math.max(0, (line - lines[last]) / total));
        const endY = Math.max(maxScroll, ys[last]);
        return ys[last] + (endY - ys[last]) * t;
      }
      for (let i = 0; i < last; i++) {
        if (line >= lines[i] && line <= lines[i + 1]) {
          const t = (line - lines[i]) / (lines[i + 1] - lines[i]);
          return ys[i] + (ys[i + 1] - ys[i]) * t;
        }
      }
      return ys[0];
    };

    const applyPreviewScroll = () => {
      const doc = frame?.contentDocument;
      if (!doc) return;
      const editorMax = scroller.scrollHeight - scroller.clientHeight;
      if (editorMax <= 0) return;

      const topLine = view.state.doc.lineAt(view.viewport.from).number;
      const map = lineMap ?? buildLineMap(doc);
      if (map) {
        lineMap = map;
        frame?.contentWindow?.scrollTo(0, Math.round(previewYForLine(doc, map, topLine)));
        return;
      }

      const ratio = Math.min(1, Math.max(0, scroller.scrollTop / editorMax));
      const root = doc.documentElement;
      const previewMax = root.scrollHeight - root.clientHeight;
      if (previewMax <= 0) return;
      frame?.contentWindow?.scrollTo(0, Math.round(ratio * previewMax));
    };

    const onScroll = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        applyPreviewScroll();
      });
    };

    scroller.addEventListener("scroll", onScroll, { passive: true });
    const onLoad = () => {
      lineMap = null;
      applyPreviewScroll();
    };
    frame?.addEventListener("load", onLoad);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      frame?.removeEventListener("load", onLoad);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [split, view]);

  return (
    <div className={`shell${focus ? " is-focus" : ""}${split ? " is-split" : ""}`}>
      {!focus && (
        <header className="topbar">
          <button type="button" className="icon-btn back-btn" onClick={() => void requestBack()} aria-label="返回列表">‹</button>
          <button type="button" className="title-btn" onClick={() => setSettingsOpen(true)} title="页面设置">
            <span className="title-path">{slug || "未命名"}</span>
            <span className={`fmt-badge fmt-${format}`}>{format}</span>
            {!published && <span className="draft-tag">草稿</span>}
          </button>
          <div className="topbar-actions">
            <button type="button" className="icon-btn" onClick={() => setPreviewOn((v) => !v)} aria-pressed={previewOn} title="预览" aria-label="预览">👁</button>
            <button type="button" className="icon-btn" onClick={() => setFocus(true)} title="专注模式" aria-label="专注模式">⛶</button>
            <button type="button" className="icon-btn" onClick={onToggleTheme} title={theme === "dark" ? "切换为浅色主题" : "切换为深色主题"} aria-label={theme === "dark" ? "切换为浅色主题" : "切换为深色主题"}>◐</button>
          </div>
        </header>
      )}

      {/* 失败横幅跟随最近一次错误：即使随后继续输入（状态回到「待保存」）也仍可见，直到保存成功。 */}
      {(error || status === "error") && !errorHidden && (
        <div className="save-error" role="alert">
          <span className="save-error-text">
            保存失败{error ? `：${error}` : ""}。{storageError ? "本机草稿也未保存，请立即重试。" : "改动仍在本机草稿里，可重试。"}
          </span>
          <button type="button" className="btn btn-accent save-error-retry" onClick={() => void flush()}>
            重试保存
          </button>
          <button
            type="button"
            className="icon-btn save-error-close"
            aria-label="关闭保存失败提示"
            onClick={() => setErrorHidden(true)}
          >
            ✕
          </button>
        </div>
      )}

      {storageError && (
        <div className="save-error" role="alert">
          <span className="save-error-text">{storageError}。请及时保存到服务器。</span>
        </div>
      )}

      {focus && (
        <button type="button" className="focus-exit" onClick={() => setFocus(false)}>退出专注 ✕</button>
      )}

      <div className="workarea">
        <div className="editor-col">
          {restored && (
            <div className="restore-note">
              已恢复本地草稿，保存后清除
              <button type="button" className="btn" disabled={status === "saving"} onClick={() => void clearDraft()}>清除草稿</button>
            </div>
          )}
          <CodeEditor
            value={body}
            format={format}
            onChange={setBody}
            onViewReady={setView}
            fontSize={fontSize}
            pages={pages}
          />
        </div>
        {split && <Preview ref={previewFrameRef} format={format} body={body} active={previewOn} />}
      </div>

      {/* 常驻保存条：任何宽度 / 专注模式下都可见，不藏进设置弹窗或顶栏。 */}
      <div className="save-bar" role="group" aria-label="保存">
        {dirty && <span className="draft-tag save-bar-dirty">未保存</span>}
        <span className={`status-pill st-${status}`} role="status" aria-live="polite">
          <span className="dot" aria-hidden="true" />
          {STATUS_TEXT[status]}
        </span>
        <label className="save-bar-publish">
          <input type="checkbox" checked={published} onChange={(e) => setPublished(e.target.checked)} />
          发布
        </label>
        <button type="button" className="btn btn-accent save-btn" onClick={() => void flush()} disabled={status === "saving"}>保存</button>
      </div>

      <Toolbar format={format} view={view} />

      {previewOn && !isDesktop && (
        <Modal
          title="实时预览"
          onClose={() => setPreviewOn(false)}
          className="modal-preview"
        >
          <Preview format={format} body={body} active={previewOn} />
        </Modal>
      )}

      {settingsOpen && (
        <SettingsModal
          slug={slug}
          format={format}
          published={published}
          fontSize={fontSize}
          onSlug={setSlug}
          onFormat={setFormat}
          onPublished={setPublished}
          onFontSize={setFontSize}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {confirmNode}
    </div>
  );
}

function SettingsModal({
  slug,
  format,
  published,
  fontSize,
  onSlug,
  onFormat,
  onPublished,
  onFontSize,
  onClose,
}: {
  slug: string;
  format: ContentFormat;
  published: boolean;
  fontSize: number;
  onSlug: (v: string) => void;
  onFormat: (v: ContentFormat) => void;
  onPublished: (v: boolean) => void;
  onFontSize: (v: number) => void;
  onClose: () => void;
}) {
  return (
    <Modal title="页面设置" onClose={onClose}>
      <label className="field">
        <span>路径</span>
        <input value={slug} onChange={(e) => onSlug(e.target.value)} placeholder="如 xef/index.md" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
      </label>
      <label className="field">
        <span>格式</span>
        <select value={format} onChange={(e) => onFormat(e.target.value as ContentFormat)}>
          {FORMATS.map((f) => (
            <option key={f} value={f}>{f}</option>
          ))}
        </select>
      </label>
      <label className="field field-row">
        <span>发布</span>
        <input type="checkbox" checked={published} onChange={(e) => onPublished(e.target.checked)} />
      </label>
      <div className="field">
        <span>字号</span>
        <div className="font-ctrl">
          <button type="button" className="icon-btn" onClick={() => onFontSize(Math.max(12, fontSize - 1))} aria-label="减小字号">A−</button>
          <span className="font-val">{fontSize}px</span>
          <button type="button" className="icon-btn" onClick={() => onFontSize(Math.min(24, fontSize + 1))} aria-label="增大字号">A＋</button>
        </div>
      </div>
      <button type="button" className="btn btn-accent modal-done" onClick={onClose}>完成</button>
    </Modal>
  );
}
