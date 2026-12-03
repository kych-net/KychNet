import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, editorPath, type Content, type ContentFormat } from "../lib/api";
import { useConfirm, usePrompt, useToast } from "../ui/primitives";
import { useGuardCtx } from "../hooks/useGuard";

/* ============ 本机草稿 ============ */
const DRAFT_LIMIT = 512 * 1024;
const DRAFT_PREFIX = "kychnet-editor-draft:";
const FORMATS: readonly string[] = ["markdown", "html", "typst", "wikidot", "css", "svg"];
const encoder = new TextEncoder();

/** 桶 key：kychnet-editor-draft:<用户>:<内容 id | new>。 */
function draftKey(userId: string | null, contentId: string | null): string | null {
  return userId ? `${DRAFT_PREFIX}${userId}:${contentId ?? "new"}` : null;
}

function versionedDraftKey(key: string): string {
  return `kychnet-editor-draft-v1:${key.slice(DRAFT_PREFIX.length)}`;
}

function removeDraft(key: string | null): void {
  if (!key) return;
  try {
    localStorage.removeItem(key);
    localStorage.removeItem(versionedDraftKey(key));
  } catch {
    // 忽略：草稿清理失败不影响主流程。
  }
}

type Draft = { slug: string; format: ContentFormat; published: boolean; head: string; body: string };
const EMPTY: Draft = { slug: "", format: "markdown", published: false, head: "", body: "" };

function sameDraft(a: Draft, b: Draft) {
  return a.slug === b.slug && a.format === b.format && a.published === b.published
    && a.head === b.head && a.body === b.body;
}

function serialize(draft: Draft) {
  const { slug, format, published, head, body } = draft;
  return JSON.stringify({ version: 1, slug, format, published, head, body });
}

function readDraft(key: string | null, base: Draft, existing: boolean): Draft {
  if (!key) return base;
  let raw: string | null;
  let versioned: boolean;
  try {
    const current = localStorage.getItem(versionedDraftKey(key));
    versioned = current !== null;
    raw = current ?? localStorage.getItem(key);
  } catch {
    throw new Error("本机存储不可用，无法读取草稿");
  }
  if (raw === null) return base;
  if (encoder.encode(raw).byteLength > DRAFT_LIMIT) throw new Error("本机草稿超过大小限制，未恢复");

  if (existing && !versioned) return { ...base, body: raw };
  try {
    const item = JSON.parse(raw);
    if (
      (versioned && item.version !== 1) ||
      typeof item.slug !== "string" ||
      typeof item.body !== "string" ||
      typeof item.published !== "boolean" ||
      (versioned && typeof item.head !== "string") ||
      !FORMATS.includes(item.format)
    ) throw new Error();
    return { slug: item.slug, format: item.format, published: item.published, head: typeof item.head === "string" ? item.head : "", body: item.body };
  } catch {
    throw new Error("无法读取本机草稿，已保留存储中的原稿");
  }
}

function writeDraft(key: string | null, draft: Draft): string {
  const value = serialize(draft);
  if (encoder.encode(value).byteLength > DRAFT_LIMIT) return "本机草稿超过 512 KiB，未写入";
  try {
    if (!key) throw new Error();
    localStorage.setItem(versionedDraftKey(key), value);
    return "";
  } catch {
    return "本机存储空间不足或不可用，草稿未保存";
  }
}

function contentDraft(item: Content): Draft {
  return { slug: editorPath(item), format: item.format, published: item.published, head: item.head ?? "", body: item.body };
}

export function useContentSession(
  userId: string,
  pageId: string | undefined,
  onPageChange: (id?: string, replace?: boolean) => void,
  refreshList: () => void | Promise<void>,
) {
  const toast = useToast();
  const confirm = useConfirm();
  const promptText = usePrompt();
  const { setGuard, setDirty } = useGuardCtx();

  const [contentId, setContentId] = useState<string | null>(null);
  const [draft, setDraft] = useState(EMPTY);
  const [message, setMessage] = useState("");
  const [contentLoading, setContentLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [draftError, setDraftError] = useState("");
  const [historyKey, setHistoryKey] = useState(0);
  const [busy, setBusy] = useState(false);

  const saved = useRef(EMPTY);
  const generation = useRef(0);
  const mounted = useRef(false);
  const busyRef = useRef(false);
  const latest = useRef(draft);
  const messageRef = useRef(message);
  const idRef = useRef(contentId);
  const destination = useRef(pageId);
  destination.current = pageId;
  latest.current = draft;
  messageRef.current = message;
  idRef.current = contentId;

  const dirty = !contentLoading && !loadError && !sameDraft(draft, saved.current);
  const key = draftKey(userId, contentId);
  const written = useRef<string | null>(null);
  useEffect(() => {
    if (dirty) {
      const error = writeDraft(key, draft);
      if (!error) written.current = key;
      setDraftError(error);
    } else if (!contentLoading && !loadError && written.current === key && key) {
      removeDraft(key);
      written.current = null;
      setDraftError("");
    }
  }, [contentLoading, dirty, draft, key, loadError]);

  const discardOk = useCallback(async () => {
    if (sameDraft(latest.current, saved.current)) return true;
    const key = draftKey(userId, idRef.current);
    const error = writeDraft(key, latest.current);
    setDraftError(error);
    if (!error) written.current = key;
    return confirm(
      error
        ? `${error}。离开后可能丢失最新改动。确定继续吗？`
        : "当前内容有未保存的改动。继续后可以从本机草稿恢复这些改动。确定继续吗？",
      { title: "未保存的改动", okLabel: error ? "仍然离开" : "保留草稿并继续", cancelLabel: "继续编辑" },
    );
  }, [confirm, userId]);

  useEffect(() => setDirty(dirty), [dirty, setDirty]);
  useEffect(() => {
    setGuard(discardOk);
    return () => setGuard(null);
  }, [discardOk, setGuard]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      writeDraft(key, latest.current);
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty, key]);

  const retry = useCallback(async (id = destination.current) => {
    const request = ++generation.current;
    setContentLoading(true);
    setLoadError("");
    setSaveError("");
    setDraftError("");
    written.current = null;
    try {
      const base = id ? contentDraft((await api.content(id)).item) : EMPTY;
      if (generation.current !== request) return;
      const storedKey = draftKey(userId, id ?? null);
      let restored = base;
      try {
        restored = readDraft(storedKey, base, !!id);
        if (restored !== base) {
          if (sameDraft(restored, base)) removeDraft(storedKey);
          else toast("已恢复上次未保存的本机草稿", "info");
        }
      } catch (error) {
        setDraftError((error as Error).message);
      }
      saved.current = base;
      setContentId(id ?? null);
      setDraft(restored);
      setMessage("");
    } catch (error) {
      if (generation.current !== request) return;
      saved.current = EMPTY;
      setDraft(EMPTY);
      setContentId(null);
      setMessage("");
      const status = error instanceof ApiError ? error.status : 0;
      setLoadError(status === 404 ? "页面不存在或已被删除"
        : status === 401 || status === 403 ? "没有权限打开此页面，请检查登录状态"
        : status === 400 ? "内容链接中的 ID 无效"
        : `加载内容失败：${(error as Error).message}`);
    } finally {
      if (generation.current === request) setContentLoading(false);
    }
  }, [toast, userId]);

  const loadedBySave = useRef<string>();
  useEffect(() => {
    if (pageId && loadedBySave.current === pageId) {
      loadedBySave.current = undefined;
      return;
    }
    void retry(pageId);
  }, [pageId, retry]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, []);

  async function save() {
    if (busyRef.current || contentLoading || loadError || contentId !== (pageId ?? null)) return;
    if (!draft.slug.trim()) {
      setSaveError("请填写路径");
      return;
    }
    const request = generation.current;
    const submitted = draft;
    const submittedValue = serialize(submitted);
    busyRef.current = true;
    setBusy(true);
    setSaveError("");
    try {
      const { item } = await api.saveContent({ ...submitted, id: contentId ?? undefined, message: message.trim() || undefined });
      if (generation.current === request && destination.current === pageId) {
        const base = contentDraft(item);
        const current = latest.current;
        const next = {
          slug: current.slug === submitted.slug && current.format === submitted.format ? base.slug : current.slug,
          format: current.format === submitted.format ? base.format : current.format,
          body: current.body === submitted.body ? base.body : current.body,
          published: current.published === submitted.published ? base.published : current.published,
          head: current.head === submitted.head ? base.head : current.head,
        };
        saved.current = base;
        const newKey = draftKey(userId, item.id);
        const changed = !sameDraft(next, base);
        const error = changed ? writeDraft(newKey, next) : "";
        if (!changed) removeDraft(newKey);
        if (key !== newKey && !error) removeDraft(key);
        written.current = changed && !error ? newKey : null;
        setDraftError(error);
        setContentId(item.id);
        setDraft(next);
        if (messageRef.current === message) setMessage("");
        if (item.id !== pageId) {
          loadedBySave.current = item.id;
          onPageChange(item.id, true);
        }
      } else {
        // 离开后只清理与本次提交完全相同的草稿。
        try {
          if (key && localStorage.getItem(versionedDraftKey(key)) === submittedValue) removeDraft(key);
        } catch {}
      }
      toast(item.published ? "内容已保存并发布" : "草稿已保存到服务器", "ok");
      setHistoryKey(value => value + 1);
      await refreshList();
    } catch (error) {
      if (generation.current === request) setSaveError((error as Error).message);
      else toast((error as Error).message, "danger");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function remove(id: string, label: string) {
    const typed = await promptText(
      `删除内容「${label}」？该页面将从站点移除，此操作不可撤销。请输入完整路径确认。`,
      {
        title: "删除内容", label: "路径", placeholder: label,
        validate: value => value.trim() === label ? null : "路径不一致，请原样输入完整路径",
      },
    );
    if (typed === null) return;
    try {
      await api.deleteContent(id);
      removeDraft(draftKey(userId, id));
      if (mounted.current && id === destination.current) onPageChange();
      toast(`已删除「${label}」`, "ok");
      await refreshList();
      setHistoryKey(value => value + 1);
    } catch (error) {
      toast((error as Error).message, "danger");
    }
  }

  async function open(id?: string) {
    if (id !== destination.current && !(await discardOk())) return false;
    if (id !== destination.current) onPageChange(id);
    return true;
  }

  async function newContent() {
    if (destination.current) return open();
    if (sameDraft(latest.current, EMPTY)) return true;
    const accepted = await confirm("清空当前新建表单和本机草稿？", {
      title: "新建内容", okLabel: "清空并新建", cancelLabel: "继续编辑", danger: true,
    });
    if (!accepted) return false;
    removeDraft(draftKey(userId, null));
    await retry();
    return true;
  }

  function handleReverted(item: Content) {
    if (item.id === destination.current) {
      removeDraft(draftKey(userId, item.id));
      const base = contentDraft(item);
      saved.current = base;
      setDraft(base);
      setDraftError("");
      toast(`已回滚到版本 ${item.rev_seq}`, "ok");
    }
    setHistoryKey(value => value + 1);
    void refreshList();
  }

  return {
    ...draft,
    contentId,
    message,
    contentLoading: contentLoading || (!loadError && contentId !== (pageId ?? null)),
    loadError,
    draftError,
    saveError,
    busy,
    dirty,
    historyKey,
    setSlug: (slug: string) => setDraft(current => ({ ...current, slug })),
    changeFormat: (format: ContentFormat) => setDraft(current => ({
      ...current, format, slug: current.slug.replace(/\.(html|md|typ|wj|css|svg)$/i, extensionOf(format)),
    })),
    setBody: (body: string) => setDraft(current => ({ ...current, body })),
    setHead: (head: string) => setDraft(current => ({ ...current, head })),
    setPublished: (published: boolean) => setDraft(current => ({ ...current, published })),
    setMessage,
    save,
    open,
    newContent,
    remove,
    retry,
    discardOk,
    handleReverted,
  };
}

/** changeFormat 用的扩展名表（与 sourcePath 的映射一致）。 */
function extensionOf(format: ContentFormat): string {
  switch (format) {
    case "markdown":
      return ".md";
    case "typst":
      return ".typ";
    case "wikidot":
      return ".wj";
    case "css":
      return ".css";
    case "svg":
      return ".svg";
    default:
      return ".html";
  }
}
