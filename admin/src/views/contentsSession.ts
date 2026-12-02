import { useEffect, useRef, useState } from "react";
import { api, editorPath, sourcePath, type Content, type ContentFormat, type ContentSummary } from "../lib/api";
import { useConfirm, usePrompt, useToast } from "../ui/primitives";
import { useGuardCtx } from "../hooks/useGuard";

/* ============ 编辑器字号（k-editor-font 持久） ============ */
export const EDITOR_FONT_SIZES: readonly number[] = [12, 13, 14, 16, 18];
const FONT_KEY = "k-editor-font";
const DEFAULT_FONT = 14;

/**
 * 编辑器字号设置，localStorage 持久。
 * 内容编辑与项目文件编辑共用同一个键；存储不可用时静默降级为会话内设置。
 */
export function useEditorFontSize(): { fontSize: number; changeFontSize: (value: number) => void } {
  const [fontSize, setFontSize] = useState<number>(() => {
    try {
      const value = Number(localStorage.getItem(FONT_KEY));
      return EDITOR_FONT_SIZES.includes(value) ? value : DEFAULT_FONT;
    } catch {
      return DEFAULT_FONT;
    }
  });

  function changeFontSize(value: number) {
    if (!EDITOR_FONT_SIZES.includes(value)) return;
    setFontSize(value);
    try {
      localStorage.setItem(FONT_KEY, String(value));
    } catch {
      // 存储被禁用时不阻塞编辑，字号仅本次会话生效。
    }
  }

  return { fontSize, changeFontSize };
}

/* ============ 本机草稿（与独立编辑器共用同一份存储） ============ */
const DRAFT_LIMIT = 512 * 1024;
const DRAFT_PREFIX = "kychnet-editor-draft:";
const FORMATS: readonly string[] = ["markdown", "html", "typst", "wikidot", "css", "svg"];
const encoder = new TextEncoder();

/** 桶 key：kychnet-editor-draft:<用户>:<内容 id | new>，与独立编辑器一致以跨端恢复。 */
function draftKey(userId: string | null, contentId: string | null): string | null {
  return userId ? `${DRAFT_PREFIX}${userId}:${contentId ?? "new"}` : null;
}

function removeDraft(key: string | null): void {
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // 忽略：草稿清理失败不影响主流程。
  }
}

/** 新建内容（无 id）的草稿是完整表单 JSON；已有内容只存正文。 */
type NewDraft = { slug: string; format: ContentFormat; published: boolean; head: string; body: string };

function parseNewDraft(raw: string): NewDraft | { error: string } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "本机草稿格式无效，已清除" };
    const item = parsed as Record<string, unknown>;
    if (
      typeof item.slug !== "string" ||
      typeof item.body !== "string" ||
      typeof item.published !== "boolean" ||
      typeof item.format !== "string" ||
      !FORMATS.includes(item.format)
    ) {
      return { error: "本机草稿格式无效，已清除" };
    }
    return {
      slug: item.slug,
      format: item.format as ContentFormat,
      published: item.published,
      head: typeof item.head === "string" ? item.head : "",
      body: item.body,
    };
  } catch {
    return { error: "无法读取本机草稿" };
  }
}

/* ============ 编辑会话 ============ */

/** 「已保存」基线快照：当前编辑器状态与之不同即视为有未保存改动。 */
function snap(
  id: string | null,
  path: string,
  fmt: ContentFormat,
  text: string,
  headText: string,
  isPublished: boolean,
): string {
  return JSON.stringify([id, path, fmt, text, headText, isPublished]);
}

const EMPTY_SNAP = snap(null, "", "markdown", "", "", false);

/**
 * 内容编辑会话：dirty 快照、离开守卫、editGeneration 代际防覆盖、
 * 保存/切换/新建/删除/回滚的完整流程，以及本机草稿的写入与恢复。
 * 反馈一律走 toast。
 */
export function useContentSession(refreshList: () => void | Promise<void>) {
  const toast = useToast();
  const confirm = useConfirm();
  const promptText = usePrompt();
  const { setGuard, setDirty } = useGuardCtx();

  const [contentId, setContentId] = useState<string | null>(null);
  const [slug, setSlug] = useState("");
  const [format, setFormat] = useState<ContentFormat>("markdown");
  const [body, setBody] = useState("");
  // 页面自定义 <head>：只有会产出 HTML 的格式才显示这个编辑区。
  const [head, setHead] = useState("");
  const [published, setPublished] = useState(false);
  const [message, setMessage] = useState("");
  // 切换内容加载期：编辑器只读，避免「新路径 + 旧正文」窗口内的输入被覆盖。
  const [contentLoading, setContentLoading] = useState(false);
  // 保存/删除/回滚后让版本历史重新拉取（contentId 不变时也需要）。
  const [historyKey, setHistoryKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirtyState] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [draftError, setDraftError] = useState("");

  // 切换内容 / 保存回写的代际号：慢响应回来时若已切走就丢弃。
  const editGeneration = useRef(0);
  // 实时跟踪最新正文与路径：保存响应回来时比对提交时快照，判断用户是否已继续输入。
  // 渲染期同步，避免 effect 延迟带来的竞态窗口。
  const bodyRef = useRef(body);
  const slugRef = useRef(slug);
  const contentIdRef = useRef<string | null>(null);
  const userIdRef = useRef<string | null>(null);
  bodyRef.current = body;
  slugRef.current = slug;
  contentIdRef.current = contentId;
  userIdRef.current = userId;
  const savedRef = useRef(EMPTY_SNAP);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const busyRef = useRef(false);
  // 加载另一篇正文期间不参与 dirty 计算，否则会误报「未保存」。
  const loadingRef = useRef(false);
  const newDraftTried = useRef(false);

  // 登录用户 id：本机草稿按用户分桶，与独立编辑器共用同一份存储。
  useEffect(() => {
    let cancelled = false;
    api
      .me()
      .then((user) => {
        if (!cancelled && user) setUserId(user.id);
      })
      .catch(() => {
        // 拿不到用户时草稿功能静默禁用，不阻断编辑。
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (loadingRef.current) return;
    setDirtyState(snap(contentId, slug, format, body, head, published) !== savedRef.current);
  }, [contentId, slug, format, body, head, published]);

  useEffect(() => {
    setDirty(dirty);
  }, [dirty, setDirty]);

  // 视图切换 / 路由离开守卫：dirty 时确认，改动以本机草稿形式保留。
  useEffect(() => {
    setGuard(async () => {
      if (!dirtyRef.current) return true;
      return confirm(
        "当前内容有未保存的改动。离开后改动会保留为本机草稿，下次打开这一页可以恢复。确定离开吗？",
        { title: "未保存的改动", okLabel: "保留草稿并离开", cancelLabel: "继续编辑" },
      );
    });
    return () => setGuard(null);
  }, [setGuard, confirm]);

  // 刷新/关闭标签页时，浏览器原生提示未保存改动。
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  // 首次进入空编辑器时恢复「新建」桶的本机草稿（只试一次）。
  useEffect(() => {
    if (!userId || newDraftTried.current) return;
    newDraftTried.current = true;
    if (contentIdRef.current !== null) return;
    const key = draftKey(userId, null);
    if (!key) return;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      raw = null;
    }
    if (raw === null) return;
    if (encoder.encode(raw).byteLength > DRAFT_LIMIT) {
      toast("本机草稿超过大小限制，未恢复", "danger");
      return;
    }
    const parsed = parseNewDraft(raw);
    if ("error" in parsed) {
      if (parsed.error.includes("无效")) removeDraft(key);
      toast(parsed.error, "danger");
      return;
    }
    setSlug(parsed.slug);
    setFormat(parsed.format);
    setPublished(parsed.published);
    setHead(parsed.head);
    setBody(parsed.body);
    toast("已恢复上次未保存的本机草稿", "info");
  }, [userId, toast]);

  // 编辑中自动把未保存改动写进本机草稿（保存成功后清除）。
  useEffect(() => {
    if (!userId || !dirty) return;
    const key = draftKey(userId, contentId);
    if (!key) return;
    const value = contentId ? body : JSON.stringify({ slug, format, published, head, body } satisfies NewDraft);
    try {
      if (encoder.encode(value).byteLength > DRAFT_LIMIT) {
        setDraftError(`本机草稿超过 ${Math.round(DRAFT_LIMIT / 1024)} KiB，未写入`);
        return;
      }
      localStorage.setItem(key, value);
      setDraftError("");
    } catch {
      setDraftError("本机存储空间不足或不可用，草稿未保存");
    }
  }, [userId, dirty, contentId, body, slug, format, published, head]);

  // 草稿写不进去时提醒一次（成功清零后再次失败会再次提醒）。
  useEffect(() => {
    if (draftError) toast(`${draftError}。请及时保存到服务器。`, "danger");
  }, [draftError, toast]);

  /** 切换内容/新建/回滚前若脏则确认；确认语义是改动保留为本机草稿。 */
  async function discardOk(): Promise<boolean> {
    if (!dirtyRef.current) return true;
    return confirm(
      "当前内容有未保存的改动。继续后这些改动会保留为本机草稿，下次打开这一页可以恢复。确定继续吗？",
      { title: "未保存的改动", okLabel: "保留草稿并继续", cancelLabel: "继续编辑" },
    );
  }

  async function run(task: () => Promise<void>): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await task();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function save(): Promise<void> {
    await run(async () => {
      if (!slug.trim()) {
        toast("请填写路径", "danger");
        return;
      }
      // 保存发起时的会话代际与草稿桶：期间用户若新建或切走，代际递增，
      // 响应只提示，不再回写 savedRef / 路径 / id；草稿桶按发起时的 key 清。
      const session = editGeneration.current;
      const submittedDraftKey = draftKey(userIdRef.current, contentId);
      const submittedBody = body;
      const submittedSlug = slug;
      const submittedFormat = format;
      const submittedHead = head;
      const submittedPublished = published;
      try {
        const result = await api.saveContent({
          id: contentId ?? undefined,
          slug,
          format,
          body,
          head,
          published,
          message: message.trim() || undefined,
        });
        removeDraft(submittedDraftKey);
        if (editGeneration.current !== session) {
          // 保存期间已切走：结果只做提示，不污染当前编辑器状态。
          toast(published ? "上一次保存已完成并已编译" : "上一次保存已完成（草稿）", "ok");
          await refreshList();
          setHistoryKey((value) => value + 1);
          return;
        }
        // 已保存基线 = 服务端实际保存的内容（规范化后的路径）。
        // 若保存期间用户继续输入，当前状态与基线不同，dirty 会继续保持。
        savedRef.current = snap(
          result.item.id,
          editorPath(result.item),
          submittedFormat,
          submittedBody,
          submittedHead,
          submittedPublished,
        );
        // 服务端把 /xef/index、/eoe/index.md 归一化成输出路径，这里回显源文件路径。
        // 守卫：保存后用户已继续输入（正文或路径变了）就丢弃回写，避免慢响应覆盖新输入。
        if (bodyRef.current === submittedBody && slugRef.current === submittedSlug) {
          setContentId(result.item.id);
          setSlug(editorPath(result.item));
          setMessage("");
        }
        toast(
          published ? "内容已保存，并已自动编译当前页" : "内容已保存（草稿，暂不生成页面）",
          "ok",
        );
        await refreshList();
        setHistoryKey((value) => value + 1);
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  /** 删除是破坏性操作：要求输入完整路径确认，输错不放行。 */
  async function remove(id: string, label: string): Promise<void> {
    const typed = await promptText(
      `删除内容「${label}」？该页面将从站点移除，此操作不可撤销。请输入完整路径确认。`,
      {
        title: "删除内容",
        label: "路径",
        placeholder: label,
        validate: (value) => (value.trim() === label ? null : "路径不一致，请原样输入完整路径"),
      },
    );
    if (typed === null) return;
    try {
      await api.deleteContent(id);
      removeDraft(draftKey(userIdRef.current, id));
      if (id === contentIdRef.current) newContent();
      toast(`已删除「${label}」`, "ok");
      await refreshList();
      setHistoryKey((value) => value + 1);
    } catch (e) {
      toast((e as Error).message, "danger");
    }
  }

  async function edit(item: ContentSummary): Promise<void> {
    if (!(await discardOk())) return;
    // 切换前的完整快照：加载失败时用它回滚，绝不留下「新路径 + 旧正文」的混合态。
    const previous = {
      contentId,
      slug,
      format,
      body,
      head,
      published,
      saved: savedRef.current,
      dirty: dirtyRef.current,
    };
    loadingRef.current = true;
    setContentLoading(true);
    dirtyRef.current = false;
    setDirtyState(false);
    setContentId(item.id);
    setSlug(sourcePath(item));
    setFormat(item.format);
    setPublished(item.published);
    setMessage("");
    // 列表只有摘要：正文与 head 按需取；代际号防止慢响应覆盖已切到的另一篇。
    const generation = ++editGeneration.current;
    try {
      const { item: full } = await api.content(item.id);
      if (editGeneration.current !== generation) return;
      let bodyText = full.body;
      let restored = false;
      // 有 id 的草稿只存正文；与服务端一致时视为过期并清除。
      const key = draftKey(userIdRef.current, item.id);
      let raw: string | null = null;
      if (key) {
        try {
          raw = localStorage.getItem(key);
        } catch {
          raw = null;
        }
      }
      if (raw !== null) {
        if (encoder.encode(raw).byteLength > DRAFT_LIMIT) {
          toast("本机草稿超过大小限制，未恢复", "danger");
        } else if (raw === full.body) {
          removeDraft(key);
        } else {
          bodyText = raw;
          restored = true;
        }
      }
      setBody(bodyText);
      setHead(full.head ?? "");
      const loadedSlug = editorPath(full);
      setSlug(loadedSlug);
      savedRef.current = snap(item.id, loadedSlug, item.format, full.body, full.head ?? "", item.published);
      if (restored) toast("已恢复上次未保存的本机草稿", "info");
    } catch (error) {
      if (editGeneration.current !== generation) return;
      // 回滚到切换前的状态：路径、正文、head、发布状态与保存基线一起恢复，
      // 否则用户此时点保存会把旧正文写到新路径上。
      setContentId(previous.contentId);
      setSlug(previous.slug);
      setFormat(previous.format);
      setBody(previous.body);
      setHead(previous.head);
      setPublished(previous.published);
      savedRef.current = previous.saved;
      setDirtyState(previous.dirty);
      loadingRef.current = false;
      setContentLoading(false);
      toast(
        `加载「${editorPath(item)}」失败，已保持原内容未改动：${(error as Error).message}`,
        "danger",
      );
    } finally {
      // 只有最后一次 edit 才能解除加载态，被新一代覆盖时新的 edit 已自行接管。
      if (editGeneration.current === generation) {
        loadingRef.current = false;
        setContentLoading(false);
      }
    }
  }

  function changeFormat(next: ContentFormat) {
    setFormat(next);
    setSlug((current) => current.replace(/\.(html|md|typ|wj|svg)$/i, extensionOf(next)));
  }

  /** 直接重置为空编辑器（不作废守卫，调用方负责先确认）。 */
  function newContent() {
    // 作废仍在途的加载与保存回写。
    editGeneration.current += 1;
    loadingRef.current = false;
    setContentLoading(false);
    setContentId(null);
    setSlug("");
    setFormat("markdown");
    setBody("");
    setHead("");
    setPublished(false);
    setMessage("");
    savedRef.current = EMPTY_SNAP;
  }

  async function resetEditor(): Promise<void> {
    if (await discardOk()) newContent();
  }

  function handleReverted(item: Content) {
    // 回滚期间编辑器已切到别的内容：丢弃结果，不覆盖当前正文。
    if (item.id !== contentIdRef.current) {
      toast(`版本 ${item.rev_seq} 已回滚，但编辑器已切换到其他内容，未自动载入`, "info");
      setHistoryKey((value) => value + 1);
      void refreshList();
      return;
    }
    // 回滚是移动指针：编辑器同步显示回滚后的正文与格式；本机草稿随之失效。
    removeDraft(draftKey(userIdRef.current, item.id));
    const revertSlug = editorPath(item);
    setContentId(item.id);
    setSlug(revertSlug);
    setFormat(item.format);
    setBody(item.body);
    setHead(item.head ?? "");
    setPublished(item.published);
    savedRef.current = snap(item.id, revertSlug, item.format, item.body, item.head ?? "", item.published);
    toast(`已回滚到版本 ${item.rev_seq}`, "ok");
    setHistoryKey((value) => value + 1);
    void refreshList();
  }

  return {
    contentId,
    slug,
    format,
    body,
    head,
    published,
    message,
    contentLoading,
    busy,
    dirty,
    historyKey,
    setSlug,
    changeFormat,
    setBody,
    setHead,
    setPublished,
    setMessage,
    save,
    edit,
    remove,
    resetEditor,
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
