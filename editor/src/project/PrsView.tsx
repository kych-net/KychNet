import { useState } from "react";
import { api } from "@admin/api";
import { useResource } from "@shared/hooks/useResource";
import { Button, Field, Input, Select, Textarea } from "@shared/ui/controls";
import { Badge } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Dialog } from "@shared/ui/Dialog";
import { ErrorState, Loading } from "@shared/ui/States";
import { useAction } from "../hooks";
import { ServerDiffView } from "./DiffView";
import type { PrDetail, ProjectRefs, PullRequest } from "./types";
import { formatTime } from "./types";

const STATUS_LABEL: Record<string, string> = {
  open: "开放",
  merged: "已合并",
  closed: "已关闭",
};

const STATUS_TONE: Record<string, "ok" | "accent" | "neutral"> = {
  open: "ok",
  merged: "accent",
  closed: "neutral",
};

/** 拉取请求：DataTable 列表 + 详情 Dialog（差异 / 评论 / 合并 / 关闭）。 */
export function PrsView({
  projectId,
  refs,
  refreshKey,
  onChanged,
}: {
  projectId: string;
  refs: ProjectRefs;
  refreshKey: number;
  onChanged: () => void;
}) {
  // 列表三态交给 useResource（内建代际守卫）；refreshKey 变化即重取。
  const prsRes = useResource<PullRequest[]>(
    () => api.prs(projectId).then((res) => res.items),
    [projectId, refreshKey],
  );
  const prs = prsRes.data ?? [];
  const [selected, setSelected] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [source, setSource] = useState(refs.branches.find((b) => b !== refs.default_branch) ?? refs.default_branch);
  const [target, setTarget] = useState(refs.default_branch);
  const [comment, setComment] = useState("");
  const { busy, act } = useAction();

  // 详情三态同样交给 useResource：慢响应不能覆盖用户后点的 PR。
  const detailRes = useResource<PrDetail | null>(async () => {
    if (selected === null) return null;
    const res = await api.prDetail(projectId, selected);
    return res.item;
  }, [projectId, selected, refreshKey]);
  const detail = detailRes.data;

  const run = (action: () => Promise<void>, success: string) =>
    act(async () => {
      await action();
      // onChanged 会推进父组件 refreshKey，列表与详情由 useResource 自动重取。
      onChanged();
    }, success);

  const create = () =>
    act(async () => {
      await api.createPr(projectId, {
        title: title.trim(),
        body: body.trim(),
        source_branch: source,
        target_branch: target,
      });
      setTitle("");
      setBody("");
      setCreating(false);
      onChanged();
    }, "拉取请求已创建");

  const selectedPr = prs.find((pr) => pr.number === selected);

  const columns: Column<PullRequest>[] = [
    {
      key: "title",
      head: "拉取请求",
      render: (pr) => (
        <span className="k-row-tight">
          <Badge tone={STATUS_TONE[pr.status] ?? "neutral"}>{STATUS_LABEL[pr.status]}</Badge>
          <span className="k-truncate">#{pr.number} {pr.title}</span>
        </span>
      ),
    },
    {
      key: "branches",
      head: "分支",
      width: "200px",
      render: (pr) => <span className="k-small k-muted">{pr.source_branch} → {pr.target_branch}</span>,
    },
    {
      key: "meta",
      head: "作者 / 时间",
      width: "190px",
      render: (pr) => <span className="k-small k-muted">{pr.author_name} · {formatTime(pr.created_at)}</span>,
    },
  ];

  return (
    <div className="k-stack">
      <div className="k-section-head">
        <h2>拉取请求 <Badge>{prs.length}</Badge></h2>
        <Button variant="primary" onClick={() => setCreating(true)}>＋ 新建</Button>
      </div>
      {prsRes.error && <ErrorState message={prsRes.error} onRetry={prsRes.retry} />}
      <DataTable
        columns={columns}
        rows={prs}
        rowKey={(pr) => pr.id}
        loading={prsRes.loading}
        empty="还没有拉取请求。"
        onRowClick={(pr) => setSelected(pr.number)}
      />

      <Dialog open={creating} onClose={() => setCreating(false)} label="新建拉取请求" initialFocus="input">
        <h3 className="k-dialog-title">新建拉取请求</h3>
        <Field label="标题">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="这次改了什么" />
        </Field>
        <Field label="说明">
          <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={3} placeholder="补充说明（可留空）" />
        </Field>
        <div className="k-row ed-form-row">
          <Field label="来源分支">
            <Select value={source} onChange={(e) => setSource(e.target.value)}>
              {refs.branches.map((name) => <option key={name} value={name}>{name}</option>)}
            </Select>
          </Field>
          <Field label="目标分支">
            <Select value={target} onChange={(e) => setTarget(e.target.value)}>
              {refs.branches.map((name) => <option key={name} value={name}>{name}</option>)}
            </Select>
          </Field>
        </div>
        <div className="k-dialog-actions">
          <Button onClick={() => setCreating(false)}>取消</Button>
          <Button variant="primary" disabled={busy || !title.trim() || source === target} onClick={() => void create()}>创建</Button>
        </div>
      </Dialog>

      <Dialog open={selected !== null} onClose={() => setSelected(null)} label="拉取请求详情" wide>
        <h3 className="k-dialog-title">
          {selectedPr ? `#${selectedPr.number} ${selectedPr.title}` : `#${selected ?? ""}`}
        </h3>
        {detailRes.loading && <Loading text="加载详情…" />}
        {detailRes.error && <ErrorState message={detailRes.error} onRetry={detailRes.retry} />}
        {detail && (
          <>
            <p className="k-muted ed-pr-body">{detail.body || "（无说明）"}</p>
            {detail.conflicts.length > 0 && (
              <p className="k-small k-danger-text">冲突文件：{detail.conflicts.join("、")}。请先把目标分支合并到来源分支。</p>
            )}
            <p className="k-small k-muted">
              {detail.mergeable ? "可合并" : "暂不可合并"} · {detail.is_fast_forward ? "可快进" : "需生成合并提交"}
            </p>
            <ServerDiffView files={detail.files} />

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
            </div>

            {detail.status === "open" && (
              <>
                <div className="k-row-tight">
                  <Input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="写一条评论…" aria-label="评论内容" />
                  <Button
                    disabled={busy || !comment.trim()}
                    onClick={() => void run(async () => {
                      await api.addPrComment(projectId, detail.number, comment.trim());
                      setComment("");
                    }, "评论已发布")}
                  >
                    评论
                  </Button>
                </div>
                <div className="k-dialog-actions">
                  <Button disabled={busy} onClick={() => void run(() => api.closePr(projectId, detail.number).then(() => {}), "拉取请求已关闭")}>关闭 PR</Button>
                  <Button variant="primary" disabled={busy || !detail.mergeable} onClick={() => void run(() => api.mergePr(projectId, detail.number).then(() => {}), "拉取请求已合并")}>合并</Button>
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