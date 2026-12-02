import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from "react";
import { api, type PrDetail, type PullRequest } from "../../lib/api";
import { Badge, Btn, ErrorState, Inp, Lbl, Modal, Sel, Skeleton, Txt, useConfirm, useToast } from "../../ui/primitives";
import { CommentList, DataTable, DiffView, formatTime, PR_STATUS_LABEL, PR_STATUS_TONE, type Column, type BusyLock, type Workspace } from "./common";

/** PR 表单字段跨选项卡保留（由主视图持有）。 */
export type PrForm = {
  title: string;
  body: string;
  source: string;
  target: string;
  comment: string;
};

/** PR 页：DataTable＋新建 Dialog＋详情 Dialog（差异 / 评论 / 合并 / 关闭）。 */
export function PrPanel({
  ws,
  form,
  setForm,
  createBusy,
  commentBusy,
  actionBusy,
}: {
  ws: Workspace;
  form: PrForm;
  setForm: Dispatch<SetStateAction<PrForm>>;
  createBusy: BusyLock;
  commentBusy: BusyLock;
  actionBusy: BusyLock;
}) {
  const confirm = useConfirm();
  const toast = useToast();
  const [prs, setPrs] = useState<PullRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const listGen = useRef(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [openNumber, setOpenNumber] = useState<number | null>(null);
  const [detail, setDetail] = useState<PrDetail | null>(null);
  const [detailError, setDetailError] = useState("");

  function closeDetail() {
    setOpenNumber(null);
    setDetail(null);
    setDetailError("");
  }

  async function loadPrs() {
    const project = ws.project;
    const gen = ++listGen.current;
    setListError("");
    setLoading(true);
    try {
      const result = await api.prs(project.id);
      // 项目已切换或已有更新的 PR 列表请求：丢弃陈旧响应。
      if (gen !== listGen.current || ws.selectedRef.current?.id !== project.id) return;
      setPrs(result.items);
      setLoading(false);
    } catch (e) {
      if (gen !== listGen.current || ws.selectedRef.current?.id !== project.id) return;
      setListError((e as Error).message);
      setLoading(false);
    }
  }

  // 进入 PR 选项卡（组件挂载）时拉一次列表。
  useEffect(() => {
    void loadPrs();
    return () => {
      listGen.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切分支 / 切项目时关闭已打开的详情（列表保留）；绘制前完成，避免闪旧值。
  useLayoutEffect(() => {
    closeDetail();
  }, [ws.detailResetToken]);

  async function openPr(number: number) {
    const project = ws.project;
    const gen = ++ws.detailGen.current;
    setOpenNumber(number);
    setDetail(null);
    setDetailError("");
    try {
      const result = await api.prDetail(project.id, number);
      if (gen !== ws.detailGen.current || ws.selectedRef.current?.id !== project.id) return;
      setDetail(result.item);
      setForm((current) => ({ ...current, comment: "" }));
    } catch (e) {
      if (gen !== ws.detailGen.current) return;
      setDetailError((e as Error).message);
    }
  }

  async function createPr(event: FormEvent) {
    event.preventDefault();
    const project = ws.project;
    await createBusy.run(async () => {
      try {
        const result = await api.createPr(project.id, {
          title: form.title,
          body: form.body,
          source_branch: form.source,
          target_branch: form.target,
        });
        if (ws.selectedRef.current?.id !== project.id) return;
        setForm((current) => ({ ...current, title: "", body: "" }));
        setCreateOpen(false);
        toast(`PR #${result.item.number} 已创建`, "ok");
        await loadPrs();
        await openPr(result.item.number);
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function commentPr(event: FormEvent) {
    event.preventDefault();
    if (openNumber === null) return;
    const project = ws.project;
    const number = openNumber;
    const body = form.comment;
    await commentBusy.run(async () => {
      try {
        await api.addPrComment(project.id, number, body);
        if (ws.selectedRef.current?.id !== project.id) return;
        setForm((current) => ({ ...current, comment: "" }));
        await openPr(number);
      } catch (e) {
        setDetailError((e as Error).message);
        toast((e as Error).message, "danger");
      }
    });
  }

  async function mergePr() {
    if (!detail) return;
    // 详情可能属于上一个项目：先确认它仍属于当前项目，再动手。
    if (detail.project_id !== ws.project.id) {
      toast("项目已切换，请重新打开该详情", "danger");
      return;
    }
    // 服务端按 merge-base 做三方合并，冲突时直接拒绝；前端先拦下。
    if (detail.conflicts?.length) {
      toast(
        `无法合并：以下文件在两侧都有不同改动，请先把 ${detail.target_branch} 合并到 ${detail.source_branch} 后重试：${detail.conflicts.join("、")}`,
        "danger",
      );
      return;
    }
    const project = ws.project;
    const pr = detail;
    const warning = pr.is_fast_forward
      ? ""
      : "\n\n这不是快进合并：服务端会生成双亲 merge commit，并逐文件三方合并，两侧改动都会保留。";
    await actionBusy.run(async () => {
      if (
        !(await confirm(`合并 PR #${pr.number} 到 ${pr.target_branch}？${warning}`, {
          title: "合并 Pull Request",
          okLabel: "合并",
        }))
      ) {
        return;
      }
      setDetailError("");
      try {
        const result = await api.mergePr(project.id, pr.number);
        toast(
          result.item.target_branch === project.default_branch
            ? `已合并到 ${result.item.target_branch}，并触发整站编译`
            : `已合并到 ${result.item.target_branch}`,
          "ok",
        );
        // 合并期间已切换项目：只提示结果，不再刷新上一个项目的 PR 列表。
        if (ws.selectedRef.current?.id !== project.id) return;
        await loadPrs();
        await openPr(pr.number);
      } catch (e) {
        const text = (e as Error).message || "合并失败，请重试";
        setDetailError(text);
        toast(text, "danger");
      }
    });
  }

  async function closePr() {
    if (!detail) return;
    if (detail.project_id !== ws.project.id) {
      toast("项目已切换，请重新打开该详情", "danger");
      return;
    }
    const project = ws.project;
    const pr = detail;
    await actionBusy.run(async () => {
      setDetailError("");
      try {
        await api.closePr(project.id, pr.number);
        toast(`PR #${pr.number} 已关闭`, "ok");
        if (ws.selectedRef.current?.id !== project.id) return;
        await loadPrs();
        await openPr(pr.number);
      } catch (e) {
        const text = (e as Error).message || "关闭失败，请重试";
        setDetailError(text);
        toast(text, "danger");
      }
    });
  }

  const columns: Column<PullRequest>[] = [
    {
      key: "title",
      head: "标题",
      render: (row) => (
        <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          <span style={{ color: "var(--muted)" }}>#{row.number}</span> {row.title}
        </span>
      ),
    },
    {
      key: "status",
      head: "状态",
      width: "90px",
      render: (row) => <Badge tone={PR_STATUS_TONE[row.status]}>{PR_STATUS_LABEL[row.status]}</Badge>,
    },
    {
      key: "branches",
      head: "分支",
      width: "200px",
      render: (row) => (
        <span className="hint" style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {row.source_branch} → {row.target_branch}
        </span>
      ),
    },
    {
      key: "author",
      head: "作者 / 时间",
      width: "200px",
      render: (row) => (
        <span className="hint">
          {row.author_name} · {formatTime(row.created_at)}
        </span>
      ),
    },
  ];

  const branchOptions = ws.branches.map((name) => (
    <option key={name} value={name}>
      {name}
    </option>
  ));

  return (
    <div className="ws-pane">
      <div className="ws-bar">
        <strong>Pull Requests</strong>
        <Btn variant="primary" size="sm" style={{ marginLeft: "auto" }} onClick={() => setCreateOpen(true)}>
          + 新建 PR
        </Btn>
      </div>
      {listError && <ErrorState message={listError} onRetry={() => void loadPrs()} />}
      <div className="ws-scroll">
        <DataTable
          columns={columns}
          rows={prs}
          rowKey={(row) => row.id}
          loading={loading}
          empty="暂无 Pull Request。"
          onRowClick={(row) => void openPr(row.number)}
        />
      </div>

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} label="新建 Pull Request">
        <form style={{ display: "grid", gap: 12 }} onSubmit={createPr}>
          <h3 className="modal-title" style={{ margin: 0 }}>新建 Pull Request</h3>
          <Lbl label="标题">
            <Inp
              value={form.title}
              onChange={(e) => setForm((current) => ({ ...current, title: e.target.value }))}
              required
            />
          </Lbl>
          <Lbl label="说明">
            <Txt
              value={form.body}
              onChange={(e) => setForm((current) => ({ ...current, body: e.target.value }))}
              rows={3}
            />
          </Lbl>
          <div className="row" style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <Lbl label="来源分支">
              <Sel
                value={form.source}
                onChange={(e) => setForm((current) => ({ ...current, source: e.target.value }))}
              >
                {branchOptions}
              </Sel>
            </Lbl>
            <Lbl label="目标分支">
              <Sel
                value={form.target}
                onChange={(e) => setForm((current) => ({ ...current, target: e.target.value }))}
              >
                {branchOptions}
              </Sel>
            </Lbl>
          </div>
          <div className="modal-acts">
            <Btn onClick={() => setCreateOpen(false)}>取消</Btn>
            <Btn
              variant="primary"
              type="submit"
              disabled={createBusy.busy || !form.title.trim() || form.source === form.target}
            >
              {createBusy.busy ? "创建中…" : "创建"}
            </Btn>
          </div>
        </form>
      </Modal>

      <Modal open={openNumber !== null} onClose={closeDetail} label="PR 详情" wide>
        {detailError && <ErrorState message={detailError} />}
        {!detail && !detailError && <Skeleton rows={5} />}
        {detail && (
          <>
            <div className="spread">
              <h3 className="modal-title" style={{ margin: 0 }}>
                #{detail.number} {detail.title}
              </h3>
              <Badge tone={PR_STATUS_TONE[detail.status]}>{PR_STATUS_LABEL[detail.status]}</Badge>
            </div>
            <p className="hint">
              {detail.source_branch} → {detail.target_branch} · {detail.author_name} ·{" "}
              {formatTime(detail.created_at)}
              {detail.merged_at ? ` · 合并于 ${formatTime(detail.merged_at)}` : ""}
            </p>
            {detail.body && (
              <p style={{ fontSize: 13, whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>
                {detail.body}
              </p>
            )}
            <div className="row" style={{ display: "flex", gap: 8 }}>
              <Btn
                variant="primary"
                onClick={() => void mergePr()}
                disabled={actionBusy.busy || detail.status !== "open" || !detail.mergeable}
              >
                {actionBusy.busy ? "处理中…" : "合并"}
              </Btn>
              <Btn
                onClick={() => void closePr()}
                disabled={actionBusy.busy || detail.status !== "open"}
              >
                关闭 PR
              </Btn>
            </div>
            {detail.status === "open" && !detail.mergeable && (
              <p style={{ fontSize: 13, color: "var(--danger)", margin: 0 }}>
                {detail.conflicts?.length
                  ? `存在冲突，无法合并：${detail.conflicts.join("、")}。请先把 ${detail.target_branch} 合并到 ${detail.source_branch}。`
                  : "来源分支或目标分支不存在，无法合并。"}
              </p>
            )}
            {detail.status === "open" && detail.mergeable && (
              <p className="hint">
                {detail.is_fast_forward
                  ? "可以快进合并，目标分支不会丢失改动。"
                  : "不是快进合并：会生成双亲 merge commit，并逐文件三方合并，两侧改动都会保留。"}
                {detail.merge_base
                  ? ` 合并基点 ${detail.merge_base.slice(0, 8)}。`
                  : " 两个分支没有共同历史。"}
              </p>
            )}
            <h4 style={{ margin: "8px 0 0" }}>文件差异</h4>
            <DiffView files={detail.files} />
            <h4 style={{ margin: "8px 0 0" }}>评论</h4>
            <CommentList comments={detail.comments} />
            <form style={{ display: "grid", gap: 8 }} onSubmit={commentPr}>
              <Txt
                value={form.comment}
                onChange={(e) => setForm((current) => ({ ...current, comment: e.target.value }))}
                rows={3}
                placeholder="发表评论"
              />
              <div className="modal-acts">
                <Btn onClick={closeDetail}>关闭详情</Btn>
                <Btn
                  variant="primary"
                  type="submit"
                  disabled={commentBusy.busy || !form.comment.trim()}
                >
                  {commentBusy.busy ? "发表中…" : "发表评论"}
                </Btn>
              </div>
            </form>
          </>
        )}
      </Modal>
    </div>
  );
}
