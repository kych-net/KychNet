import { useEffect, useRef, useState } from "react";
import { api, editorPath, sourcePath, type Content, type ContentFormat, type ContentSummary } from "../../api";
import { useBusy } from "@shared/hooks/useBusy";
import { useConfirm, usePrompt } from "@shared/ui/ConfirmProvider";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { useToast } from "@shared/ui/Toast";
import { extensionFor } from "./helpers";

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

/**
 * 编辑会话：dirty 快照、离开守卫、editGeneration 代际防覆盖、
 * 保存/切换/新建/删除/回滚的完整流程。反馈一律走 toast。
 */
export function useEditorSession(refreshList: () => Promise<void> | void) {
  const toast = useToast();
  const confirm = useConfirm();
  const promptText = usePrompt();
  const guard = useNavigationGuard();
  const { busy, run } = useBusy();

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

  // 切换内容时的代际号：慢响应回来时若已切走就丢弃。
  const editGeneration = useRef(0);
  // 实时跟踪最新正文与路径：保存响应回来时比对提交时快照，判断用户是否已继续输入。
  // 渲染期同步，避免 effect 延迟带来的竞态窗口。
  const bodyRef = useRef(body);
  const slugRef = useRef(slug);
  bodyRef.current = body;
  slugRef.current = slug;
  // 最新 contentId 的同步副本：异步回调（回滚/删除等）用它与发起时的 id 比对。
  const contentIdRef = useRef<string | null>(null);
  contentIdRef.current = contentId;

  // 初值必须是空编辑器对应的快照，否则首次加载会误报「有改动」。
  const savedRef = useRef(snap(null, "", "markdown", "", "", false));
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const { setGuard, setDirty: setGlobalDirty } = guard;

  // 加载另一篇正文期间，state 短暂处于「新 id/新路径 + 旧正文」的中间态，
  // 该窗口内不参与 dirty 计算，否则会误报「未保存」并弹出不必要的离开确认。
  const loadingRef = useRef(false);

  useEffect(() => {
    if (loadingRef.current) return;
    const current = snap(contentId, slug, format, body, head, published);
    setDirty(current !== savedRef.current);
  }, [contentId, slug, format, body, head, published]);

  useEffect(() => {
    setGlobalDirty(dirty);
  }, [dirty, setGlobalDirty]);

  useEffect(() => {
    setGuard(async () => {
      if (!dirtyRef.current) return true;
      return confirm("当前内容有未保存的改动，离开将丢失这些改动。确定离开吗？", {
        title: "未保存的改动",
        confirmLabel: "放弃改动并离开",
        cancelLabel: "继续编辑",
        danger: true,
      });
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

  /** 切换内容/新建/回滚前若脏则确认。 */
  async function discardOk(): Promise<boolean> {
    if (!dirtyRef.current) return true;
    return confirm("当前内容有未保存的改动，继续将丢失这些改动。确定继续吗？", {
      title: "未保存的改动",
      confirmLabel: "放弃改动",
      cancelLabel: "继续编辑",
      danger: true,
    });
  }

  async function save(): Promise<void> {
    await run(async () => {
      if (!slug.trim()) {
        toast("请填写路径", "danger");
        return;
      }
      // 保存发起时的会话代际：期间用户若新建或切到别的内容，代际递增，
      // 响应只提示，不再回写 savedRef / 路径 / id。
      const session = editGeneration.current;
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
        confirmLabel: "删除",
        validate: (value) => (value.trim() === label ? null : "路径不一致，请原样输入完整路径"),
      },
    );
    if (typed === null) return;
    try {
      await api.deleteContent(id);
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
    setDirty(false);
    setGlobalDirty(false);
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
      setBody(full.body);
      setHead(full.head ?? "");
      const loadedSlug = editorPath(full);
      setSlug(loadedSlug);
      savedRef.current = snap(item.id, loadedSlug, item.format, full.body, full.head ?? "", item.published);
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
      setDirty(previous.dirty);
      setGlobalDirty(previous.dirty);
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
    setSlug((current) => current.replace(/\.(html|md|typ|wj|svg)$/i, extensionFor(next)));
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
    savedRef.current = snap(null, "", "markdown", "", "", false);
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
    // 回滚是移动指针：编辑器同步显示回滚后的正文与格式。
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