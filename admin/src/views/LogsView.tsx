import { useCallback, useEffect, useRef, useState } from "react";
import { api, LogEntry, LogsResponse } from "../api";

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

function priorityClass(priority: string): string {
  if (priority === "emerg" || priority === "alert" || priority === "crit") return "critical";
  if (priority === "err") return "error";
  if (priority === "warning") return "warning";
  return "normal";
}

export function LogsView() {
  const [service, setService] = useState("all");
  const [level, setLevel] = useState("info");
  const [hours, setHours] = useState(24);
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState(keyword);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [result, setResult] = useState<LogsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const abort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    try {
      const data = await api.systemLogs(queryString(service, level, hours, search), controller.signal);
      if (!alive.current) return;
      setResult(data);
      setError("");
    } catch (cause) {
      if (!alive.current || controller.signal.aborted) return;
      setError(cause instanceof Error ? cause.message : "日志查询失败");
    } finally {
      if (alive.current && !controller.signal.aborted) setLoading(false);
    }
  }, [service, level, hours, search]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      abort.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setLoading(true);
    setSearch(keyword);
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

  function copy(entry: LogEntry) {
    return navigator.clipboard.writeText(
      `${entry.timestamp} ${entry.service} ${entry.message}${entry.request_id ? ` request_id=${entry.request_id}` : ""}`,
    );
  }

  return (
    <div className="logs-wrap">
      <form className="logs-filters" onSubmit={submit}>
        <label>日志来源
          <select value={service} onChange={(event) => setService(event.target.value)}>
            {SERVICES.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select>
        </label>
        <label>级别
          <select value={level} onChange={(event) => setLevel(event.target.value)}>
            {LEVELS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select>
        </label>
        <label>时间范围
          <select value={hours} onChange={(event) => setHours(Number(event.target.value))}>
            <option value={1}>最近 1 小时</option>
            <option value={24}>最近 24 小时</option>
            <option value={168}>最近 7 天</option>
          </select>
        </label>
        <label className="logs-keyword">关键词
          <input value={keyword} maxLength={100} onChange={(event) => setKeyword(event.target.value)} placeholder="服务名、请求 ID 或日志内容" />
        </label>
        <button type="submit" disabled={loading}>{loading ? "查询中…" : "查询"}</button>
      </form>
      <div className="logs-toolbar">
        <label className="logs-auto"><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} />每 15 秒刷新</label>
        <span className="hint">{result ? `${result.items.length} 条 · 最多显示 500 条` : "正在加载…"}</span>
        <button type="button" onClick={() => void load()} disabled={loading}>刷新</button>
        <button type="button" onClick={exportLogs} disabled={!result || result.items.length === 0}>导出筛选结果</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {result?.retention_hint && <p className="hint">保留策略：{result.retention_hint}</p>}
      {result && result.items.length === 0 && !error && <p className="hint">当前筛选条件下没有日志。</p>}
      <div className="logs-list" aria-live="polite">
        {result?.items.map((entry, index) => (
          <article className={`log-entry ${priorityClass(entry.priority)}`} key={`${entry.timestamp}-${entry.service}-${index}`}>
            <div className="log-meta">
              <time>{formatTime(entry.timestamp)}</time>
              <span className="log-service">{SERVICE_LABELS[entry.service] ?? entry.service}</span>
              <span className={`log-level ${priorityClass(entry.priority)}`}>{PRIORITY_LABELS[entry.priority] ?? entry.priority}</span>
              <button type="button" className="log-copy" onClick={() => void copy(entry)}>复制</button>
            </div>
            <pre>{entry.message}</pre>
            {entry.request_id && <code className="log-request-id">请求 ID：{entry.request_id}</code>}
          </article>
        ))}
      </div>
    </div>
  );
}
