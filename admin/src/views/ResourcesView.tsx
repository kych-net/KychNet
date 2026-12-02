import { useEffect, useRef, useState } from "react";
import { api, SystemResources } from "../api";
import { useResource } from "@shared/hooks/useResource";
import { usePolling } from "@shared/hooks/useMediaQuery";
import { Badge, Card, EmptyState, Section, Skeleton } from "@shared/ui/surfaces";
import { Button } from "@shared/ui/controls";
import { ErrorState } from "@shared/ui/States";
import { bigNumber, fmtBytes, fmtDuration, metricGrid, MiniTrend, UsageBar } from "./resources/helpers";
import { NetworkPanel } from "./resources/NetworkPanel";
import { RepoCard } from "./resources/RepoCard";

const POLL_MS = 10_000;

/**
 * 资源监控：实时指标、60 分钟历史趋势、IPv6 巡检事件与仓库存储占用。
 */
export function ResourcesView() {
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

  return (
    <div className="k-view">
      <div className="k-view-bar">
        <h2 style={{ fontSize: "var(--k-font-lg)" }}>资源监控</h2>
        <Badge tone={resources.error ? "danger" : visible ? "ok" : "neutral"}>
          {resources.error ? "刷新失败" : visible ? "自动刷新 · 10 秒" : "后台已暂停"}
        </Badge>
        <span className="k-grow" />
        <Button size="sm" onClick={() => resources.refresh()} disabled={resources.loading}>
          {resources.loading ? "刷新中…" : "刷新"}
        </Button>
      </div>
      {/* 刷新失败时旧数据保留在下方，顶部持续提示，避免「看起来正常」的误判。 */}
      {resources.error && (
        <ErrorState
          message={
            res
              ? `数据刷新失败：${resources.error}（下面是最近一次成功获取的数据）`
              : resources.error
          }
          onRetry={resources.retry}
        />
      )}
      <div className="k-scroll k-stack">
        {!res ? (
          resources.loading ? (
            <Skeleton rows={6} />
          ) : (
            !resources.error && <EmptyState title="暂时没有可显示的指标" hint="点上方「刷新」重新加载。" />
          )
        ) : (
          <>
            <Section title="实时指标">
              <div style={metricGrid}>
                <Card>
                  <span className="k-field-label">负载</span>
                  <p style={bigNumber}>
                    {res.load1.toFixed(2)}
                    <span className="k-muted" style={{ fontSize: "var(--k-font-lg)" }}> / {res.load15.toFixed(2)}</span>
                  </p>
                  <p className="k-small k-muted">1 分钟 / 15 分钟 · {res.cpu_cores} 核</p>
                  <p className="k-small k-muted">开机 {fmtDuration(res.uptime_secs)}</p>
                </Card>
                <Card>
                  <span className="k-field-label">CPU 使用率</span>
                  <p style={bigNumber}>{res.cpu_percent === null ? "采样中" : `${res.cpu_percent.toFixed(1)}%`}</p>
                  <p className="k-small k-muted">基于 /proc/stat 两次采样差值 · {res.cpu_cores} 核</p>
                </Card>
                <Card>
                  <span className="k-field-label">内存</span>
                  <UsageBar used={memUsed} total={res.mem_total} />
                  <p className="k-small k-muted">serve 进程常驻 {fmtBytes(res.process_rss)}</p>
                </Card>
                <Card>
                  <span className="k-field-label">交换内存</span>
                  <UsageBar used={res.swap_used} total={res.swap_total} />
                  <p className="k-small k-muted">
                    {res.swap_total > 0 ? "发生换页时需关注磁盘 I/O" : "系统未配置 swap"}
                  </p>
                </Card>
                <Card>
                  <span className="k-field-label">网络流量</span>
                  <p style={bigNumber}>↓ {fmtBytes(res.net_rx_bytes)}</p>
                  <p style={bigNumber}>↑ {fmtBytes(res.net_tx_bytes)}</p>
                  <p className="k-small k-muted">上次资源采样至今 · 不含回环网卡</p>
                </Card>
                {res.disks.map((disk) => (
                  <Card key={disk.label}>
                    <span className="k-field-label">{disk.label}</span>
                    <p className="k-xs k-faint k-truncate" title={disk.path}>{disk.path}</p>
                    <p style={bigNumber}>{fmtBytes(disk.dir_bytes)}</p>
                    <p className="k-small k-muted">目录自身占用</p>
                    <UsageBar used={disk.used_bytes} total={disk.total_bytes} />
                  </Card>
                ))}
                <Card>
                  <span className="k-field-label">数据库</span>
                  <p style={bigNumber}>{fmtBytes(res.db_bytes)}</p>
                  <p className="k-small k-muted">
                    git_objects {res.git_objects} 行 · 原始 {fmtBytes(res.git_objects_bytes)}
                  </p>
                  <p className="k-small k-muted">LFS 对象 {fmtBytes(res.lfs_bytes)}</p>
                </Card>
              </div>
            </Section>

            <Section title="最近 60 分钟趋势">
              <div style={metricGrid}>
                <Card>
                  <span className="k-field-label">CPU 使用率</span>
                  <MiniTrend
                    history={res.history}
                    value={(point) => point.cpu_percent}
                    max={100}
                    label="最近 60 分钟 CPU 使用率"
                  />
                </Card>
                <Card>
                  <span className="k-field-label">内存使用率</span>
                  <MiniTrend
                    history={res.history}
                    value={(point) => (point.mem_total > 0 ? (point.mem_used / point.mem_total) * 100 : null)}
                    max={100}
                    label="最近 60 分钟内存使用率"
                  />
                </Card>
                <Card>
                  <span className="k-field-label">根分区使用率</span>
                  <MiniTrend
                    history={res.history}
                    value={(point) => (point.disk_total > 0 ? (point.disk_used / point.disk_total) * 100 : null)}
                    max={100}
                    label="最近 60 分钟根分区使用率"
                  />
                </Card>
              </div>
            </Section>

            <Section title={`仓库存储占用（${res.repos.length} 个仓库）`}>
              {res.repos.length === 0 ? (
                <EmptyState title="暂无仓库数据" />
              ) : (
                <div className="k-stack">
                  {res.repos.map((repo) => (
                    <RepoCard repo={repo} key={repo.id} />
                  ))}
                </div>
              )}
            </Section>

            <Section title="网络巡检">
              {res.network.available ? (
                res.network.status ? (
                  <NetworkPanel status={res.network.status} />
                ) : (
                  <Card>
                    <strong>公网 IPv6 网络哨兵</strong>
                    <p className="k-small k-danger-text">
                      状态文件无法读取，请检查 kychnet-network-guard.service。
                    </p>
                  </Card>
                )
              ) : (
                <Card>
                  <strong>公网 IPv6 网络哨兵</strong>
                  <p className="k-small k-muted">尚未启用；请安装并启动 kychnet-network-guard.timer。</p>
                </Card>
              )}
            </Section>
          </>
        )}
      </div>
    </div>
  );
}