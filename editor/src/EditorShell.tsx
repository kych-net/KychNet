import { useCallback, useEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { CodeEditor } from "@admin/components/CodeEditor";
import type { PageLink } from "@admin/components/editorCompletions";
import { api, type Content, type ContentFormat } from "@admin/api";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { Button, Checkbox, Field, Input, Select, Textarea } from "@shared/ui/controls";
import { Badge } from "@shared/ui/surfaces";
import { Tabs } from "@shared/ui/Tabs";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { Toolbar } from "./Toolbar";
import { Preview, usePreviewScrollSync } from "./Preview";
import { MAX_DRAFT_BYTES, useAutosave, useMediaQuery, type SaveStatus } from "./hooks";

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
  head: string;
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
    head: page.head ?? "",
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
      head: typeof value.head === "string" ? value.head : "",
      body: value.body,
      restored: true,
      error: "",
    };
  } catch {
    return { ...fallback, restored: false, error: "无法读取本机草稿" };
  }
}

/**
 * 页面编辑器工作区。
 *
 * 实例由父组件按「打开动作」保持稳定：自动保存只更新 page 属性，不会重建
 * 本组件，因此光标 / undo / 输入内容在首次保存后仍然保留。
 * 未保存判定的快照覆盖 路径 / 格式 / 发布状态 / head / 正文。
 */
export function EditorShell({
  page,
  pages,
  onBack,
  onSaved,
  userId,
}: {
  page: Content;
  pages: PageLink[];
  onBack: () => void;
  onSaved: (item: Content) => void;
  userId: string;
}) {
  const isDesktop = useMediaQuery("(min-width: 900px)");
  const toast = useToast();
  const ask = useConfirm();
  const { setGuard, setDirty, canLeave } = useNavigationGuard();
  const draftKey = draftKeyFor(page, userId);

  // 首次挂载时读一次本地草稿。已有页兼容旧的纯正文格式；新页保存完整设置。
  const [initial] = useState<NewDraft & { restored: boolean; error: string }>(() => {
    if (!page.id) return readNewDraft(page, draftKey!);
    const fallback: NewDraft = {
      slug: page.slug,
      format: page.format,
      published: page.published,
      head: page.head ?? "",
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
  const [head, setHead] = useState(initial.head);
  const [restored, setRestored] = useState(initial.restored);
  const [initialDraftError, setInitialDraftError] = useState(initial.error);
  const [view, setView] = useState<EditorView | null>(null);
  const [previewOn, setPreviewOn] = useState(isDesktop);
  const [narrowTab, setNarrowTab] = useState<"edit" | "preview">("edit");
  const [fontSize, setFontSize] = useState(isDesktop ? 14 : 16);
  // 上次保存成功的快照：路径 / 格式 / 发布状态 / head / 正文任一变化都算「待保存」。
  const [savedSignature, setSavedSignature] = useState(() =>
    JSON.stringify({
      slug: page.slug,
      format: page.format,
      published: page.published,
      head: page.head ?? "",
      body: page.body,
    }),
  );

  const signature = JSON.stringify({ slug, format, published, head, body });
  const dirty = signature !== savedSignature;

  const save = useCallback(async () => {
    const sent = signature;
    const res = await api.saveContent({
      id: page.id || undefined,
      slug,
      format,
      body,
      // 必须显式传回：后端把「缺省」解释为置空，漏传会清掉已有的自定义 head。
      head,
      published,
      message: "",
    });
    setSavedSignature(sent);
    setRestored(false);
    onSaved(res.item);
    return sent;
  }, [page.id, slug, format, body, head, published, signature, onSaved]);

  const newDraftData = page.id
    ? undefined
    : JSON.stringify({ slug, format, published, head, body } satisfies NewDraft);
  const { status, error, draftError, flush, persistDraft, clearDraftError } = useAutosave(
    save,
    draftKey,
    body,
    dirty,
    newDraftData,
    signature,
  );
  const storageError = initialDraftError || draftError;

  // 失败反馈走 toast：保存失败 / 草稿落盘失败各提示一次，重试入口在保存条。
  const storageErrorRef = useRef(storageError);
  storageErrorRef.current = storageError;
  useEffect(() => {
    if (error) {
      toast(
        `保存失败：${error}。${storageErrorRef.current ? "本机草稿也未保存，请立即重试。" : "改动仍在本机草稿里，可重试。"}`,
        "danger",
      );
    }
  }, [error, toast]);
  useEffect(() => {
    if (draftError) toast(`${draftError}。请及时保存到服务器。`, "danger");
  }, [draftError, toast]);
  useEffect(() => {
    if (initial.error) toast(initial.error, "danger");
    // 只在首次挂载时提示恢复失败。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clearDraft = useCallback(async () => {
    if (status === "saving") return;
    const ok = await ask("将放弃本机保存的改动并恢复为服务端内容，此操作不可撤销。", {
      title: "清除本地草稿？",
      confirmLabel: "清除草稿",
      danger: true,
    });
    if (!ok) return;
    try {
      if (draftKey) localStorage.removeItem(draftKey);
      setBody(page.body);
      setSlug(page.slug);
      setFormat(page.format);
      setPublished(page.published);
      setHead(page.head ?? "");
      setSavedSignature(JSON.stringify({
        slug: page.slug,
        format: page.format,
        published: page.published,
        head: page.head ?? "",
        body: page.body,
      }));
      setRestored(false);
      setInitialDraftError("");
      clearDraftError();
    } catch {
      setInitialDraftError("无法清除本机草稿，请检查浏览器存储设置");
    }
  }, [status, ask, draftKey, page, clearDraftError]);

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

  // 导航守卫：模式切换 / 打开别的页面前由壳询问；未保存时弹确认。
  const unsavedRef = useRef(unsaved);
  unsavedRef.current = unsaved;
  useEffect(() => {
    setDirty(unsaved);
  }, [unsaved, setDirty]);
  useEffect(() => {
    setGuard(() => {
      if (!unsavedRef.current) return true;
      return ask(
        storageErrorRef.current
          ? "还有未保存的改动，且本机草稿保存失败。离开可能丢失改动，请先重试保存。"
          : "还有未保存的改动。本地草稿会保留在本机，下次打开这一页可以恢复。",
        { title: "离开编辑器？", confirmLabel: "离开", danger: true },
      );
    });
    return () => setGuard(null);
  }, [setGuard, ask]);

  const requestBack = useCallback(async () => {
    if (await canLeave()) onBack();
  }, [canLeave, onBack]);

  const split = previewOn && isDesktop;
  const previewFrameRef = useRef<HTMLIFrameElement | null>(null);
  usePreviewScrollSync(view, previewFrameRef, split);
  const showPreviewPane = previewOn && (isDesktop || narrowTab === "preview");

  const togglePreview = () => {
    const next = !previewOn;
    setPreviewOn(next);
    if (next && !isDesktop) setNarrowTab("preview");
  };

  return (
    <div className="ed-shell">
      <div className="k-row ed-shell-head">
        <Button size="sm" variant="ghost" onClick={() => void requestBack()}>‹ 返回</Button>
        <strong className="k-mono k-truncate ed-shell-title">{slug || "未命名"}</strong>
        <Badge tone="accent">{format}</Badge>
        {!published && <Badge tone="warn">草稿</Badge>}
        <span className="k-grow" />
        <div className="k-row-tight">
          <Button size="sm" variant="ghost" onClick={() => setFontSize((v) => Math.max(12, v - 1))} aria-label="减小字号">A−</Button>
          <span className="k-small k-muted ed-font-val">{fontSize}px</span>
          <Button size="sm" variant="ghost" onClick={() => setFontSize((v) => Math.min(24, v + 1))} aria-label="增大字号">A＋</Button>
          <Button size="sm" variant={previewOn ? "primary" : "outline"} onClick={togglePreview} aria-pressed={previewOn}>
            预览
          </Button>
        </div>
      </div>

      <div className="ed-meta">
        <Field label="路径">
          <Input
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder="如 xef/index.md"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </Field>
        <Field label="格式">
          <Select value={format} onChange={(e) => setFormat(e.target.value as ContentFormat)}>
            {FORMATS.map((f) => (
              <option key={f} value={f}>{f}</option>
            ))}
          </Select>
        </Field>
      </div>

      <details className="ed-head">
        <summary className="k-small k-muted">
          自定义 head{head.trim() ? "（已设置）" : ""}
        </summary>
        <Textarea
          value={head}
          onChange={(e) => setHead(e.target.value)}
          rows={3}
          placeholder="页面自定义 <head>：仅管理员可写，只对会产出 HTML 的格式生效。"
          aria-label="自定义 head"
          spellCheck={false}
        />
      </details>

      {restored && (
        <div className="k-row-tight ed-restore">
          <Badge tone="accent">已恢复本地草稿</Badge>
          <span className="k-small k-muted">保存后清除</span>
          <Button size="sm" disabled={status === "saving"} onClick={() => void clearDraft()}>清除草稿</Button>
        </div>
      )}

      {previewOn && !isDesktop && (
        <Tabs
          items={[
            { key: "edit", label: "编辑" },
            { key: "preview", label: "预览" },
          ]}
          value={narrowTab}
          onChange={setNarrowTab}
          label="编辑与预览"
        />
      )}

      <div className={`ed-work${split ? " ed-work-split" : ""}${showPreviewPane && !isDesktop ? " ed-show-preview" : ""}`}>
        <div className="ed-editor-col">
          <div className="ed-code">
            <CodeEditor
              value={body}
              format={format}
              onChange={setBody}
              onViewReady={setView}
              fontSize={fontSize}
              pages={pages}
            />
          </div>
          <Toolbar format={format} view={view} />
        </div>
        {previewOn && (
          <div className="ed-preview-col">
            <Preview ref={previewFrameRef} format={format} body={body} active={showPreviewPane} />
          </div>
        )}
      </div>

      {/* 常驻保存条：任何宽度下都可见，不藏进设置弹窗或顶栏。 */}
      <div className="ed-savebar k-row" role="group" aria-label="保存">
        {dirty && <Badge tone="warn">未保存</Badge>}
        <span className="k-small k-muted" role="status" aria-live="polite">{STATUS_TEXT[status]}</span>
        {status === "error" && (
          <Button size="sm" onClick={() => void flush()}>重试保存</Button>
        )}
        <span className="k-grow" />
        <Checkbox label="发布" checked={published} onChange={(e) => setPublished(e.target.checked)} />
        <Button variant="primary" onClick={() => void flush()} disabled={status === "saving"}>保存</Button>
      </div>
    </div>
  );
}