import { useState, type FormEvent } from "react";
import { api, type WorkflowRunner } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, ErrorState, Inp, Lbl, Sel, useConfirm, useToast } from "../ui/primitives";
import { SecretRow, ResponsiveTable, errMsg, fmtDate, type Column } from "./common";

/**
 * 站点级执行器管理。工作流定义与运行记录属于项目（见项目 → 工作流），
 * 但 runner 池是全站共享的，因此单独作为一个管理视图。
 */
export function Runners() {
  const runners = useResource<WorkflowRunner[]>(() => api.runners().then((r) => r.items));
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [runnerName, setRunnerName] = useState("");
  const [code, setCode] = useState("");
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function registerRunner(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setCode("");
    try {
      const result = await api.createRunner(runnerName, []);
      setCode(result.registration_code);
      setRunnerName("");
      toast("注册码只显示一次，请立即交给 kychrunner", "ok");
      runners.refresh();
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setBusy(false);
    }
  }

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      toast("注册码已复制", "ok");
    } catch {
      toast("复制失败，请手动选择注册码文本", "danger");
    }
  }

  async function toggleRunner(runner: WorkflowRunner) {
    if (runner.enabled && !(await confirm(`禁用执行器「${runner.name}」？禁用后该执行器将无法领取新的任务。`, {
      title: "禁用执行器", okLabel: "禁用", danger: true,
    }))) return;
    setBusyId(runner.id);
    try {
      await api.setRunnerEnabled(runner.id, !runner.enabled);
      toast(runner.enabled ? `已禁用「${runner.name}」` : `已启用「${runner.name}」`, "ok");
      runners.refresh();
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setBusyId(null);
    }
  }

  const rows = (runners.data ?? []).filter(runner =>
    runner.name.toLowerCase().includes(search.trim().toLowerCase()) &&
    (status === "all" || runner.enabled === (status === "enabled")));
  const state = (runner: WorkflowRunner) => runner.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="danger">已禁用</Badge>;
  const seen = (runner: WorkflowRunner) => fmtDate(runner.last_seen_at, "从未");
  const actions = (runner: WorkflowRunner) => (
    <details className="row-actions">
      <summary aria-label={`操作：${runner.name}`}>操作</summary>
      <Btn size="sm" disabled={busyId !== null} variant={runner.enabled ? "danger" : "default"} onClick={() => void toggleRunner(runner)}>
        {busyId === runner.id ? "处理中…" : runner.enabled ? "禁用执行器" : "启用执行器"}
      </Btn>
    </details>
  );
  const columns: Column<WorkflowRunner>[] = [
    { key: "name", head: "名称", render: runner => <strong>{runner.name}</strong> },
    { key: "protocol", head: "协议", render: runner => `v${runner.protocol_version}` },
    { key: "seen", head: "最近在线", render: seen },
    { key: "state", head: "状态", render: state },
    { key: "actions", head: "操作", width: "110px", render: actions },
  ];

  return (
    <div className="admin-view" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <form className="row" onSubmit={(e) => void registerRunner(e)} style={{ flex: "none" }}>
        <div className="row-tight">
          <h2 className="card-title" style={{ margin: 0, fontSize: 16 }}>执行器</h2>
        </div>
        <Lbl label="名称">
          <Inp value={runnerName} onChange={(e) => setRunnerName(e.target.value)}
            required placeholder="runner-1" style={{ width: 200 }} />
        </Lbl>
        <Btn variant="primary" type="submit" disabled={busy}>{busy ? "生成中…" : "生成注册码"}</Btn>
      </form>
      <p style={{ margin: 0, color: "var(--muted)", fontSize: 13, flex: "none" }}>
        执行器由全站共享，用于运行各项目的工作流；项目内的定义与记录请在「项目 → 工作流」中查看。
      </p>
      {code && (
        <div style={{ flex: "none", display: "grid", gap: 8 }}>
          <SecretRow badge="只显示一次" value={code} onCopy={copyCode} />
        </div>
      )}
      {runners.error && <ErrorState message={runners.error} onRetry={runners.retry} />}
      <div className="admin-filters">
        <Inp type="search" aria-label="搜索执行器名称" placeholder="搜索执行器名称" value={search} onChange={event => setSearch(event.target.value)} />
        <Sel aria-label="执行器状态" value={status} onChange={event => setStatus(event.target.value)}>
          <option value="all">全部状态</option>
          <option value="enabled">已启用</option>
          <option value="disabled">已禁用</option>
        </Sel>
      </div>
      <ResponsiveTable
        columns={columns}
        rows={rows}
        summary={runner => <><strong>{runner.name}</strong>{state(runner)}<span>{seen(runner)}</span></>}
        details={runner => <><span>协议 v{runner.protocol_version}</span>{actions(runner)}</>}
        rowKey={(r) => r.id}
        loading={runners.loading}
        empty="没有符合条件的执行器。"
      />
    </div>
  );
}
