import { useEffect, useRef, useState } from "react";
import { api, type Content, type ContentRevision } from "../../api";
import { useResource } from "@shared/hooks/useResource";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { Badge, EmptyState, Skeleton } from "@shared/ui/surfaces";
import { Button, Select } from "@shared/ui/controls";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { ErrorState } from "@shared/ui/States";
import { buildBlame, type Blame, type Snapshot } from "./history";
import { BlameView, DiffView, SnapshotView } from "./historyViews";

type Mode =
  | { kind: "list" }
  | { kind: "diff"; from: number; to: number }
  | { kind: "show"; seq: number }
  | { kind: "blame"; seq: number };

type Props = {
  contentId: string | null;
  refreshKey: number;
  /** 回滚会覆盖编辑器内容：父组件在此确认是否有未保存改动，返回 false 则中止。 */
  beforeRevert: () => Promise<boolean>;
  onReverted: (item: Content) => void;
  onClose: () => void;
};

const EMPTY: { items: ContentRevision[]; current_seq: number } = { items: [], current_seq: 0 };

/**
 * 版本历史面板（Dialog 内满高 pane）：log / diff / show / blame / revert / 快照复制与下载。
 * 列表用 useResource（自带代际守卫）；动作另用 actionGen + AbortController，
 * 切换内容或卸载时旧响应（含错误）一律丢弃。
 */
export function HistoryPane({ contentId, refreshKey, beforeRevert, onReverted, onClose }: Props) {
  const toast = useToast();
  const confirm = useConfirm();
  const res = useResource(
    () => (contentId ? api.revisions(contentId) : Promise.resolve(EMPTY)),
    [contentId, refreshKey],
  );
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [base, setBase] = useState<number | "">("");
  const [target, setTarget] = useState<number | "">("");
  const [diff, setDiff] = useState("");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [blame, setBlame] = useState<Blame | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState("");
  const [expanded, setExpanded] = useState(false);

  const actionGen = useRef(0);
  const actionAbort = useRef<AbortController | null>(null);
  // 最新 contentId 的同步副本：回滚是异步的，响应回来时据此判断编辑器是否已切走。
  const contentIdRef = useRef(contentId);
  contentIdRef.current = contentId;

  // 切换内容 / 保存后刷新键变化：作废在途动作并回到列表视图。
  useEffect(() => {
    actionGen.current += 1;
    actionAbort.current?.abort();
    actionAbort.current = null;
    setActionBusy(false);
    setBusyLabel("");
    setMode({ kind: "list" });
    setDiff("");
    setSnapshot(null);
    setBlame(null);
    setExpanded(false);
    return () => {
      actionGen.current += 1;
      actionAbort.current?.abort();
    };
  }, [contentId, refreshKey]);

  // 列表到达后对齐对比基准 / 目标：基准 = 当前指针，目标 = 最新版本。
  useEffect(() => {
    if (!contentId || !res.data) {
      setBase("");
      setTarget("");
      return;
    }
    setBase(res.data.current_seq);
    setTarget(res.data.items[0]?.seq ?? "");
  }, [res.data, contentId]);

  const items = res.data?.items ?? [];
  const currentSeq = contentId ? (res.data?.current_seq ?? null) : null;
  const latestSeq = items[0]?.seq;
  const visible = expanded ? items : items.slice(0, 12);

  function beginAction() {
    const gen = ++actionGen.current;
    actionAbort.current?.abort();
    const controller = new AbortController();
    actionAbort.current = controller;
    return { gen, signal: controller.signal };
  }

  function isCurrentAction(gen: number, id: string): boolean {
    return gen === actionGen.current && contentIdRef.current === id;
  }

  async function runDiff(from: number, to: number) {
    const id = contentId!;
    const { gen, signal } = beginAction();
    setActionBusy(true);
    setBusyLabel("生成 diff…");
    try {
      const result = await api.revisionDiff(id, to, from, signal);
      if (!isCurrentAction(gen, id)) return;
      setDiff(result.diff);
      setMode({ kind: "diff", from, to });
    } catch (e) {
      if (isCurrentAction(gen, id) && !signal.aborted) toast((e as Error).message, "danger");
    } finally {
      if (isCurrentAction(gen, id)) {
        setActionBusy(false);
        setBusyLabel("");
      }
    }
  }

  async function showSnapshot(seq: number) {
    const id = contentId!;
    const { gen, signal } = beginAction();
    setActionBusy(true);
    setBusyLabel("读取快照…");
    try {
      const result = await api.revisionBody(id, seq, signal);
      if (!isCurrentAction(gen, id)) return;
      setSnapshot(result);
      setMode({ kind: "show", seq });
    } catch (e) {
      if (isCurrentAction(gen, id) && !signal.aborted) toast((e as Error).message, "danger");
    } finally {
      if (isCurrentAction(gen, id)) {
        setActionBusy(false);
        setBusyLabel("");
      }
    }
  }

  async function showBlame(seq: number) {
    const id = contentId!;
    const { gen, signal } = beginAction();
    setActionBusy(true);
    setBusyLabel("重建版本链…");
    try {
      const result = await buildBlame(id, items, seq, signal);
      if (!isCurrentAction(gen, id)) return;
      setBlame(result);
      setMode({ kind: "blame", seq });
    } catch (e) {
      if (isCurrentAction(gen, id) && !signal.aborted) toast((e as Error).message, "danger");
    } finally {
      if (isCurrentAction(gen, id)) {
        setActionBusy(false);
        setBusyLabel("");
      }
    }
  }

  async function revert(seq: number) {
    const startedFor = contentId!;
    // 回滚会覆盖编辑器正文：先问父组件有没有未保存改动要保护。
    if (!(await beforeRevert())) return;
    if (contentIdRef.current !== startedFor) return;
    if (
      !(await confirm(`回滚到版本 ${seq}？指针将直接移动，之后的版本仍保留在历史中。`, {
        title: "回滚版本",
        confirmLabel: "回滚",
        danger: true,
      }))
    ) {
      return;
    }
    const gen = ++actionGen.current;
    actionAbort.current?.abort();
    actionAbort.current = null;
    setActionBusy(true);
    setBusyLabel("回滚…");
    try {
      const result = await api.revertRevision(startedFor, seq);
      // 回滚期间编辑器已切到别的内容：结果只由父组件提示，不回写当前编辑器。
      if (gen !== actionGen.current || contentIdRef.current !== startedFor) return;
      setActionBusy(false);
      setBusyLabel("");
      setMode({ kind: "list" });
      onReverted(result.item);
    } catch (e) {
      if (gen === actionGen.current && contentIdRef.current === startedFor) {
        toast((e as Error).message, "danger");
      }
    } finally {
      if (gen === actionGen.current) {
        setActionBusy(false);
        setBusyLabel("");
      }
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`已复制${label}`, "ok");
    } catch {
      toast("复制失败，请手动选择文本。", "danger");
    }
  }

  const columns: Column<ContentRevision>[] = [
    {
      key: "seq",
      head: "版本",
      width: "92px",
      render: (item) => (
        <span className="k-row-tight">
          <span className="k-mono">v{item.seq}</span>
          {item.seq === currentSeq && <Badge tone="accent">当前</Badge>}
        </span>
      ),
    },
    {
      key: "message",
      head: "说明",
      render: (item) => (
        <div className="k-stack" style={{ gap: 2 }}>
          <span className="k-small">{item.message || "（无提交说明）"}</span>
          <span className="k-xs k-faint">
            {item.author_name ?? "未知"} · {new Date(item.created_at).toLocaleString()} ·{" "}
            {item.kind === "full" ? "全文检查点" : "增量"} · {item.byte_size} B · 父 v{item.parent_seq ?? "—"}
          </span>
        </div>
      ),
    },
    {
      key: "stat",
      head: "变更",
      width: "92px",
      render: (item) => (
        <span className="k-mono k-small">
          <span style={{ color: "var(--k-ok)" }}>+{item.added}</span>{" "}
          <span style={{ color: "var(--k-danger)" }}>-{item.removed}</span>
        </span>
      ),
    },
    {
      key: "actions",
      head: "操作",
      width: "300px",
      render: (item) => (
        <div className="k-row-tight" style={{ flexWrap: "wrap" }}>
          <Button size="sm" variant="ghost" onClick={() => setBase(item.seq)}>基准</Button>
          <Button size="sm" variant="ghost" onClick={() => setTarget(item.seq)}>目标</Button>
          <Button size="sm" disabled={actionBusy} onClick={() => void showSnapshot(item.seq)}>快照</Button>
          <Button size="sm" disabled={actionBusy} onClick={() => void showBlame(item.seq)}>追溯</Button>
          {item.seq !== currentSeq && (
            <Button size="sm" variant="danger" disabled={actionBusy} onClick={() => void revert(item.seq)}>
              回滚
            </Button>
          )}
        </div>
      ),
    },
  ];

  const versionOptions = items.map((item) => (
    <option key={item.seq} value={item.seq}>
      v{item.seq}
      {item.seq === currentSeq ? " 当前" : ""}
    </option>
  ));

  return (
    <section className="k-pane kc-fill">
      <div className="k-pane-bar k-spread">
        <span className="k-row-tight">
          <strong>版本历史</strong>
          <Badge>{items.length}</Badge>
        </span>
        <div className="k-row-tight">
          {contentId && mode.kind !== "list" && (
            <Button size="sm" variant="ghost" onClick={() => setMode({ kind: "list" })}>
              返回列表
            </Button>
          )}
          {contentId && (
            <Button size="sm" variant="ghost" disabled={actionBusy} onClick={res.refresh}>
              刷新
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
      {!contentId ? (
        <EmptyState title="先选择或新建一篇内容" hint="版本历史按内容记录，保存后在这里查看与回滚。" />
      ) : res.loading && !res.data ? (
        <Skeleton rows={4} />
      ) : res.error && !res.data ? (
        <ErrorState message={res.error} onRetry={res.retry} />
      ) : (
        <>
          <div className="k-pane-bar">
            <span className="k-small k-muted">对比</span>
            <Select
              aria-label="基准版本"
              style={{ width: 110 }}
              value={base}
              onChange={(event) => setBase(event.target.value ? Number(event.target.value) : "")}
            >
              {versionOptions}
            </Select>
            <span aria-hidden="true" className="k-faint">→</span>
            <Select
              aria-label="目标版本"
              style={{ width: 110 }}
              value={target}
              onChange={(event) => setTarget(event.target.value ? Number(event.target.value) : "")}
            >
              {versionOptions}
            </Select>
            <Button
              size="sm"
              disabled={actionBusy || base === "" || target === "" || base === target}
              onClick={() => void runDiff(Number(base), Number(target))}
            >
              对比
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={actionBusy || base === "" || target === ""}
              onClick={() => {
                setBase(target);
                setTarget(base);
              }}
            >
              交换
            </Button>
            {currentSeq !== null && latestSeq !== undefined && currentSeq !== latestSeq && (
              <Button size="sm" variant="ghost" disabled={actionBusy} onClick={() => void runDiff(currentSeq, latestSeq)}>
                当前 → 最新
              </Button>
            )}
          </div>

          <div className="k-scroll k-scroll-y kc-history-body">
            {actionBusy && busyLabel && (
              <p className="k-small k-muted" role="status">{busyLabel}</p>
            )}

            {mode.kind === "list" && (
              <>
                <DataTable
                  columns={columns}
                  rows={visible}
                  rowKey={(item) => String(item.seq)}
                  loading={res.loading}
                  empty="暂无版本。"
                />
                {items.length > 12 && (
                  <Button size="sm" variant="ghost" onClick={() => setExpanded((value) => !value)}>
                    {expanded ? "收起" : `显示全部 ${items.length} 个版本`}
                  </Button>
                )}
              </>
            )}
            {mode.kind === "diff" && (
              <div className="k-stack">
                <div className="k-spread">
                  <span className="k-mono k-small k-muted">v{mode.from} → v{mode.to}</span>
                  <div className="k-row-tight">
                    <Button size="sm" variant="ghost" disabled={actionBusy} onClick={() => void runDiff(mode.to, mode.from)}>
                      反向对比
                    </Button>
                    <Button size="sm" variant="ghost" disabled={!diff} onClick={() => void copyText(diff, " diff")}>
                      复制 diff
                    </Button>
                  </div>
                </div>
                <DiffView diff={diff} />
              </div>
            )}
            {mode.kind === "show" && snapshot && (
              <SnapshotView snapshot={snapshot} items={items} onCopy={(text, label) => void copyText(text, label)} />
            )}
            {mode.kind === "blame" && blame && <BlameView blame={blame} seq={mode.seq} />}
          </div>
        </>
      )}
    </section>
  );
}