import { useEffect, useMemo, useState } from "react";
import type { ChangeMap } from "@shared/lib/drafts";
import { changeStats } from "@shared/lib/drafts";
import { Button, Field, Textarea } from "@shared/ui/controls";
import { Badge, Card, EmptyState } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Dialog } from "@shared/ui/Dialog";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { diffText } from "./diff";
import { LocalDiffView } from "./DiffView";
import { useAction } from "../hooks";

const MESSAGE_MAX = 200;

/** 本地变更暂存区：勾选文件 → 写提交说明 → 一次性提交。 */
export function ChangesView({
  changes,
  readOnly,
  onCommit,
  onDiscard,
  onOpen,
}: {
  changes: ChangeMap;
  readOnly: boolean;
  onCommit: (paths: string[], message: string) => Promise<void>;
  onDiscard: (paths: string[]) => void;
  onOpen: (path: string) => void;
}) {
  const paths = useMemo(() => Object.keys(changes).sort(), [changes]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [diffPath, setDiffPath] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const { busy, act } = useAction();
  const ask = useConfirm();
  const toast = useToast();

  useEffect(() => {
    setSelected((prev) => {
      const next: Record<string, boolean> = {};
      for (const path of paths) next[path] = prev[path] ?? true;
      return next;
    });
  }, [paths]);

  const chosen = paths.filter((path) => selected[path]);
  const stats = changeStats(changes);

  const commit = async () => {
    if (chosen.length === 0) {
      toast("请先勾选要提交的变更", "danger");
      return;
    }
    if (!message.trim()) {
      toast("请填写提交说明", "danger");
      return;
    }
    await act(async () => {
      await onCommit(chosen, message.trim());
      setMessage("");
      setDiffPath(null);
    });
  };

  const discard = async () => {
    const targets = chosen.length ? chosen : paths;
    const ok = await ask(
      `将丢弃 ${targets.length} 个文件的本地草稿（${targets.slice(0, 3).join("、")}${targets.length > 3 ? " 等" : ""}），并回到服务端当前版本。此操作不可撤销。`,
      { title: "放弃草稿？", confirmLabel: "放弃草稿", danger: true },
    );
    if (!ok) return;
    onDiscard(targets);
  };

  if (paths.length === 0) {
    return (
      <EmptyState
        title="工作区干净"
        hint="在「文件」里打开并修改文件，改动会先暂存在本地，确认后再提交到当前分支。"
      />
    );
  }

  const columns: Column<string>[] = [
    {
      key: "select",
      head: "选",
      width: "44px",
      render: (path) => (
        <input
          type="checkbox"
          checked={!!selected[path]}
          aria-label={`选择 ${path}`}
          onChange={(e) => setSelected((prev) => ({ ...prev, [path]: e.target.checked }))}
        />
      ),
    },
    {
      key: "kind",
      head: "类型",
      width: "70px",
      render: (path) => {
        const kind = changes[path].kind;
        return (
          <Badge tone={kind === "add" ? "ok" : kind === "delete" ? "danger" : "accent"}>
            {kind === "add" ? "新增" : kind === "delete" ? "删除" : "修改"}
          </Badge>
        );
      },
    },
    {
      key: "path",
      head: "路径",
      render: (path) => (
        <button type="button" className="ed-link-btn" onClick={() => onOpen(path)}>
          <code className="k-mono">{path}</code>
        </button>
      ),
    },
    {
      key: "stat",
      head: "差异",
      width: "90px",
      render: (path) => {
        const change = changes[path];
        const diff = diffText(change.base, change.kind === "delete" ? "" : change.content);
        return (
          <span className="ed-diff-stat">
            <span className="ed-plus">+{diff.additions}</span>
            <span className="ed-minus">-{diff.deletions}</span>
          </span>
        );
      },
    },
    {
      key: "diff",
      head: "",
      width: "70px",
      render: (path) => (
        <Button size="sm" variant="ghost" onClick={() => setDiffPath(path)}>差异</Button>
      ),
    },
  ];

  const diffChange = diffPath ? changes[diffPath] : null;

  return (
    <div className="k-stack">
      {readOnly && <p className="k-small k-danger-text">当前 ref 不是分支，无法提交。请切换到分支。</p>}

      {/* 提交条常驻面板顶部（sticky）：列表再长，提交按钮也始终可见。 */}
      <Card className="ed-commit-card">
        <Field label="提交说明" hint={`${message.length}/${MESSAGE_MAX} 字 · 提交会一次性生成一个新的 commit，并触发默认分支的站点构建。`}>
          <Textarea
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="描述这次改动…"
            rows={2}
            maxLength={MESSAGE_MAX}
            disabled={readOnly || busy}
          />
        </Field>
        <div className="k-row-tight ed-commit-actions">
          <Button variant="primary" onClick={() => void commit()} disabled={readOnly || busy || chosen.length === 0}>
            {busy ? "提交中…" : `提交 ${chosen.length} 个变更`}
          </Button>
          <Button onClick={() => void discard()} disabled={busy}>
            放弃{chosen.length ? "所选" : "全部"}草稿
          </Button>
          <span className="k-grow" />
          <Button size="sm" variant="ghost" onClick={() => setSelected(Object.fromEntries(paths.map((p) => [p, true])))}>全选</Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected({})}>全不选</Button>
        </div>
        <p className="k-small k-muted">
          本地变更 {paths.length} · 修改 {stats.modified} · 新增 {stats.added} · 删除 {stats.deleted}
        </p>
      </Card>

      <DataTable columns={columns} rows={paths} rowKey={(path) => path} />

      <Dialog open={!!diffPath} onClose={() => setDiffPath(null)} label="本地差异" wide>
        <h3 className="k-dialog-title k-mono">{diffPath}</h3>
        {diffChange && (
          <LocalDiffView
            diff={diffText(diffChange.base, diffChange.kind === "delete" ? "" : diffChange.content)}
            empty="与当前版本一致。"
          />
        )}
        <div className="k-dialog-actions">
          <Button onClick={() => setDiffPath(null)}>关闭</Button>
        </div>
      </Dialog>
    </div>
  );
}