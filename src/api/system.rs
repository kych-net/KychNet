//! 管理端资源监控：只读的系统与存储统计。
//!
//! 指标按需现读（/proc、statvfs、PG），但结果做 30 秒短缓存：
//! `git_objects` 计数与 LFS 目录遍历要扫库扫盘，多个管理员同时打开或
//! 刷新页面时不该各自重算一遍。

use serde::Serialize;
use sqlx::Row;
use std::collections::{HashMap, VecDeque};
use std::path::Path;

use super::*;

#[derive(Serialize, Clone)]
pub(crate) struct DiskUsage {
    pub label: String,
    pub path: String,
    /// 该路径所在**文件系统**的已用/总量。多个目录同分区时这几个数会一样，
    /// 所以界面改为主显示 `dir_bytes`，分区用量作为补充信息。
    pub used_bytes: u64,
    pub total_bytes: u64,
    /// 目录自身（递归）占用的字节数。
    pub dir_bytes: u64,
}

/// 一个提交在监控里的展示信息。
#[derive(Serialize, Clone)]
pub(crate) struct RepoCommitStats {
    pub oid: String,
    /// 短 OID，前端展示用。
    pub short_oid: String,
    pub message: String,
    pub author_name: String,
    /// RFC 3339 时间字符串。
    pub committed_at: String,
    /// 提交对象原始字节（git_objects.size）。
    pub size: i64,
    /// 提交对象在 PG 里实际占用字节（octet_length(data)，zlib 压缩后）。
    pub pg_bytes: i64,
    /// 该提交对象的存放位置：`pg`（PostgreSQL）/ `disk`（磁盘 pack）/
    /// `missing`（两边都查不到，通常是数据异常）。
    pub backend: String,
}

/// 一个分支的展示信息。
#[derive(Serialize, Clone)]
pub(crate) struct RepoBranchStats {
    pub name: String,
    pub tip_oid: String,
    pub short_oid: String,
    /// tip 提交对象原始字节。
    pub size: i64,
    /// tip 提交对象在 PG 中的存储字节（已在磁盘上则为 0）。
    pub stored_bytes: i64,
    /// 尖端提交对象的存放位置：`pg` / `disk` / `missing`。
    pub backend: String,
}

/// 单个仓库（project）在 PG 与硬盘上的存储占用汇总。
#[derive(Serialize, Clone)]
pub(crate) struct RepoStats {
    pub id: String,
    pub slug: String,
    pub default_branch: String,
    /// git_objects 行数（PG 中的对象数）。
    pub objects: i64,
    /// git_objects.data 实际存储字节（zlib 压缩后，近似 PG 占用）。
    pub pg_bytes: i64,
    /// git_objects.size 之和（对象原始字节）。
    pub raw_bytes: i64,
    /// 磁盘 packfile + idx 占用字节（GIT_OBJECT_BACKEND=disk 时才有值）。
    pub disk_bytes: u64,
    /// 磁盘 pack 文件个数。
    pub disk_packs: usize,
    pub commits: i64,
    pub branches: usize,
    pub tags: usize,
}

/// 单个仓库的展开明细：分支与最近提交。
///
/// 这部分单独成接口，因为要逐分支、逐提交查对象存放位置，代价明显高于
/// 汇总统计；页面每 10 秒轮询的应是汇总，展开卡片时才取明细。
#[derive(Serialize)]
pub(crate) struct RepoDetail {
    pub id: String,
    pub slug: String,
    pub default_branch: String,
    pub branch_list: Vec<RepoBranchStats>,
    pub commit_list: Vec<RepoCommitStats>,
}

/// 每个仓库提交列表的上限：监控页只需最近的提交，避免把全部历史搬过网络。
/// 提交总数另用 commits 字段给出，不受此上限影响。
const COMMIT_DETAIL_LIMIT: i64 = 50;

#[derive(Serialize, Clone, Debug)]
pub(crate) struct ResourceSample {
    pub at: i64,
    pub cpu_percent: Option<f64>,
    pub load1: f64,
    pub mem_used: u64,
    pub mem_total: u64,
    pub swap_used: u64,
    pub swap_total: u64,
    pub process_rss: u64,
    pub disk_used: u64,
    pub disk_total: u64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
}

#[derive(Serialize, Clone)]
pub(crate) struct NetworkHealth {
    pub available: bool,
    pub status: Option<crate::network_guard::NetworkStatus>,
}

#[derive(Serialize, Clone)]
pub(crate) struct SystemResources {
    pub load1: f64,
    pub load5: f64,
    pub load15: f64,
    pub cpu_cores: usize,
    pub cpu_percent: Option<f64>,
    pub uptime_secs: u64,
    pub mem_total: u64,
    pub mem_available: u64,
    pub swap_total: u64,
    pub swap_used: u64,
    /// serve 进程自身的常驻内存。
    pub process_rss: u64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
    pub disks: Vec<DiskUsage>,
    pub history: Vec<ResourceSample>,
    pub network: NetworkHealth,
    /// PG 当前库占用。
    pub db_bytes: u64,
    /// git_objects 行数与原始字节总量（压缩前后大小不同，这里只看行体）。
    pub git_objects: i64,
    pub git_objects_bytes: i64,
    /// LFS 二进制对象占用的磁盘字节。
    pub lfs_bytes: u64,
    /// 所有仓库在 PG 与硬盘上的存储占用明细。
    pub repos: Vec<RepoStats>,
}

/// 资源统计的短缓存：30 秒内的重复请求直接复用上次结果。
fn resource_cache() -> &'static std::sync::Mutex<Option<(std::time::Instant, SystemResources)>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<Option<(std::time::Instant, SystemResources)>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(None))
}

const RESOURCE_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(30);
const HISTORY_LIMIT: usize = 60;

#[derive(Default)]
struct CpuCounters {
    idle: u64,
    total: u64,
}

#[derive(Default)]
struct NetCounters {
    rx: u64,
    tx: u64,
}

#[derive(Default)]
struct Telemetry {
    cpu: Option<CpuCounters>,
    net: Option<NetCounters>,
    history: VecDeque<ResourceSample>,
}

fn telemetry() -> std::sync::MutexGuard<'static, Telemetry> {
    static STATE: std::sync::OnceLock<std::sync::Mutex<Telemetry>> = std::sync::OnceLock::new();
    STATE
        .get_or_init(|| std::sync::Mutex::new(Telemetry::default()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn spawn_resource_sampler() {
    tokio::spawn(async {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(60));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            match tokio::task::spawn_blocking(|| sample_resources(true)).await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => tracing::warn!("资源历史采样失败: {error:#}"),
                Err(error) => tracing::warn!("资源历史采样任务失败: {error:#}"),
            }
        }
    });
}

pub(crate) async fn system_resources(
    State(state): State<AppState>,
    session: Session,
) -> ApiResult<Json<SystemResources>> {
    current_admin(&state, &session).await?;

    if let Ok(cache) = resource_cache().lock() {
        if let Some((at, cached)) = cache.as_ref() {
            if at.elapsed() < RESOURCE_CACHE_TTL {
                return Ok(Json(cached.clone()));
            }
        }
    }

    let fresh = compute_resources(&state).await;
    if let Ok(fresh) = &fresh {
        if let Ok(mut cache) = resource_cache().lock() {
            *cache = Some((std::time::Instant::now(), fresh.clone()));
        }
    }
    Ok(Json(fresh?))
}

/// 单个仓库的展开明细：分支与最近提交（含各对象的存放位置）。
///
/// 与汇总统计分开，是因为要逐条查 `git_objects` 才知道对象在 PG 还是磁盘，
/// 代价远高于一个聚合查询；页面展开卡片时才请求一次。
pub(crate) async fn repo_detail(
    State(state): State<AppState>,
    session: Session,
    // 本文件顶部已 `use std::path::Path`（fs 相关），这里必须全限定。
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> ApiResult<Json<RepoDetail>> {
    current_admin(&state, &session).await?;
    let row = sqlx::query("SELECT slug, default_branch FROM projects WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::with_status(StatusCode::NOT_FOUND, "项目不存在"))?;
    let slug: String = row.try_get("slug")?;
    let default_branch: String = row.try_get("default_branch")?;

    let ref_rows = sqlx::query(
        "SELECT r.name, encode(r.target, 'hex') AS oid,
                COALESCE(o.size, 0)::bigint AS size,
                COALESCE(octet_length(o.data), 0)::bigint AS stored_bytes,
                (o.oid IS NOT NULL) AS in_pg
         FROM git_refs r
         LEFT JOIN git_objects o
                ON o.project_id = r.project_id AND o.oid = r.target
         WHERE r.project_id = $1 AND r.name LIKE 'refs/heads/%' ORDER BY r.name",
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;
    let mut branch_list = Vec::with_capacity(ref_rows.len());
    for r in ref_rows {
        let name: String = r.try_get("name")?;
        let tip_oid: String = r.try_get("oid")?;
        let size: i64 = r.try_get("size")?;
        let stored_bytes: i64 = r.try_get("stored_bytes")?;
        let in_pg: bool = r.try_get("in_pg")?;
        branch_list.push(RepoBranchStats {
            name: name
                .strip_prefix("refs/heads/")
                .unwrap_or(&name)
                .to_string(),
            short_oid: tip_oid.chars().take(7).collect(),
            tip_oid,
            size,
            stored_bytes,
            backend: backend_of(in_pg, stored_bytes),
        });
    }

    let commit_rows = sqlx::query(
        "SELECT encode(c.oid, 'hex') AS oid, c.message, c.author_name, c.committed_at,
                COALESCE(o.size, 0)::bigint AS size,
                COALESCE(octet_length(o.data), 0)::bigint AS pg_bytes,
                (o.oid IS NOT NULL) AS in_pg
         FROM git_commits c
         LEFT JOIN git_objects o ON o.project_id = c.project_id AND o.oid = c.oid
         WHERE c.project_id = $1
         ORDER BY c.committed_at DESC LIMIT $2",
    )
    .bind(id)
    .bind(COMMIT_DETAIL_LIMIT)
    .fetch_all(&state.pool)
    .await?;
    let mut commit_list = Vec::with_capacity(commit_rows.len());
    for c in commit_rows {
        let oid: String = c.try_get("oid")?;
        let message: String = c.try_get("message")?;
        let author_name: String = c.try_get("author_name")?;
        let committed_at: chrono::DateTime<chrono::Utc> = c.try_get("committed_at")?;
        let size: i64 = c.try_get("size")?;
        let pg_bytes: i64 = c.try_get("pg_bytes")?;
        let in_pg: bool = c.try_get("in_pg")?;
        commit_list.push(RepoCommitStats {
            short_oid: oid.chars().take(7).collect(),
            oid,
            message: message.lines().next().unwrap_or("").to_string(),
            author_name,
            committed_at: committed_at.to_rfc3339(),
            size,
            pg_bytes,
            backend: backend_of(in_pg, pg_bytes),
        });
    }

    Ok(Json(RepoDetail {
        id: id.to_string(),
        slug,
        default_branch,
        branch_list,
        commit_list,
    }))
}

async fn compute_resources(state: &AppState) -> ApiResult<SystemResources> {
    let mut disks = vec![
        ("内容库".into(), state.content_root.clone()),
        ("构建产物".into(), state.build_ctl.out_dir().clone()),
        ("Git LFS".into(), state.lfs_root.clone()),
    ];
    if let Some(disk) = crate::git::store::disk_store() {
        disks.push(("Git 磁盘对象".into(), disk.root().to_path_buf()));
    }

    // 文件系统遍历放进阻塞线程：git 磁盘对象目录可能有几千个文件。
    let lfs_root = state.lfs_root.clone();
    let disks_for_fs = disks.clone();
    let (disks, lfs_bytes) = tokio::task::spawn_blocking(move || {
        let disks = disks_for_fs
            .into_iter()
            .map(|(label, path)| {
                let (used_bytes, total_bytes) = fs_usage(&path).unwrap_or((0, 0));
                let dir_bytes = dir_size(&path).unwrap_or(0);
                DiskUsage {
                    label,
                    path: path.display().to_string(),
                    used_bytes,
                    total_bytes,
                    dir_bytes,
                }
            })
            .collect();
        (disks, dir_size(&lfs_root).unwrap_or(0))
    })
    .await
    .context("读取文件系统统计失败")?;

    let row = sqlx::query(
        "SELECT pg_database_size(current_database())::bigint AS db_bytes,
                (SELECT count(*) FROM git_objects)::bigint AS git_objects,
                (SELECT COALESCE(sum(octet_length(data)), 0)::bigint FROM git_objects)
                    AS git_objects_bytes",
    )
    .fetch_one(&state.pool)
    .await
    .context("查询数据库统计失败")?;
    let db_bytes: i64 = row.try_get("db_bytes")?;
    let git_objects: i64 = row.try_get("git_objects")?;
    let git_objects_bytes: i64 = row.try_get("git_objects_bytes")?;

    // 所有仓库的存储占用明细。任一仓库查询失败就降级为空列表，
    // 不影响负载 / 内存 / 磁盘等核心指标。
    let repos = compute_all_repos_stats(&state.pool)
        .await
        .unwrap_or_default();

    let load = proc_loadavg().unwrap_or((0.0, 0.0, 0.0));
    let (mem_total, mem_available, swap_total, swap_used) = proc_meminfo().unwrap_or((0, 0, 0, 0));
    let sample = sample_resources(false)?;
    let network = read_network_health(&state.network_status_file);
    let history = telemetry().history.iter().cloned().collect();

    Ok(SystemResources {
        load1: load.0,
        load5: load.1,
        load15: load.2,
        cpu_cores: std::thread::available_parallelism()
            .map(|value| value.get())
            .unwrap_or(1),
        cpu_percent: sample.cpu_percent,
        uptime_secs: proc_uptime().unwrap_or(0),
        mem_total,
        mem_available,
        swap_total,
        swap_used,
        process_rss: proc_rss().unwrap_or(0),
        net_rx_bytes: sample.net_rx_bytes,
        net_tx_bytes: sample.net_tx_bytes,
        disks,
        history,
        network,
        db_bytes: db_bytes.max(0) as u64,
        git_objects,
        git_objects_bytes: git_objects_bytes.max(0),
        lfs_bytes,
        repos,
    })
}

/// 统计所有仓库（project）在 PG 与硬盘上的存储占用。
///
/// 分三步：
/// 1. 一次聚合查询拿到每个仓库的对象数 / PG 字节 / 原始字节 / 提交数 / 分支数 / 标签数；
/// 2. 每个仓库分别取分支列表（git_refs）与最近提交列表（git_commits ⋈ git_objects）；
/// 3. 若启用磁盘后端，按 project_id 目录扫描 packfile 字节（放进阻塞线程）。
async fn compute_all_repos_stats(pool: &sqlx::PgPool) -> anyhow::Result<Vec<RepoStats>> {
    // 1) 所有仓库的聚合计数。用相关子查询，仓库数量有限，读起来直观。
    let rows = sqlx::query(
        "SELECT id::text AS id, slug, default_branch,
            (SELECT count(*) FROM git_objects o WHERE o.project_id = p.id)::bigint AS objects,
            (SELECT COALESCE(sum(octet_length(o.data)), 0)
               FROM git_objects o WHERE o.project_id = p.id)::bigint AS pg_bytes,
            (SELECT COALESCE(sum(o.size), 0)
               FROM git_objects o WHERE o.project_id = p.id)::bigint AS raw_bytes,
            (SELECT count(*) FROM git_commits c WHERE c.project_id = p.id)::bigint AS commits,
            (SELECT count(*) FROM git_refs r
               WHERE r.project_id = p.id AND r.name LIKE 'refs/heads/%')::bigint AS branches,
            (SELECT count(*) FROM git_refs r
               WHERE r.project_id = p.id AND r.name LIKE 'refs/tags/%')::bigint AS tags
         FROM projects p ORDER BY p.slug",
    )
    .fetch_all(pool)
    .await?;

    let mut repos: Vec<RepoStats> = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = row.try_get("id")?;
        let slug: String = row.try_get("slug")?;
        let default_branch: String = row.try_get("default_branch")?;
        let objects: i64 = row.try_get("objects")?;
        let pg_bytes: i64 = row.try_get("pg_bytes")?;
        let raw_bytes: i64 = row.try_get("raw_bytes")?;
        let commits: i64 = row.try_get("commits")?;
        let branches: i64 = row.try_get("branches")?;
        let tags: i64 = row.try_get("tags")?;
        let project_id: uuid::Uuid = id.parse()?;

        repos.push(RepoStats {
            id,
            slug,
            default_branch,
            objects,
            pg_bytes,
            raw_bytes,
            disk_bytes: 0,
            disk_packs: 0,
            commits,
            branches: branches.max(0) as usize,
            tags: tags.max(0) as usize,
        });
    }

    // 3) 磁盘后端：按 project_id 目录统计 pack 字节（同步遍历，放阻塞线程）。
    if let Some(disk) = crate::git::store::disk_store() {
        let root = disk.root().to_path_buf();
        let mut ids: Vec<(usize, uuid::Uuid)> = Vec::new();
        for (i, repo) in repos.iter().enumerate() {
            if let Ok(uid) = repo.id.parse::<uuid::Uuid>() {
                ids.push((i, uid));
            }
        }
        let sizes: Vec<(usize, u64, usize)> = tokio::task::spawn_blocking(move || {
            ids.into_iter()
                .map(|(i, uid)| {
                    let dir = root.join(uid.to_string()).join("objects").join("pack");
                    match std::fs::read_dir(&dir) {
                        Ok(entries) => {
                            let mut bytes = 0u64;
                            let mut packs = 0usize;
                            for entry in entries.flatten() {
                                let name = entry.file_name();
                                let name = name.to_string_lossy();
                                if name.ends_with(".pack") || name.ends_with(".idx") {
                                    if let Ok(meta) = entry.metadata() {
                                        bytes += meta.len();
                                        if name.ends_with(".pack") {
                                            packs += 1;
                                        }
                                    }
                                }
                            }
                            (i, bytes, packs)
                        }
                        Err(_) => (i, 0, 0),
                    }
                })
                .collect()
        })
        .await
        .unwrap_or_default();
        for (i, bytes, packs) in sizes {
            if let Some(repo) = repos.get_mut(i) {
                repo.disk_bytes = bytes;
                repo.disk_packs = packs;
            }
        }
    }

    Ok(repos)
}

/// statvfs 读挂载点用量。路径不存在或跨文件系统读失败时返回 Err，
/// 调用方按 0 处理，监控页不因一个目录挂掉而整页 500。
/// 由「是否在 PG 中」与「PG 存储字节」推断对象的存放位置。
///
/// 对象在 PG 里但 `octet_length(data)` 为 0 不可能出现；不在 PG 时，
/// 若磁盘后端启用则多半已被 offload，否则就是数据缺失。
fn backend_of(in_pg: bool, stored_bytes: i64) -> String {
    if in_pg && stored_bytes > 0 {
        "pg".to_string()
    } else if crate::git::store::disk_store().is_some() {
        "disk".to_string()
    } else {
        "missing".to_string()
    }
}

fn fs_usage(path: &Path) -> anyhow::Result<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).context("路径包含非法字节")?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY：c_path 指向合法的 NUL 结尾字符串，stat 指向足够容纳 statvfs 的缓冲。
    let code = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if code != 0 {
        anyhow::bail!("statvfs 失败: {}", path.display());
    }
    // f_blocks/f_bavail 在 Linux 是 u64、macOS 是 u32，统一 cast 保证两平台可编译。
    let block = stat.f_frsize as u64;
    let total = stat.f_blocks as u64 * block;
    // f_bavail 是非 root 用户可用块；这里展示的是"还能放多少东西"，
    // 用 avail 而不是 free（free 含 root 保留块，会显得没满却写不进）。
    let available = stat.f_bavail as u64 * block;
    Ok((total - available, total))
}

/// 递归统计目录字节。符号链接不跟随，避免把站点产物里的环读死。
fn dir_size(root: &Path) -> anyhow::Result<u64> {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                stack.push(entry.path());
            } else {
                total += entry.metadata().map(|meta| meta.len()).unwrap_or(0);
            }
        }
    }
    Ok(total)
}

fn sample_resources(record: bool) -> anyhow::Result<ResourceSample> {
    let cpu = parse_cpu_counters(&std::fs::read_to_string("/proc/stat")?)?;
    let net = parse_net_counters(&std::fs::read_to_string("/proc/net/dev")?)?;
    let now = chrono::Utc::now().timestamp();
    let (mem_total, mem_available, swap_total, swap_used) = proc_meminfo().unwrap_or((0, 0, 0, 0));
    let mem_used = mem_total.saturating_sub(mem_available);
    let (disk_used, disk_total) = fs_usage(Path::new("/")).unwrap_or((0, 0));
    let process_rss = proc_rss().unwrap_or(0);
    let load = proc_loadavg().unwrap_or((0.0, 0.0, 0.0));

    let mut state = telemetry();
    let cpu_percent = state.cpu.as_ref().and_then(|previous| {
        let idle = cpu.idle.saturating_sub(previous.idle);
        let total = cpu.total.saturating_sub(previous.total);
        (total > 0).then(|| ((total - idle) as f64 / total as f64 * 100.0).clamp(0.0, 100.0))
    });
    let net_rx_bytes = state
        .net
        .as_ref()
        .map(|previous| net.rx.saturating_sub(previous.rx))
        .unwrap_or(0);
    let net_tx_bytes = state
        .net
        .as_ref()
        .map(|previous| net.tx.saturating_sub(previous.tx))
        .unwrap_or(0);
    state.cpu = Some(cpu);
    state.net = Some(net);

    if record {
        state.history.push_back(ResourceSample {
            at: now,
            cpu_percent,
            load1: load.0,
            mem_used,
            mem_total,
            swap_used,
            swap_total,
            process_rss,
            disk_used,
            disk_total,
            net_rx_bytes,
            net_tx_bytes,
        });
        while state.history.len() > HISTORY_LIMIT {
            state.history.pop_front();
        }
    }
    Ok(ResourceSample {
        at: now,
        cpu_percent,
        load1: load.0,
        mem_used,
        mem_total,
        swap_used,
        swap_total,
        process_rss,
        disk_used,
        disk_total,
        net_rx_bytes,
        net_tx_bytes,
    })
}

fn read_network_health(path: &Path) -> NetworkHealth {
    let result = (|| -> anyhow::Result<crate::network_guard::NetworkStatus> {
        use std::io::Read;
        let metadata = std::fs::symlink_metadata(path)?;
        if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 1024 * 1024
        {
            anyhow::bail!("网络状态文件不合法");
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)?
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        Ok(serde_json::from_slice(&bytes)?)
    })();
    match result {
        Ok(status) => NetworkHealth {
            available: true,
            status: Some(status),
        },
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            NetworkHealth {
                available: false,
                status: None,
            }
        }
        Err(error) => {
            tracing::warn!("读取网络巡检状态失败: {error:#}");
            NetworkHealth {
                available: true,
                status: None,
            }
        }
    }
}

fn parse_cpu_counters(text: &str) -> anyhow::Result<CpuCounters> {
    let line = text
        .lines()
        .find(|line| line.starts_with("cpu "))
        .context("/proc/stat 缺 CPU 汇总")?;
    let mut values = line
        .split_whitespace()
        .skip(1)
        .map(|value| value.parse::<u64>());
    let user = values.next().context("CPU 缺 user")??;
    let nice = values.next().context("CPU 缺 nice")??;
    let system = values.next().context("CPU 缺 system")??;
    let idle = values.next().context("CPU 缺 idle")??;
    let iowait = values.next().context("CPU 缺 iowait")??;
    let irq = values.next().context("CPU 缺 irq")??;
    let softirq = values.next().context("CPU 缺 softirq")??;
    let steal = values.next().context("CPU 缺 steal")??;
    Ok(CpuCounters {
        idle: idle + iowait,
        total: user + nice + system + idle + iowait + irq + softirq + steal,
    })
}

fn parse_net_counters(text: &str) -> anyhow::Result<NetCounters> {
    let mut counters = NetCounters::default();
    for line in text.lines().skip(2) {
        let Some((interface, values)) = line.split_once(':') else {
            continue;
        };
        if interface.trim() == "lo" {
            continue;
        }
        let values: Vec<&str> = values.split_whitespace().collect();
        if values.len() < 9 {
            continue;
        }
        counters.rx += values[0].parse::<u64>().unwrap_or(0);
        counters.tx += values[8].parse::<u64>().unwrap_or(0);
    }
    Ok(counters)
}

/// /proc/loadavg："0.12 0.34 0.56 1/234 5678"。
fn proc_loadavg() -> anyhow::Result<(f64, f64, f64)> {
    let text = std::fs::read_to_string("/proc/loadavg")?;
    let mut values = text.split_whitespace();
    let load1 = values.next().context("loadavg 缺 load1")?.parse()?;
    let load5 = values.next().context("loadavg 缺 load5")?.parse()?;
    let load15 = values.next().context("loadavg 缺 load15")?.parse()?;
    Ok((load1, load5, load15))
}

/// /proc/uptime：秒数部分。
fn proc_uptime() -> anyhow::Result<u64> {
    let text = std::fs::read_to_string("/proc/uptime")?;
    let secs: f64 = text
        .split_whitespace()
        .next()
        .context("uptime 为空")?
        .parse()?;
    Ok(secs as u64)
}

/// /proc/meminfo：返回 (MemTotal, MemAvailable, SwapTotal, SwapUsed)，单位为字节。
fn proc_meminfo() -> anyhow::Result<(u64, u64, u64, u64)> {
    let text = std::fs::read_to_string("/proc/meminfo")?;
    let mut fields: HashMap<&str, u64> = HashMap::new();
    for line in text.lines() {
        let mut parts = line.split(':');
        let Some(key) = parts.next() else { continue };
        let Some(value) = parts.next() else { continue };
        // "16384 kB" → 16384 * 1024
        let number = value
            .trim()
            .split_whitespace()
            .next()
            .and_then(|number| number.parse::<u64>().ok());
        if let Some(number) = number {
            fields.insert(key.trim(), number * 1024);
        }
    }
    let total = fields
        .get("MemTotal")
        .copied()
        .context("meminfo 缺 MemTotal")?;
    let available = fields
        .get("MemAvailable")
        .or_else(|| fields.get("MemFree"))
        .copied()
        .context("meminfo 缺 MemAvailable")?;
    Ok((
        total,
        available,
        fields.get("SwapTotal").copied().unwrap_or(0),
        fields
            .get("SwapTotal")
            .copied()
            .unwrap_or(0)
            .saturating_sub(fields.get("SwapFree").copied().unwrap_or(0)),
    ))
}

/// /proc/self/status 的 VmRSS。
fn proc_rss() -> anyhow::Result<u64> {
    let text = std::fs::read_to_string("/proc/self/status")?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let number = rest
                .trim()
                .split_whitespace()
                .next()
                .and_then(|number| number.parse::<u64>().ok())
                .context("VmRSS 解析失败")?;
            return Ok(number * 1024);
        }
    }
    anyhow::bail!("status 缺 VmRSS")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_parser_excludes_guest_time_from_total() {
        let cpu = parse_cpu_counters("cpu  100 20 30 500 40 5 5 10 10 2\ncpu0 1 2 3 4 5 6 7 8\n")
            .unwrap();
        assert_eq!(cpu.idle, 540);
        assert_eq!(cpu.total, 710);
        assert!(parse_cpu_counters("cpu0 1 2 3\n").is_err());
    }

    #[test]
    fn network_parser_excludes_loopback_and_reads_transmit_bytes() {
        let counters = parse_net_counters(
            "Inter-| Receive | Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n eth0: 100 1 0 0 0 0 0 0 200 1 0 0 0 0 0 0\n lo: 900 1 0 0 0 0 0 0 900 1 0 0 0 0 0 0\n",
        )
        .unwrap();
        assert_eq!(counters.rx, 100);
        assert_eq!(counters.tx, 200);
    }
}
