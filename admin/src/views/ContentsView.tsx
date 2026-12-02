import { useEffect, useRef, useState } from "react";
import { api, Content, ContentFormat, ContentSummary, editorPath, sourcePath } from "../api";
import { useFeedback } from "@shared/hooks/useFeedback";
import { useBusy } from "@shared/hooks/useBusy";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { extensionFor } from "./contents/helpers";
import { ContentTree } from "./contents/ContentTree";
import { EditorPane } from "./contents/EditorPane";
import { GitPanel } from "./contents/GitPanel";

/** 窄屏三选一视图：顺序同时决定 Tab / 方向键的移动方向。 */
const MOBILE_PANES = [
  ["editor", "编辑器"],
  ["tree", "目录"],
  ["git", "Git"],
] as const;

type MobilePane = (typeof MOBILE_PANES)[number][0];

export function ContentsView() {
  const [items, setItems] = useState<ContentSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listFailed, setListFailed] = useState(false);
  // 切换内容加载期：编辑器只读，避免「新路径 + 旧正文」窗口内的输入被覆盖。
  const [contentLoading, setContentLoading] = useState(false);
  const { error, notice, setError, setNotice } = useFeedback();
  const { busy, run } = useBusy();
  const confirm = useConfirm();
  const guard = useNavigationGuard();

  const [contentId, setContentId] = useState<string | null>(null);
  const [slug, setSlug] = useState("");
  const [format, setFormat] = useState<ContentFormat>("markdown");
  const [body, setBody] = useState("");
  // 页面自定义 <head>：只有会产出 HTML 的格式才显示这个编辑区。
  const [head, setHead] = useState("");
  // 切换内容时的代际号：慢响应回来时若已切走就丢弃。
  const editGeneration = useRef(0);
  const [published, setPublished] = useState(false);
  const [message, setMessage] = useState("");
  const [previewOn, setPreviewOn] = useState(true);
  // 窄屏三选一视图：编辑器（默认）/ 目录 / Git 区域。
  const [mobilePane, setMobilePane] = useState<MobilePane>("editor");
  // 保存/删除会让右栏 Git 区域的版本历史重新拉取（contentId 不变时也需要）。
  const [historyKey, setHistoryKey] = useState(0);

  // 实时跟踪最新的正文与路径：保存响应回来时比对提交时的快照，
  // 判断用户是否已继续输入。渲染期同步，避免 effect 延迟带来的竞态窗口。
  const bodyRef = useRef(body);
  const slugRef = useRef(slug);
  bodyRef.current = body;
  slugRef.current = slug;
  // 最新 contentId 的同步副本：异步回调（回滚等）用它与发起时的 id 比对。
  const contentIdRef = useRef<string | null>(null);
  contentIdRef.current = contentId;

  // ---- 未保存改动保护 ----
  // 记录「已保存」时的编辑器快照；当前快照与之不同即视为有未保存改动。
  // 初值必须是空编辑器对应的快照，否则首次加载会误报「有改动」。
  const savedRef = useRef(JSON.stringify([null, "", "markdown", "", "", false]));
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const { setGuard, setDirty: setGlobalDirty } = guard;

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

  // 加载另一个内容的正文期间，state 会短暂处于「新 id/新路径 + 旧正文」的中间态。
  // 该窗口内不参与 dirty 计算，否则会误报「未保存」并弹出不必要的离开确认。
  const loadingRef = useRef(false);

  // 保存快照后同步刷新 dirty（用当前渲染值比对）。
  useEffect(() => {
    if (loadingRef.current) return;
    const current = snap(contentId, slug, format, body, head, published);
    setDirty(current !== savedRef.current);
  }, [contentId, slug, format, body, head, published]);

  // 把未保存状态同步给导航守卫，并注册离开确认。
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

  // 切换内容/新建前若脏则确认。
  async function discardOk(): Promise<boolean> {
    if (!dirtyRef.current) return true;
    return confirm("当前内容有未保存的改动，继续将丢失这些改动。确定继续吗？", {
      title: "未保存的改动",
      confirmLabel: "放弃改动",
      cancelLabel: "继续编辑",
      danger: true,
    });
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function refresh() {
    setListLoading(true);
    setListFailed(false);
    try {
      setItems((await api.contentSummaries()).items);
      setListLoading(false);
    } catch (e) {
      setError((e as Error).message);
      setListFailed(true);
      setListLoading(false);
    }
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    await run(async () => {
      setError("");
      // 唯一的提交入口在 Git 栏，其按钮带 formNoValidate（窄屏下表单是隐藏的），
      // 浏览器不会再校验必填项，这里手工兜底空路径。
      if (!slug.trim()) {
        setError("请填写路径");
        return;
      }
      // 保存发起时的会话代际：期间用户若点了「新建内容」或切到别的内容，
      // editGeneration 会递增，此时响应只提示，不再回写 savedRef / 路径 / id。
      const session = editGeneration.current;
      // 记录提交时的内容快照，响应回来时据此判断是否回写。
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
          // 保存期间已切到别的内容 / 新建内容：结果只做提示，不污染当前编辑器状态。
          setNotice(published ? "上一次保存已完成并已编译" : "上一次保存已完成（草稿）");
          await refresh();
          setHistoryKey((value) => value + 1);
          return;
        }
        // 已保存基线 = 服务端实际保存的内容（规范化后的路径）。
        // 若保存期间用户继续输入（未回写），当前状态与基线不同，dirty 会继续保持。
        savedRef.current = snap(
          result.item.id,
          editorPath(result.item),
          submittedFormat,
          submittedBody,
          submittedHead,
          submittedPublished,
        );
        // 服务端会把 /xef/index、/eoe/index.md 归一化成输出路径，这里回显源文件路径。
        // 守卫：保存后用户已继续输入（正文或路径变了）就丢弃回写，
        // 避免慢响应覆盖新输入；同一路径只保留一条内容，下次保存仍会命中它。
        if (bodyRef.current === submittedBody && slugRef.current === submittedSlug) {
          setContentId(result.item.id);
          setSlug(editorPath(result.item));
          setMessage("");
        }
        setNotice(published ? "内容已保存，并已自动编译当前页" : "内容已保存（草稿，暂不生成页面）");
        await refresh();
        setHistoryKey((value) => value + 1);
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  async function remove(id: string, label: string) {
    if (
      !(await confirm(`删除内容「${label}」？该页面将从站点移除，此操作不可撤销。`, {
        title: "删除内容",
        confirmLabel: "删除",
        danger: true,
      }))
    ) {
      return;
    }
    setError("");
    try {
      await api.deleteContent(id);
      if (id === contentId) newContent();
      await refresh();
      setHistoryKey((value) => value + 1);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function edit(item: ContentSummary) {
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
    // 进入加载态：正文到达前不参与 dirty 计算（见 loadingRef 的注释）。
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
    // 列表只有摘要：正文与 head 在这里按需取。
    // 用代际号防止慢响应覆盖用户已经切到的另一篇。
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
      setError(
        `加载「${editorPath(item)}」失败，已保持原内容未改动：${(error as Error).message}`,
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

  function editFromTree(item: ContentSummary) {
    void edit(item);
    // 从目录打开文件后回到编辑器视图。
    setMobilePane("editor");
  }

  function newContent() {
    // 作废仍在途的加载与保存回写。
    editGeneration.current += 1;
    loadingRef.current = false;
    setContentLoading(false);
    setMobilePane("editor");
    setContentId(null);
    setSlug("");
    setFormat("markdown");
    setBody("");
    setHead("");
    setPublished(false);
    setMessage("");
    setError("");
    setNotice("");
    savedRef.current = snap(null, "", "markdown", "", "", false);
  }

  /** tablist 的方向键模型：左右/上下移动，Home/End 跳到首尾，焦点跟随选中项。 */
  function onMobileTabKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const order = MOBILE_PANES.map(([pane]) => pane);
    const index = order.indexOf(mobilePane);
    let next = -1;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (index + 1) % order.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = (index - 1 + order.length) % order.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = order.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const pane = order[next];
    setMobilePane(pane);
    document.getElementById(`contents-tab-${pane}`)?.focus();
  }

  async function resetEditor() {
    if (await discardOk()) newContent();
  }

  function handleReverted(item: Content) {
    // 回滚期间编辑器已切到别的内容：丢弃结果，不覆盖当前正文。
    if (item.id !== contentIdRef.current) {
      setNotice(
        `版本 ${item.rev_seq} 已回滚，但编辑器已切换到其他内容，未自动载入`,
      );
      setHistoryKey((value) => value + 1);
      void refresh();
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
    savedRef.current = snap(
      item.id,
      revertSlug,
      item.format,
      item.body,
      item.head ?? "",
      item.published,
    );
    setNotice(`已回滚到版本 ${item.rev_seq}`);
    setHistoryKey((value) => value + 1);
    void refresh();
  }

  return (
    <section>
      <h2>内容</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      {/* 窄屏选项卡：一次只显示一个视图，默认编辑器；宽屏三栏同屏不显示。
          手写 tablist 保留 aria-controls/panel 关联（shared/ui/Tabs 暂不支持）。 */}
      <div
        className="contents-mobile-tabs"
        role="tablist"
        aria-label="内容视图"
        onKeyDown={onMobileTabKeyDown}
      >
        {MOBILE_PANES.map(([pane, label]) => (
          <button
            key={pane}
            type="button"
            role="tab"
            id={`contents-tab-${pane}`}
            aria-selected={mobilePane === pane}
            aria-controls={`contents-panel-${pane}`}
            // roving tabindex：只有当前 tab 在 Tab 序列里，其余用方向键访问。
            tabIndex={mobilePane === pane ? 0 : -1}
            className={mobilePane === pane ? "active" : ""}
            onClick={() => setMobilePane(pane)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="contents-layout" data-pane={mobilePane}>
        <ContentTree
          items={items} loading={listLoading} failed={listFailed}
          onRetry={() => void refresh()} onEdit={editFromTree}
        />

        <div
          className="contents-main"
          id="contents-panel-editor"
          role="tabpanel"
          aria-labelledby="contents-tab-editor"
          tabIndex={0}
        >
          <EditorPane
            slug={slug} format={format} body={body} head={head} published={published}
            contentLoading={contentLoading} busy={busy} dirty={dirty} previewOn={previewOn} items={items}
            onSlugChange={setSlug} onFormatChange={changeFormat} onBodyChange={setBody}
            onHeadChange={setHead} onPublishedChange={setPublished}
            onPreviewToggle={() => setPreviewOn((value) => !value)}
            onReset={() => void resetEditor()}
            onSave={(event) => void save(event)}
            onEdit={(item) => void edit(item)}
            onRemove={(id, label) => void remove(id, label)}
          />
        </div>

        <GitPanel
          message={message} onMessageChange={setMessage} busy={busy}
          contentId={contentId} historyKey={historyKey}
          beforeRevert={discardOk} onReverted={handleReverted}
        />
      </div>
    </section>
  );
}