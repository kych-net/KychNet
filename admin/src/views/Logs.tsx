import { useState, type FormEvent } from "react";
import { api, type LogEntry, type LogsResponse } from "../lib/api";
import { useMediaQuery } from "./projects/hooks";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, Ck, ErrorState, Inp, Lbl, Modal, Sel, useToast } from "../ui/primitives";
import { ResponsiveTable, usePolling, type Column } from "./common";

const SERVICES: [string, string][] = [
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
const LEVELS: [string, string][] = [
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

function priorityTone(priority: string): "danger" | "warn" | "" {
  if (priority === "emerg" || priority === "alert" || priority === "crit" || priority === "err") return "danger";
  if (priority === "warning") return "warn";
  return "";
}

export function Logs() {
  const narrow = useMediaQuery("(max-width: 860px)");
  const [detail, setDetail] = useState<LogEntry | null>(null);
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
  const priority = (entry: LogEntry) => <Badge tone={priorityTone(entry.priority)}>{PRIORITY_LABELS[entry.priority] ?? entry.priority}</Badge>;
  const columns: Column<Row>[] = [
    { key: "time", head: "时间", width: "160px", render: (e) => <span style={{ fontSize: 13 }}>{formatTime(e.timestamp)}</span> },
    {
      key: "service",
      head: "来源",
      width: "130px",
      render: (e) => <span style={{ fontSize: 13 }}>{SERVICE_LABELS[e.service] ?? e.service}</span>,
    },
    {
      key: "level",
      head: "级别",
      width: "76px",
      render: priority,
    },
    {
      key: "message",
      head: "内容",
      render: (e) => <button type="button" className="log-open" onClick={() => setDetail(e)}>{e.message}</button>,
    },
    {
      key: "actions",
      head: "",
      align: "right",
      width: "70px",
      render: (e) => (
        <Btn size="sm" variant="ghost" onClick={() => void copy(e)}>复制</Btn>
      ),
    },
  ];

  return (
    <div className="admin-view" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <details key={String(narrow)} className="log-filters" open={!narrow}>
      <summary>筛选日志</summary>
      <form className="row" onSubmit={submit} style={{ flex: "none" }}>
        <Lbl label="日志来源">
          <Sel value={service} onChange={(e) => setService(e.target.value)} style={{ width: 170 }}>
            {SERVICES.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </Sel>
        </Lbl>
        <Lbl label="级别">
          <Sel value={level} onChange={(e) => setLevel(e.target.value)} style={{ width: 130 }}>
            {LEVELS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </Sel>
        </Lbl>
        <Lbl label="时间范围">
          <Sel value={hours} onChange={(e) => setHours(Number(e.target.value))} style={{ width: 130 }}>
            <option value={1}>最近 1 小时</option>
            <option value={24}>最近 24 小时</option>
            <option value={168}>最近 7 天</option>
          </Sel>
        </Lbl>
        <div className="grow" style={{ minWidth: 180 }}>
          <Lbl label="关键词">
            <Inp value={keyword} maxLength={100} onChange={(e) => setKeyword(e.target.value)}
              placeholder="服务名、请求 ID 或日志内容" />
          </Lbl>
        </div>
        <Btn variant="primary" type="submit" disabled={loading}>
          {loading ? "查询中…" : "查询"}
        </Btn>
      </form>
      </details>
      <div className="row" style={{ flex: "none" }}>
        <Ck label="每 15 秒刷新" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
        <span style={{ color: "var(--faint)", fontSize: 11 }}>
          {result ? `${result.items.length} 条 · 最多显示 500 条` : "正在加载…"}
        </span>
        {result?.retention_hint && (
          <span style={{ color: "var(--faint)", fontSize: 11 }}>保留策略：{result.retention_hint}</span>
        )}
        <span className="grow" />
        <Btn size="sm" onClick={() => logs.refresh()} disabled={loading}>刷新</Btn>
        <Btn size="sm" onClick={exportLogs} disabled={!result || result.items.length === 0}>
          导出筛选结果
        </Btn>
      </div>
      {logs.error && <ErrorState message={logs.error} onRetry={logs.retry} />}
      <ResponsiveTable columns={columns} rows={rows} rowKey={e => e.rowId} loading={loading}
        summary={entry => <><time dateTime={entry.timestamp}>{formatTime(entry.timestamp)}</time>{priority(entry)}<span className="log-summary">{entry.message}</span></>}
        details={entry => <><span>{SERVICE_LABELS[entry.service] ?? entry.service}</span><pre className="log-message">{entry.message}</pre>
          {entry.request_id && <code>请求 ID {entry.request_id}</code>}
          <Btn size="sm" onClick={() => void copy(entry)}>复制</Btn>
        </>}
        empty="当前筛选条件下没有日志。" />
      <Modal open={detail !== null} onClose={() => setDetail(null)} label="日志详情" wide>
        {detail && <>
          <h2 className="modal-title">日志详情</h2>
          <p className="row-tight">{formatTime(detail.timestamp)} {priority(detail)} {SERVICE_LABELS[detail.service] ?? detail.service}</p>
          {detail.request_id && <code>请求 ID {detail.request_id}</code>}
          <pre className="log-message">{detail.message}</pre>
          <div className="modal-acts">
            <Btn onClick={() => void copy(detail)}>复制</Btn>
            <Btn onClick={() => setDetail(null)}>关闭</Btn>
          </div>
        </>}
      </Modal>
    </div>
  );
}
