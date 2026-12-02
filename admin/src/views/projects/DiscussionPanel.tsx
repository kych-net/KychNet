import { useEffect, useLayoutEffect, useState, type FormEvent, type MutableRefObject } from "react";
import { api, type Discussion, type DiscussionDetail, type Project } from "../../api";
import { formatTime, type BusyLock, type GenRef, type SetMessage } from "./common";

export interface DiscussionPanelProps {
  selected: Project;
  discussionTitle: string;
  setDiscussionTitle: (value: string) => void;
  discussionBody: string;
  setDiscussionBody: (value: string) => void;
  discussionComment: string;
  setDiscussionComment: (value: string) => void;
  discussionCreateBusy: BusyLock;
  discussionCommentBusy: BusyLock;
  discussionActionBusy: BusyLock;
  detailGen: GenRef;
  discussionListGen: GenRef;
  selectedRef: MutableRefObject<Project | null>;
  /** 切项目 / 切分支时递增：清空详情与就地错误（列表保留）。 */
  detailResetToken: number;
  setError: SetMessage;
  setNotice: SetMessage;
}

/** 讨论列表 / 详情 / 新建 / 评论 / 关闭。 */
export function DiscussionPanel({
  selected,
  discussionTitle,
  setDiscussionTitle,
  discussionBody,
  setDiscussionBody,
  discussionComment,
  setDiscussionComment,
  discussionCreateBusy,
  discussionCommentBusy,
  discussionActionBusy,
  detailGen,
  discussionListGen,
  selectedRef,
  detailResetToken,
  setError,
  setNotice,
}: DiscussionPanelProps) {
  const [discussions, setDiscussions] = useState<Discussion[]>([]);
  const [discussionDetail, setDiscussionDetail] = useState<DiscussionDetail | null>(null);
  const [selectedDiscussion, setSelectedDiscussion] = useState<string | null>(null);
  // 详情面板内的就地错误：全局 error 在页面顶部，滚到详情后看不到。
  const [discussionError, setDiscussionError] = useState("");

  // 进入讨论选项卡（组件挂载）时拉一次列表，等价于原 switchMiddleTab("discussions") 的加载。
  useEffect(() => {
    void loadDiscussions(selected).catch((e) => setError((e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切分支 / 切项目时关闭已打开的详情；layout effect 在绘制前完成，避免闪旧值。
  useLayoutEffect(() => {
    setDiscussionDetail(null);
    setSelectedDiscussion(null);
    setDiscussionError("");
  }, [detailResetToken]);

  async function loadDiscussions(project: Project) {
    const gen = ++discussionListGen.current;
    const result = await api.discussions(project.id);
    if (gen !== discussionListGen.current || selectedRef.current?.id !== project.id) return;
    setDiscussions(result.items);
  }

  async function openDiscussion(id: string) {
    const project = selected;
    const gen = ++detailGen.current;
    try {
      const result = await api.discussionDetail(project.id, id);
      if (gen !== detailGen.current || selectedRef.current?.id !== project.id) return;
      setDiscussionDetail(result.item);
      setSelectedDiscussion(id);
      setDiscussionComment("");
      setDiscussionError("");
      setError("");
    } catch (e) {
      if (gen !== detailGen.current) return;
      setDiscussionError((e as Error).message);
    }
  }

  async function createDiscussion(event: FormEvent) {
    event.preventDefault();
    const project = selected;
    await discussionCreateBusy.run(async () => {
      setError("");
      setNotice("");
      try {
        const result = await api.createDiscussion(project.id, {
          title: discussionTitle,
          body: discussionBody,
        });
        if (selectedRef.current?.id !== project.id) return;
        setDiscussionTitle("");
        setDiscussionBody("");
        setNotice("讨论已创建");
        await loadDiscussions(project);
        await openDiscussion(result.item.id);
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  async function commentDiscussion(event: FormEvent) {
    event.preventDefault();
    if (!selectedDiscussion) return;
    const project = selected;
    const id = selectedDiscussion;
    await discussionCommentBusy.run(async () => {
      setError("");
      try {
        await api.addDiscussionComment(project.id, id, discussionComment);
        if (selectedRef.current?.id !== project.id) return;
        setDiscussionComment("");
        await openDiscussion(id);
      } catch (e) {
        setDiscussionError((e as Error).message);
      }
    });
  }

  async function closeDiscussion() {
    if (!selectedDiscussion) return;
    if (discussionDetail && discussionDetail.project_id !== selected.id) {
      setError("项目已切换，请重新打开该详情");
      return;
    }
    const project = selected;
    const id = selectedDiscussion;
    await discussionActionBusy.run(async () => {
      setError("");
      setNotice("");
      setDiscussionError("");
      try {
        await api.closeDiscussion(project.id, id);
        if (selectedRef.current?.id !== project.id) return;
        setNotice("讨论已关闭");
        await loadDiscussions(project);
        await openDiscussion(id);
      } catch (e) {
        setDiscussionError((e as Error).message || "关闭讨论失败，请重试");
      }
    });
  }

  return (
    <div className="project-discussion-panel">
      <div className="collab-layout">
        <div className="collab-list">
          <form className="collab-create" onSubmit={createDiscussion}>
            <h4>新建讨论</h4>
            <label>
              标题
              <input
                value={discussionTitle}
                onChange={(e) => setDiscussionTitle(e.target.value)}
                required
              />
            </label>
            <label>
              正文
              <textarea
                value={discussionBody}
                onChange={(e) => setDiscussionBody(e.target.value)}
                rows={4}
              />
            </label>
            <button
              type="submit"
              disabled={
                discussionCreateBusy.busy ||
                !discussionTitle.trim() ||
                !discussionBody.trim()
              }
            >
              {discussionCreateBusy.busy ? "创建中…" : "创建"}
            </button>
          </form>

          <ul className="collab-items">
            {discussions.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className={selectedDiscussion === item.id ? "active" : ""}
                  onClick={() => void openDiscussion(item.id)}
                >
                  <span>{item.title}</span>
                  <small>
                    {item.author_name} · {formatTime(item.created_at)} · {item.comment_count} 条评论
                    {item.closed_at ? " · 已关闭" : ""}
                  </small>
                </button>
              </li>
            ))}
            {discussions.length === 0 && <li className="hint">暂无讨论。</li>}
          </ul>
        </div>

        <div className="collab-detail">
          {discussionError && (
            <p className="error" role="alert">
              {discussionError}
            </p>
          )}
          {!discussionDetail ? (
            <p className="hint">选择一个讨论查看详情。</p>
          ) : (
            <>
              <div className="collab-detail-head">
                <h4>{discussionDetail.title}</h4>
                <span className={`pill ${discussionDetail.closed_at ? "status-closed" : "status-open"}`}>
                  {discussionDetail.closed_at ? "已关闭" : "进行中"}
                </span>
              </div>
              <p className="hint">
                {discussionDetail.author_name} ·{" "}
                {formatTime(discussionDetail.created_at)}
                {discussionDetail.closed_at
                  ? ` · 关闭于 ${formatTime(discussionDetail.closed_at)}`
                  : ""}
              </p>
              <p className="collab-body">{discussionDetail.body}</p>

              <div className="row align">
                <button
                  type="button"
                  onClick={() => void closeDiscussion()}
                  disabled={
                    discussionActionBusy.busy || discussionDetail.closed_at !== null
                  }
                >
                  {discussionActionBusy.busy ? "关闭中…" : "关闭讨论"}
                </button>
              </div>

              <h5>评论</h5>
              <ul className="comment-list">
                {discussionDetail.comments.map((comment) => (
                  <li key={comment.id}>
                    <div className="comment-meta">
                      {comment.author_name} · {formatTime(comment.created_at)}
                    </div>
                    <p className="collab-body">{comment.body}</p>
                  </li>
                ))}
                {discussionDetail.comments.length === 0 && (
                  <li className="hint">还没有评论。</li>
                )}
              </ul>
              <form onSubmit={commentDiscussion} className="comment-form">
                <textarea
                  value={discussionComment}
                  onChange={(e) => setDiscussionComment(e.target.value)}
                  rows={3}
                  placeholder={
                    discussionDetail.closed_at ? "讨论已关闭" : "发表评论"
                  }
                  disabled={discussionDetail.closed_at !== null}
                />
                <button
                  type="submit"
                  disabled={
                    discussionCommentBusy.busy ||
                    discussionDetail.closed_at !== null ||
                    !discussionComment.trim()
                  }
                >
                  {discussionCommentBusy.busy ? "发表中…" : "发表评论"}
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}