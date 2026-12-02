import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from "react";
import { api, type Discussion, type DiscussionDetail } from "../../api";
import { useToast } from "@shared/ui/Toast";
import { Button, Field, Input, Textarea } from "@shared/ui/controls";
import { Badge, Skeleton } from "@shared/ui/surfaces";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Dialog } from "@shared/ui/Dialog";
import { CommentList, formatTime, type BusyLock, type Workspace } from "./common";

/** 讨论表单字段跨选项卡保留（由主视图持有）。 */
export type DiscussionForm = { title: string; body: string; comment: string };

/** 讨论页：DataTable＋新建 Dialog＋详情 Dialog（评论 / 关闭）。 */
export function DiscussionPanel({
  ws,
  form,
  setForm,
  createBusy,
  commentBusy,
  actionBusy,
}: {
  ws: Workspace;
  form: DiscussionForm;
  setForm: Dispatch<SetStateAction<DiscussionForm>>;
  createBusy: BusyLock;
  commentBusy: BusyLock;
  actionBusy: BusyLock;
}) {
  const toast = useToast();
  const [discussions, setDiscussions] = useState<Discussion[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const listGen = useRef(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DiscussionDetail | null>(null);
  const [detailError, setDetailError] = useState("");

  function closeDetail() {
    setOpenId(null);
    setDetail(null);
    setDetailError("");
  }

  async function loadDiscussions() {
    const project = ws.project;
    const gen = ++listGen.current;
    setListError("");
    setLoading(true);
    try {
      const result = await api.discussions(project.id);
      if (gen !== listGen.current || ws.selectedRef.current?.id !== project.id) return;
      setDiscussions(result.items);
      setLoading(false);
    } catch (e) {
      if (gen !== listGen.current || ws.selectedRef.current?.id !== project.id) return;
      setListError((e as Error).message);
      setLoading(false);
    }
  }

  // 进入讨论选项卡（组件挂载）时拉一次列表。
  useEffect(() => {
    void loadDiscussions();
    return () => {
      listGen.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切分支 / 切项目时关闭已打开的详情（列表保留）；绘制前完成，避免闪旧值。
  useLayoutEffect(() => {
    closeDetail();
  }, [ws.detailResetToken]);

  async function openDiscussion(id: string) {
    const project = ws.project;
    const gen = ++ws.detailGen.current;
    setOpenId(id);
    setDetail(null);
    setDetailError("");
    try {
      const result = await api.discussionDetail(project.id, id);
      if (gen !== ws.detailGen.current || ws.selectedRef.current?.id !== project.id) return;
      setDetail(result.item);
      setForm((current) => ({ ...current, comment: "" }));
    } catch (e) {
      if (gen !== ws.detailGen.current) return;
      setDetailError((e as Error).message);
    }
  }

  async function createDiscussion(event: FormEvent) {
    event.preventDefault();
    const project = ws.project;
    await createBusy.run(async () => {
      try {
        const result = await api.createDiscussion(project.id, {
          title: form.title,
          body: form.body,
        });
        if (ws.selectedRef.current?.id !== project.id) return;
        setForm((current) => ({ ...current, title: "", body: "" }));
        setCreateOpen(false);
        toast("讨论已创建", "ok");
        await loadDiscussions();
        await openDiscussion(result.item.id);
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function commentDiscussion(event: FormEvent) {
    event.preventDefault();
    if (!openId) return;
    const project = ws.project;
    const id = openId;
    const body = form.comment;
    await commentBusy.run(async () => {
      try {
        await api.addDiscussionComment(project.id, id, body);
        if (ws.selectedRef.current?.id !== project.id) return;
        setForm((current) => ({ ...current, comment: "" }));
        await openDiscussion(id);
      } catch (e) {
        setDetailError((e as Error).message);
        toast((e as Error).message, "danger");
      }
    });
  }

  async function closeDiscussion() {
    if (!openId) return;
    if (detail && detail.project_id !== ws.project.id) {
      toast("项目已切换，请重新打开该详情", "danger");
      return;
    }
    const project = ws.project;
    const id = openId;
    await actionBusy.run(async () => {
      setDetailError("");
      try {
        await api.closeDiscussion(project.id, id);
        if (ws.selectedRef.current?.id !== project.id) return;
        toast("讨论已关闭", "ok");
        await loadDiscussions();
        await openDiscussion(id);
      } catch (e) {
        const text = (e as Error).message || "关闭讨论失败，请重试";
        setDetailError(text);
        toast(text, "danger");
      }
    });
  }

  const columns: Column<Discussion>[] = [
    {
      key: "title",
      head: "标题",
      render: (row) => <span className="k-truncate">{row.title}</span>,
    },
    {
      key: "status",
      head: "状态",
      width: "90px",
      render: (row) =>
        row.closed_at ? <Badge>已关闭</Badge> : <Badge tone="ok">进行中</Badge>,
    },
    {
      key: "comments",
      head: "评论",
      width: "70px",
      align: "right",
      render: (row) => <span className="k-muted k-small">{row.comment_count}</span>,
    },
    {
      key: "author",
      head: "作者 / 时间",
      width: "200px",
      render: (row) => (
        <span className="k-muted k-small">
          {row.author_name} · {formatTime(row.created_at)}
        </span>
      ),
    },
  ];

  const closed = detail?.closed_at != null;

  return (
    <div className="k-pane">
      <div className="k-view-bar">
        <strong>讨论</strong>
        <span className="k-grow" />
        <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
          + 新建讨论
        </Button>
      </div>
      {listError && <ErrorState message={listError} onRetry={() => void loadDiscussions()} />}
      <DataTable
        columns={columns}
        rows={discussions}
        rowKey={(row) => row.id}
        loading={loading}
        empty="暂无讨论。"
        onRowClick={(row) => void openDiscussion(row.id)}
      />

      <Dialog open={createOpen} onClose={() => setCreateOpen(false)} label="新建讨论">
        <form className="k-stack" style={{ gap: "var(--k-space-3)" }} onSubmit={createDiscussion}>
          <h3 className="k-dialog-title">新建讨论</h3>
          <Field label="标题">
            <Input
              value={form.title}
              onChange={(e) => setForm((current) => ({ ...current, title: e.target.value }))}
              required
            />
          </Field>
          <Field label="正文">
            <Textarea
              value={form.body}
              onChange={(e) => setForm((current) => ({ ...current, body: e.target.value }))}
              rows={4}
            />
          </Field>
          <div className="k-dialog-actions">
            <Button onClick={() => setCreateOpen(false)}>取消</Button>
            <Button
              variant="primary"
              type="submit"
              disabled={createBusy.busy || !form.title.trim() || !form.body.trim()}
            >
              {createBusy.busy ? "创建中…" : "创建"}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog open={openId !== null} onClose={closeDetail} label="讨论详情" wide>
        {detailError && <ErrorState message={detailError} />}
        {!detail && !detailError && <Skeleton rows={5} />}
        {detail && (
          <>
            <div className="k-spread">
              <h3 className="k-dialog-title">{detail.title}</h3>
              {closed ? <Badge>已关闭</Badge> : <Badge tone="ok">进行中</Badge>}
            </div>
            <p className="k-muted k-small">
              {detail.author_name} · {formatTime(detail.created_at)}
              {detail.closed_at ? ` · 关闭于 ${formatTime(detail.closed_at)}` : ""}
            </p>
            <p className="k-small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {detail.body}
            </p>
            <div className="k-row">
              <Button
                onClick={() => void closeDiscussion()}
                disabled={actionBusy.busy || closed}
              >
                {actionBusy.busy ? "关闭中…" : "关闭讨论"}
              </Button>
            </div>
            <h4>评论</h4>
            <CommentList comments={detail.comments} />
            <form className="k-stack" style={{ gap: "var(--k-space-2)" }} onSubmit={commentDiscussion}>
              <Textarea
                value={form.comment}
                onChange={(e) => setForm((current) => ({ ...current, comment: e.target.value }))}
                rows={3}
                placeholder={closed ? "讨论已关闭" : "发表评论"}
                disabled={closed}
              />
              <div className="k-dialog-actions">
                <Button onClick={closeDetail}>关闭详情</Button>
                <Button
                  variant="primary"
                  type="submit"
                  disabled={commentBusy.busy || closed || !form.comment.trim()}
                >
                  {commentBusy.busy ? "发表中…" : "发表评论"}
                </Button>
              </div>
            </form>
          </>
        )}
      </Dialog>
    </div>
  );
}