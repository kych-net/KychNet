import { useLayoutEffect, useState, type MutableRefObject, type ReactNode } from "react";
import { api, type CommitDetail, type CommitSummary, type Project } from "../../api";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { COMMIT_PAGE, DiffList, firstLine, formatTime, type BusyLock, type GenRef, type SetMessage } from "./common";

export interface HistoryPanelProps {
  selected: Project;
  branch: string;
  dir: string;
  commits: CommitSummary[];
  commitsOffset: number;
  /** 提交列表刷新成功后递增：清空已打开的提交详情（与原 loadCommits 行为一致）。 */
  commitsToken: number;
  /** 切项目 / 切分支时递增：清空详情及其就地错误。 */
  detailResetToken: number;
  loadMoreBusy: BusyLock;
  revertBusy: BusyLock;
  detailGen: GenRef;
  selectedRef: MutableRefObject<Project | null>;
  branchRef: MutableRefObject<string>;
  loadCommits: (project: Project, ref: string, append?: boolean) => Promise<void>;
  loadTree: (project: Project, ref: string, path: string) => Promise<void>;
  refreshProjects: () => Promise<void>;
  setError: SetMessage;
  setNotice: SetMessage;
  /** 分支管理卡片（BranchManager），由主视图接线后插入左列。 */
  branchSlot: ReactNode;
}

/** 提交历史＋加载更多＋提交详情＋还原。 */
export function HistoryPanel({
  selected,
  branch,
  dir,
  commits,
  commitsOffset,
  commitsToken,
  detailResetToken,
  loadMoreBusy,
  revertBusy,
  detailGen,
  selectedRef,
  branchRef,
  loadCommits,
  loadTree,
  refreshProjects,
  setError,
  setNotice,
  branchSlot,
}: HistoryPanelProps) {
  const confirm = useConfirm();
  const [commitDetail, setCommitDetail] = useState<CommitDetail | null>(null);
  const [selectedCommit, setSelectedCommit] = useState<string | null>(null);
  // 详情面板内的就地错误：全局 error 在页面顶部，滚到详情后看不到。
  const [commitDetailError, setCommitDetailError] = useState("");
  // 打开当前提交详情时所属的项目：切换项目后据此拒绝误操作。
  const [commitDetailProject, setCommitDetailProject] = useState<string | null>(null);

  // 列表刷新（含加载更多）后关闭已打开的详情；用 layout effect 在绘制前完成，避免闪旧值。
  useLayoutEffect(() => {
    setCommitDetail(null);
    setSelectedCommit(null);
  }, [commitsToken]);
  useLayoutEffect(() => {
    setCommitDetail(null);
    setSelectedCommit(null);
    setCommitDetailError("");
    setCommitDetailProject(null);
  }, [detailResetToken]);

  async function loadMoreCommits() {
    await loadMoreBusy.run(async () => {
      try {
        await loadCommits(selected, branch, true);
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  async function openCommit(oid: string) {
    const project = selected;
    const gen = ++detailGen.current;
    try {
      const result = await api.commitDetail(project.id, oid);
      // 已切走（切项目 / 打开了另一条详情）：丢弃这次响应。
      if (gen !== detailGen.current || selectedRef.current?.id !== project.id) return;
      setCommitDetail(result.item);
      setSelectedCommit(oid);
      setCommitDetailProject(project.id);
      setCommitDetailError("");
      setError("");
    } catch (e) {
      if (gen !== detailGen.current) return;
      setCommitDetailError((e as Error).message);
    }
  }

  async function revertCommit() {
    if (!commitDetail) return;
    // 详情可能来自上一个项目：先确认它仍属于当前项目，再动手。
    if (commitDetailProject !== selected.id) {
      setError("项目已切换，请重新打开该详情");
      return;
    }
    const project = selected;
    const targetBranch = branchRef.current;
    const detail = commitDetail;
    await revertBusy.run(async () => {
      const short = detail.oid.slice(0, 7);
      if (
        !(await confirm(`在 ${targetBranch} 上反向应用提交 ${short}？`, {
          title: "反向应用提交",
          confirmLabel: "反向应用",
          danger: true,
        }))
      ) return;
      setError("");
      setNotice("");
      setCommitDetailError("");
      try {
        const result = await api.revertCommit(project.id, {
          ref: targetBranch,
          commit: detail.oid,
        });
        setNotice(`已生成还原提交 ${result.item.commit.slice(0, 7)}`);
        // 还原期间已切换项目：只提示结果，不再刷新上一个项目的工作区。
        if (selectedRef.current?.id !== project.id) return;
        await loadCommits(project, targetBranch);
        await loadTree(project, targetBranch, dir);
        await refreshProjects();
      } catch (e) {
        setCommitDetailError((e as Error).message || "还原失败，请重试");
      }
    });
  }

  return (
    <div className="collab-layout">
      <div className="collab-list">
        {branchSlot}

        <ul className="collab-items">
          {commits.map((commit) => (
            <li key={commit.oid}>
              <button
                type="button"
                className={selectedCommit === commit.oid ? "active" : ""}
                onClick={() => void openCommit(commit.oid)}
              >
                <span>{firstLine(commit.message)}</span>
                <small>
                  {commit.oid.slice(0, 8)} · {commit.author_name} ·{" "}
                  {formatTime(commit.committed_at)}
                </small>
              </button>
            </li>
          ))}
          {commits.length === 0 && <li className="hint">暂无提交。</li>}
        </ul>
        {commits.length > 0 &&
          commits.length === commitsOffset &&
          commits.length % COMMIT_PAGE === 0 && (
            <button
              type="button"
              className="collab-load-more"
              onClick={() => void loadMoreCommits()}
              disabled={loadMoreBusy.busy}
            >
              加载更多
            </button>
          )}
      </div>

      <div className="collab-detail">
        {commitDetailError && (
          <p className="error" role="alert">
            {commitDetailError}
          </p>
        )}
        {!commitDetail ? (
          <p className="hint">选择一个提交查看详情。</p>
        ) : (
          <>
            <div className="collab-detail-head">
              <h4>{firstLine(commitDetail.message)}</h4>
              <span className="pill">{commitDetail.oid.slice(0, 8)}</span>
            </div>
            <p className="hint">
              {commitDetail.author_name} · {formatTime(commitDetail.committed_at)} ·
              父提交{" "}
              {commitDetail.parent_oid
                ? commitDetail.parent_oid.slice(0, 8)
                : "无（根提交）"}
            </p>
            <pre className="commit-message">{commitDetail.message}</pre>
            <div className="row align">
              <button
                type="button"
                onClick={() => void revertCommit()}
                disabled={revertBusy.busy}
              >
                还原此提交
              </button>
            </div>

            <h5>文件差异</h5>
            <DiffList files={commitDetail.files} />
          </>
        )}
      </div>
    </div>
  );
}