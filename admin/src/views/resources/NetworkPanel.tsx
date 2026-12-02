import type { NetworkStatus } from "../../api";
import { Badge, Card } from "@shared/ui/surfaces";
import { fmtTime } from "./helpers";

const CHECK_LABELS: Record<string, string> = {
  ipv6_address: "公网 IPv6 地址",
  ipv6_route: "IPv6 默认路由",
  netplan_persistent: "netplan 持久配置",
  netplan_generated: "systemd 生成配置",
  ipv6_listeners: "IPv6 监听端口",
  public_ipv6_probe: "独立 IPv6 出站探测",
};

function checkLabel(name: string): string {
  return CHECK_LABELS[name] ?? name;
}

/** 公网 IPv6 网络哨兵：巡检结果、健康状态与最近事件。 */
export function NetworkPanel({ status }: { status: NetworkStatus }) {
  const stale = Math.abs(Date.now() / 1000 - status.checked_at) > 120;
  const healthy = status.healthy && !stale;
  return (
    <Card>
      <div className="k-spread">
        <div className="k-stack" style={{ gap: 2 }}>
          <strong>公网 IPv6 网络哨兵</strong>
          <span className="k-small k-muted">
            {status.interface} · {status.expected_address} · 网关 {status.gateway}
          </span>
        </div>
        <Badge tone={healthy ? "ok" : "danger"}>
          {stale ? "巡检数据过期" : healthy ? "网络正常" : "发现异常"}
        </Badge>
      </div>
      <div className="k-row k-small k-muted">
        <span>最近检查 {fmtTime(status.checked_at)}</span>
        <span>连续失败 {status.consecutive_failures} 次</span>
        <span>最近正常 {status.last_healthy_at ? fmtTime(status.last_healthy_at) : "尚无记录"}</span>
        <span>最近变化 {fmtTime(status.last_change_at)}</span>
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))",
          gap: "var(--k-space-2)",
        }}
      >
        {status.checks.map((check) => (
          <div
            key={check.name}
            className="k-stack"
            style={{
              gap: 4,
              padding: "var(--k-space-2) var(--k-space-3)",
              border: "1px solid var(--k-border)",
              borderRadius: "var(--k-r-sm)",
              background: "var(--k-surface-2)",
            }}
          >
            <span className="k-row-tight">
              <Badge tone={check.ok ? "ok" : "danger"}>{check.ok ? "通过" : "失败"}</Badge>
              <strong className="k-small">{checkLabel(check.name)}</strong>
            </span>
            <span className="k-xs k-muted" style={{ overflowWrap: "anywhere" }}>{check.detail}</span>
          </div>
        ))}
      </div>
      <strong className="k-small">巡检事件</strong>
      {status.recent_events.length === 0 ? (
        <p className="k-small k-faint">暂无状态变化事件；正常时每小时记录一次心跳。</p>
      ) : (
        <div className="k-stack" style={{ gap: "var(--k-space-2)" }}>
          {status.recent_events.slice(0, 20).map((event) => (
            <div className="k-row" key={`${event.at}-${event.message}`} style={{ alignItems: "flex-start" }}>
              <Badge tone={event.severity === "critical" ? "danger" : event.severity === "warning" ? "warn" : "neutral"}>
                {event.severity === "critical" ? "严重" : event.severity === "warning" ? "警告" : "信息"}
              </Badge>
              <div className="k-stack" style={{ gap: 2 }}>
                <strong className="k-small">{event.message}</strong>
                <span className="k-xs k-muted">
                  {fmtTime(event.at)} · 连续失败 {event.consecutive_failures} 次
                </span>
                {event.failed_checks.length > 0 && (
                  <span className="k-xs k-muted">失败项：{event.failed_checks.map(checkLabel).join("、")}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}