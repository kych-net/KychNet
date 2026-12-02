import { useRef, useState } from "react";
import { api } from "@admin/api";
import { useResource } from "@shared/hooks/useResource";
import { Button, Field, Input } from "@shared/ui/controls";
import { Badge } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Dialog } from "@shared/ui/Dialog";
import { ErrorState, Loading } from "@shared/ui/States";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { ServerDiffView } from "./DiffView";
import { useAction } from "../hooks";
import type { CommitDetail, CommitSummary } from "./types";
import { copyText, firstLine, formatTime, shortOid } from "./types";

const PAGE = 50;

type CommitPage = { items: CommitSummary[]; hasMore: boolean; offset: number };

/** 提交历史：DataTable 分页列表 + 详情 Dialog（差异 / 还原 / 建分支）。 */
export function HistoryView({
  projectId,
  refName,
  refreshKey,
  readOnly,
  onOpenRef,
  onChanged,
}: {
  projectId: string;
  refName: string;
  refreshKey: number;
  readOnly: boolean;
  onOpenRef: (ref: string) => void;
  onChanged: () => void;
}) {
  const toast = useToast();
  const ask = useConfirm();
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [branchName, setBranchName] = useState("");
  const { busy: acting, act } = useAction();

  // 分页请求描述：start=0 且 reset 时替换列表，否则追加「加载更多」结果。
  // 分支 / 刷新（listKey 变化）时在渲染期同步重置，保证 useResource 的
  // effect 触发时 fetcher 读到的是重置后的请求。
  const request = useRef({ start: 0, reset: true });
  const [loadKey, setLoadKey] = useState(0);
  const listKey = `${projectId}|${refName}|${refreshKey}`;
  const lastListKey = useRef(listKey);
  if (lastListKey.current !== listKey) {
    lastListKey.current = listKey;
    request.current = { start: 0, reset: true };
  }
  const pageData = useRef<CommitPage | null>(null);
  const commitsRes = useResource<CommitPage>(async () => {
    const { start, reset } = request.current;
    const res = await api.commits(projectId, refName, PAGE, start);
    const prev = reset ? [] : (pageData.current?.items ?? []);
    return {
      items: [...prev, ...res.items],
      hasMore: res.items.length === PAGE,
      offset: start + res.items.length,
    };
  }, [projectId, refName, refreshKey, loadKey]);
  pageData.current = commitsRes.data;
  const commits = commitsRes.data?.items ?? [];
  const hasMore = commitsRes.data?.hasMore ?? false;
  const offset = commitsRes.data?.offset ?? 0;
  const busy = commitsRes.loading;

  const reload = () => {
    request.current = { start: 0, reset: true };
    setLoadKey((value) => value + 1);
  };

  // 详情三态交给 useResource（内建代际守卫）：慢响应不能覆盖后点的提交。
  const detailRes = useResource<CommitDetail | null>(async () => {
    if (!selected) return null;
    const res = await api.commitDetail(projectId, selected);
    return res.item;
  }, [projectId, selected]);

  const open = (oid: string) => {
    setSelected(oid);
    setMessage("");
    setBranchName("");
  };

  const target = commits.find((commit) => commit.oid === selected);

  const revert = async () => {
    if (!selected) return;
    const ok = await ask(
      `这会把 ${shortOid(selected)}${target ? `「${firstLine(target.message)}」` : ""} 的改动反向应用，并在当前分支 ${refName} 上生成一个新的还原提交。\n已有历史不会被改写，但工作区内容会随之变化。`,
      { title: `还原提交 ${shortOid(selected)}？`, confirmLabel: "生成还原提交", danger: true },
    );
    if (!ok) return;
    await act(async () => {
      await api.revertCommit(projectId, { ref: refName, commit: selected, message: message.trim() || undefined });
      setMessage("");
      onChanged();
      reload();
    }, "已生成还原提交");
  };

  const createBranch = async () => {
    if (!selected || !branchName.trim()) return;
    await act(async () => {
      await api.createBranch(projectId, { name: branchName.trim(), from: selected });
      setBranchName("");
      onChanged();
    }, `已从 ${shortOid(selected)} 创建分支`);
  };

  const columns: Column<CommitSummary>[] = [
    { key: "oid", head: "提交", width: "84px", render: (c) => <code className="k-mono">{shortOid(c.oid)}</code> },
    { key: "msg", head: "说明", render: (c) => firstLine(c.message) },
    {
      key: "meta",
      head: "作者 / 时间",
      width: "200px",
      render: (c) => <span className="k-small k-muted">{c.author_name} · {formatTime(c.committed_at)}</span>,
    },
    {
      key: "merge",
      head: "",
      width: "60px",
      render: (c) => (c.second_parent_oid ? <Badge>合并</Badge> : null),
    },
  ];

  return (
    <div className="k-stack">
      <div className="k-section-head">
        <p className="k-small k-muted"><code className="k-mono">{refName}</code> · 点击提交查看差异</p>
        <Button size="sm" variant="ghost" onClick={reload} disabled={busy}>刷新</Button>
      </div>
      {commitsRes.error && <ErrorState message={commitsRes.error} onRetry={commitsRes.retry} />}
      <DataTable
        columns={columns}
        rows={commits}
        rowKey={(c) => c.oid}
        loading={busy}
        empty="暂无提交。"
        onRowClick={(c) => open(c.oid)}
      />
      {hasMore && (
        <Button
          onClick={() => {
            request.current = { start: offset, reset: false };
            setLoadKey((value) => value + 1);
          }}
          disabled={busy}
        >
          加载更多
        </Button>
      )}

      <Dialog open={!!selected} onClose={() => setSelected(null)} label="提交详情" wide>
        <h3 className="k-dialog-title">
          <code className="k-mono">{selected ? shortOid(selected) : ""}</code>
          {target ? ` ${firstLine(target.message)}` : ""}
        </h3>
        <div className="k-row-tight">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (!selected) return;
              void copyText(selected)
                .then(() => toast("提交 OID 已复制", "ok"))
                .catch((e) => toast(e instanceof Error ? e.message : String(e), "danger"));
            }}
          >
            复制 OID
          </Button>
          <Button size="sm" variant="ghost" onClick={() => { if (selected) { setSelected(null); onOpenRef(selected); } }}>
            浏览此版本
          </Button>
        </div>
        {detailRes.loading && <Loading text="加载差异…" />}
        {detailRes.error && <ErrorState message={detailRes.error} onRetry={detailRes.retry} />}
        {detailRes.data && <ServerDiffView files={detailRes.data.files} />}

        <Field label="还原此提交" hint={readOnly ? "当前 ref 不是分支，还原提交需要切换到分支。" : "说明可留空；会生成一个新的还原提交。"}>
          <div className="k-row-tight">
            <Input
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="还原提交说明（可留空）"
              disabled={readOnly || acting}
              aria-label="还原提交说明"
            />
            <Button onClick={() => void revert()} disabled={readOnly || acting}>还原</Button>
          </div>
        </Field>
        <Field label="从此提交新建分支">
          <div className="k-row-tight">
            <Input
              value={branchName}
              onChange={(e) => setBranchName(e.target.value)}
              placeholder="新分支名"
              disabled={acting}
              aria-label="新分支名"
              autoCapitalize="off"
              spellCheck={false}
            />
            <Button onClick={() => void createBranch()} disabled={acting || !branchName.trim()}>新建分支</Button>
          </div>
        </Field>
        <div className="k-dialog-actions">
          <Button onClick={() => setSelected(null)}>关闭</Button>
        </div>
      </Dialog>
    </div>
  );
}