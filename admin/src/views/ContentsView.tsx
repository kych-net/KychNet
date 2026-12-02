import { useEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { api, type ContentSummary } from "../api";
import { useResource } from "@shared/hooks/useResource";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { useToast } from "@shared/ui/Toast";
import { Tabs } from "@shared/ui/Tabs";
import { Dialog } from "@shared/ui/Dialog";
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
 * 内容视图：零页面滚动的满高工作区（编辑器最大化）。
 * 宽屏三栏（树 / 编辑 / 预览），<=1100px 预览收进 Dialog，
 * <=860px 用选项卡在三块之间切换（编辑态合入编辑区顶部元数据行右侧）；
 * 全站清单与版本历史走 Dialog 内滚。编辑会话的守卫与代际语义全部集中在 useEditorSession。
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
  const medium = useMediaQuery("(max-width: 1100px)");
  const [pane, setPane] = useState<Pane>("edit");
  const [previewOn, setPreviewOn] = useState(true);
  // 中屏预览走 Dialog；清单 / 历史在所有宽度都走 Dialog。
  const [previewDialog, setPreviewDialog] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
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
  // 只有宽屏才让预览占第三栏；中屏 Dialog、窄屏选项卡。
  const previewColumn = !medium && previewOn && previewSupported;

  // 格式切到不支持预览时收起中屏预览 Dialog，避免按钮状态与窗口不一致。
  useEffect(() => {
    if (!previewSupported) setPreviewDialog(false);
  }, [previewSupported]);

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
      onOpenList={() => setListOpen(true)}
    />
  );

  const editor = (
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
      previewOn={medium ? previewDialog : previewOn}
      showPreviewToggle={!narrow}
      // 窄屏编辑态：选项卡合入顶部元数据行右侧，不再独立占行。
      headerExtra={
        narrow ? <Tabs items={PANES} value={pane} onChange={setPane} label="内容视图" /> : undefined
      }
      onSlugChange={session.setSlug}
      onFormatChange={session.changeFormat}
      onBodyChange={session.setBody}
      onHeadChange={session.setHead}
      onPublishedChange={session.setPublished}
      onMessageChange={session.setMessage}
      onPreviewToggle={() =>
        medium ? setPreviewDialog((value) => !value) : setPreviewOn((value) => !value)
      }
      onOpenHistory={() => setHistoryOpen(true)}
      onReset={() => void session.resetEditor()}
      onSave={() => void session.save()}
      onViewReady={setEditorView}
    />
  );

  const preview = (
    <PreviewPane
      body={session.body}
      format={session.format}
      editorView={editorView}
      onClose={previewColumn ? () => setPreviewOn(false) : undefined}
    />
  );

  // Dialog 关闭时子面板不挂载：请求与在途动作随卸载被代际守卫作废。
  const dialogs = (
    <>
      <Dialog open={listOpen} onClose={() => setListOpen(false)} label="全部内容" wide>
        <div className="kc-dialog-fill">
          <ListPane
            items={items}
            loading={list.loading}
            error={list.error}
            onRetry={list.retry}
            onEdit={(item) => {
              setListOpen(false);
              editFromTree(item);
            }}
            onRemove={(id, label) => void session.remove(id, label)}
            onClose={() => setListOpen(false)}
          />
        </div>
      </Dialog>
      <Dialog open={historyOpen} onClose={() => setHistoryOpen(false)} label="版本历史" wide>
        <div className="kc-dialog-fill">
          <HistoryPane
            contentId={session.contentId}
            refreshKey={session.historyKey}
            beforeRevert={session.discardOk}
            onReverted={session.handleReverted}
            onClose={() => setHistoryOpen(false)}
          />
        </div>
      </Dialog>
      {medium && !narrow && (
        <Dialog
          open={previewDialog && previewSupported}
          onClose={() => setPreviewDialog(false)}
          label="实时预览"
          wide
        >
          <div className="kc-dialog-fill">
            <PreviewPane
              body={session.body}
              format={session.format}
              editorView={editorView}
              onClose={() => setPreviewDialog(false)}
            />
          </div>
        </Dialog>
      )}
    </>
  );

  if (narrow) {
    return (
      <div className="k-view">
        {/* 编辑态的选项卡已合入编辑区顶部行；树/预览态保留切换行，
            否则切出去就回不到编辑器。 */}
        {pane !== "edit" && (
          <div className="k-view-bar">
            <Tabs items={PANES} value={pane} onChange={setPane} label="内容视图" />
          </div>
        )}
        <div
          role="tabpanel"
          className="k-panes"
          aria-label={PANES.find((item) => item.key === pane)?.label}
        >
          {pane === "tree" && tree}
          {pane === "edit" && editor}
          {pane === "preview" && preview}
        </div>
        {dialogs}
      </div>
    );
  }

  return (
    <div className="k-view">
      <div className={previewColumn ? "k-split-3" : "k-split-3 kc-cols-2"}>
        {tree}
        {editor}
        {previewColumn && preview}
      </div>
      {dialogs}
    </div>
  );
}