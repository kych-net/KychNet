import { useState, type FormEvent } from "react";
import { api, WorkflowRunner } from "../api";
import { useBusy } from "@shared/hooks/useBusy";
import { useResource } from "@shared/hooks/useResource";
import { useToast } from "@shared/ui/Toast";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Button, Field, Input } from "@shared/ui/controls";
import { Badge, Card, Section } from "@shared/ui/surfaces";

function fmt(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "从未";
}

/**
 * 站点级执行器管理。工作流定义与运行记录属于项目（见项目 → 工作流），
 * 但 runner 池是全站共享的，因此单独作为一个管理视图。
 */
export function RunnersView() {
  const runners = useResource<WorkflowRunner[]>(() => api.runners().then((result) => result.items));
  const [runnerName, setRunnerName] = useState("");
  const [code, setCode] = useState("");
  const toast = useToast();
  const { busy, run } = useBusy();
  const [busyId, setBusyId] = useState<string | null>(null);

  async function registerRunner(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      setCode("");
      try {
        const result = await api.createRunner(runnerName, []);
        setCode(result.registration_code);
        setRunnerName("");
        toast("注册码只显示一次，请立即交给 kychrunner", "ok");
        runners.refresh();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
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
      toast((e as Error).message, "danger");
    } finally {
      setBusyId(null);
    }
  }

  const columns: Column<WorkflowRunner>[] = [
    { key: "name", head: "名称", render: (r) => <strong>{r.name}</strong> },
    { key: "protocol", head: "协议", render: (r) => `v${r.protocol_version}` },
    { key: "seen", head: "最近在线", render: (r) => fmt(r.last_seen_at) },
    {
      key: "state",
      head: "状态",
      render: (r) => (r.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="danger">已禁用</Badge>),
    },
    {
      key: "actions",
      head: "操作",
      align: "right",
      render: (r) => (
        <Button size="sm" disabled={busyId === r.id} onClick={() => void toggleRunner(r)}>
          {busyId === r.id ? "处理中…" : r.enabled ? "禁用" : "启用"}
        </Button>
      ),
    },
  ];

  return (
    <div className="k-stack">
      {runners.error && <ErrorState message={runners.error} onRetry={runners.retry} />}
      <Section title="注册执行器">
        <Card>
          <p className="k-small k-muted">
            执行器由全站共享，用于运行各项目的工作流；项目内的定义与记录请在「项目 → 工作流」中查看。
          </p>
          <form className="k-row" onSubmit={(e) => void registerRunner(e)}>
            <Field label="名称">
              <Input
                value={runnerName}
                onChange={(e) => setRunnerName(e.target.value)}
                required
                placeholder="runner-1"
              />
            </Field>
            <Button variant="primary" type="submit" disabled={busy}>
              {busy ? "生成中…" : "生成注册码"}
            </Button>
          </form>
          {code && (
            <div className="k-row">
              <Badge tone="accent">只显示一次</Badge>
              <code className="k-mono" style={{ overflowWrap: "anywhere" }}>{code}</code>
              <Button size="sm" onClick={() => void copyCode()}>复制</Button>
            </div>
          )}
        </Card>
      </Section>
      <Section title="执行器列表">
        <DataTable
          columns={columns}
          rows={runners.data ?? []}
          rowKey={(r) => r.id}
          loading={runners.loading}
          empty="还没有执行器。在上方填写名称并生成注册码，交给 kychrunner 注册后即可运行工作流。"
        />
      </Section>
    </div>
  );
}