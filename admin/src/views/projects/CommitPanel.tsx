import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { api, type Project, type ProjectFile } from "../../api";
import { draftKey, removeChanges, type ChangeMap } from "@shared/lib/drafts";
import type { BusyLock, GenRef, SetMessage } from "./common";

export interface CommitPanelProps {
  selected: Project;
  selectedRef: MutableRefObject<Project | null>;
  branchRef: MutableRefObject<string>;
  dir: string;
  changes: ChangeMap;
  commitMessage: string;
  setCommitMessage: (value: string) => void;
  commitError: string;
  commitNotice: string;
  setCommitError: SetMessage;
  setCommitNotice: SetMessage;
  commitBusy: BusyLock;
  setChanges: Dispatch<SetStateAction<ChangeMap>>;
  setFile: Dispatch<SetStateAction<ProjectFile | null>>;
  setDraftPath: (value: string) => void;
  setContent: (value: string) => void;
  fileGen: GenRef;
  loadTree: (project: Project, ref: string, path: string) => Promise<void>;
  loadCommits: (project: Project, ref: string, append?: boolean) => Promise<void>;
  refreshProjects: () => Promise<void>;
  setError: SetMessage;
  setNotice: SetMessage;
}

/** 待提交更改列表＋提交信息＋提交按钮；就地 commitError/commitNotice 反馈。 */
export function CommitPanel({
  selected,
  selectedRef,
  branchRef,
  dir,
  changes,
  commitMessage,
  setCommitMessage,
  commitError,
  commitNotice,
  setCommitError,
  setCommitNotice,
  commitBusy,
  setChanges,
  setFile,
  setDraftPath,
  setContent,
  fileGen,
  loadTree,
  loadCommits,
  refreshProjects,
  setError,
  setNotice,
}: CommitPanelProps) {
  const deletedPaths = Object.keys(changes).filter((path) => changes[path].kind === "delete");
  const stagedPaths = Object.keys(changes).filter((path) => changes[path].kind !== "delete");
  const pendingCount = stagedPaths.length + deletedPaths.length;

  async function commitProject() {
    const paths = [...deletedPaths, ...stagedPaths];
    if (paths.length === 0) return;
    // 载荷形状与编辑器 ProjectShell 一致：删除项 { path, delete: true }，其余 { path, content }。
    const payload = paths.map((path) => {
      const change = changes[path];
      return change.kind === "delete"
        ? { path, delete: true }
        : { path, content: change.content };
    });
    const project = selected;
    const targetBranch = branchRef.current;
    const targetDir = dir;
    await commitBusy.run(async () => {
      setError("");
      setNotice("");
      setCommitError("");
      setCommitNotice("");
      try {
        const result = await api.commitProjectChanges(project.id, {
          ref: targetBranch,
          message: commitMessage || undefined,
          changes: payload,
        });
        // 无论期间是否切换项目 / 分支，都先把发起时那个草稿桶里本次提交的路径
        // 清掉并立即落盘（removeChanges 直接操作存储，不碰当前工作区状态）。
        removeChanges(draftKey(project.id, targetBranch), paths);
        if (selectedRef.current?.id !== project.id) {
          // 提交期间已切换项目：只提示结果，不再改动上一个项目的工作区状态。
          setCommitNotice(
            `已提交 ${result.item.commit.slice(0, 7)}，共 ${result.item.paths.length} 个文件`,
          );
          return;
        }
        if (branchRef.current === targetBranch) {
          // 函数式更新：提交期间新产生的其他路径草稿要保留。
          setChanges((current) => {
            const rest = { ...current };
            for (const path of paths) delete rest[path];
            return rest;
          });
        }
        setCommitMessage("");
        fileGen.current += 1;
        setFile(null);
        setDraftPath("");
        setContent("");
        setCommitNotice(
          `已提交 ${result.item.commit.slice(0, 7)}，共 ${result.item.paths.length} 个文件`,
        );
        // 提交已经成功，后续刷新失败只写顶部全局错误，不覆盖面板里的成功提示。
        await loadTree(project, targetBranch, targetDir).catch((e) =>
          setError((e as Error).message),
        );
        await loadCommits(project, targetBranch).catch((e) =>
          setError((e as Error).message),
        );
        await refreshProjects();
      } catch (e) {
        // 错误必须显示在工作区面板内，全局 error 在页面顶部，用户看不到。
        setCommitError((e as Error).message || "提交失败，请重试");
      }
    });
  }

  return (
    <div className="project-commit-panel">
      <div className="project-commit-head">
        <div>
          <span className="project-commit-kicker">Commit</span>
          <strong>项目提交</strong>
        </div>
        <span className="project-commit-count">{pendingCount}</span>
      </div>
      <textarea
        value={commitMessage}
        onChange={(e) => setCommitMessage(e.target.value)}
        rows={3}
        placeholder="提交说明（可选，留空自动生成）"
      />
      <ul className="project-pending-list">
        {deletedPaths.map((path) => (
          <li key={`delete-${path}`}>
            <span className="pending-badge pending-delete">删除</span>
            <code>{path}</code>
          </li>
        ))}
        {stagedPaths.map((path) => (
          <li key={`edit-${path}`}>
            <span className="pending-badge">{changes[path].kind === "add" ? "新增" : "修改"}</span>
            <code>{path}</code>
          </li>
        ))}
        {pendingCount === 0 && (
          <li className="hint">编辑文件、删除或重命名后会出现在这里。</li>
        )}
      </ul>
      <button
        type="button"
        className="project-commit-button"
        onClick={() => void commitProject()}
        disabled={commitBusy.busy || pendingCount === 0}
      >
        {commitBusy.busy
          ? "提交中…"
          : `提交 ${pendingCount > 0 ? `${pendingCount} 个文件` : "项目更改"}`}
      </button>
      {commitError && (
        <p className="project-commit-feedback error" role="alert">
          {commitError}
        </p>
      )}
      {commitNotice && (
        <p className="project-commit-feedback notice" role="status">
          {commitNotice}
        </p>
      )}
    </div>
  );
}