import { useRef, useState, type SyntheticEvent } from "react";
import { api, RepoBranchStats, RepoCommitStats, RepoDetail, RepoStats } from "../../api";
import { Badge, Skeleton } from "@shared/ui/surfaces";
import { Button } from "@shared/ui/controls";
import { ErrorState } from "@shared/ui/States";
import { fmtBytes, fmtTime } from "./helpers";

/** 对象存放位置的徽标：PG / 磁盘 / 缺失。 */
function BackendTag({ backend }: { backend: "pg" | "disk" | "missing" }) {
  const label = backend === "pg" ? "PG" : backend === "disk" ? "磁盘" : "缺失";
  const tone = backend === "pg" ? "accent" : backend === "disk" ? "neutral" : "danger";
  return <Badge tone={tone}>{label}</Badge>;
}

/** 分支列表：分支名、tip、大小与存放位置。 */
function BranchList({ branches }: { branches: RepoBranchStats[] }) {
  if (branches.length === 0) return <p className="k-small k-faint">无分支</p>;
  return (
    <div className="k-row" style={{ gap: "var(--k-space-2)" }}>
      {branches.map((b) => (
        <span className="k-row-tight k-small" key={b.name} title={`${b.name} @ ${b.tip_oid}`}>
          <strong>{b.name}</strong>
          <code className="k-xs k-muted">{b.short_oid}</code>
          <span className="k-xs k-muted">
            {fmtBytes(b.size)}
            {b.backend === "pg" && b.stored_bytes > 0 && <> / {fmtBytes(b.stored_bytes)}</>}
          </span>
          <BackendTag backend={b.backend} />
        </span>
      ))}
    </div>
  );
}

/** 最近提交列表。 */
function CommitList({ commits }: { commits: RepoCommitStats[] }) {
  if (commits.length === 0) return <p className="k-small k-faint">暂无提交</p>;
  return (
    <div className="k-stack" style={{ gap: "var(--k-space-2)" }}>
      {commits.map((c) => (
        <div className="k-row" key={c.oid} style={{ gap: "var(--k-space-2)", flexWrap: "nowrap" }}>
          <code className="k-xs k-muted" title={c.oid}>{c.short_oid}</code>
          <BackendTag backend={c.backend} />
          <span className="k-small k-grow k-truncate" title={c.message}>
            {c.message || "(无提交信息)"}
          </span>
          <span className="k-xs k-muted" title="对象原始字节 / PG 存储字节" style={{ whiteSpace: "nowrap" }}>
            {fmtBytes(c.size)} / {fmtBytes(c.pg_bytes)}
          </span>
          <span className="k-xs k-faint" style={{ whiteSpace: "nowrap" }}>
            {c.author_name} · {fmtTime(c.committed_at)}
          </span>
        </div>
      ))}
    </div>
  );
}

/** 单个仓库的存储占用卡片，默认折叠明细以免页面过长。 */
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
    <details className="k-card" onToggle={onToggle}>
      <summary className="k-spread" style={{ cursor: "pointer" }}>
        <strong className="k-mono">{repo.slug}.git</strong>
        <span className="k-row-tight k-small k-muted">
          <span title="PG 对象存储字节（压缩后）">PG {fmtBytes(repo.pg_bytes)}</span>
          {hasDisk && <span title="磁盘 packfile + idx 字节">磁盘 {fmtBytes(repo.disk_bytes)}</span>}
          <span title="对象数">{repo.objects} 对象</span>
          <span title="提交数">{repo.commits} 提交</span>
        </span>
      </summary>
      <div className="k-stack">
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(130px, 1fr))",
            gap: "var(--k-space-2)",
          }}
        >
          {stats.map(([value, label]) => (
            <div key={label} className="k-stack" style={{ gap: 0 }}>
              <strong>{value}</strong>
              <span className="k-xs k-faint">{label}</span>
            </div>
          ))}
        </div>
        <p className="k-xs k-faint">
          默认分支 <code>{repo.default_branch}</code> · 大小列显示「原始 / PG 存储」，对象在分支间共享，勿按提交累加。
        </p>
        {loading && <Skeleton rows={3} />}
        {loadError && !loading && (
          <ErrorState message={`明细加载失败：${loadError}`} onRetry={() => void loadDetail()} />
        )}
        {detail ? (
          <>
            <strong className="k-small">分支（{detail.branch_list.length}）</strong>
            <BranchList branches={detail.branch_list} />
            <strong className="k-small">
              最近提交（{repo.commits} 条中的前 {detail.commit_list.length} 条）
            </strong>
            <CommitList commits={detail.commit_list} />
          </>
        ) : (
          !loading && !loadError && (
            <p className="k-small k-faint">
              展开后加载分支与提交明细 <Button size="sm" variant="ghost" onClick={() => void loadDetail()}>加载</Button>
            </p>
          )
        )}
      </div>
    </details>
  );
}