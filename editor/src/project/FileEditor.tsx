import { useEffect, useMemo, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { CodeEditor } from "@admin/components/CodeEditor";
import { api } from "@admin/api";
import { useResource } from "@shared/hooks/useResource";
import { Button, Input } from "@shared/ui/controls";
import { Badge } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { ErrorState } from "@shared/ui/States";
import { Menu } from "@shared/ui/Menu";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { Toolbar } from "../Toolbar";
import { useAction } from "../hooks";
import { diffText } from "./diff";
import { LocalDiffView } from "./DiffView";
import type { BlameResult, FileHistoryEntry } from "./types";
import { copyText, firstLine, formatForPath, formatTime, shortOid } from "./types";

export type OpenFile = {
  path: string;
  content: string;
  oid: string;
  /** 服务端没有这个文件（新建）。 */
  isNew: boolean;
};

type Panel = "diff" | "history" | "blame" | null;

type PanelData =
  | { kind: "history"; items: FileHistoryEntry[] }
  | { kind: "blame"; item: BlameResult };

/** 单文件编辑 + 该文件自己的差异 / 历史 / 逐行追溯。 */
export function FileEditor({
  projectId,
  refName,
  file,
  draft,
  readOnly,
  fontSize,
  onDraft,
  onDiscard,
  onQuickCommit,
  onRename,
  onDelete,
  onOpenRef,
}: {
  projectId: string;
  /** 不用 `ref`：React 会把它当成组件引用。 */
  refName: string;
  file: OpenFile | null;
  draft: string;
  readOnly: boolean;
  fontSize: number;
  onDraft: (value: string) => void;
  onDiscard: () => void;
  onQuickCommit: (message: string) => Promise<void>;
  onRename: (to: string) => Promise<void>;
  onDelete: () => Promise<void>;
  onOpenRef: (ref: string, path: string) => void;
}) {
  const toast = useToast();
  const ask = useConfirm();
  const [view, setView] = useState<EditorView | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const { busy, act } = useAction();
  const [message, setMessage] = useState("");
  const [renameTo, setRenameTo] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  // 切换文件时父组件先清空 file 再异步取内容。这里保留上一份快照，
  // 让 CodeMirror 实例（滚动 / undo / 光标）在加载期间不被卸载，
  // 只在上面叠一层 loading 遮罩。
  const lastFile = useRef<OpenFile | null>(null);
  if (file) lastFile.current = file;
  const shown = file ?? lastFile.current;
  const loading = !file;

  const path = shown?.path ?? "";

  // 历史 / 追溯面板数据交给 useResource（内建代际守卫）：切文件、切面板
  // 时旧响应直接丢弃，不会覆盖新面板。差异面板纯本地计算，不发请求。
  const panelRes = useResource<PanelData | null>(async () => {
    if (!path || loading || !panel || panel === "diff") return null;
    if (panel === "history") {
      const res = await api.fileHistory(projectId, refName, path, 60);
      return { kind: "history", items: res.items };
    }
    const res = await api.blame(projectId, refName, path);
    return { kind: "blame", item: res.item };
  }, [panel, path, refName, projectId, loading]);
  const panelBusy = panelRes.loading && (panel === "history" || panel === "blame") && !loading;
  const history = panelRes.data?.kind === "history" ? panelRes.data.items : [];
  const blame = panelRes.data?.kind === "blame" ? panelRes.data.item : null;

  useEffect(() => {
    setPanel(null);
    setMessage("");
    setRenameTo(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, refName]);

  const localDiff = useMemo(
    () => diffText(shown?.content ?? "", loading ? (shown?.content ?? "") : draft),
    [shown?.content, draft, loading],
  );
  const changed = !loading && draft !== (shown?.content ?? "");
  const value = loading ? (shown?.content ?? "") : draft;

  const openPanel = (next: Exclude<Panel, null>) => {
    setPanel((current) => (current === next ? null : next));
  };

  const quickCommit = async () => {
    if (!message.trim()) {
      toast("请填写提交说明", "danger");
      return;
    }
    await act(async () => {
      await onQuickCommit(message.trim());
      setMessage("");
      setPanel(null);
    });
  };

  const doRename = async () => {
    if (!renameTo.trim() || renameTo === path) return;
    await act(async () => {
      await onRename(renameTo.trim());
      setRenaming(false);
    });
  };

  const doDelete = async () => {
    const ok = await ask("删除会立即在当前分支生成一次提交，必须再提交一次才能恢复。", {
      title: `删除 ${path}？`,
      confirmLabel: "删除并提交",
      danger: true,
    });
    if (!ok) return;
    await act(onDelete);
  };

  const discard = async () => {
    const ok = await ask(`将丢弃 ${path} 的本地改动并回到服务端当前版本。此操作不可撤销。`, {
      title: "放弃草稿？",
      confirmLabel: "放弃草稿",
      danger: true,
    });
    if (!ok) return;
    onDiscard();
    setPanel(null);
  };

  const download = () => {
    const blob = new Blob([value], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = path.split("/").pop() || "file.txt";
    link.click();
    URL.revokeObjectURL(url);
  };

  const format = formatForPath(path || "untitled.md");

  const historyColumns: Column<FileHistoryEntry>[] = [
    { key: "oid", head: "提交", width: "80px", render: (item) => <code className="k-mono">{shortOid(item.oid)}</code> },
    { key: "msg", head: "说明", render: (item) => firstLine(item.message) },
    {
      key: "meta",
      head: "作者 / 时间",
      render: (item) => <span className="k-small k-muted">{item.author_name} · {formatTime(item.committed_at)}</span>,
    },
    {
      key: "change",
      head: "变更",
      width: "70px",
      render: (item) => (
        <Badge tone={item.change === "add" ? "ok" : item.change === "delete" ? "danger" : "accent"}>
          {item.change === "add" ? "新增" : item.change === "delete" ? "删除" : "修改"}
        </Badge>
      ),
    },
  ];

  return (
    <div className="ed-file-editor">
      <div className="k-row ed-file-head">
        <code className="k-mono k-truncate ed-file-path">{path}</code>
        {shown?.isNew && <Badge tone="ok">新文件</Badge>}
        {changed && <Badge tone="warn">已修改</Badge>}
        {readOnly && <Badge>只读</Badge>}
        <span className="k-grow" />
        <div className="ed-menu-wrap">
          <Button size="sm" variant="ghost" disabled={loading} onClick={() => setMenuOpen((v) => !v)}>
            操作 ▾
          </Button>
          <Menu open={menuOpen} onClose={() => setMenuOpen(false)} label="文件操作">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                void copyText(path)
                  .then(() => toast("路径已复制", "ok"))
                  .catch((e) => toast(e instanceof Error ? e.message : String(e), "danger"));
              }}
            >
              复制路径
            </button>
            <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); download(); }}>
              下载
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={readOnly}
              onClick={() => { setMenuOpen(false); setRenaming((v) => !v); }}
            >
              移动/改名
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={readOnly || !!shown?.isNew || busy}
              onClick={() => { setMenuOpen(false); void doDelete(); }}
            >
              删除
            </button>
          </Menu>
        </div>
      </div>

      {readOnly && (
        <p className="k-small k-muted">当前 ref 不是分支，文件只读。可在「分支」页从这里新建分支后继续编辑。</p>
      )}

      {renaming && (
        <div className="k-row-tight ed-rename">
          <Input
            value={renameTo}
            onChange={(e) => setRenameTo(e.target.value)}
            aria-label="新路径"
            autoCapitalize="off"
            spellCheck={false}
          />
          <Button size="sm" variant="primary" disabled={busy || !renameTo.trim() || renameTo === path} onClick={() => void doRename()}>移动</Button>
          <Button size="sm" onClick={() => setRenaming(false)}>取消</Button>
        </div>
      )}

      <div className="k-row-tight ed-file-panels" role="group" aria-label="文件详情面板">
        <Button size="sm" variant={panel === "diff" ? "primary" : "ghost"} aria-pressed={panel === "diff"} disabled={loading} onClick={() => openPanel("diff")}>
          差异{localDiff.additions + localDiff.deletions > 0 ? ` (${localDiff.additions + localDiff.deletions})` : ""}
        </Button>
        <Button size="sm" variant={panel === "history" ? "primary" : "ghost"} aria-pressed={panel === "history"} disabled={loading} onClick={() => openPanel("history")}>文件历史</Button>
        <Button size="sm" variant={panel === "blame" ? "primary" : "ghost"} aria-pressed={panel === "blame"} disabled={loading} onClick={() => openPanel("blame")}>逐行追溯</Button>
        <Button size="sm" variant="ghost" disabled={loading || !changed || readOnly} onClick={() => { onDraft(shown?.content ?? ""); setPanel(null); }}>
          撤销本地改动
        </Button>
      </div>

      {panel === "diff" && <LocalDiffView diff={localDiff} empty="与当前版本一致。" />}

      {panel === "history" && (
        <>
          {panelRes.error && <ErrorState message={panelRes.error} onRetry={panelRes.retry} />}
          <DataTable
            columns={historyColumns}
            rows={history}
            rowKey={(item) => item.oid}
            loading={panelBusy}
            empty="这个文件没有历史提交。"
            onRowClick={(item) => onOpenRef(item.oid, path)}
          />
        </>
      )}

      {panel === "blame" && (
        <>
          {panelRes.error && <ErrorState message={panelRes.error} onRetry={panelRes.retry} />}
          {panelBusy && <p className="k-small k-muted">加载中…</p>}
          {!panelBusy && !panelRes.error && !blame && <p className="k-small k-muted">无法追溯该文件。</p>}
          {blame?.truncated && <p className="k-small k-muted">文件过大，只显示前部分行。</p>}
          {blame && (
            <div className="ed-blame">
              {blame.lines.map((line, index) => {
                const prev = blame.lines[index - 1];
                const grouped = prev?.commit === line.commit;
                return (
                  <div className={`ed-blame-row${grouped ? " ed-blame-grouped" : ""}`} key={line.line}>
                    <span className="ed-blame-no">{line.line}</span>
                    <button type="button" className="ed-blame-oid" onClick={() => onOpenRef(line.commit, path)} title={firstLine(line.message)}>
                      {grouped ? "" : shortOid(line.commit)}
                    </button>
                    <span className="ed-blame-msg">{grouped ? "" : firstLine(line.message)}</span>
                    <code className="ed-blame-text">{line.text || " "}</code>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      <div className="ed-code ed-file-code" aria-busy={loading}>
        <CodeEditor
          value={value}
          format={format}
          onChange={onDraft}
          onViewReady={setView}
          fontSize={fontSize}
          readOnly={readOnly || loading}
        />
        {loading && <div className="ed-code-loading" role="status">打开文件…</div>}
      </div>

      {/* 只读引用下没有提交入口，避免点了才发现提交不了。
          提交条常驻可见（sticky），任何宽度下都不被面板挤出视口。 */}
      {!readOnly && (
        <div className="ed-quickbar" role="group" aria-label="提交此文件">
          {changed && <Badge tone="warn">未保存</Badge>}
          <Input
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="提交说明（单文件快速提交）"
            disabled={busy || loading}
            aria-label="提交说明"
          />
          <Button variant="primary" onClick={() => void quickCommit()} disabled={busy || loading || !changed || !message.trim()}>
            提交此文件
          </Button>
          <Button onClick={() => void discard()} disabled={loading || !changed}>放弃草稿</Button>
        </div>
      )}

      <Toolbar format={format} view={view} />
    </div>
  );
}