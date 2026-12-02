import { useEffect, useRef, useState } from "react";
import { api, type Content, type ContentRevision } from "../../lib/api";
import { useResource } from "../../hooks/useResource";
import { Badge, Btn, EmptyState, ErrorState, Sel, Skeleton, useConfirm, useToast } from "../../ui/primitives";
import { Table, type Column } from "../common";
import { buildBlame, downloadSnapshot, type Blame, type Snapshot } from "./history";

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

/** 把 unified diff 按行染色。后端用 similar 输出标准 unified diff。 */
function DiffView({ diff }: { diff: string }) {
  if (!diff) return <p className="hint">两个版本内容相同。</p>;
  const lines = diff.split("\n");
  return (
    <pre className="cnt-pre">
      {lines.map((line, index) => {
        const cls = line.startsWith("+")
          ? "cnt-diff-add"
          : line.startsWith("-")
            ? "cnt-diff-del"
            : line.startsWith("@@")
              ? "cnt-diff-hunk"
              : line.startsWith("---") || line.startsWith("+++")
                ? "cnt-diff-head"
                : "";
        return (
          <span key={index} className={cls}>
            {line || " "}
            {"\n"}
          </span>
        );
      })}
    </pre>
  );
}

/** git show：版本快照（只读全文 + 复制 / 下载）。 */
function SnapshotView({
  snapshot,
  items,
  onCopy,
}: {
  snapshot: Snapshot;
  items: ContentRevision[];
  onCopy: (text: string, label: string) => void;
}) {
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <div className="spread">
        <span className="hint" style={{ fontFamily: "var(--font-mono)" }}>
          v{snapshot.seq} · {snapshot.format} · 只读
        </span>
        <div className="row-tight">
          <Btn size="sm" onClick={() => onCopy(snapshot.body, "快照")}>
            复制全文
          </Btn>
          <Btn size="sm" onClick={() => downloadSnapshot(snapshot, items)}>
            下载快照
          </Btn>
        </div>
      </div>
      <pre className="cnt-pre">{snapshot.body}</pre>
    </div>
  );
}

/** git blame：逐行追溯，每行标注最后修改它的版本。 */
function BlameView({ blame, seq }: { blame: Blame; seq: number }) {
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <p className="hint" style={{ margin: 0 }}>
        v{seq} 每行最后由哪个版本修改
        {blame.truncated ? `（版本较多，仅追溯最近 30 个，自 v${blame.from} 起）` : ""}
      </p>
      <div className="tbl-wrap" style={{ maxHeight: 420, overflowY: "auto" }}>
        <table className="tbl">
          <tbody>
            {blame.lines.map((line, index) => (
              <tr key={index}>
                <td style={{ width: 64, fontFamily: "var(--font-mono)", fontSize: 12 }}>v{blame.origins[index]}</td>
                <td style={{ width: 56, fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--faint)" }}>{index + 1}</td>
                <td style={{ fontFamily: "var(--font-mono)", fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                  {line || " "}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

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
        okLabel: "回滚",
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
        <span className="row-tight">
          <span style={{ fontFamily: "var(--font-mono)" }}>v{item.seq}</span>
          {item.seq === currentSeq && <Badge tone="accent">当前</Badge>}
        </span>
      ),
    },
    {
      key: "message",
      head: "说明",
      render: (item) => (
        <div style={{ display: "grid", gap: 2 }}>
          <span style={{ fontSize: 13 }}>{item.message || "（无提交说明）"}</span>
          <span className="hint" style={{ fontSize: 12 }}>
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
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>
          <span style={{ color: "var(--ok)" }}>+{item.added}</span>{" "}
          <span style={{ color: "var(--danger)" }}>-{item.removed}</span>
        </span>
      ),
    },
    {
      key: "actions",
      head: "操作",
      width: "300px",
      render: (item) => (
        <div className="row-tight" style={{ flexWrap: "wrap" }}>
          <Btn size="sm" variant="ghost" onClick={() => setBase(item.seq)}>基准</Btn>
          <Btn size="sm" variant="ghost" onClick={() => setTarget(item.seq)}>目标</Btn>
          <Btn size="sm" disabled={actionBusy} onClick={() => void showSnapshot(item.seq)}>快照</Btn>
          <Btn size="sm" disabled={actionBusy} onClick={() => void showBlame(item.seq)}>追溯</Btn>
          {item.seq !== currentSeq && (
            <Btn size="sm" variant="danger" disabled={actionBusy} onClick={() => void revert(item.seq)}>
              回滚
            </Btn>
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
    <section className="ws-pane" aria-label="版本历史">
      <div className="ws-bar">
        <span className="row-tight">
          <strong>版本历史</strong>
          <Badge>{items.length}</Badge>
        </span>
        <div className="row-tight" style={{ marginLeft: "auto" }}>
          {contentId && mode.kind !== "list" && (
            <Btn size="sm" variant="ghost" onClick={() => setMode({ kind: "list" })}>
              返回列表
            </Btn>
          )}
          {contentId && (
            <Btn size="sm" variant="ghost" disabled={actionBusy} onClick={res.refresh}>
              刷新
            </Btn>
          )}
          <Btn size="sm" variant="ghost" onClick={onClose}>
            关闭
          </Btn>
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
          <div className="ws-bar">
            <span className="hint">对比</span>
            <Sel
              aria-label="基准版本"
              style={{ width: 110 }}
              value={base}
              onChange={(event) => setBase(event.target.value ? Number(event.target.value) : "")}
            >
              {versionOptions}
            </Sel>
            <span aria-hidden="true" className="hint">→</span>
            <Sel
              aria-label="目标版本"
              style={{ width: 110 }}
              value={target}
              onChange={(event) => setTarget(event.target.value ? Number(event.target.value) : "")}
            >
              {versionOptions}
            </Sel>
            <Btn
              size="sm"
              disabled={actionBusy || base === "" || target === "" || base === target}
              onClick={() => void runDiff(Number(base), Number(target))}
            >
              对比
            </Btn>
            <Btn
              size="sm"
              variant="ghost"
              disabled={actionBusy || base === "" || target === ""}
              onClick={() => {
                setBase(target);
                setTarget(base);
              }}
            >
              交换
            </Btn>
            {currentSeq !== null && latestSeq !== undefined && currentSeq !== latestSeq && (
              <Btn size="sm" variant="ghost" disabled={actionBusy} onClick={() => void runDiff(currentSeq, latestSeq)}>
                当前 → 最新
              </Btn>
            )}
          </div>

          <div className="ws-scroll">
            {actionBusy && busyLabel && (
              <p className="hint" role="status">{busyLabel}</p>
            )}

            {mode.kind === "list" && (
              <>
                <Table
                  columns={columns}
                  rows={visible}
                  rowKey={(item) => String(item.seq)}
                  loading={res.loading}
                  empty="暂无版本。"
                />
                {items.length > 12 && (
                  <Btn size="sm" variant="ghost" style={{ marginTop: 8 }} onClick={() => setExpanded((value) => !value)}>
                    {expanded ? "收起" : `显示全部 ${items.length} 个版本`}
                  </Btn>
                )}
              </>
            )}
            {mode.kind === "diff" && (
              <div style={{ display: "grid", gap: 10 }}>
                <div className="spread">
                  <span className="hint" style={{ fontFamily: "var(--font-mono)" }}>v{mode.from} → v{mode.to}</span>
                  <div className="row-tight">
                    <Btn size="sm" variant="ghost" disabled={actionBusy} onClick={() => void runDiff(mode.to, mode.from)}>
                      反向对比
                    </Btn>
                    <Btn size="sm" variant="ghost" disabled={!diff} onClick={() => void copyText(diff, " diff")}>
                      复制 diff
                    </Btn>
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
