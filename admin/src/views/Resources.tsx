import { useEffect, useRef, useState } from "react";
import { api, type SystemResources } from "../lib/api";
import { useResource } from "../hooks/useResource";
import { Badge, Btn, EmptyState, ErrorState, Skeleton } from "../ui/primitives";
import { fmtBytes, fmtUptime, usePolling } from "./common";
import { MiniTrend, NetworkPanel, RepoCard, UsageBar } from "./ResourceWidgets";

const POLL_MS = 10_000;

/**
 * 资源监控：实时指标、60 分钟历史趋势、IPv6 巡检事件与仓库存储占用。
 */
export function Resources() {
  // 上一次结果的时间戳：标签页切回来时不必立刻重扫（后端那次统计要扫
  // git_objects 与 LFS 目录），短时间内直接用现有数据。
  const lastLoadedAt = useRef(0);
  const resources = useResource<SystemResources>(() =>
    api.systemResources().then((result) => {
      lastLoadedAt.current = Date.now();
      return result;
    }),
  );
  const res = resources.data;
  const [visible, setVisible] = useState(() => !document.hidden);

  useEffect(() => {
    const onVisible = () => {
      setVisible(!document.hidden);
      if (!document.hidden && Date.now() - lastLoadedAt.current >= POLL_MS / 2) {
        resources.refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [resources.refresh]);

  // 页面隐藏时停掉轮询：后台标签页没必要每 10 秒让服务器扫一遍磁盘。
  usePolling(() => {
    if (Date.now() - lastLoadedAt.current >= POLL_MS / 2) resources.refresh();
  }, POLL_MS, visible);

  const memUsed =
    res && res.mem_total > res.mem_available ? res.mem_total - res.mem_available : 0;
  const metricCard = {
    display: "grid",
    gap: 4,
    justifyItems: "start",
    padding: "16px 20px",
    background: "var(--panel)",
    border: "1px solid var(--border)",
    borderRadius: 14,
  } as const;
  const bigNumber = { fontSize: 24, fontWeight: 650, lineHeight: 1.2, margin: 0 } as const;
  const label = { fontSize: 12, color: "var(--faint)", fontWeight: 600 } as const;
  const note = { margin: 0, color: "var(--muted)", fontSize: 13 } as const;

  return (
    <div className="admin-view admin-scroll" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="spread" style={{ flex: "none" }}>
        <Badge tone={resources.error ? "danger" : visible ? "ok" : ""}>
          {resources.error ? "刷新失败" : visible ? "自动刷新 · 10 秒" : "后台已暂停"}
        </Badge>
        <Btn size="sm" onClick={() => resources.refresh()} disabled={resources.loading}>
          {resources.loading ? "刷新中…" : "刷新"}
        </Btn>
      </div>
      {/* 刷新失败时旧数据保留在下方，顶部持续提示，避免「看起来正常」的误判。 */}
      {resources.error && (
        <ErrorState
          message={res ? `数据刷新失败：${resources.error}（下面是最近一次成功获取的数据）` : resources.error}
          onRetry={resources.retry}
        />
      )}
      {!res ? (
        resources.loading ? (
          <Skeleton rows={6} />
        ) : (
          !resources.error && <EmptyState title="暂时没有可显示的指标" hint="点上方「刷新」重新加载。" />
        )
      ) : (
        <>
          <section className="card">
            <h2 className="card-title">实时指标</h2>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 16 }}>
              <div style={metricCard}>
                <span style={label}>负载</span>
                <p style={bigNumber}>
                  {res.load1.toFixed(2)}
                  <span style={{ color: "var(--muted)", fontSize: 16 }}> / {res.load15.toFixed(2)}</span>
                </p>
                <p style={note}>1 分钟 / 15 分钟 · {res.cpu_cores} 核</p>
                <p style={note}>开机 {fmtUptime(res.uptime_secs)}</p>
              </div>
              <div style={metricCard}>
                <span style={label}>CPU 使用率</span>
                <p style={bigNumber}>{res.cpu_percent === null ? "采样中" : `${res.cpu_percent.toFixed(1)}%`}</p>
                <p style={note}>基于 /proc/stat 两次采样差值 · {res.cpu_cores} 核</p>
              </div>
              <div style={metricCard}>
                <span style={label}>内存</span>
                <UsageBar used={memUsed} total={res.mem_total} />
                <p style={note}>serve 进程常驻 {fmtBytes(res.process_rss)}</p>
              </div>
              <div style={metricCard}>
                <span style={label}>交换内存</span>
                <UsageBar used={res.swap_used} total={res.swap_total} />
                <p style={note}>
                  {res.swap_total > 0 ? "发生换页时需关注磁盘 I/O" : "系统未配置 swap"}
                </p>
              </div>
              <div style={metricCard}>
                <span style={label}>网络流量</span>
                <p style={bigNumber}>↓ {fmtBytes(res.net_rx_bytes)}</p>
                <p style={bigNumber}>↑ {fmtBytes(res.net_tx_bytes)}</p>
                <p style={note}>上次资源采样至今 · 不含回环网卡</p>
              </div>
              {res.disks.map((disk) => (
                <div key={disk.label} style={metricCard}>
                  <span style={label}>{disk.label}</span>
                  <p style={{ margin: 0, fontSize: 11, color: "var(--faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", width: "100%" }} title={disk.path}>{disk.path}</p>
                  <p style={bigNumber}>{fmtBytes(disk.dir_bytes)}</p>
                  <p style={note}>目录自身占用</p>
                  <UsageBar used={disk.used_bytes} total={disk.total_bytes} />
                </div>
              ))}
              <div style={metricCard}>
                <span style={label}>数据库</span>
                <p style={bigNumber}>{fmtBytes(res.db_bytes)}</p>
                <p style={note}>
                  git_objects {res.git_objects} 行 · 原始 {fmtBytes(res.git_objects_bytes)}
                </p>
                <p style={note}>LFS 对象 {fmtBytes(res.lfs_bytes)}</p>
              </div>
            </div>
          </section>

          <section className="card">
            <h2 className="card-title">最近 60 分钟趋势</h2>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 16 }}>
              <div style={metricCard}>
                <span style={label}>CPU 使用率</span>
                <MiniTrend history={res.history} value={(point) => point.cpu_percent} max={100} label="最近 60 分钟 CPU 使用率" />
              </div>
              <div style={metricCard}>
                <span style={label}>内存使用率</span>
                <MiniTrend history={res.history} value={(point) => (point.mem_total > 0 ? (point.mem_used / point.mem_total) * 100 : null)} max={100} label="最近 60 分钟内存使用率" />
              </div>
              <div style={metricCard}>
                <span style={label}>根分区使用率</span>
                <MiniTrend history={res.history} value={(point) => (point.disk_total > 0 ? (point.disk_used / point.disk_total) * 100 : null)} max={100} label="最近 60 分钟根分区使用率" />
              </div>
            </div>
          </section>

          <section className="card">
            <h2 className="card-title">仓库存储占用（{res.repos.length} 个仓库）</h2>
            {res.repos.length === 0 ? (
              <EmptyState title="暂无仓库数据" />
            ) : (
              <div style={{ display: "grid", gap: 12 }}>
                {res.repos.map((repo) => (
                  <RepoCard repo={repo} key={repo.id} />
                ))}
              </div>
            )}
          </section>

          <section className="card">
            <h2 className="card-title">网络巡检</h2>
            {res.network.available ? (
              res.network.status ? (
                <NetworkPanel status={res.network.status} />
              ) : (
                <div style={{ display: "grid", gap: 4 }}>
                  <strong>公网 IPv6 网络哨兵</strong>
                  <p style={{ color: "var(--danger)", fontSize: 13, margin: 0 }}>
                    状态文件无法读取，请检查 kychnet-network-guard.service。
                  </p>
                </div>
              )
            ) : (
              <div style={{ display: "grid", gap: 4 }}>
                <strong>公网 IPv6 网络哨兵</strong>
                <p style={{ color: "var(--muted)", fontSize: 13, margin: 0 }}>尚未启用；请安装并启动 kychnet-network-guard.timer。</p>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
