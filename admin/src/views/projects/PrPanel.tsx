import { useEffect, useLayoutEffect, useState, type FormEvent, type MutableRefObject } from "react";
import { api, type PrDetail, type Project, type PullRequest } from "../../api";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { DiffList, formatTime, PR_STATUS_LABEL, type BusyLock, type GenRef, type SetMessage } from "./common";

export interface PrPanelProps {
  selected: Project;
  branches: string[];
  prTitle: string;
  setPrTitle: (value: string) => void;
  prBody: string;
  setPrBody: (value: string) => void;
  prSource: string;
  setPrSource: (value: string) => void;
  prTarget: string;
  setPrTarget: (value: string) => void;
  prComment: string;
  setPrComment: (value: string) => void;
  prCreateBusy: BusyLock;
  prCommentBusy: BusyLock;
  prActionBusy: BusyLock;
  detailGen: GenRef;
  prListGen: GenRef;
  selectedRef: MutableRefObject<Project | null>;
  /** 切项目 / 切分支时递增：清空详情与就地错误（列表保留）。 */
  detailResetToken: number;
  setError: SetMessage;
  setNotice: SetMessage;
}

/** PR 列表 / 详情 / 新建 / 评论 / 合并 / 关闭。 */
export function PrPanel({
  selected,
  branches,
  prTitle,
  setPrTitle,
  prBody,
  setPrBody,
  prSource,
  setPrSource,
  prTarget,
  setPrTarget,
  prComment,
  setPrComment,
  prCreateBusy,
  prCommentBusy,
  prActionBusy,
  detailGen,
  prListGen,
  selectedRef,
  detailResetToken,
  setError,
  setNotice,
}: PrPanelProps) {
  const confirm = useConfirm();
  const [prs, setPrs] = useState<PullRequest[]>([]);
  const [prDetail, setPrDetail] = useState<PrDetail | null>(null);
  const [selectedPr, setSelectedPr] = useState<number | null>(null);
  // 详情面板内的就地错误：全局 error 在页面顶部，滚到详情后看不到。
  const [prError, setPrError] = useState("");

  // 进入 PR 选项卡（组件挂载）时拉一次列表，等价于原 switchRightTab("prs") 的加载。
  useEffect(() => {
    void loadPrs(selected).catch((e) => setError((e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切分支 / 切项目时关闭已打开的详情；layout effect 在绘制前完成，避免闪旧值。
  useLayoutEffect(() => {
    setPrDetail(null);
    setSelectedPr(null);
    setPrError("");
  }, [detailResetToken]);

  async function loadPrs(project: Project) {
    const gen = ++prListGen.current;
    const result = await api.prs(project.id);
    // 项目已切换或已有更新的 PR 列表请求：丢弃陈旧响应。
    if (gen !== prListGen.current || selectedRef.current?.id !== project.id) return;
    setPrs(result.items);
  }

  async function openPr(number: number) {
    const project = selected;
    const gen = ++detailGen.current;
    try {
      const result = await api.prDetail(project.id, number);
      if (gen !== detailGen.current || selectedRef.current?.id !== project.id) return;
      setPrDetail(result.item);
      setSelectedPr(number);
      setPrComment("");
      setPrError("");
      setError("");
    } catch (e) {
      if (gen !== detailGen.current) return;
      setPrError((e as Error).message);
    }
  }

  async function createPr(event: FormEvent) {
    event.preventDefault();
    const project = selected;
    await prCreateBusy.run(async () => {
      setError("");
      setNotice("");
      try {
        const result = await api.createPr(project.id, {
          title: prTitle,
          body: prBody,
          source_branch: prSource,
          target_branch: prTarget,
        });
        if (selectedRef.current?.id !== project.id) return;
        setPrTitle("");
        setPrBody("");
        setNotice(`PR #${result.item.number} 已创建`);
        await loadPrs(project);
        await openPr(result.item.number);
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  async function commentPr(event: FormEvent) {
    event.preventDefault();
    if (selectedPr === null) return;
    const project = selected;
    const number = selectedPr;
    await prCommentBusy.run(async () => {
      setError("");
      try {
        await api.addPrComment(project.id, number, prComment);
        if (selectedRef.current?.id !== project.id) return;
        setPrComment("");
        await openPr(number);
      } catch (e) {
        setPrError((e as Error).message);
      }
    });
  }

  async function mergePr() {
    if (!prDetail) return;
    // 详情可能属于上一个项目：先确认它仍属于当前项目，再动手。
    if (prDetail.project_id !== selected.id) {
      setError("项目已切换，请重新打开该详情");
      return;
    }
    // 服务端按 merge-base 做三方合并，冲突时直接拒绝；前端先拦下，
    // 别让用户点一个注定失败、还以为会丢数据的按钮。
    if (prDetail.conflicts?.length) {
      setError(
        `无法合并：以下文件在两侧都有不同改动，请先把 ${prDetail.target_branch} 合并到 ${prDetail.source_branch} 后重试：${prDetail.conflicts.join("、")}`,
      );
      return;
    }
    const project = selected;
    const detail = prDetail;
    const warning = detail.is_fast_forward
      ? ""
      : "\n\n这不是快进合并：服务端会生成双亲 merge commit，并逐文件三方合并，两侧改动都会保留。";
    await prActionBusy.run(async () => {
      if (
        !(await confirm(`合并 PR #${detail.number} 到 ${detail.target_branch}？${warning}`, {
          title: "合并 Pull Request",
          confirmLabel: "合并",
        }))
      ) {
        return;
      }
      setError("");
      setNotice("");
      setPrError("");
      try {
        const result = await api.mergePr(project.id, detail.number);
        const message =
          result.item.target_branch === project.default_branch
            ? `已合并到 ${result.item.target_branch}，并触发整站编译`
            : `已合并到 ${result.item.target_branch}`;
        setNotice(message);
        // 合并期间已切换项目：只提示结果，不再刷新上一个项目的 PR 列表。
        if (selectedRef.current?.id !== project.id) return;
        await loadPrs(project);
        await openPr(detail.number);
      } catch (e) {
        setPrError((e as Error).message || "合并失败，请重试");
      }
    });
  }

  async function closePr() {
    if (!prDetail) return;
    if (prDetail.project_id !== selected.id) {
      setError("项目已切换，请重新打开该详情");
      return;
    }
    const project = selected;
    const detail = prDetail;
    await prActionBusy.run(async () => {
      setError("");
      setNotice("");
      setPrError("");
      try {
        await api.closePr(project.id, detail.number);
        setNotice(`PR #${detail.number} 已关闭`);
        if (selectedRef.current?.id !== project.id) return;
        await loadPrs(project);
        await openPr(detail.number);
      } catch (e) {
        setPrError((e as Error).message || "关闭失败，请重试");
      }
    });
  }

  return (
    <div className="collab-layout">
      <div className="collab-list">
        <form className="collab-create" onSubmit={createPr}>
          <h4>新建 Pull Request</h4>
          <label>
            标题
            <input
              value={prTitle}
              onChange={(e) => setPrTitle(e.target.value)}
              required
            />
          </label>
          <label>
            说明
            <textarea
              value={prBody}
              onChange={(e) => setPrBody(e.target.value)}
              rows={3}
            />
          </label>
          <div className="row">
            <label>
              来源分支
              <select value={prSource} onChange={(e) => setPrSource(e.target.value)}>
                {branches.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              目标分支
              <select value={prTarget} onChange={(e) => setPrTarget(e.target.value)}>
                {branches.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <button
            type="submit"
            disabled={prCreateBusy.busy || !prTitle.trim() || prSource === prTarget}
          >
            {prCreateBusy.busy ? "创建中…" : "创建"}
          </button>
        </form>

        <ul className="collab-items">
          {prs.map((pr) => (
            <li key={pr.id}>
              <button
                type="button"
                className={selectedPr === pr.number ? "active" : ""}
                onClick={() => void openPr(pr.number)}
              >
                <span>
                  #{pr.number} {pr.title}
                </span>
                <small>
                  {PR_STATUS_LABEL[pr.status]} · {pr.source_branch} → {pr.target_branch}
                </small>
                <small>
                  {pr.author_name} · {formatTime(pr.created_at)}
                </small>
              </button>
            </li>
          ))}
          {prs.length === 0 && <li className="hint">暂无 Pull Request。</li>}
        </ul>
      </div>

      <div className="collab-detail">
        {prError && (
          <p className="error" role="alert">
            {prError}
          </p>
        )}
        {!prDetail ? (
          <p className="hint">选择一个 PR 查看详情。</p>
        ) : (
          <>
            <div className="collab-detail-head">
              <h4>
                #{prDetail.number} {prDetail.title}
              </h4>
              <span className={`pill status-${prDetail.status}`}>
                {PR_STATUS_LABEL[prDetail.status]}
              </span>
            </div>
            <p className="hint">
              {prDetail.source_branch} → {prDetail.target_branch} ·{" "}
              {prDetail.author_name} · {formatTime(prDetail.created_at)}
              {prDetail.merged_at
                ? ` · 合并于 ${formatTime(prDetail.merged_at)}`
                : ""}
            </p>
            {prDetail.body && <p className="collab-body">{prDetail.body}</p>}

            <div className="row align">
              <button
                type="button"
                onClick={() => void mergePr()}
                disabled={
                  prActionBusy.busy ||
                  prDetail.status !== "open" ||
                  !prDetail.mergeable
                }
              >
                {prActionBusy.busy ? "处理中…" : "合并"}
              </button>
              <button
                type="button"
                onClick={() => void closePr()}
                disabled={prActionBusy.busy || prDetail.status !== "open"}
              >
                关闭
              </button>
            </div>
            {prDetail.status === "open" && !prDetail.mergeable && (
              <p className="hint">
                {prDetail.conflicts?.length
                  ? `存在冲突，无法合并：${prDetail.conflicts.join("、")}。请先把 ${prDetail.target_branch} 合并到 ${prDetail.source_branch}。`
                  : "来源分支或目标分支不存在，无法合并。"}
              </p>
            )}
            {prDetail.status === "open" && prDetail.mergeable && (
              <p className="hint">
                {prDetail.is_fast_forward
                  ? "可以快进合并，目标分支不会丢失改动。"
                  : "不是快进合并：会生成双亲 merge commit，并逐文件三方合并，两侧改动都会保留。"}
                {prDetail.merge_base
                  ? ` 合并基点 ${prDetail.merge_base.slice(0, 8)}。`
                  : " 两个分支没有共同历史。"}
              </p>
            )}

            <h5>文件差异</h5>
            <DiffList files={prDetail.files} />

            <h5>评论</h5>
            <ul className="comment-list">
              {prDetail.comments.map((comment) => (
                <li key={comment.id}>
                  <div className="comment-meta">
                    {comment.author_name} · {formatTime(comment.created_at)}
                  </div>
                  <p className="collab-body">{comment.body}</p>
                </li>
              ))}
              {prDetail.comments.length === 0 && (
                <li className="hint">还没有评论。</li>
              )}
            </ul>
            <form onSubmit={commentPr} className="comment-form">
              <textarea
                value={prComment}
                onChange={(e) => setPrComment(e.target.value)}
                rows={3}
                placeholder="发表评论"
              />
              <button type="submit" disabled={prCommentBusy.busy || !prComment.trim()}>
                {prCommentBusy.busy ? "发表中…" : "发表评论"}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}