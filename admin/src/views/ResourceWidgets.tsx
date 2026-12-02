import { useRef, useState, type SyntheticEvent } from "react";
import { api, type NetworkStatus, type RepoBranchStats, type RepoCommitStats, type RepoDetail, type RepoStats, type SystemResources } from "../lib/api";
import { Badge, Btn, Skeleton } from "../ui/primitives";
import { ErrorState } from "../ui/primitives";
import { fmtBytes, fmtTime } from "./common";

/* ============ 用量条：超过 85% 变警示色 ============ */
export function UsageBar({ used, total }: { used: number; total: number }) {
  const percent = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  return (
    <div style={{ display: "grid", gap: 4 }}>
      <div role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}
        style={{ height: 8, borderRadius: 999, background: "var(--panel2)", overflow: "hidden" }}>
        <div style={{ width: `${percent}%`, height: "100%", borderRadius: 999, background: percent >= 85 ? "var(--warn)" : "var(--accent)", transition: "width 0.3s ease" }} />
      </div>
      <span style={{ color: "var(--muted)", fontSize: 13 }}>
        {percent}% · {fmtBytes(used)} / {fmtBytes(total)}
      </span>
    </div>
  );
}

/* ============ 60 分钟迷你趋势图 ============ */
export function MiniTrend(props: {
  history: SystemResources["history"];
  value: (point: SystemResources["history"][number]) => number | null;
  max: number;
  label: string;
}) {
  const { history, value, max, label } = props;
  const points = history.flatMap((point, index) => {
    const current = value(point);
    if (current === null) return [];
    const x = history.length > 1 ? (index / (history.length - 1)) * 600 : 0;
    const y = 110 - Math.min(1, Math.max(0, current / max)) * 100;
    return [`${x.toFixed(1)},${y.toFixed(1)}`];
  });
  const xTicks = history.length > 1
    ? [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
      const point = history[Math.round(ratio * (history.length - 1))];
      const date = new Date(point.at * 1000);
      return {
        time: date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        full: fmtTime(point.at),
      };
    })
    : [];
  return (
    <div style={{ display: "grid", gap: 4 }}>
      <div style={{ display: "flex", gap: 8 }}>
        <div aria-hidden="true" style={{ display: "grid", alignContent: "space-between", textAlign: "right", padding: "2px 0", fontSize: 11, color: "var(--faint)" }}>
          <span>{max}%</span>
          <span>{max / 2}%</span>
          <span>0%</span>
        </div>
        <div className="grow" style={{ position: "relative" }}>
          <svg viewBox="0 0 600 120" role="img" aria-label={label} preserveAspectRatio="none"
            style={{ display: "block", width: "100%", height: 120 }}>
            {[10, 35, 60, 85, 110].map((y) => (
              <line key={y} x1="0" y1={y} x2="600" y2={y} stroke="var(--border)" strokeWidth="1" />
            ))}
            {[0, 150, 300, 450, 600].map((x) => (
              <line key={x} x1={x} y1="10" x2={x} y2="110" stroke="var(--border)" strokeWidth="1" />
            ))}
            {points.length > 1 && (
              <polyline points={points.join(" ")} fill="none" stroke="var(--accent)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
            )}
          </svg>
          {points.length < 2 && (
            <span style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--faint)", fontSize: 13 }}>
              正在积累历史采样…
            </span>
          )}
        </div>
      </div>
      {xTicks.length > 0 && (
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--faint)" }}>
          {xTicks.map((tick, index) => (
            <span key={`${tick.full}-${index}`} title={tick.full}>{tick.time}</span>
          ))}
        </div>
      )}
    </div>
  );
}

/* ============ 公网 IPv6 网络哨兵面板 ============ */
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

export function NetworkPanel({ status }: { status: NetworkStatus }) {
  const stale = Math.abs(Date.now() / 1000 - status.checked_at) > 120;
  const healthy = status.healthy && !stale;
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div className="spread">
        <div style={{ display: "grid", gap: 2 }}>
          <strong>公网 IPv6 网络哨兵</strong>
          <span style={{ color: "var(--muted)", fontSize: 13 }}>
            {status.interface} · {status.expected_address} · 网关 {status.gateway}
          </span>
        </div>
        <Badge tone={healthy ? "ok" : "danger"}>
          {stale ? "巡检数据过期" : healthy ? "网络正常" : "发现异常"}
        </Badge>
      </div>
      <div className="row" style={{ color: "var(--muted)", fontSize: 13 }}>
        <span>最近检查 {fmtTime(status.checked_at)}</span>
        <span>连续失败 {status.consecutive_failures} 次</span>
        <span>最近正常 {status.last_healthy_at ? fmtTime(status.last_healthy_at) : "尚无记录"}</span>
        <span>最近变化 {fmtTime(status.last_change_at)}</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 8 }}>
        {status.checks.map((check) => (
          <div key={check.name} style={{ display: "grid", gap: 4, padding: "8px 12px", border: "1px solid var(--border)", borderRadius: 10, background: "var(--panel2)" }}>
            <span className="row-tight">
              <Badge tone={check.ok ? "ok" : "danger"}>{check.ok ? "通过" : "失败"}</Badge>
              <strong style={{ fontSize: 13 }}>{checkLabel(check.name)}</strong>
            </span>
            <span style={{ fontSize: 11, color: "var(--muted)", overflowWrap: "anywhere" }}>{check.detail}</span>
          </div>
        ))}
      </div>
      <strong style={{ fontSize: 13 }}>巡检事件</strong>
      {status.recent_events.length === 0 ? (
        <p style={{ margin: 0, color: "var(--faint)", fontSize: 13 }}>暂无状态变化事件；正常时每小时记录一次心跳。</p>
      ) : (
        <div style={{ display: "grid", gap: 8 }}>
          {status.recent_events.slice(0, 20).map((event) => (
            <div className="row" key={`${event.at}-${event.message}`} style={{ alignItems: "flex-start" }}>
              <Badge tone={event.severity === "critical" ? "danger" : event.severity === "warning" ? "warn" : ""}>
                {event.severity === "critical" ? "严重" : event.severity === "warning" ? "警告" : "信息"}
              </Badge>
              <div style={{ display: "grid", gap: 2 }}>
                <strong style={{ fontSize: 13 }}>{event.message}</strong>
                <span style={{ fontSize: 11, color: "var(--muted)" }}>
                  {fmtTime(event.at)} · 连续失败 {event.consecutive_failures} 次
                </span>
                {event.failed_checks.length > 0 && (
                  <span style={{ fontSize: 11, color: "var(--muted)" }}>失败项：{event.failed_checks.map(checkLabel).join("、")}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ============ 单仓库存储卡片：默认折叠，展开时才拉明细 ============ */
function BackendTag({ backend }: { backend: "pg" | "disk" | "missing" }) {
  const label = backend === "pg" ? "PG" : backend === "disk" ? "磁盘" : "缺失";
  const tone = backend === "pg" ? "accent" : backend === "disk" ? "" : "danger";
  return <Badge tone={tone}>{label}</Badge>;
}

function BranchList({ branches }: { branches: RepoBranchStats[] }) {
  if (branches.length === 0) return <p style={{ margin: 0, color: "var(--faint)", fontSize: 13 }}>无分支</p>;
  return (
    <div className="row" style={{ gap: 8 }}>
      {branches.map((b) => (
        <span className="row-tight" key={b.name} title={`${b.name} @ ${b.tip_oid}`} style={{ fontSize: 13 }}>
          <strong>{b.name}</strong>
          <code style={{ fontSize: 11, color: "var(--muted)" }}>{b.short_oid}</code>
          <span style={{ fontSize: 11, color: "var(--muted)" }}>
            {fmtBytes(b.size)}
            {b.backend === "pg" && b.stored_bytes > 0 && <> / {fmtBytes(b.stored_bytes)}</>}
          </span>
          <BackendTag backend={b.backend} />
        </span>
      ))}
    </div>
  );
}

function CommitList({ commits }: { commits: RepoCommitStats[] }) {
  if (commits.length === 0) return <p style={{ margin: 0, color: "var(--faint)", fontSize: 13 }}>暂无提交</p>;
  return (
    <div style={{ display: "grid", gap: 8 }}>
      {commits.map((c) => (
        <div className="row" key={c.oid} style={{ gap: 8, flexWrap: "nowrap" }}>
          <code title={c.oid} style={{ fontSize: 11, color: "var(--muted)" }}>{c.short_oid}</code>
          <BackendTag backend={c.backend} />
          <span className="grow" title={c.message} style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {c.message || "(无提交信息)"}
          </span>
          <span title="对象原始字节 / PG 存储字节" style={{ fontSize: 11, color: "var(--muted)", whiteSpace: "nowrap" }}>
            {fmtBytes(c.size)} / {fmtBytes(c.pg_bytes)}
          </span>
          <span style={{ fontSize: 11, color: "var(--faint)", whiteSpace: "nowrap" }}>
            {c.author_name} · {new Date(c.committed_at).toLocaleString()}
          </span>
        </div>
      ))}
    </div>
  );
}

export function RepoCard({ repo }: { repo: RepoStats }) {
  const hasDisk = repo.disk_bytes > 0 || repo.disk_packs > 0;
  const [detail, setDetail] = useState<RepoDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const requested = useRef(false);

  // 展开时才拉明细：逐分支逐提交查对象位置有成本，不该跟着 10 秒轮询跑。
  async function loadDetail() {
    requested.current = true;
    setLoading(true);
    try {
      setDetail(await api.repoDetail(repo.id));
      setLoadError("");
    } catch (e) {
      setLoadError((e as Error).message);
      // 失败后清掉「已请求」标记：收起再展开、或点「重试」都要能再拉一次。
      requested.current = false;
    } finally {
      setLoading(false);
    }
  }

  async function onToggle(event: SyntheticEvent<HTMLDetailsElement>) {
    if (!event.currentTarget.open || requested.current) return;
    await loadDetail();
  }

  const stats: [string, string][] = [
    [fmtBytes(repo.pg_bytes), "PG 占用（压缩后）"],
    [fmtBytes(repo.raw_bytes), "对象原始大小"],
    [fmtBytes(repo.disk_bytes), `硬盘占用${repo.disk_packs ? ` · ${repo.disk_packs} packs` : ""}`],
    [String(repo.commits), "提交数"],
    [String(repo.branches), "分支"],
    [String(repo.tags), "标签"],
  ];

  return (
    <details className="card" onToggle={(e) => void onToggle(e)}>
      <summary className="spread" style={{ cursor: "pointer", listStyle: "revert" }}>
        <strong style={{ fontFamily: "var(--font-mono)", fontSize: 14 }}>{repo.slug}.git</strong>
        <span className="row-tight" style={{ color: "var(--muted)", fontSize: 13 }}>
          <span title="PG 对象存储字节（压缩后）">PG {fmtBytes(repo.pg_bytes)}</span>
          {hasDisk && <span title="磁盘 packfile + idx 字节">磁盘 {fmtBytes(repo.disk_bytes)}</span>}
          <span title="对象数">{repo.objects} 对象</span>
          <span title="提交数">{repo.commits} 提交</span>
        </span>
      </summary>
      <div style={{ display: "grid", gap: 12 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(130px, 1fr))", gap: 8 }}>
          {stats.map(([value, label]) => (
            <div key={label} style={{ display: "grid", gap: 0 }}>
              <strong>{value}</strong>
              <span style={{ fontSize: 11, color: "var(--faint)" }}>{label}</span>
            </div>
          ))}
        </div>
        <p style={{ margin: 0, fontSize: 11, color: "var(--faint)" }}>
          默认分支 <code>{repo.default_branch}</code> · 大小列显示「原始 / PG 存储」，对象在分支间共享，勿按提交累加。
        </p>
        {loading && <Skeleton rows={3} />}
        {loadError && !loading && (
          <ErrorState message={`明细加载失败：${loadError}`} onRetry={() => void loadDetail()} />
        )}
        {detail ? (
          <>
            <strong style={{ fontSize: 13 }}>分支（{detail.branch_list.length}）</strong>
            <BranchList branches={detail.branch_list} />
            <strong style={{ fontSize: 13 }}>
              最近提交（{repo.commits} 条中的前 {detail.commit_list.length} 条）
            </strong>
            <CommitList commits={detail.commit_list} />
          </>
        ) : (
          !loading && !loadError && (
            <p style={{ margin: 0, color: "var(--faint)", fontSize: 13 }}>
              展开后加载分支与提交明细 <Btn size="sm" variant="ghost" onClick={() => void loadDetail()}>加载</Btn>
            </p>
          )
        )}
      </div>
    </details>
  );
}
