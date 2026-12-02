import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { Project, ProjectDirItem, ProjectFile, PrFileDiff, PullRequest } from "../../api";
import type { ChangeMap } from "@shared/lib/drafts";
import type { useBusy } from "@shared/hooks/useBusy";
import { Badge } from "@shared/ui/surfaces";

/** useBusy 返回的锁：busy 供按钮禁用，run 防连点。 */
export type BusyLock = ReturnType<typeof useBusy>;
/** 代际守卫 ref：异步响应回来比对，不一致就丢弃。 */
export type GenRef = MutableRefObject<number>;

/** 12 组动作锁集中在主视图：面板卸载重挂也不会让在途动作被重复触发。 */
export type Locks = {
  form: BusyLock;
  project: BusyLock;
  branch: BusyLock;
  commit: BusyLock;
  loadMore: BusyLock;
  revert: BusyLock;
  prCreate: BusyLock;
  prComment: BusyLock;
  prAction: BusyLock;
  discussionCreate: BusyLock;
  discussionComment: BusyLock;
  discussionAction: BusyLock;
};

export type WorkspaceTab =
  | "files"
  | "changes"
  | "history"
  | "branches"
  | "prs"
  | "discussions"
  | "workflows";

/** 工作区上下文：主视图持有全部跨面板状态，面板只消费这一个对象。 */
export type Workspace = {
  project: Project;
  branch: string;
  branches: string[];
  /** 分支下拉重建令牌：确认框里点「取消」后让受控 select 回到真实分支。 */
  branchSelectKey: number;
  dir: string;
  items: ProjectDirItem[];
  treeLoading: boolean;
  changes: ChangeMap;
  setChanges: Dispatch<SetStateAction<ChangeMap>>;
  commitMessage: string;
  setCommitMessage: (value: string) => void;
  file: ProjectFile | null;
  setFile: Dispatch<SetStateAction<ProjectFile | null>>;
  draftPath: string;
  setDraftPath: (value: string) => void;
  content: string;
  setContent: (value: string) => void;
  svgPreviewOn: boolean;
  setSvgPreviewOn: Dispatch<SetStateAction<boolean>>;
  selectedRef: MutableRefObject<Project | null>;
  branchRef: MutableRefObject<string>;
  fileGen: GenRef;
  detailGen: GenRef;
  /** 切项目 / 切分支时递增：各详情面板据此关闭详情并清就地错误。 */
  detailResetToken: number;
  loadTree: (project: Project, ref: string, path: string) => Promise<void>;
  refreshProjects: () => void;
  switchBranch: (next: string) => Promise<void>;
  setBranches: Dispatch<SetStateAction<string[]>>;
  setBranch: (value: string) => void;
  openFile: (path: string) => Promise<void>;
  closeEditor: () => void;
  gotoTab: (tab: WorkspaceTab) => void;
};

/** 提交历史每次加载的页大小。 */
export const COMMIT_PAGE = 100;

export const PR_STATUS_LABEL: Record<PullRequest["status"], string> = {
  open: "开放",
  merged: "已合并",
  closed: "已关闭",
};

export const PR_STATUS_TONE: Record<PullRequest["status"], "ok" | "accent" | "neutral"> = {
  open: "ok",
  merged: "accent",
  closed: "neutral",
};

export const CHANGE_KIND_LABEL: Record<"add" | "modify" | "delete", string> = {
  add: "新增",
  modify: "修改",
  delete: "删除",
};

export const CHANGE_KIND_TONE: Record<"add" | "modify" | "delete", "ok" | "warn" | "danger"> = {
  add: "ok",
  modify: "warn",
  delete: "danger",
};

export function formatTime(value: string): string {
  return new Date(value).toLocaleString();
}

export function firstLine(value: string): string {
  return value.split("\n")[0] || "(无提交信息)";
}

/** PR / 提交 / 分支对比共用的行级差异展示（k- token 内联样式，无旧 class）。 */
export function DiffView({ files }: { files: PrFileDiff[] }) {
  if (files.length === 0) {
    return <p className="k-muted k-small">没有文件差异。</p>;
  }
  return (
    <div className="k-stack" style={{ gap: "var(--k-space-3)" }}>
      {files.map((file) => (
        <div
          key={file.path}
          style={{
            border: "1px solid var(--k-border)",
            borderRadius: "var(--k-r-md)",
            overflow: "hidden",
          }}
        >
          <div
            className="k-spread"
            style={{ padding: "8px 12px", background: "var(--k-surface-2)" }}
          >
            <span className="k-row-tight" style={{ minWidth: 0 }}>
              <Badge tone={CHANGE_KIND_TONE[file.status]}>{CHANGE_KIND_LABEL[file.status]}</Badge>
              <code className="k-small k-truncate">{file.path}</code>
            </span>
            <span className="k-small k-mono">
              <span style={{ color: "var(--k-ok)" }}>+{file.additions}</span>{" "}
              <span style={{ color: "var(--k-danger)" }}>-{file.deletions}</span>
            </span>
          </div>
          {file.truncated ? (
            <p className="k-muted k-small" style={{ padding: "8px 12px" }}>
              文件过大或不是文本，未显示行级差异。
            </p>
          ) : file.hunks.length === 0 ? (
            <p className="k-muted k-small" style={{ padding: "8px 12px" }}>
              没有可见的行级变化。
            </p>
          ) : (
            file.hunks.map((hunk, hunkIndex) => (
              <div key={hunkIndex}>
                <div
                  className="k-xs k-muted k-mono"
                  style={{ padding: "4px 12px", background: "var(--k-surface-2)" }}
                >
                  {hunk.header}
                </div>
                <div style={{ overflowX: "auto" }}>
                  {hunk.lines.map((line, lineIndex) => (
                    <div
                      key={lineIndex}
                      className="k-mono k-xs"
                      style={{
                        display: "grid",
                        gridTemplateColumns: "4ch 4ch 2ch minmax(max-content, 1fr)",
                        gap: "0 6px",
                        padding: "0 12px",
                        whiteSpace: "pre",
                        background:
                          line.kind === "add"
                            ? "var(--k-ok-soft)"
                            : line.kind === "del"
                              ? "var(--k-danger-soft)"
                              : undefined,
                      }}
                    >
                      <span className="k-faint" style={{ textAlign: "right" }}>
                        {line.old_line ?? ""}
                      </span>
                      <span className="k-faint" style={{ textAlign: "right" }}>
                        {line.new_line ?? ""}
                      </span>
                      <span>{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
                      <span>{line.text || " "}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      ))}
    </div>
  );
}

export type CommentLike = {
  id: string;
  author_name: string;
  body: string;
  created_at: string;
};

/** PR 与讨论共用的评论列表。 */
export function CommentList({ comments }: { comments: CommentLike[] }) {
  if (comments.length === 0) {
    return <p className="k-muted k-small">还没有评论。</p>;
  }
  return (
    <div className="k-stack" style={{ gap: "var(--k-space-2)" }}>
      {comments.map((comment) => (
        <div
          key={comment.id}
          style={{
            background: "var(--k-surface-2)",
            borderRadius: "var(--k-r-md)",
            padding: "10px 12px",
          }}
        >
          <div className="k-xs k-faint">
            {comment.author_name} · {formatTime(comment.created_at)}
          </div>
          <p className="k-small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {comment.body}
          </p>
        </div>
      ))}
    </div>
  );
}