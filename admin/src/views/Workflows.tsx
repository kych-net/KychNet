import { api, type WorkflowItem, type WorkflowRun } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { useBusy } from "./projects/hooks";
import { Badge, Btn, ErrorState, useToast } from "../ui/primitives";
import { Table, type Column } from "./common";

function fmt(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "—";
}

type Props = {
  projectId: string;
  projectSlug: string;
};

type WorkflowsData = {
  workflowDir: string;
  items: WorkflowItem[];
  runs: WorkflowRun[];
};

/**
 * 项目级工作流面板。工作流定义与运行记录都属于项目，因此由 Projects
 * 传入当前选中的项目，不再自带项目选择器，也不会一次加载全部项目的数据。
 * 执行器是站点级资源，放在独立的 Runners 视图中管理。
 */
export function ProjectWorkflowsPanel({ projectId, projectSlug }: Props) {
  const toast = useToast();
  const actionBusy = useBusy();
  const workflows = useResource<WorkflowsData>(async () => {
    // 切换项目时清掉上一个项目的旧数据，保持原有的「换项目即清屏」语义。
    workflows.setData(() => null);
    if (!projectId) return { workflowDir: "", items: [], runs: [] };
    const [wf, runResult] = await Promise.all([
      api.projectWorkflows(projectId),
      api.projectRuns(projectId),
    ]);
    return { workflowDir: wf.workflow_dir, items: wf.items, runs: runResult.items };
  }, [projectId]);
  const workflowDir = workflows.data?.workflowDir ?? "";
  const items = workflows.data?.items ?? [];
  const runs = workflows.data?.runs ?? [];

  async function toggle(item: WorkflowItem) {
    if (!projectId) return;
    await actionBusy.run(async () => {
      try {
        await api.setProjectWorkflow(projectId, item.path, !item.enabled);
        toast(item.enabled ? "已停用工作流" : "已启用工作流", "ok");
        workflows.refresh();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function dispatch() {
    if (!projectId) return;
    await actionBusy.run(async () => {
      try {
        await api.dispatchProjectWorkflow(projectId);
        toast("已排入手动执行事件，稍后刷新运行记录", "ok");
        window.setTimeout(() => workflows.refresh(), 1200);
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  const itemColumns: Column<WorkflowItem>[] = [
    {
      key: "path",
      head: "定义",
      render: (row) => <code style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>{row.path}</code>,
    },
    {
      key: "enabled",
      head: "状态",
      width: "100px",
      render: (row) =>
        row.enabled ? <Badge tone="ok">已启用</Badge> : <Badge>未启用</Badge>,
    },
    {
      key: "actions",
      head: "操作",
      width: "90px",
      render: (row) => (
        <Btn size="sm" disabled={actionBusy.busy} onClick={() => void toggle(row)}>
          {row.enabled ? "停用" : "启用"}
        </Btn>
      ),
    },
  ];

  const runColumns: Column<WorkflowRun>[] = [
    {
      key: "path",
      head: "工作流",
      render: (row) => <code style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>{row.workflow_path}</code>,
    },
    { key: "event", head: "事件", width: "120px", render: (row) => row.event_kind },
    {
      key: "status",
      head: "状态",
      width: "180px",
      render: (row) => (
        <span className="row-tight">
          <Badge tone={row.conclusion === "success" ? "ok" : row.conclusion ? "danger" : ""}>
            {row.conclusion || row.status}
          </Badge>
          {row.skipped_reason && (
            <span className="hint" style={{ fontSize: 12 }}>{row.skipped_reason}</span>
          )}
        </span>
      ),
    },
    {
      key: "created",
      head: "创建时间",
      width: "170px",
      render: (row) => <span className="hint">{fmt(row.created_at)}</span>,
    },
  ];

  return (
    <div className="ws-pane">
      <div className="ws-bar">
        <span className="hint">
          项目 <strong>{projectSlug}</strong> 的工作流目录：
          <code style={{ fontFamily: "var(--font-mono)" }}>{workflowDir || "—"}</code>
        </span>
        <span style={{ marginLeft: "auto" }} className="row-tight">
          <Btn size="sm" onClick={() => void dispatch()} disabled={!projectId || actionBusy.busy}>
            手动触发一次
          </Btn>
          <Btn size="sm" onClick={() => workflows.refresh()} disabled={!projectId}>
            刷新
          </Btn>
        </span>
      </div>
      {workflows.error && (
        <ErrorState message={workflows.error} onRetry={workflows.retry} />
      )}
      <div className="ws-scroll">
        <div style={{ display: "grid", gap: 16 }}>
          <section style={{ display: "grid", gap: 8 }}>
            <strong>工作流定义</strong>
            <Table
              columns={itemColumns}
              rows={items}
              rowKey={(row) => row.path}
              loading={workflows.loading}
              empty="默认分支下没有找到 YAML 工作流。"
            />
          </section>
          <section style={{ display: "grid", gap: 8 }}>
            <strong>最近运行</strong>
            <Table
              columns={runColumns}
              rows={runs}
              rowKey={(row) => row.id}
              loading={workflows.loading}
              empty="暂无运行记录。"
            />
          </section>
        </div>
      </div>
    </div>
  );
}
