import { useState, type FormEvent } from "react";
import { api, LogEntry, LogsResponse } from "../api";
import { useResource } from "@shared/hooks/useResource";
import { usePolling } from "@shared/hooks/useMediaQuery";
import { useToast } from "@shared/ui/Toast";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Button, Checkbox, Field, Input, Select } from "@shared/ui/controls";
import { Badge, Card, Section } from "@shared/ui/surfaces";

const SERVICES = [
  ["all", "全部服务"],
  ["kych-net.service", "网站后端"],
  ["kych-net-deploy-api.service", "部署批准 API"],
  ["kych-net-deploy.service", "部署执行器"],
  ["kychnet-network-guard.service", "IPv6 网络哨兵"],
  ["nginx.service", "Nginx"],
  ["postgresql.service", "PostgreSQL"],
  ["ssh.service", "SSH"],
];
const SERVICE_LABELS: Record<string, string> = Object.fromEntries(SERVICES);
const LEVELS = [
  ["debug", "调试及以上"], ["info", "信息及以上"], ["notice", "通知及以上"],
  ["warning", "警告及以上"], ["err", "错误及以上"], ["crit", "严重及以上"], ["alert", "警报及以上"], ["emerg", "紧急"],
];
const PRIORITY_LABELS: Record<string, string> = {
  emerg: "紧急", alert: "警报", crit: "严重", err: "错误",
  warning: "警告", notice: "通知", info: "信息", debug: "调试",
};

function queryString(service: string, level: string, hours: number, keyword: string): string {
  const params = new URLSearchParams({ service, level, hours: String(hours) });
  if (keyword.trim()) params.set("q", keyword.trim());
  return `?${params}`;
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function priorityTone(priority: string): "danger" | "warn" | "neutral" {
  if (priority === "emerg" || priority === "alert" || priority === "crit" || priority === "err") return "danger";
  if (priority === "warning") return "warn";
  return "neutral";
}

export function LogsView() {
  const [service, setService] = useState("all");
  const [level, setLevel] = useState("info");
  const [hours, setHours] = useState(24);
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState(keyword);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const toast = useToast();
  const logs = useResource<LogsResponse>(
    () => api.systemLogs(queryString(service, level, hours, search)),
    [service, level, hours, search],
  );
  // 页面在后台时跳过本轮，避免无意义的请求。
  usePolling(() => {
    if (!document.hidden) logs.refresh();
  }, 15_000, autoRefresh);
  const result = logs.data;
  const loading = logs.loading;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (keyword === search) {
      // 关键词没变时依赖不触发重 fetch，手动刷新以保持「点查询必查」。
      logs.refresh();
    } else {
      setSearch(keyword);
    }
  }

  function exportLogs() {
    if (!result) return;
    const lines = result.items.map((entry) => JSON.stringify(entry));
    const blob = new Blob([`${lines.join("\n")}\n`], { type: "application/x-ndjson" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `kychnet-logs-${new Date().toISOString().replace(/[:.]/g, "-")}.ndjson`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function copy(entry: LogEntry) {
    try {
      await navigator.clipboard.writeText(
        `${entry.timestamp} ${entry.service} ${entry.message}${entry.request_id ? ` request_id=${entry.request_id}` : ""}`,
      );
      toast("日志已复制", "ok");
    } catch {
      toast("复制失败，请手动选择日志文本", "danger");
    }
  }

  type Row = LogEntry & { rowId: string };
  const rows: Row[] = (result?.items ?? []).map((entry, index) => ({
    ...entry,
    rowId: `${index}-${entry.timestamp}-${entry.service}`,
  }));
  const columns: Column<Row>[] = [
    { key: "time", head: "时间", width: "160px", render: (e) => <span className="k-small">{formatTime(e.timestamp)}</span> },
    {
      key: "service",
      head: "来源",
      width: "130px",
      render: (e) => <span className="k-small">{SERVICE_LABELS[e.service] ?? e.service}</span>,
    },
    {
      key: "level",
      head: "级别",
      width: "76px",
      render: (e) => <Badge tone={priorityTone(e.priority)}>{PRIORITY_LABELS[e.priority] ?? e.priority}</Badge>,
    },
    {
      key: "message",
      head: "内容",
      render: (e) => (
        <div className="k-stack" style={{ gap: 2 }}>
          <span className="k-mono k-small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {e.message}
          </span>
          {e.request_id && <code className="k-xs k-faint">请求 ID：{e.request_id}</code>}
        </div>
      ),
    },
    {
      key: "actions",
      head: "",
      align: "right",
      width: "70px",
      render: (e) => (
        <Button size="sm" variant="ghost" onClick={() => void copy(e)}>复制</Button>
      ),
    },
  ];

  return (
    <div className="k-stack">
      <Section title="筛选">
        <Card>
          <form className="k-row" onSubmit={submit}>
            <Field label="日志来源">
              <Select value={service} onChange={(event) => setService(event.target.value)}>
                {SERVICES.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
              </Select>
            </Field>
            <Field label="级别">
              <Select value={level} onChange={(event) => setLevel(event.target.value)}>
                {LEVELS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
              </Select>
            </Field>
            <Field label="时间范围">
              <Select value={hours} onChange={(event) => setHours(Number(event.target.value))}>
                <option value={1}>最近 1 小时</option>
                <option value={24}>最近 24 小时</option>
                <option value={168}>最近 7 天</option>
              </Select>
            </Field>
            <div className="k-grow" style={{ minWidth: 180 }}>
              <Field label="关键词">
                <Input
                  value={keyword}
                  maxLength={100}
                  onChange={(event) => setKeyword(event.target.value)}
                  placeholder="服务名、请求 ID 或日志内容"
                />
              </Field>
            </div>
            <Button variant="primary" type="submit" disabled={loading}>
              {loading ? "查询中…" : "查询"}
            </Button>
          </form>
          <div className="k-spread">
            <div className="k-row">
              <Checkbox
                label="每 15 秒刷新"
                checked={autoRefresh}
                onChange={(event) => setAutoRefresh(event.target.checked)}
              />
              <span className="k-small k-faint">
                {result ? `${result.items.length} 条 · 最多显示 500 条` : "正在加载…"}
              </span>
            </div>
            <div className="k-row-tight">
              <Button size="sm" onClick={() => logs.refresh()} disabled={loading}>刷新</Button>
              <Button size="sm" onClick={exportLogs} disabled={!result || result.items.length === 0}>
                导出筛选结果
              </Button>
            </div>
          </div>
          {result?.retention_hint && (
            <p className="k-xs k-faint">保留策略：{result.retention_hint}</p>
          )}
        </Card>
      </Section>
      {logs.error && <ErrorState message={logs.error} onRetry={logs.retry} />}
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(e) => e.rowId}
        loading={loading}
        empty="当前筛选条件下没有日志。"
      />
    </div>
  );
}