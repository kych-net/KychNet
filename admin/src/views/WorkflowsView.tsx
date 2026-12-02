import { api, type WorkflowItem, type WorkflowRun } from "../api";
import { useResource } from "@shared/hooks/useResource";
import { useBusy } from "@shared/hooks/useBusy";
import { useToast } from "@shared/ui/Toast";
import { ErrorState } from "@shared/ui/States";
import { Button } from "@shared/ui/controls";
import { Badge, Card } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";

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
 * 项目级工作流面板。工作流定义与运行记录都属于项目，因此由 ProjectsView
 * 传入当前选中的项目，不再自带项目选择器，也不会一次加载全部项目的数据。
 * 执行器是站点级资源，放在独立的 RunnersView 中管理。
 */
export function ProjectWorkflowsPanel({ projectId, projectSlug }: Props) {
  const toast = useToast();
  const actionBusy = useBusy();
  const workflows = useResource<WorkflowsData>(async () => {
    // 切换项目时清掉上一个项目的旧数据，保持原有的「换项目即清屏」语义。
    workflows.setData(() => null);
    if (!projectId) return { workflowDir: "", items: [], runs: [] };
    // 只请求当前项目的工作流与运行记录。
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
      render: (row) => <code className="k-small">{row.path}</code>,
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
        <Button size="sm" disabled={actionBusy.busy} onClick={() => void toggle(row)}>
          {row.enabled ? "停用" : "启用"}
        </Button>
      ),
    },
  ];

  const runColumns: Column<WorkflowRun>[] = [
    {
      key: "path",
      head: "工作流",
      render: (row) => <code className="k-small">{row.workflow_path}</code>,
    },
    { key: "event", head: "事件", width: "120px", render: (row) => row.event_kind },
    {
      key: "status",
      head: "状态",
      width: "180px",
      render: (row) => (
        <span className="k-row-tight">
          <Badge
            tone={
              row.conclusion === "success" ? "ok" : row.conclusion ? "danger" : "neutral"
            }
          >
            {row.conclusion || row.status}
          </Badge>
          {row.skipped_reason && (
            <span className="k-muted k-xs">{row.skipped_reason}</span>
          )}
        </span>
      ),
    },
    {
      key: "created",
      head: "创建时间",
      width: "170px",
      render: (row) => <span className="k-muted k-small">{fmt(row.created_at)}</span>,
    },
  ];

  return (
    <div className="k-pane">
      <div className="k-view-bar">
        <span className="k-muted k-small">
          项目 <strong>{projectSlug}</strong> 的工作流目录：
          <code>{workflowDir || "—"}</code>
        </span>
        <span className="k-grow" />
        <Button size="sm" onClick={() => void dispatch()} disabled={!projectId || actionBusy.busy}>
          手动触发一次
        </Button>
        <Button size="sm" onClick={() => workflows.refresh()} disabled={!projectId}>
          刷新
        </Button>
      </div>
      {workflows.error && (
        <ErrorState message={workflows.error} onRetry={workflows.retry} />
      )}
      <div className="k-scroll k-scroll-y">
        <div className="k-stack">
          <Card>
            <strong>工作流定义</strong>
            <DataTable
              columns={itemColumns}
              rows={items}
              rowKey={(row) => row.path}
              loading={workflows.loading}
              empty="默认分支下没有找到 YAML 工作流。"
            />
          </Card>
          <Card>
            <strong>最近运行</strong>
            <DataTable
              columns={runColumns}
              rows={runs}
              rowKey={(row) => row.id}
              loading={workflows.loading}
              empty="暂无运行记录。"
            />
          </Card>
        </div>
      </div>
    </div>
  );
}