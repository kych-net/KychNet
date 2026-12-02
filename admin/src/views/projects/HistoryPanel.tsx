import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type CommitDetail, type CommitSummary } from "../../lib/api";
import { Badge, Btn, ErrorState, Modal, Skeleton, useConfirm, useToast } from "../../ui/primitives";
import { COMMIT_PAGE, DataTable, DiffView, firstLine, formatTime, type Column, type BusyLock, type Workspace } from "./common";

/** 历史页：提交 DataTable＋加载更多＋详情 Dialog（含还原）。 */
export function HistoryPanel({
  ws,
  loadMoreBusy,
  revertBusy,
}: {
  ws: Workspace;
  loadMoreBusy: BusyLock;
  revertBusy: BusyLock;
}) {
  const confirm = useConfirm();
  const toast = useToast();
  const [commits, setCommits] = useState<CommitSummary[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  // 列表请求的独立代际：只受自己的新请求影响。
  const listGen = useRef(0);

  const [openOid, setOpenOid] = useState<string | null>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [detailError, setDetailError] = useState("");
  // 打开详情时所属的项目：切换项目后据此拒绝误操作。
  const [detailProject, setDetailProject] = useState<string | null>(null);

  function closeDetail() {
    setOpenOid(null);
    setDetail(null);
    setDetailError("");
    setDetailProject(null);
  }

  async function loadCommits(append = false) {
    const project = ws.project;
    const ref = ws.branch;
    const gen = ++listGen.current;
    const from = append ? offset : 0;
    setListError("");
    setLoading(true);
    try {
      const result = await api.commits(project.id, ref, COMMIT_PAGE, from);
      // 项目/分支已切换，或已有更新的加载发起：丢弃这次陈旧响应。
      if (gen !== listGen.current || ws.selectedRef.current?.id !== project.id) return;
      setCommits((prev) => (append ? [...prev, ...result.items] : result.items));
      setOffset(from + result.items.length);
      setLoading(false);
      // 列表刷新后关闭已打开的详情（与原实现一致）。
      closeDetail();
    } catch (e) {
      if (gen !== listGen.current || ws.selectedRef.current?.id !== project.id) return;
      setLoading(false);
      setListError((e as Error).message);
    }
  }

  // 挂载与切分支时重新加载；切项目时主视图会回到文件页（本面板卸载）。
  useEffect(() => {
    void loadCommits();
    return () => {
      listGen.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.project.id, ws.branch]);

  // 切项目 / 切分支时关闭详情；layout effect 在绘制前完成，避免闪旧值。
  useLayoutEffect(() => {
    closeDetail();
  }, [ws.detailResetToken]);

  async function openCommit(oid: string) {
    const project = ws.project;
    const gen = ++ws.detailGen.current;
    setOpenOid(oid);
    setDetail(null);
    setDetailError("");
    try {
      const result = await api.commitDetail(project.id, oid);
      // 已切走（切项目 / 打开了另一条详情）：丢弃这次响应。
      if (gen !== ws.detailGen.current || ws.selectedRef.current?.id !== project.id) return;
      setDetail(result.item);
      setDetailProject(project.id);
    } catch (e) {
      if (gen !== ws.detailGen.current) return;
      setDetailError((e as Error).message);
    }
  }

  async function revertCommit() {
    if (!detail) return;
    // 详情可能来自上一个项目：先确认它仍属于当前项目，再动手。
    if (detailProject !== ws.project.id) {
      toast("项目已切换，请重新打开该详情", "danger");
      return;
    }
    const project = ws.project;
    const targetBranch = ws.branchRef.current;
    const targetDir = ws.dir;
    const commit = detail;
    await revertBusy.run(async () => {
      const short = commit.oid.slice(0, 7);
      if (
        !(await confirm(`在 ${targetBranch} 上反向应用提交 ${short}？`, {
          title: "反向应用提交",
          okLabel: "反向应用",
          danger: true,
        }))
      ) {
        return;
      }
      setDetailError("");
      try {
        const result = await api.revertCommit(project.id, {
          ref: targetBranch,
          commit: commit.oid,
        });
        toast(`已生成还原提交 ${result.item.commit.slice(0, 7)}`, "ok");
        // 还原期间已切换项目：只提示结果，不再刷新上一个项目的工作区。
        if (ws.selectedRef.current?.id !== project.id) return;
        await loadCommits();
        await ws.loadTree(project, targetBranch, targetDir);
        ws.refreshProjects();
      } catch (e) {
        const text = (e as Error).message || "还原失败，请重试";
        setDetailError(text);
        toast(text, "danger");
      }
    });
  }

  const columns: Column<CommitSummary>[] = [
    {
      key: "message",
      head: "提交信息",
      render: (row) => <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{firstLine(row.message)}</span>,
    },
    {
      key: "oid",
      head: "提交",
      width: "100px",
      render: (row) => <code style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--muted)" }}>{row.oid.slice(0, 8)}</code>,
    },
    {
      key: "author",
      head: "作者",
      width: "140px",
      render: (row) => <span className="hint">{row.author_name}</span>,
    },
    {
      key: "time",
      head: "时间",
      width: "170px",
      render: (row) => <span className="hint">{formatTime(row.committed_at)}</span>,
    },
  ];

  const hasMore =
    commits.length > 0 && commits.length === offset && commits.length % COMMIT_PAGE === 0;

  return (
    <div className="ws-pane">
      {listError && <ErrorState message={listError} onRetry={() => void loadCommits()} />}
      <div className="ws-scroll">
        <DataTable
          columns={columns}
          rows={commits}
          rowKey={(row) => row.oid}
          loading={loading}
          empty="暂无提交。"
          onRowClick={(row) => void openCommit(row.oid)}
        />
      </div>
      {/* 加载更多固定在底部：滚到列表末端即可继续翻页。 */}
      {hasMore && (
        <div className="ws-bar" style={{ borderTop: "1px solid var(--border)", paddingTop: 8 }}>
          <span className="hint">已加载 {commits.length} 条提交</span>
          <span style={{ marginLeft: "auto" }} />
          <Btn
            onClick={() => void loadMoreBusy.run(() => loadCommits(true))}
            disabled={loadMoreBusy.busy}
          >
            {loadMoreBusy.busy ? "加载中…" : "加载更多"}
          </Btn>
        </div>
      )}

      <Modal open={openOid !== null} onClose={closeDetail} label="提交详情" wide>
        {detailError && <ErrorState message={detailError} />}
        {!detail && !detailError && <Skeleton rows={5} />}
        {detail && (
          <>
            <div className="spread">
              <h3 className="modal-title" style={{ margin: 0 }}>{firstLine(detail.message)}</h3>
              <Badge>{detail.oid.slice(0, 8)}</Badge>
            </div>
            <p className="hint">
              {detail.author_name} · {formatTime(detail.committed_at)} · 父提交{" "}
              {detail.parent_oid ? detail.parent_oid.slice(0, 8) : "无（根提交）"}
            </p>
            <pre
              style={{
                margin: 0,
                padding: "10px 12px",
                background: "var(--panel2)",
                borderRadius: "var(--r)",
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                fontFamily: "var(--font-mono)",
                fontSize: 12.5,
              }}
            >
              {detail.message}
            </pre>
            <div className="row">
              <Btn onClick={() => void revertCommit()} disabled={revertBusy.busy}>
                {revertBusy.busy ? "还原中…" : "还原此提交"}
              </Btn>
            </div>
            <h4 style={{ margin: "8px 0 0" }}>文件差异</h4>
            <DiffView files={detail.files} />
            <div className="modal-acts">
              <Btn onClick={closeDetail}>关闭</Btn>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
