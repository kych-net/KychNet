import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  NetworkEvent,
  NetworkStatus,
  RepoBranchStats,
  RepoCommitStats,
  RepoDetail,
  RepoStats,
  SystemResources,
} from "../api";

const POLL_MS = 10_000;

function fmtBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function fmtDuration(secs: number): string {
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  return days > 0 ? `${days} 天 ${hours} 小时` : `${hours} 小时`;
}

/** 把时间戳或 ISO 时间显示成简短的本地时间；无效值原样返回。 */
function fmtTime(value: string | number): string {
  const d = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

/** 简单的用量条：超过 85% 变警示色。 */
function UsageBar({ used, total }: { used: number; total: number }) {
  const percent = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  // 数字必须放在条外面：.res-bar 只有 8px 高且 overflow:hidden，
  // 文字塞进去会被裁掉，页面上只剩一条空条。
  return (
    <div className="res-usage">
      <div className="res-bar">
        <div
          className={percent >= 85 ? "res-bar-fill warn" : "res-bar-fill"}
          style={{ width: `${percent}%` }}
        />
      </div>
      <span className="res-bar-label">
        {percent}% · {fmtBytes(used)} / {fmtBytes(total)}
      </span>
    </div>
  );
}

function MiniTrend({
  history,
  value,
  max,
  label,
}: {
  history: SystemResources["history"];
  value: (point: SystemResources["history"][number]) => number | null;
  max: number;
  label: string;
}) {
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
    <div className="res-trend">
      <div className="res-trend-chart">
        <div className="res-trend-y-axis" aria-hidden="true">
          <span>{max}%</span>
          <span>{max / 2}%</span>
          <span>0%</span>
        </div>
        <div className="res-trend-plot">
          <svg viewBox="0 0 600 120" role="img" aria-label={label} preserveAspectRatio="none">
            {[10, 35, 60, 85, 110].map((y) => (
              <line key={y} x1="0" y1={y} x2="600" y2={y} />
            ))}
            {[0, 150, 300, 450, 600].map((x) => (
              <line key={x} x1={x} y1="10" x2={x} y2="110" />
            ))}
            {points.length > 1 && <polyline points={points.join(" ")} />}
          </svg>
          {points.length < 2 && <span className="hint">正在积累历史采样…</span>}
        </div>
      </div>
      {xTicks.length > 0 && (
        <div className="res-trend-x-axis">
          {xTicks.map((tick, index) => (
            <span key={`${tick.full}-${index}`} title={tick.full}>{tick.time}</span>
          ))}
        </div>
      )}
    </div>
  );
}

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

function NetworkPanel({ status }: { status: NetworkStatus }) {
  const stale = Math.abs(Date.now() / 1000 - status.checked_at) > 120;
  const healthy = status.healthy && !stale;
  return (
    <section className="res-card res-wide res-network">
      <div className="res-network-heading">
        <div>
          <h4>公网 IPv6 网络哨兵</h4>
          <p className="hint">
            {status.interface} · {status.expected_address} · 网关 {status.gateway}
          </p>
        </div>
        <span className={`res-health ${healthy ? "ok" : "bad"}`}>
          {stale ? "巡检数据过期" : healthy ? "网络正常" : "发现异常"}
        </span>
      </div>
      <div className="res-network-meta">
        <span>最近检查 {fmtTime(status.checked_at)}</span>
        <span>连续失败 {status.consecutive_failures} 次</span>
        <span>最近正常 {status.last_healthy_at ? fmtTime(status.last_healthy_at) : "尚无记录"}</span>
        <span>最近变化 {fmtTime(status.last_change_at)}</span>
      </div>
      <div className="res-checks">
        {status.checks.map((check) => (
          <div className={`res-check ${check.ok ? "ok" : "bad"}`} key={check.name}>
            <b>{check.ok ? "通过" : "失败"} · {checkLabel(check.name)}</b>
            <span>{check.detail}</span>
          </div>
        ))}
      </div>
      <h5 className="res-repo-subtitle">巡检事件</h5>
      {status.recent_events.length === 0 ? (
        <p className="hint">暂无状态变化事件；正常时每小时记录一次心跳。</p>
      ) : (
        <ul className="res-events">
          {status.recent_events.slice(0, 20).map((event) => (
            <li className={`res-event ${event.severity}`} key={`${event.at}-${event.message}`}>
              <span className="res-event-severity">
                {event.severity === "critical" ? "严重" : event.severity === "warning" ? "警告" : "信息"}
              </span>
              <div>
                <b>{event.message}</b>
                <p>{fmtTime(event.at)} · 连续失败 {event.consecutive_failures} 次</p>
                {event.failed_checks.length > 0 && (
                  <p>失败项：{event.failed_checks.map(checkLabel).join("、")}</p>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/// 对象存放位置的徽标：PG / 磁盘 / 缺失。
function BackendTag({ backend }: { backend: "pg" | "disk" | "missing" }) {
  const label = backend === "pg" ? "PG" : backend === "disk" ? "磁盘" : "缺失";
  return <span className={`res-backend res-backend-${backend}`}>{label}</span>;
}

/** 分支列表：分支名、tip、大小与存放位置。 */
function BranchList({ branches }: { branches: RepoBranchStats[] }) {
  if (branches.length === 0) return <p className="hint">无分支</p>;
  return (
    <div className="res-branches">
      {branches.map((b) => (
        <span className="res-branch" key={b.name} title={`${b.name} @ ${b.tip_oid}`}>
          <b>{b.name}</b>
          <code>{b.short_oid}</code>
          <span className="res-branch-size">
            {fmtBytes(b.size)}
            {b.backend === "pg" && b.stored_bytes > 0 && (
              <small> / {fmtBytes(b.stored_bytes)}</small>
            )}
          </span>
          <BackendTag backend={b.backend} />
        </span>
      ))}
    </div>
  );
}

/** 最近提交列表。 */
function CommitList({ commits }: { commits: RepoCommitStats[] }) {
  if (commits.length === 0) return <p className="hint">暂无提交</p>;
  return (
    <ul className="res-commits">
      {commits.map((c) => (
        <li key={c.oid} className="res-commit">
          <code className="res-commit-oid" title={c.oid}>
            {c.short_oid}
          </code>
          <BackendTag backend={c.backend} />
          <span className="res-commit-msg" title={c.message}>
            {c.message || "(无提交信息)"}
          </span>
          <span className="res-commit-size" title="对象原始字节 / PG 存储字节">
            {fmtBytes(c.size)} / {fmtBytes(c.pg_bytes)}
          </span>
          <span className="res-commit-meta">
            {c.author_name} · {fmtTime(c.committed_at)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** 单个仓库的存储占用卡片，默认折叠明细以免页面过长。 */
function RepoCard({ repo }: { repo: RepoStats }) {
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

  async function onToggle(event: React.SyntheticEvent<HTMLDetailsElement>) {
    if (!event.currentTarget.open || requested.current) return;
    await loadDetail();
  }

  return (
    <details className="res-repo" onToggle={onToggle}>
      <summary className="res-repo-summary">
        <span className="res-repo-title">{repo.slug}.git</span>
        <span className="res-repo-quick">
          <span title="PG 对象存储字节（压缩后）">PG {fmtBytes(repo.pg_bytes)}</span>
          {hasDisk && (
            <span title="磁盘 packfile + idx 字节">磁盘 {fmtBytes(repo.disk_bytes)}</span>
          )}
          <span title="对象数">{repo.objects} 对象</span>
          <span title="提交数">{repo.commits} 提交</span>
        </span>
      </summary>
      <div className="res-repo-body">
        <div className="res-repo-stats">
          <div><b>{fmtBytes(repo.pg_bytes)}</b><span>PG 占用（压缩后）</span></div>
          <div><b>{fmtBytes(repo.raw_bytes)}</b><span>对象原始大小</span></div>
          <div><b>{fmtBytes(repo.disk_bytes)}</b><span>硬盘占用 {repo.disk_packs ? `· ${repo.disk_packs} packs` : ""}</span></div>
          <div><b>{repo.commits}</b><span>提交数</span></div>
          <div><b>{repo.branches}</b><span>分支</span></div>
          <div><b>{repo.tags}</b><span>标签</span></div>
        </div>
        <p className="res-repo-note">
          默认分支 <code>{repo.default_branch}</code> · 大小列显示「原始 / PG 存储」，对象在分支间共享，勿按提交累加。
        </p>

        {loading && <p className="hint">加载明细…</p>}
        {loadError && !loading && (
          <p className="error">
            明细加载失败：{loadError}
            <button type="button" onClick={() => void loadDetail()}>
              重试
            </button>
          </p>
        )}
        {detail ? (
          <>
            <h5 className="res-repo-subtitle">分支（{detail.branch_list.length}）</h5>
            <BranchList branches={detail.branch_list} />

            <h5 className="res-repo-subtitle">
              最近提交（{repo.commits} 条中的前 {detail.commit_list.length} 条）
            </h5>
            <CommitList commits={detail.commit_list} />
          </>
        ) : (
          !loading && !loadError && <p className="hint">展开后加载分支与提交明细</p>
        )}
      </div>
    </details>
  );
}

/**
 * 资源监控：实时指标、60 分钟历史趋势、IPv6 巡检事件与仓库存储占用。
 */
export function ResourcesView() {
  const [res, setRes] = useState<SystemResources | null>(null);
  // 错误只由这里持有：不用 useFeedback 的自动清除，否则 12 秒后横幅消失、
  // 页面看起来「正常」但其实停在旧数据上，形成闪烁与误判。
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  // 上一次结果的时间戳：标签页切回来时不必立刻重扫（后端那次统计要扫
  // git_objects 与 LFS 目录），短时间内直接用现有数据。
  const lastLoadedAt = useRef(0);
  const alive = useRef(true);
  const timer = useRef<number | undefined>(undefined);

  const load = useCallback(async (force = false) => {
    if (!force && Date.now() - lastLoadedAt.current < POLL_MS / 2) return;
    try {
      const result = await api.systemResources();
      lastLoadedAt.current = Date.now();
      if (!alive.current) return;
      setRes(result);
      setError("");
    } catch (e) {
      // 已渲染的指标保持不动，只在顶部加一条错误横幅。
      if (!alive.current) return;
      setError((e as Error).message);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void load(true);
    const startPolling = () => {
      if (timer.current !== undefined) window.clearInterval(timer.current);
      timer.current = window.setInterval(() => void load(), POLL_MS);
    };
    const stopPolling = () => {
      if (timer.current !== undefined) window.clearInterval(timer.current);
      timer.current = undefined;
    };
    startPolling();
    // 页面隐藏时停掉轮询：后台标签页没必要每 10 秒让服务器扫一遍磁盘。
    const onVisible = () => {
      if (document.hidden) {
        stopPolling();
      } else {
        startPolling();
        void load();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive.current = false;
      stopPolling();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const memUsed =
    res && res.mem_total > res.mem_available ? res.mem_total - res.mem_available : 0;

  return (
    <div className="res-wrap">
      {error && (
        <p className="error res-error-banner" role="alert">
          数据刷新失败：{error}（下面是最近一次成功获取的数据）
          <button type="button" onClick={() => void load(true)} disabled={loading}>
            重试
          </button>
        </p>
      )}
      {!res ? (
        <p className="hint">{loading ? "加载中…" : "暂时没有可显示的指标，请点上方「重试」重新加载。"}</p>
      ) : (
      <>
      <div className="res-grid">
        <div className="res-card">
          <h4>负载</h4>
          <p className="res-big">
            {res.load1.toFixed(2)}
            <small> / {res.load15.toFixed(2)}</small>
          </p>
          <p className="hint">1 分钟 / 15 分钟 · {res.cpu_cores} 核</p>
          <p className="hint">开机 {fmtDuration(res.uptime_secs)}</p>
        </div>
        <div className="res-card">
          <h4>CPU 使用率</h4>
          <p className="res-big">{res.cpu_percent === null ? "采样中" : `${res.cpu_percent.toFixed(1)}%`}</p>
          <p className="hint">基于 /proc/stat 两次采样差值 · {res.cpu_cores} 核</p>
        </div>
        <div className="res-card">
          <h4>内存</h4>
          <UsageBar used={memUsed} total={res.mem_total} />
          <p className="hint">serve 进程常驻 {fmtBytes(res.process_rss)}</p>
        </div>
        <div className="res-card">
          <h4>交换内存</h4>
          <UsageBar used={res.swap_used} total={res.swap_total} />
          <p className="hint">{res.swap_total > 0 ? "发生换页时需关注磁盘 I/O" : "系统未配置 swap"}</p>
        </div>
        <div className="res-card">
          <h4>网络流量</h4>
          <p className="res-big">↓ {fmtBytes(res.net_rx_bytes)}</p>
          <p className="res-big">↑ {fmtBytes(res.net_tx_bytes)}</p>
          <p className="hint">上次资源采样至今 · 不含回环网卡</p>
        </div>
        {res.disks.map((disk) => (
          <div className="res-card" key={disk.label}>
            <h4>{disk.label}</h4>
            <p className="res-path" title={disk.path}>
              {disk.path}
            </p>
            <p className="res-big">{fmtBytes(disk.dir_bytes)}</p>
            <p className="hint">目录自身占用</p>
            <UsageBar used={disk.used_bytes} total={disk.total_bytes} />
          </div>
        ))}
        <div className="res-card">
          <h4>数据库</h4>
          <p className="res-big">{fmtBytes(res.db_bytes)}</p>
          <p className="hint">
            git_objects {res.git_objects} 行 · 原始 {fmtBytes(res.git_objects_bytes)}
          </p>
          <p className="hint">LFS 对象 {fmtBytes(res.lfs_bytes)}</p>
        </div>
      </div>

      {res.network.available ? (
        res.network.status ? (
          <NetworkPanel status={res.network.status} />
        ) : (
          <div className="res-card res-wide">
            <h4>公网 IPv6 网络哨兵</h4>
            <p className="error">状态文件无法读取，请检查 kychnet-network-guard.service。</p>
          </div>
        )
      ) : (
        <div className="res-card res-wide">
          <h4>公网 IPv6 网络哨兵</h4>
          <p className="hint">尚未启用；请安装并启动 kychnet-network-guard.timer。</p>
        </div>
      )}

      <h3 className="res-section-title">最近 60 分钟趋势</h3>
      <div className="res-trends">
        <div className="res-card">
          <h4>CPU 使用率</h4>
          <MiniTrend
            history={res.history}
            value={(point) => point.cpu_percent}
            max={100}
            label="最近 60 分钟 CPU 使用率"
          />
        </div>
        <div className="res-card">
          <h4>内存使用率</h4>
          <MiniTrend
            history={res.history}
            value={(point) => point.mem_total > 0 ? (point.mem_used / point.mem_total) * 100 : null}
            max={100}
            label="最近 60 分钟内存使用率"
          />
        </div>
        <div className="res-card">
          <h4>根分区使用率</h4>
          <MiniTrend
            history={res.history}
            value={(point) => point.disk_total > 0 ? (point.disk_used / point.disk_total) * 100 : null}
            max={100}
            label="最近 60 分钟根分区使用率"
          />
        </div>
      </div>

      <h3 className="res-section-title">仓库存储占用（{res.repos.length} 个仓库）</h3>
      {res.repos.length === 0 ? (
        <p className="hint">暂无仓库数据。</p>
      ) : (
        <div className="res-repos">
          {res.repos.map((repo) => (
            <RepoCard repo={repo} key={repo.id} />
          ))}
        </div>
      )}
      </>
      )}
    </div>
  );
}
