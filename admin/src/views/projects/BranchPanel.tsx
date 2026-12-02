import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, type BranchCompare, type CommitSummary } from "../../api";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { draftKey, flushPersist, loadChanges } from "@shared/lib/drafts";
import { Button, Field, Input, Select } from "@shared/ui/controls";
import { Badge, Card } from "@shared/ui/surfaces";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { DiffView, firstLine, formatTime, type BusyLock, type Workspace } from "./common";

/** 分支页：分支管理（切换 / 创建 / 删除）＋分支对比。 */
export function BranchPanel({ ws, branchBusy }: { ws: Workspace; branchBusy: BusyLock }) {
  const confirm = useConfirm();
  const toast = useToast();
  const [newBranch, setNewBranch] = useState("");

  async function createBranch(event: FormEvent) {
    event.preventDefault();
    const project = ws.project;
    const name = newBranch.trim();
    await branchBusy.run(async () => {
      try {
        const result = await api.createBranch(project.id, { name, from: ws.branchRef.current });
        if (ws.selectedRef.current?.id !== project.id) return;
        ws.setBranches(result.branches.length > 0 ? result.branches : [project.default_branch]);
        toast(`分支 ${name} 已创建`, "ok");
        setNewBranch("");
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function removeBranch(name: string) {
    if (name === ws.project.default_branch) return;
    const project = ws.project;
    await branchBusy.run(async () => {
      if (
        !(await confirm(`删除分支 ${name}？`, {
          title: "删除分支",
          confirmLabel: "删除",
          danger: true,
        }))
      ) {
        return;
      }
      try {
        const result = await api.deleteBranch(project.id, name);
        if (ws.selectedRef.current?.id !== project.id) return;
        const next = result.branches.length > 0 ? result.branches : [project.default_branch];
        ws.setBranches(next);
        toast(`分支 ${name} 已删除`, "ok");
        if (ws.branchRef.current === name) {
          // 当前分支被删：草稿先落盘留在原分支桶，再回默认分支并换草稿桶。
          const fallback = project.default_branch;
          flushPersist();
          ws.setChanges(loadChanges(draftKey(project.id, fallback)));
          ws.setBranch(fallback);
          ws.detailGen.current += 1;
          ws.closeEditor();
          await ws.loadTree(project, fallback, "");
        }
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  const columns: Column<string>[] = [
    {
      key: "name",
      head: "分支",
      render: (name) => (
        <span className="k-row-tight">
          <code className="k-small">{name}</code>
          {name === ws.project.default_branch && <Badge tone="accent">默认</Badge>}
          {name === ws.branch && <Badge tone="ok">当前</Badge>}
        </span>
      ),
    },
    {
      key: "actions",
      head: "操作",
      width: "170px",
      render: (name) => (
        <span className="k-row-tight">
          {name !== ws.branch && (
            <Button size="sm" variant="ghost" onClick={() => void ws.switchBranch(name)}>
              切换
            </Button>
          )}
          {name !== ws.project.default_branch && (
            <Button
              size="sm"
              variant="ghost"
              className="k-danger-text"
              disabled={branchBusy.busy}
              onClick={() => void removeBranch(name)}
            >
              删除
            </Button>
          )}
        </span>
      ),
    },
  ];

  return (
    <div className="k-stack">
      <Card>
        <strong>分支管理</strong>
        <DataTable
          columns={columns}
          rows={ws.branches}
          rowKey={(name) => name}
          empty="暂无分支。"
        />
        <form className="k-row" style={{ alignItems: "flex-end" }} onSubmit={createBranch}>
          <div className="k-grow" style={{ maxWidth: 320 }}>
            <Field label="新分支名" hint={`默认分支为 ${ws.project.default_branch}，不能删除。`}>
              <Input
                value={newBranch}
                onChange={(e) => setNewBranch(e.target.value)}
                placeholder="feature/…"
              />
            </Field>
          </div>
          <Button type="submit" disabled={branchBusy.busy || !newBranch.trim()}>
            {branchBusy.busy ? "创建中…" : `基于 ${ws.branch} 创建`}
          </Button>
        </form>
      </Card>
      <CompareSection ws={ws} />
    </div>
  );
}

/** 分支对比：source 相对 target 的领先提交与文件差异。 */
function CompareSection({ ws }: { ws: Workspace }) {
  const toast = useToast();
  // 来源/目标选择跨分支切换保留；切换项目时本面板按 key 重建，回到默认分支。
  const [source, setSource] = useState(ws.project.default_branch);
  const [target, setTarget] = useState(ws.project.default_branch);
  const [result, setResult] = useState<BranchCompare | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const compareGen = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  function invalidate() {
    compareGen.current += 1;
    abortRef.current?.abort();
    setBusy(false);
    setResult(null);
    setError("");
  }

  // 切项目 / 切分支（detailResetToken 递增）时清空对比结果并中止在途请求。
  useEffect(() => {
    invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.detailResetToken]);

  useEffect(() => {
    return () => {
      compareGen.current += 1;
      abortRef.current?.abort();
    };
  }, []);

  async function runCompare() {
    if (!source || !target || source === target) return;
    const project = ws.project;
    const startedBranch = ws.branchRef.current;
    const gen = ++compareGen.current;
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setBusy(true);
    setResult(null);
    setError("");
    try {
      const compare = await api.compare(project.id, source, target, controller.signal);
      if (
        compareGen.current !== gen ||
        ws.selectedRef.current?.id !== project.id ||
        ws.branchRef.current !== startedBranch
      ) {
        return;
      }
      setResult(compare.item);
    } catch (e) {
      if (
        gen === compareGen.current &&
        !controller.signal.aborted &&
        ws.selectedRef.current?.id === project.id
      ) {
        setError((e as Error).message);
        toast((e as Error).message, "danger");
      }
    } finally {
      if (gen === compareGen.current) setBusy(false);
    }
  }

  const commitColumns: Column<CommitSummary>[] = [
    {
      key: "message",
      head: "提交信息",
      render: (row) => <span className="k-truncate">{firstLine(row.message)}</span>,
    },
    {
      key: "oid",
      head: "提交",
      width: "100px",
      render: (row) => <code className="k-small k-muted">{row.oid.slice(0, 8)}</code>,
    },
    {
      key: "author",
      head: "作者",
      width: "140px",
      render: (row) => <span className="k-muted k-small">{row.author_name}</span>,
    },
    {
      key: "time",
      head: "时间",
      width: "170px",
      render: (row) => <span className="k-muted k-small">{formatTime(row.committed_at)}</span>,
    },
  ];

  return (
    <Card>
      <strong>分支对比</strong>
      <div className="k-row" style={{ alignItems: "flex-end" }}>
        <Field label="来源（领先方）">
          <Select
            value={source}
            onChange={(e) => {
              invalidate();
              setSource(e.target.value);
            }}
            style={{ width: "auto", minWidth: 140 }}
          >
            {ws.branches.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="目标（基准方）">
          <Select
            value={target}
            onChange={(e) => {
              invalidate();
              setTarget(e.target.value);
            }}
            style={{ width: "auto", minWidth: 140 }}
          >
            {ws.branches.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </Field>
        <Button
          variant="primary"
          disabled={busy || !source || !target || source === target}
          onClick={() => void runCompare()}
        >
          {busy ? "对比中…" : "开始对比"}
        </Button>
        {source === target && (
          <span className="k-muted k-small">来源与目标相同，请选择不同分支。</span>
        )}
      </div>
      {error && <ErrorState message={error} onRetry={() => void runCompare()} />}
      {result && (
        <>
          <div className="k-spread">
            <strong>领先提交（{result.commits.length}）</strong>
            {result.merge_base && (
              <span className="k-muted k-small">合并基点 {result.merge_base.slice(0, 8)}</span>
            )}
          </div>
          <DataTable
            columns={commitColumns}
            rows={result.commits}
            rowKey={(row) => row.oid}
            empty={`${source} 没有领先 ${target} 的提交。`}
          />
          <strong>文件差异（{result.files.length}）</strong>
          {result.files.length === 0 ? (
            <p className="k-muted k-small">
              两个分支的文件内容完全一致（可能只有空的快进关系）。
            </p>
          ) : (
            <DiffView files={result.files} />
          )}
        </>
      )}
      {!result && !busy && !error && (
        <p className="k-muted k-small">选择两个分支后开始对比。</p>
      )}
    </Card>
  );
}