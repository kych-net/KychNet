import { useEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { api, type ContentSummary } from "../api";
import { useResource } from "@shared/hooks/useResource";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { useToast } from "@shared/ui/Toast";
import { Tabs } from "@shared/ui/Tabs";
import { useSaveShortcut } from "../hooks/useSaveShortcut";
import { supportsPreview } from "./contents/helpers";
import { useEditorSession } from "./contents/useEditorSession";
import { TreePane } from "./contents/TreePane";
import { EditorPane } from "./contents/EditorPane";
import { PreviewPane } from "./contents/PreviewPane";
import { ListPane } from "./contents/ListPane";
import { HistoryPane } from "./contents/HistoryPane";
import "./contents/contents.css";

type Pane = "tree" | "edit" | "preview";

const PANES: { key: Pane; label: string }[] = [
  { key: "tree", label: "内容树" },
  { key: "edit", label: "编辑" },
  { key: "preview", label: "预览" },
];

/**
 * 内容视图：左内容树 + 中编辑器（含版本历史与全站清单）+ 右实时预览。
 * 窄屏（<=860px）用选项卡在三块之间切换；编辑会话的守卫与代际语义
 * 全部集中在 useEditorSession。
 */
export function ContentsView({
  initialPageId,
  onInitialConsumed,
}: {
  /** 深链 ?page=<id>：列表就绪后自动打开一次，刷新列表不重复触发。 */
  initialPageId?: string;
  onInitialConsumed?: () => void;
}) {
  const toast = useToast();
  const list = useResource(() => api.contentSummaries().then((result) => result.items));
  const session = useEditorSession(list.refresh);
  const narrow = useMediaQuery("(max-width: 860px)");
  const [pane, setPane] = useState<Pane>("edit");
  const [previewOn, setPreviewOn] = useState(true);
  // 预览滚动同步需要 CodeMirror 的滚动容器，视图实例在编辑器与预览之间流转。
  const [editorView, setEditorView] = useState<EditorView | null>(null);

  // Ctrl/Cmd+S 保存；保存中 / 加载正文时忽略（仍拦下浏览器默认行为）。
  useSaveShortcut(() => void session.save(), session.busy || session.contentLoading);

  // 深链只在首次拿到列表时消费一次：保存后的列表刷新不能把用户踢回目标页。
  const deepLinkDone = useRef(false);
  useEffect(() => {
    // 加载失败时不消费：重试成功后再打开，避免把网络错误误报成「页面不存在」。
    if (!initialPageId || deepLinkDone.current || list.loading || list.error) return;
    deepLinkDone.current = true;
    onInitialConsumed?.();
    const found = (list.data ?? []).find((item) => item.id === initialPageId);
    if (found) {
      void session.edit(found);
    } else {
      toast("链接指向的页面不存在或已被删除", "info");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPageId, list.loading, list.data]);

  const items = list.data ?? [];
  const previewSupported = supportsPreview(session.format);

  function editFromTree(item: ContentSummary) {
    void session.edit(item);
    // 窄屏从目录打开文件后回到编辑视图。
    if (narrow) setPane("edit");
  }

  const tree = (
    <TreePane
      items={items}
      loading={list.loading}
      error={list.error}
      onRetry={list.retry}
      activeId={session.contentId}
      onEdit={editFromTree}
    />
  );

  const editor = (
    <div className="k-stack">
      <EditorPane
        slug={session.slug}
        format={session.format}
        body={session.body}
        head={session.head}
        published={session.published}
        message={session.message}
        contentLoading={session.contentLoading}
        busy={session.busy}
        dirty={session.dirty}
        previewSupported={previewSupported}
        previewOn={previewOn}
        showPreviewToggle={!narrow}
        onSlugChange={session.setSlug}
        onFormatChange={session.changeFormat}
        onBodyChange={session.setBody}
        onHeadChange={session.setHead}
        onPublishedChange={session.setPublished}
        onMessageChange={session.setMessage}
        onPreviewToggle={() => setPreviewOn((value) => !value)}
        onReset={() => void session.resetEditor()}
        onSave={() => void session.save()}
        onViewReady={setEditorView}
      />
      <HistoryPane
        contentId={session.contentId}
        refreshKey={session.historyKey}
        beforeRevert={session.discardOk}
        onReverted={session.handleReverted}
      />
      <ListPane
        items={items}
        loading={list.loading}
        error={list.error}
        onRetry={list.retry}
        onEdit={(item) => void session.edit(item)}
        onRemove={(id, label) => void session.remove(id, label)}
      />
    </div>
  );

  const preview = (
    <PreviewPane body={session.body} format={session.format} editorView={editorView} />
  );

  if (narrow) {
    return (
      <div className="k-stack">
        <Tabs items={PANES} value={pane} onChange={setPane} label="内容视图" />
        <div role="tabpanel" aria-label={PANES.find((item) => item.key === pane)?.label}>
          {pane === "tree" && tree}
          {pane === "edit" && editor}
          {pane === "preview" && preview}
        </div>
      </div>
    );
  }

  return (
    <div className={previewOn && previewSupported ? "kc-layout kc-with-preview" : "kc-layout"}>
      <div className="kc-tree-col">{tree}</div>
      {editor}
      {previewOn && previewSupported && <div className="kc-preview-col">{preview}</div>}
    </div>
  );
}