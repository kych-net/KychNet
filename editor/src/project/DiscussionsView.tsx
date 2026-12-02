import { useState } from "react";
import { api } from "@admin/api";
import { useResource } from "@shared/hooks/useResource";
import { Button, Field, Input, Textarea } from "@shared/ui/controls";
import { Badge } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Dialog } from "@shared/ui/Dialog";
import { ErrorState, Loading } from "@shared/ui/States";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useAction } from "../hooks";
import type { Discussion, DiscussionDetail } from "./types";
import { formatTime } from "./types";

/** 项目讨论：DataTable 列表 + 详情 Dialog（评论 / 关闭）+ 新建。 */
export function DiscussionsView({
  projectId,
  refreshKey,
  onChanged,
}: {
  projectId: string;
  refreshKey: number;
  onChanged: () => void;
}) {
  const ask = useConfirm();
  const { busy, act } = useAction();
  const listRes = useResource<Discussion[]>(
    () => api.discussions(projectId).then((res) => res.items),
    [projectId, refreshKey],
  );
  const items = listRes.data ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [comment, setComment] = useState("");

  // 详情三态交给 useResource（内建代际守卫）：慢响应不能覆盖后点的讨论。
  const detailRes = useResource<DiscussionDetail | null>(async () => {
    if (!selected) return null;
    const res = await api.discussionDetail(projectId, selected);
    return res.item;
  }, [projectId, selected, refreshKey]);
  const detail = detailRes.data;

  const create = () =>
    act(async () => {
      await api.createDiscussion(projectId, { title: title.trim(), body: body.trim() });
      setTitle("");
      setBody("");
      setCreating(false);
      onChanged();
    }, "讨论已创建");

  const close = async () => {
    if (!selected) return;
    const ok = await ask("关闭后讨论不再接受新评论，确定关闭？", {
      title: "关闭讨论？",
      confirmLabel: "关闭讨论",
      danger: true,
    });
    if (!ok) return;
    await act(async () => {
      await api.closeDiscussion(projectId, selected);
      onChanged();
    }, "讨论已关闭");
  };

  const columns: Column<Discussion>[] = [
    {
      key: "title",
      head: "讨论",
      render: (item) => (
        <span className="k-row-tight">
          <Badge tone={item.closed_at ? "neutral" : "ok"}>{item.closed_at ? "已关闭" : "开放"}</Badge>
          <span className="k-truncate">{item.title}</span>
        </span>
      ),
    },
    {
      key: "author",
      head: "作者",
      width: "120px",
      render: (item) => <span className="k-small k-muted">{item.author_name}</span>,
    },
    {
      key: "comments",
      head: "评论",
      width: "64px",
      render: (item) => <Badge>{item.comment_count}</Badge>,
    },
    {
      key: "time",
      head: "创建时间",
      width: "150px",
      render: (item) => <span className="k-small k-muted">{formatTime(item.created_at)}</span>,
    },
  ];

  return (
    <div className="k-stack">
      <div className="k-section-head">
        <h2>讨论 <Badge>{items.length}</Badge></h2>
        <Button variant="primary" onClick={() => setCreating(true)}>＋ 新建</Button>
      </div>
      {listRes.error && <ErrorState message={listRes.error} onRetry={listRes.retry} />}
      <DataTable
        columns={columns}
        rows={items}
        rowKey={(item) => item.id}
        loading={listRes.loading}
        empty="还没有讨论。"
        onRowClick={(item) => setSelected(item.id)}
      />

      <Dialog open={creating} onClose={() => setCreating(false)} label="新建讨论" initialFocus="input">
        <h3 className="k-dialog-title">新建讨论</h3>
        <Field label="标题">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="想讨论什么" />
        </Field>
        <Field label="内容">
          <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={4} placeholder="展开说明（可留空）" />
        </Field>
        <div className="k-dialog-actions">
          <Button onClick={() => setCreating(false)}>取消</Button>
          <Button variant="primary" disabled={busy || !title.trim()} onClick={() => void create()}>创建</Button>
        </div>
      </Dialog>

      <Dialog open={!!selected} onClose={() => setSelected(null)} label="讨论详情" wide>
        <h3 className="k-dialog-title">{detail?.title ?? "讨论"}</h3>
        {detailRes.loading && <Loading text="加载讨论…" />}
        {detailRes.error && <ErrorState message={detailRes.error} onRetry={detailRes.retry} />}
        {detail && (
          <>
            <p className="k-small k-muted">
              {detail.author_name} · {formatTime(detail.created_at)}
              {detail.closed_at ? ` · 关闭于 ${formatTime(detail.closed_at)}` : ""}
            </p>
            <p className="k-muted ed-pr-body">{detail.body || "（无内容）"}</p>
            <div className="ed-comments">
              {detail.comments.map((item) => (
                <div className="ed-comment" key={item.id}>
                  <span className="k-row-tight">
                    <strong>{item.author_name}</strong>
                    <span className="k-xs k-faint">{formatTime(item.created_at)}</span>
                  </span>
                  <p className="ed-comment-body">{item.body}</p>
                </div>
              ))}
              {detail.comments.length === 0 && <p className="k-small k-muted">还没有评论。</p>}
            </div>
            {!detail.closed_at && (
              <>
                <div className="k-row-tight">
                  <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="写一条评论…" aria-label="评论内容" />
                  <Button
                    disabled={busy || !comment.trim()}
                    onClick={() => void act(async () => {
                      await api.addDiscussionComment(projectId, detail.id, comment.trim());
                      setComment("");
                      onChanged();
                    }, "评论已发布")}
                  >
                    评论
                  </Button>
                </div>
                <div className="k-dialog-actions">
                  <Button variant="danger" disabled={busy} onClick={() => void close()}>关闭讨论</Button>
                </div>
              </>
            )}
          </>
        )}
        <div className="k-dialog-actions">
          <Button onClick={() => setSelected(null)}>收起</Button>
        </div>
      </Dialog>
    </div>
  );
}