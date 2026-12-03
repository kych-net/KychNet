import { useEffect, useRef, useState, type CSSProperties } from "react";
import { api, type ContentSummary } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { useMediaQuery, useSaveShortcut } from "./projects/hooks";
import { Btn, ErrorState, Modal, Skeleton, Tabs } from "../ui/primitives";
import { supportsPreview } from "./contents/helpers";
import { useContentSession } from "./contentsSession";
import { TreePane } from "./contents/TreePane";
import { EditorPane } from "./contents/EditorPane";
import { PreviewPane } from "./contents/PreviewPane";
import { ListPane } from "./contents/ListPane";
import { HistoryPane } from "./contents/HistoryPane";

type Pane = "tree" | "edit" | "preview";
const PANES: { key: Pane; label: string }[] = [
  { key: "tree", label: "目录" },
  { key: "edit", label: "编辑" },
  { key: "preview", label: "预览" },
];
const PAGE_SIZE = 100;
const WIDTH_KEY = "kych-content-columns";

function readWidths() {
  try {
    const { tree, preview } = JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}");
    if (tree >= 16 && tree <= 34 && preview >= 21 && preview <= 43) return { tree, preview };
  } catch {}
  return { tree: 24, preview: 35 };
}

export function Contents({
  userId,
  pageId,
  onPageChange,
}: {
  userId: string;
  pageId?: string;
  onPageChange: (page?: string, replace?: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const list = useResource(() => api.contentSummaries(PAGE_SIZE, page * PAGE_SIZE, search), [page, search]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (query.trim() === search) return;
      setPage(0);
      setSearch(query.trim());
    }, 180);
    return () => window.clearTimeout(timer);
  }, [query, search]);
  const session = useContentSession(userId, pageId, onPageChange, list.refresh);
  const narrow = useMediaQuery("(max-width: 860px)");
  const medium = useMediaQuery("(max-width: 1100px)");
  const [pane, setPane] = useState<Pane>("edit");
  const [previewOn, setPreviewOn] = useState(true);
  const [mediumPreview, setMediumPreview] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [cursorLine, setCursorLine] = useState(1);
  const [widths, setWidths] = useState(readWidths);
  const liveWidths = useRef(widths);
  const split = useRef<HTMLDivElement>(null);

  useSaveShortcut(() => void session.save(), session.busy || session.contentLoading || !!session.loadError);

  const listLoading = list.loading || query.trim() !== search;
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const lastPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
  useEffect(() => {
    if (!listLoading && !list.error && list.data) setPage(current => Math.min(current, lastPage));
  }, [lastPage, list.data, list.error, listLoading]);
  useEffect(() => setPane("edit"), [pageId]);

  const previewSupported = supportsPreview(session.format);
  const previewColumn = !medium && previewOn && previewSupported;
  const previewBelow = medium && !narrow && mediumPreview && previewSupported;

  function resize(column: "tree" | "preview", value: number) {
    const limits = column === "tree" ? [16, 34] : [21, 43];
    const next = { ...liveWidths.current, [column]: Math.max(limits[0], Math.min(limits[1], value)) };
    liveWidths.current = next;
    setWidths(next);
    try { localStorage.setItem(WIDTH_KEY, JSON.stringify(next)); } catch {}
  }

  function separator(column: "tree" | "preview") {
    return (
      <div className={`cnt-separator cnt-resize-${column}`} role="separator" aria-orientation="vertical" tabIndex={0}
        aria-label={column === "tree" ? "调整目录宽度" : "调整预览宽度"}
        aria-valuemin={column === "tree" ? 16 : 21} aria-valuemax={column === "tree" ? 34 : 43}
        aria-valuenow={Math.round(widths[column])}
        onKeyDown={event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const step = event.key === "ArrowRight" ? 2 : -2;
          resize(column, widths[column] + (column === "tree" ? step : -step));
        }}
        onPointerDown={event => {
          if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId) || !split.current) return;
          const box = split.current.getBoundingClientRect();
          const pixels = column === "tree" ? event.clientX - box.left : box.right - event.clientX;
          resize(column, pixels / box.width * 100);
        }}
      />
    );
  }

  async function edit(item: ContentSummary) {
    if (!(await session.open(item.id))) return;
    setListOpen(false);
    setPane("edit");
  }

  const pagination = (lastPage > 0 || page > 0) && (
    <div className="cnt-pagination" aria-label="内容分页">
      <Btn size="sm" disabled={page === 0 || listLoading} onClick={() => setPage(page - 1)}>上一页</Btn>
      <span role="status">{page + 1} / {lastPage + 1}</span>
      <Btn size="sm" disabled={page >= lastPage || listLoading} onClick={() => setPage(page + 1)}>下一页</Btn>
    </div>
  );

  return (
    <section className="ws cnt-workspace" aria-label="内容">
      {narrow && <Tabs items={PANES} value={pane} onChange={setPane} label="内容视图" />}
      <div ref={split} className={`ws-body cnt-layout${previewColumn ? " cnt-three" : ""}${previewBelow ? " cnt-preview-below" : ""}`}
        style={{ "--cnt-tree-width": `${widths.tree}%`, "--cnt-preview-width": `${widths.preview}%` } as CSSProperties}>
        <div className="cnt-zone cnt-directory" hidden={narrow && pane !== "tree"}>
          <TreePane
            items={items}
            total={total}
            query={query}
            onQueryChange={setQuery}
            pagination={pagination}
            loading={listLoading}
            error={list.error}
            onRetry={list.retry}
            activeId={session.contentId}
            onEdit={item => void edit(item)}
            onOpenList={() => setListOpen(true)}
          />
        </div>
        {!narrow && separator("tree")}
        <div className="cnt-zone cnt-compose" hidden={narrow && pane !== "edit"}>
          {session.loadError && !session.contentLoading ? (
            <>
              <ErrorState message={session.loadError} onRetry={() => void session.retry()} />
              <div className="cnt-recovery-actions">
                <Btn onClick={() => void session.newContent()}>新建内容</Btn>
              </div>
            </>
          ) : session.contentLoading ? (
            <Skeleton rows={4} />
          ) : (
            <EditorPane
              key={session.contentId ?? "new"}
              slug={session.slug}
              format={session.format}
              body={session.body}
              head={session.head}
              published={session.published}
              message={session.message}
              busy={session.busy}
              dirty={session.dirty}
              draftError={session.draftError}
              saveError={session.saveError}
              previewSupported={previewSupported}
              previewOn={medium ? mediumPreview : previewOn}
              showPreviewToggle={!narrow}
              onSlugChange={session.setSlug}
              onFormatChange={session.changeFormat}
              onBodyChange={session.setBody}
              onHeadChange={session.setHead}
              onPublishedChange={session.setPublished}
              onMessageChange={session.setMessage}
              onPreviewToggle={() => medium ? setMediumPreview(value => !value) : setPreviewOn(value => !value)}
              onOpenHistory={() => setHistoryOpen(true)}
              onReset={session.newContent}
              onSave={() => void session.save()}
              onCursorLineChange={setCursorLine}
            />
          )}
        </div>
        {previewColumn && separator("preview")}
        <div className="cnt-zone cnt-preview" hidden={narrow ? pane !== "preview" : !previewColumn && !previewBelow}>
          <PreviewPane key={pageId ?? "new"} body={session.body} format={session.format} cursorLine={cursorLine}
            active={!session.contentLoading && !session.loadError && (narrow ? pane === "preview" : previewColumn || previewBelow)}
            onClose={!narrow ? () => medium ? setMediumPreview(false) : setPreviewOn(false) : undefined} />
        </div>
      </div>
      <Modal open={listOpen} onClose={() => setListOpen(false)} label="内容清单" wide>
        <ListPane items={items} total={total} pagination={pagination}
          loading={listLoading} error={list.error} onRetry={list.retry}
          onEdit={item => void edit(item)} onRemove={(id, label) => void session.remove(id, label)}
          onClose={() => setListOpen(false)} />
      </Modal>
      <Modal open={historyOpen} onClose={() => setHistoryOpen(false)} label="版本历史" wide>
        <HistoryPane contentId={session.contentId} refreshKey={session.historyKey}
          beforeRevert={session.discardOk} onReverted={session.handleReverted} onClose={() => setHistoryOpen(false)} />
      </Modal>
    </section>
  );
}
