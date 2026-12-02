import { useState } from "react";
import { api } from "../../api";
import { draftKey, removeChanges, changeStats, type LocalChange } from "@shared/lib/drafts";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { Button, Input } from "@shared/ui/controls";
import { Badge, EmptyState } from "@shared/ui/surfaces";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { CHANGE_KIND_LABEL, CHANGE_KIND_TONE, type BusyLock, type Workspace } from "./common";

/**
 * 提交动作（文件页吸顶条与更改页共用）。
 * 载荷形状与编辑器 ProjectShell 一致：删除项 { path, delete: true }，其余 { path, content }。
 * 成功后无论期间是否切换项目 / 分支，都先清掉发起时那个草稿桶里本次提交的路径。
 */
export function useCommitProject(ws: Workspace, commitBusy: BusyLock) {
  const toast = useToast();
  const [commitError, setCommitError] = useState("");

  async function commitProject() {
    const deletedPaths = Object.keys(ws.changes).filter((p) => ws.changes[p].kind === "delete");
    const stagedPaths = Object.keys(ws.changes).filter((p) => ws.changes[p].kind !== "delete");
    const paths = [...deletedPaths, ...stagedPaths];
    if (paths.length === 0) return;
    const payload = paths.map((path) => {
      const change = ws.changes[path];
      return change.kind === "delete"
        ? { path, delete: true }
        : { path, content: change.content };
    });
    const project = ws.project;
    const targetBranch = ws.branchRef.current;
    const targetDir = ws.dir;
    const message = ws.commitMessage;
    await commitBusy.run(async () => {
      setCommitError("");
      try {
        const result = await api.commitProjectChanges(project.id, {
          ref: targetBranch,
          message: message || undefined,
          changes: payload,
        });
        // removeChanges 直接操作存储并立即落盘，不碰当前工作区状态。
        removeChanges(draftKey(project.id, targetBranch), paths);
        const summary = `已提交 ${result.item.commit.slice(0, 7)}，共 ${result.item.paths.length} 个文件`;
        if (ws.selectedRef.current?.id !== project.id) {
          // 提交期间已切换项目：只提示结果，不再改动上一个项目的工作区状态。
          toast(summary, "ok");
          return;
        }
        if (ws.branchRef.current === targetBranch) {
          // 函数式更新：提交期间新产生的其他路径草稿要保留。
          ws.setChanges((current) => {
            const rest = { ...current };
            for (const path of paths) delete rest[path];
            return rest;
          });
        }
        ws.setCommitMessage("");
        ws.closeEditor();
        toast(summary, "ok");
        // 提交已成功，后续刷新失败只单独提示，不掩盖成功结果。
        await ws.loadTree(project, targetBranch, targetDir);
        ws.refreshProjects();
      } catch (e) {
        const text = (e as Error).message || "提交失败，请重试";
        setCommitError(text);
        toast(text, "danger");
      }
    });
  }

  return { commitProject, commitError };
}

/** 更改页：待提交 DataTable（路径 / 类型 / 操作）＋提交信息＋提交按钮。 */
export function CommitPanel({ ws, commitBusy }: { ws: Workspace; commitBusy: BusyLock }) {
  const confirm = useConfirm();
  const toast = useToast();
  const { commitProject, commitError } = useCommitProject(ws, commitBusy);
  const rows = Object.values(ws.changes);
  const stats = changeStats(ws.changes);

  async function discard(change: LocalChange) {
    if (
      !(await confirm(`放弃对 ${change.path} 的本机草稿改动？此操作不可恢复。`, {
        title: "放弃改动",
        confirmLabel: "放弃",
        danger: true,
      }))
    ) {
      return;
    }
    removeChanges(draftKey(ws.project.id, ws.branch), [change.path]);
    ws.setChanges((current) => {
      const rest = { ...current };
      delete rest[change.path];
      return rest;
    });
    if (ws.draftPath === change.path) ws.closeEditor();
    toast(`已放弃 ${change.path} 的改动`, "ok");
  }

  const columns: Column<LocalChange>[] = [
    {
      key: "path",
      head: "路径",
      render: (row) => <code className="k-small">{row.path}</code>,
    },
    {
      key: "kind",
      head: "类型",
      width: "90px",
      render: (row) => <Badge tone={CHANGE_KIND_TONE[row.kind]}>{CHANGE_KIND_LABEL[row.kind]}</Badge>,
    },
    {
      key: "actions",
      head: "操作",
      width: "150px",
      render: (row) => (
        <span className="k-row-tight">
          {row.kind !== "delete" && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                ws.gotoTab("files");
                void ws.openFile(row.path);
              }}
            >
              打开
            </Button>
          )}
          <Button size="sm" variant="ghost" className="k-danger-text" onClick={() => void discard(row)}>
            放弃
          </Button>
        </span>
      ),
    },
  ];

  return (
    <div className="k-pane">
      <div className="k-pane-bar">
        <strong>待提交的更改</strong>
        <span className="k-row-tight">
          {stats.added > 0 && <Badge tone="ok">新增 {stats.added}</Badge>}
          {stats.modified > 0 && <Badge tone="warn">修改 {stats.modified}</Badge>}
          {stats.deleted > 0 && <Badge tone="danger">删除 {stats.deleted}</Badge>}
          {rows.length === 0 && <Badge>0</Badge>}
        </span>
      </div>
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.path}
        empty={
          <EmptyState
            title="没有待提交的更改"
            hint="在「文件」页编辑、删除或重命名后会出现在这里。"
          />
        }
      />
      {commitError && <ErrorState message={commitError} />}
      {/* 固定底部提交条：提交信息＋提交按钮＋待提交计数。 */}
      <div
        className="k-pane-bar"
        style={{ borderTop: "1px solid var(--k-border)", paddingTop: "var(--k-space-2)" }}
      >
        <Badge tone={rows.length > 0 ? "warn" : "neutral"}>{rows.length} 个文件待提交</Badge>
        <Input
          value={ws.commitMessage}
          onChange={(e) => ws.setCommitMessage(e.target.value)}
          placeholder="提交说明（可选，留空自动生成）"
          aria-label="提交信息"
          style={{ flex: 1, minWidth: 160 }}
        />
        <span className="k-muted k-small">
          提交到 <code>{ws.branch}</code>，成功后只清掉本次提交路径的本机草稿。
        </span>
        <Button
          variant="primary"
          onClick={() => void commitProject()}
          disabled={commitBusy.busy || rows.length === 0}
        >
          {commitBusy.busy
            ? "提交中…"
            : `提交 ${rows.length > 0 ? `${rows.length} 个文件` : "项目更改"}`}
        </Button>
      </div>
    </div>
  );
}