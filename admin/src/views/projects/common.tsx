import type { CSSProperties, Dispatch, MutableRefObject, ReactNode, SetStateAction } from "react";
import type { Project, ProjectDirItem, ProjectFile, PrFileDiff, PullRequest } from "../../lib/api";
import type { ChangeMap } from "../../lib/drafts";
import { Badge, Skeleton } from "../../ui/primitives";
import type { BusyLock } from "./hooks";

export type { BusyLock } from "./hooks";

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
  /** 同步分支名：state 与 branchRef 一起更新（当前分支被删后回默认分支用）。 */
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

export const PR_STATUS_TONE: Record<PullRequest["status"], "ok" | "accent" | ""> = {
  open: "ok",
  merged: "accent",
  closed: "",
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

const ellipsis: CSSProperties = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  minWidth: 0,
};

/** PR / 提交 / 分支对比共用的行级差异展示。 */
export function DiffView({ files }: { files: PrFileDiff[] }) {
  if (files.length === 0) {
    return <p style={{ color: "var(--muted)", fontSize: 13, margin: 0 }}>没有文件差异。</p>;
  }
  return (
    <div style={{ display: "grid", gap: 12 }}>
      {files.map((file) => (
        <div
          key={file.path}
          style={{ border: "1px solid var(--border)", borderRadius: "var(--r)", overflow: "hidden", background: "var(--panel)" }}
        >
          <div className="spread" style={{ padding: "8px 12px", background: "var(--panel2)", fontSize: 13 }}>
            <span className="row-tight" style={{ minWidth: 0 }}>
              <Badge tone={CHANGE_KIND_TONE[file.status]}>{CHANGE_KIND_LABEL[file.status]}</Badge>
              <code style={{ fontFamily: "var(--font-mono)", fontSize: 12, ...ellipsis }}>{file.path}</code>
            </span>
            <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, flex: "none" }}>
              <span style={{ color: "var(--ok)" }}>+{file.additions}</span>{" "}
              <span style={{ color: "var(--danger)" }}>-{file.deletions}</span>
            </span>
          </div>
          {file.truncated ? (
            <p style={{ color: "var(--muted)", fontSize: 13, margin: 0, padding: "8px 12px" }}>
              文件过大或不是文本，未显示行级差异。
            </p>
          ) : file.hunks.length === 0 ? (
            <p style={{ color: "var(--muted)", fontSize: 13, margin: 0, padding: "8px 12px" }}>没有可见的行级变化。</p>
          ) : (
            file.hunks.map((hunk, hunkIndex) => (
              <div key={hunkIndex}>
                <div
                  style={{
                    padding: "4px 12px",
                    background: "var(--panel2)",
                    fontFamily: "var(--font-mono)",
                    fontSize: 11,
                    color: "var(--muted)",
                  }}
                >
                  {hunk.header}
                </div>
                <div style={{ overflowX: "auto" }}>
                  {hunk.lines.map((line, lineIndex) => (
                    <div
                      key={lineIndex}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "4ch 4ch 2ch minmax(max-content, 1fr)",
                        gap: "0 6px",
                        padding: "0 12px",
                        whiteSpace: "pre",
                        fontFamily: "var(--font-mono)",
                        fontSize: 12,
                        lineHeight: 1.6,
                        background:
                          line.kind === "add" ? "var(--ok-bg)" : line.kind === "del" ? "var(--danger-bg)" : undefined,
                      }}
                    >
                      <span style={{ color: "var(--faint)", textAlign: "right" }}>{line.old_line ?? ""}</span>
                      <span style={{ color: "var(--faint)", textAlign: "right" }}>{line.new_line ?? ""}</span>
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
    return <p style={{ color: "var(--muted)", fontSize: 13, margin: 0 }}>还没有评论。</p>;
  }
  return (
    <div style={{ display: "grid", gap: 8 }}>
      {comments.map((comment) => (
        <div key={comment.id} style={{ background: "var(--panel2)", borderRadius: "var(--r)", padding: "10px 12px" }}>
          <div style={{ fontSize: 11, color: "var(--faint)" }}>
            {comment.author_name} · {formatTime(comment.created_at)}
          </div>
          <p style={{ margin: 0, fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{comment.body}</p>
        </div>
      ))}
    </div>
  );
}

/* ============ 表格 ============ */
export type Column<T> = {
  key: string;
  head: ReactNode;
  width?: string;
  align?: "left" | "right";
  render: (row: T) => ReactNode;
};

/** 满高内滚 DataTable：th 吸顶；行可点击；加载 / 空态就位。 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  loading = false,
  empty,
  onRowClick,
  style,
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  loading?: boolean;
  empty: ReactNode;
  onRowClick?: (row: T) => void;
  style?: CSSProperties;
}) {
  const cellStyle = (c: Column<T>): CSSProperties | undefined =>
    c.align === "right" ? { textAlign: "right", width: c.width } : c.width ? { width: c.width } : undefined;
  return (
    <div className="tbl-wrap" style={style}>
      <table className="tbl">
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} style={cellStyle(column)}>
                {column.head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={rowKey(row)}
              style={onRowClick ? { cursor: "pointer" } : undefined}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
            >
              {columns.map((column) => (
                <td key={column.key} style={cellStyle(column)}>{column.render(row)}</td>
              ))}
            </tr>
          ))}
          {loading && rows.length === 0 && (
            <tr>
              <td colSpan={columns.length}>
                <Skeleton rows={4} />
              </td>
            </tr>
          )}
          {!loading && rows.length === 0 && (
            <tr>
              <td colSpan={columns.length} className="tbl-empty">
                {empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
