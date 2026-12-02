import { useState, type FormEvent } from "react";
import { api, type WorkflowRunner } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, ErrorState, Inp, Lbl, useToast } from "../ui/primitives";
import { SecretRow, Table, errMsg, fmtDate, type Column } from "./common";

/**
 * 站点级执行器管理。工作流定义与运行记录属于项目（见项目 → 工作流），
 * 但 runner 池是全站共享的，因此单独作为一个管理视图。
 */
export function Runners() {
  const runners = useResource<WorkflowRunner[]>(() => api.runners().then((r) => r.items));
  const [runnerName, setRunnerName] = useState("");
  const [code, setCode] = useState("");
  const toast = useToast();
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

  const columns: Column<WorkflowRunner>[] = [
    { key: "name", head: "名称", render: (r) => <strong>{r.name}</strong> },
    { key: "protocol", head: "协议", render: (r) => `v${r.protocol_version}` },
    { key: "seen", head: "最近在线", render: (r) => fmtDate(r.last_seen_at, "从未") },
    {
      key: "state",
      head: "状态",
      render: (r) => (r.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="danger">已禁用</Badge>),
    },
    {
      key: "actions",
      head: "操作",
      align: "right",
      width: "90px",
      render: (r) => (
        <Btn size="sm" disabled={busyId === r.id} onClick={() => void toggleRunner(r)}>
          {busyId === r.id ? "处理中…" : r.enabled ? "禁用" : "启用"}
        </Btn>
      ),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, height: "calc(100dvh - 76px)" }}>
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
      <Table
        columns={columns}
        rows={runners.data ?? []}
        rowKey={(r) => r.id}
        loading={runners.loading}
        empty="还没有执行器。在上方填写名称并生成注册码，交给 kychrunner 注册后即可运行工作流。"
      />
    </div>
  );
}
