use anyhow::{bail, Context, Result};
use axum::body::Bytes;
use sqlx::{PgConnection, PgPool};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

use super::object::{
    commit_tree, encode_commit, ensure_text, parse_commit, Object, ObjectKind, Oid, Tree, TreeEntry,
};
use super::pack_cache;
use super::proto;
use super::store;
use crate::models::User;
use crate::project::Project;

/// 单次遍历最多处理的对象数量，避免超大仓库把内存与数据库拖垮。
/// 超过上限时推送会失败，fetch 会退化为全量传输。
const MAX_COMMIT_WALK: usize = 5000;
const MAX_OBJECT_WALK: usize = 200_000;

/// `receive_pack` 的返回体。ref 变更已在**同一事务**内写入事件 outbox，
/// 因此这里只回传 Git 协议响应，不再把 updates 交给上层重复触发。
pub struct ReceiveOutcome {
    pub response: Vec<u8>,
}

fn upload_caps(project: &Project) -> String {
    format!(
        "agent=kych-net/0.3 ofs-delta shallow deepen-relative filter multi_ack_detailed \
         allow-tip-sha1-in-want allow-reachable-sha1-in-want \
         symref=HEAD:refs/heads/{}",
        project.default_branch
    )
}

const RECEIVE_CAPS: &str =
    "report-status delete-refs ofs-delta atomic push-options agent=kych-net/0.3";

fn advertise_line(oid: Oid, name: &str, caps: Option<&str>) -> Vec<u8> {
    match caps {
        Some(caps) => proto::pkt_str(&format!("{} {name}\0{caps}\n", oid.to_hex())),
        None => proto::pkt_str(&format!("{} {name}\n", oid.to_hex())),
    }
}

/// 生成引用广告（不带 `# service=` 前缀）。
///
/// 分支与标签都会广告；`HEAD` 通过 `symref` 能力指向默认分支，
/// 这样客户端不需要再猜远端默认分支名。
///
/// SSH 传输（`ssh.rs`）也复用这段广告：SSH 协议没有 `# service=` 行，
/// 那是 smart HTTP 独有的前缀，所以拆成两层。
pub async fn advertise_refs(pool: &PgPool, project: &Project, service: &str) -> Result<Vec<u8>> {
    let mut conn = pool.acquire().await?;
    let refs = store::list_refs(&mut conn, project.id).await?;

    let caps = if service == "git-upload-pack" {
        upload_caps(project)
    } else {
        RECEIVE_CAPS.to_string()
    };

    let mut out = Vec::new();
    if refs.is_empty() {
        out.extend(proto::pkt_str(&format!(
            "{} capabilities^{{}}\0{caps}\n",
            Oid::zero().to_hex()
        )));
        out.extend(proto::flush());
        return Ok(out);
    }

    let default_ref = format!("refs/heads/{}", project.default_branch);
    let head_target = refs
        .iter()
        .find(|(name, _)| name == &default_ref)
        .map(|(_, oid)| *oid);

    let mut first = true;
    if let Some(oid) = head_target {
        out.extend(advertise_line(oid, "HEAD", Some(&caps)));
        first = false;
    }
    for (name, oid) in &refs {
        // 只广告分支与标签，其他内部引用不对外暴露。
        if !name.starts_with("refs/heads/") && !name.starts_with("refs/tags/") {
            continue;
        }
        let line_caps = if first { Some(caps.as_str()) } else { None };
        out.extend(advertise_line(*oid, name, line_caps));
        first = false;
    }
    out.extend(proto::flush());
    Ok(out)
}

/// smart HTTP 的引用广告：引用广告 + `# service=` 前缀。
pub async fn advertise(pool: &PgPool, project: &Project, service: &str) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    out.extend(proto::pkt_str(&format!("# service={service}\n")));
    out.extend(proto::flush());
    out.extend(advertise_refs(pool, project, service).await?);
    Ok(out)
}

/// protocol v2 的能力广告（只有 upload-pack 支持 v2）。
pub fn advertise_v2(service: &str) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend(proto::pkt_str(&format!("# service={service}\n")));
    out.extend(proto::flush());
    out.extend(v2_capabilities());
    out
}

/// protocol v2 的能力段（不带 `# service=` 前缀），SSH 传输复用。
pub fn v2_capabilities() -> Vec<u8> {
    let mut out = Vec::new();
    out.extend(proto::pkt_str("version 2\n"));
    out.extend(proto::pkt_str("agent=kych-net/0.3\n"));
    out.extend(proto::pkt_str("ls-refs=unborn\n"));
    out.extend(proto::pkt_str("fetch=shallow filter\n"));
    out.extend(proto::pkt_str("server-option\n"));
    out.extend(proto::pkt_str("object-format=sha1\n"));
    out.extend(proto::flush());
    out
}

/// 读取 tag 对象指向的目标 OID。
fn tag_target(data: &[u8]) -> Result<Option<Oid>> {
    let text = std::str::from_utf8(data).map_err(|_| anyhow::anyhow!("tag 对象不是 UTF-8"))?;
    for line in text.lines() {
        if line.is_empty() {
            break;
        }
        if let Some(value) = line.strip_prefix("object ") {
            return Ok(Some(Oid::from_hex(value.trim())?));
        }
    }
    Ok(None)
}

/// 逐层剥开 annotated tag，直到拿到一个普通对象。
async fn peel_tag_once(conn: &mut PgConnection, project_id: Uuid, oid: Oid) -> Result<Oid> {
    let mut current = oid;
    for _ in 0..8 {
        let Some(object) = store::get_object(conn, project_id, current).await? else {
            break;
        };
        if object.kind != ObjectKind::Tag {
            break;
        }
        match tag_target(&object.data)? {
            Some(target) => current = target,
            None => break,
        }
    }
    Ok(current)
}

/// 计算浅克隆边界。
///
/// 返回 `(新的 shallow 边界, 需要 unshallow 的旧边界, 遍历时不再展开父提交的集合)`。
/// SSH 传输的会话式 upload-pack 在「带 deepen 但还没 done」的协商轮里
/// 也要先回浅边界段，所以这里必须对内开放。
pub(crate) async fn compute_shallow(
    conn: &mut PgConnection,
    project_id: Uuid,
    wants: &[Oid],
    request: &proto::UploadRequest,
) -> Result<(Vec<Oid>, Vec<Oid>, HashSet<Oid>)> {
    let Some(depth) = request.deepen else {
        // 没有 deepen 时沿用客户端已有的浅边界，避免把它没有的历史发回去。
        let stop: HashSet<Oid> = request.shallow.iter().copied().collect();
        return Ok((Vec::new(), Vec::new(), stop));
    };
    if depth == 0 {
        let stop: HashSet<Oid> = request.shallow.iter().copied().collect();
        return Ok((Vec::new(), Vec::new(), stop));
    }

    // 相对加深从客户端现有边界继续往下走；绝对深度则直接从 want 重新计算。
    let relative = request.deepen_relative && !request.shallow.is_empty();
    let mut current: Vec<(Oid, u32)> = Vec::new();
    if relative {
        for oid in &request.shallow {
            current.push((*oid, 0));
        }
    } else {
        let rows = store::get_objects(conn, project_id, wants).await?;
        let mut by_oid: HashMap<Oid, Object> = rows.into_iter().collect();
        for want in wants {
            let Some(mut object) = by_oid.remove(want) else {
                continue;
            };
            let mut oid = *want;
            if object.kind == ObjectKind::Tag {
                oid = peel_tag_once(conn, project_id, *want).await?;
                object = store::require_object(conn, project_id, oid).await?;
            }
            if object.kind == ObjectKind::Commit {
                current.push((oid, 0));
            }
        }
    }

    let mut boundaries = Vec::new();
    let mut stop = HashSet::new();
    let mut seen = HashSet::new();
    // 按深度分层遍历,同一层的提交合并成一次查询,避免逐提交访问数据库。
    while !current.is_empty() {
        let mut next: Vec<(Oid, u32)> = Vec::new();
        let mut pending: Vec<(Oid, u32)> = Vec::new();
        for (oid, level) in current.drain(..) {
            if !seen.insert(oid) {
                continue;
            }
            if seen.len() > MAX_COMMIT_WALK {
                bail!("提交历史过深，无法计算浅克隆边界");
            }
            // 绝对深度以 want 为第 1 层；相对加深从旧边界再往下数 depth 层。
            let at_boundary = if relative {
                level >= depth
            } else {
                level + 1 >= depth
            };
            if at_boundary {
                stop.insert(oid);
                boundaries.push(oid);
                continue;
            }
            pending.push((oid, level));
        }
        let oids: Vec<Oid> = pending.iter().map(|(oid, _)| *oid).collect();
        let rows = store::get_objects(conn, project_id, &oids).await?;
        let mut found: HashMap<Oid, Object> = rows.into_iter().collect();
        for (oid, level) in pending {
            let Some(object) = found.remove(&oid) else {
                bail!("Git 对象不存在: {oid}");
            };
            if object.kind != ObjectKind::Commit {
                continue;
            }
            for parent in super::object::commit_parents(&object.data)? {
                next.push((parent, level + 1));
            }
        }
        current = next;
    }
    boundaries.sort();
    boundaries.dedup();

    let boundary_set: HashSet<Oid> = boundaries.iter().copied().collect();
    let mut unshallow: Vec<Oid> = request
        .shallow
        .iter()
        .copied()
        .filter(|oid| !boundary_set.contains(oid))
        .collect();
    unshallow.sort();
    unshallow.dedup();
    Ok((boundaries, unshallow, stop))
}

/// 增量组装 want 可达对象的 pack。
///
/// - `exclude`：客户端已经拥有的对象，不发送也不继续遍历；
/// - `shallow`：这些提交不再向父提交展开；
/// - `filter_blob_none`：省略非直接 want 的 blob；
/// - `deepen`：本轮是加深请求。此时 `exclude` 中的提交是客户端已有的
///   通道（含旧浅边界），必须沿提交父链继续穿过它们才能走到新浅边界，
///   否则 unshallow 之后客户端向上遍历会因缺父对象而失败。
///
/// 每批 512 个对象：只在 blocking 线程里解压需要解析的 commit/tree/tag，
/// blob 直接把库里的 zlib 字节写进 pack。内存从「全部对象 + 完整 pack」
/// 降到「一批对象 + 完整 pack」，并省掉全量的解压与二次压缩。
async fn collect_pack(
    conn: &mut PgConnection,
    project_id: Uuid,
    wants: &[Oid],
    exclude: &HashSet<Oid>,
    shallow: &HashSet<Oid>,
    filter_blob_none: bool,
    deepen: bool,
) -> Result<Vec<u8>> {
    // 每批 spawn_blocking 都要用到这三个集合，逐批 clone 是纯浪费；
    // 包成 Arc 后只复制引用计数。
    let exclude: Arc<HashSet<Oid>> = Arc::new(exclude.clone());
    let shallow: Arc<HashSet<Oid>> = Arc::new(shallow.clone());
    let direct: Arc<HashSet<Oid>> = Arc::new(wants.iter().copied().collect());
    let mut seen = HashSet::new();
    let mut stack: Vec<Oid> = wants.to_vec();
    let mut builder = proto::PackBuilder::new();
    const BATCH: usize = 512;
    while !stack.is_empty() {
        let take = stack.len().min(BATCH);
        let candidates: Vec<Oid> = stack.drain(stack.len() - take..).collect();
        let mut fetch: Vec<Oid> = Vec::with_capacity(candidates.len());
        for oid in candidates {
            if exclude.contains(&oid) && !deepen {
                // 客户端已有的对象:不发送也不再拉取。
                continue;
            }
            if seen.insert(oid) {
                if seen.len() > MAX_OBJECT_WALK {
                    bail!("需要传输的对象过多，请缩小拉取范围");
                }
                fetch.push(oid);
            }
        }
        if fetch.is_empty() {
            continue;
        }
        let rows = store::get_objects_raw(conn, project_id, &fetch).await?;
        let excluded = Arc::clone(&exclude);
        let shallow_set = Arc::clone(&shallow);
        let direct_set = Arc::clone(&direct);
        let (next_builder, children) =
            tokio::task::spawn_blocking(move || -> Result<(proto::PackBuilder, Vec<Oid>)> {
                let mut builder = builder;
                let mut found: HashMap<Oid, store::StoredObject> =
                    rows.into_iter().map(|row| (row.oid, row)).collect();
                let mut children = Vec::new();
                for oid in fetch {
                    let Some(row) = found.remove(&oid) else {
                        if excluded.contains(&oid) {
                            continue;
                        }
                        bail!("请求的对象不存在: {oid}");
                    };
                    let is_excluded = excluded.contains(&oid);
                    // blob 不参与遍历，也不需要解压；库里若是 zlib 流，
                    // 直接写进 pack，省掉「解压 → 再压缩」两份 CPU。
                    let parsed = match row.kind {
                        ObjectKind::Commit | ObjectKind::Tree | ObjectKind::Tag => {
                            Some(row.clone().into_object()?)
                        }
                        ObjectKind::Blob => None,
                    };
                    if is_excluded {
                        // 加深请求:已有对象本身不发送,只沿提交链向下走到新浅边界。
                        if let Some(object) = parsed.as_ref() {
                            if object.kind == ObjectKind::Commit && !shallow_set.contains(&oid) {
                                children.extend(super::object::commit_parents(&object.data)?);
                            }
                        }
                        continue;
                    }
                    if filter_blob_none
                        && row.kind == ObjectKind::Blob
                        && !direct_set.contains(&oid)
                    {
                        continue;
                    }
                    builder.push(
                        row.kind,
                        row.size.max(0) as usize,
                        &row.data,
                        row.compressed,
                    );
                    if let Some(object) = parsed.as_ref() {
                        match object.kind {
                            ObjectKind::Commit => {
                                children.push(commit_tree(&object.data)?);
                                if !shallow_set.contains(&oid) {
                                    children.extend(super::object::commit_parents(&object.data)?);
                                }
                            }
                            ObjectKind::Tree => {
                                let tree = Tree::parse(&object.data)?;
                                for entry in tree.entries.values() {
                                    match entry {
                                        TreeEntry::Blob(child)
                                        | TreeEntry::Executable(child)
                                        | TreeEntry::Symlink(child)
                                        | TreeEntry::Dir(child) => children.push(*child),
                                        // gitlink 指向外部仓库的提交，对象库中不存在。
                                        TreeEntry::Gitlink(_) => {}
                                    }
                                }
                            }
                            ObjectKind::Tag => {
                                if let Some(target) = tag_target(&object.data)? {
                                    children.push(target);
                                }
                            }
                            ObjectKind::Blob => {}
                        }
                    }
                }
                Ok((builder, children))
            })
            .await
            .context("pack 构建任务失败")??;
        builder = next_builder;
        stack.extend(children);
    }
    Ok(builder.finish())
}

/// 取回本次 fetch 要发送的 pack：命中缓存直接复用，否则实时组装并缓存。
///
/// 只缓存「无 have / 无 shallow / 无 filter 的全量 clone」（见
/// `pack_cache::key_for`）；ref 一变就由 `store::set_ref` / `delete_ref` 失效。
async fn fetch_pack(
    pool: &PgPool,
    project: &Project,
    request: &proto::UploadRequest,
    exclude: &HashSet<Oid>,
    shallow: &HashSet<Oid>,
) -> Result<Arc<Bytes>> {
    let key = pack_cache::key_for(project.id, request);
    if let Some(hit) = key.as_ref().and_then(pack_cache::get) {
        return Ok(hit);
    }
    // 同一 key 的并发 clone 只让一个去组包，其余等它填好缓存后直接复用。
    let inflight_lock = match &key {
        Some(key) => Some(pack_cache::inflight_lock(key)),
        None => None,
    };
    let inflight_guard = match &inflight_lock {
        Some(lock) => Some(lock.clone().lock_owned().await),
        None => None,
    };
    // 等锁期间**不持有数据库连接**：连接池只有 10 个，多个客户端同时
    // clone 同一仓库时，排在后面的请求不该把连接耗尽、让普通 API 饿死。
    let mut conn = pool.acquire().await?;
    // 拿到锁之后的所有路径（缓存复查命中、磁盘直发、现场组包）都要
    // 走同一个收尾逻辑，否则锁表条目会随 wants 组合无限堆积。
    let result = fetch_pack_locked(&mut conn, project, request, exclude, shallow, &key).await;
    drop(inflight_guard);
    if let (Some(key), Some(lock)) = (&key, &inflight_lock) {
        pack_cache::release_inflight(key, lock);
    }
    result
}

/// `fetch_pack` 在持锁期间的实际工作：缓存复查 → 磁盘直发 → 现场组包。
async fn fetch_pack_locked(
    conn: &mut PgConnection,
    project: &Project,
    request: &proto::UploadRequest,
    exclude: &HashSet<Oid>,
    shallow: &HashSet<Oid>,
    key: &Option<pack_cache::CacheKey>,
) -> Result<Arc<Bytes>> {
    if let Some(hit) = key.as_ref().and_then(pack_cache::get) {
        // 等锁期间别人已经组好包了。
        return Ok(hit);
    }

    // 磁盘权威且有全量快照：pack 字节原样发出，跳过对象图遍历与组包。
    // key 为 Some 才代表「无 have / 无 shallow / 无 filter 的干净全量
    // clone」；增量 fetch 仍须走 want/have 协商，不能偷懒发全量 pack。
    if key.is_some() {
        if let Some(disk) = store::disk_store() {
            if let Some(path) = disk.full_pack(project.id) {
                let bytes = tokio::fs::read(&path)
                    .await
                    .with_context(|| format!("读取全量 pack 失败: {}", path.display()))?;
                let pack = Arc::new(Bytes::from(bytes));
                if let Some(key) = key.clone() {
                    pack_cache::insert(key, pack.clone());
                }
                return Ok(pack);
            }
        }
    }
    let pack = collect_pack(
        conn,
        project.id,
        &request.wants,
        exclude,
        shallow,
        request.filter_blob_none,
        request.deepen.is_some(),
    )
    .await?;
    let pack = Arc::new(Bytes::from(pack));
    if let Some(key) = key.clone() {
        pack_cache::insert(key, pack.clone());
    }
    Ok(pack)
}

/// 计算客户端已有对象集合。
///
/// 返回 `(可确认的公共提交, 排除集合)`；遍历超出上限时返回 None，
/// 调用方退化为全量传输，避免发出错误的历史。SSH 传输按轮复用。
pub(crate) async fn have_reachable(
    conn: &mut PgConnection,
    project_id: Uuid,
    haves: &[Oid],
    client_shallow: &[Oid],
) -> Result<Option<(Vec<Oid>, HashSet<Oid>)>> {
    let client_shallow: HashSet<Oid> = client_shallow.iter().copied().collect();
    let mut common = Vec::new();
    let mut exclude = HashSet::new();
    let mut stack: Vec<Oid> = Vec::new();
    // have 逐个 resolve_commit 会每个 have 查 2~3 次库;这里先批量取回,
    // 只有标签才单独逐层剥开。
    let rows = store::get_objects(conn, project_id, haves).await?;
    let mut by_oid: HashMap<Oid, Object> = rows.into_iter().collect();
    for have in haves {
        // 即使 have 是标签对象，也从排除集合里剔掉，避免重复发送。
        exclude.insert(*have);
        let Some(mut object) = by_oid.remove(have) else {
            continue;
        };
        let mut oid = *have;
        if object.kind == ObjectKind::Tag {
            oid = peel_tag_once(conn, project_id, *have).await?;
            object = store::require_object(conn, project_id, oid).await?;
        }
        if object.kind == ObjectKind::Commit {
            common.push(oid);
            stack.push(oid);
        }
    }
    if common.is_empty() {
        return Ok(Some((common, exclude)));
    }

    let mut seen = HashSet::new();
    // 与 collect_objects 同样按批拉取:增量 fetch 每次都会 walk 客户端
    // 已有的全部 tree/blob,逐行查询会让延迟随仓库对象数线性放大。
    const BATCH: usize = 512;
    while !stack.is_empty() {
        let take = stack.len().min(BATCH);
        let candidates: Vec<Oid> = stack.drain(stack.len() - take..).collect();
        let mut fetch: Vec<Oid> = Vec::with_capacity(candidates.len());
        for oid in candidates {
            if seen.insert(oid) {
                if seen.len() > MAX_OBJECT_WALK {
                    return Ok(None);
                }
                fetch.push(oid);
            }
        }
        // 先只查类型：blob 只进 exclude 集合，正文用不上，
        // 不必为它读整块数据再 zlib 解压。历史大的仓库这里省得最多。
        let kinds = store::get_object_kinds(conn, project_id, &fetch).await?;
        let needed: Vec<Oid> = fetch
            .iter()
            .filter(|oid| {
                matches!(
                    kinds.get(oid),
                    Some(ObjectKind::Commit | ObjectKind::Tree | ObjectKind::Tag)
                )
            })
            .copied()
            .collect();
        let mut found: HashMap<Oid, Object> = if needed.is_empty() {
            HashMap::new()
        } else {
            store::get_objects(conn, project_id, &needed)
                .await?
                .into_iter()
                .collect()
        };
        for oid in fetch {
            // 类型查不到（已 offload 到磁盘）时回退到完整读取。
            let Some(kind) = kinds.get(&oid).copied() else {
                if let Some(object) = store::get_object(conn, project_id, oid).await? {
                    let kind = object.kind;
                    match kind {
                        ObjectKind::Commit => {
                            stack.push(commit_tree(&object.data)?);
                            if !client_shallow.contains(&oid) {
                                stack.extend(super::object::commit_parents(&object.data)?);
                            }
                        }
                        ObjectKind::Tree => {
                            let tree = Tree::parse(&object.data)?;
                            for entry in tree.entries.values() {
                                match entry {
                                    TreeEntry::Blob(oid)
                                    | TreeEntry::Executable(oid)
                                    | TreeEntry::Symlink(oid)
                                    | TreeEntry::Dir(oid) => stack.push(*oid),
                                    TreeEntry::Gitlink(_) => {}
                                }
                            }
                        }
                        ObjectKind::Tag => {
                            if let Some(target) = tag_target(&object.data)? {
                                stack.push(target);
                            }
                        }
                        ObjectKind::Blob => {}
                    }
                    exclude.insert(oid);
                }
                continue;
            };
            if kind == ObjectKind::Blob {
                // 正文不需要：直接排除，省掉一次读库 + 解压。
                exclude.insert(oid);
                continue;
            }
            let Some(object) = found.remove(&oid) else {
                continue;
            };
            match object.kind {
                ObjectKind::Commit => {
                    stack.push(commit_tree(&object.data)?);
                    if !client_shallow.contains(&oid) {
                        stack.extend(super::object::commit_parents(&object.data)?);
                    }
                }
                ObjectKind::Tree => {
                    let tree = Tree::parse(&object.data)?;
                    for entry in tree.entries.values() {
                        match entry {
                            TreeEntry::Blob(oid)
                            | TreeEntry::Executable(oid)
                            | TreeEntry::Symlink(oid)
                            | TreeEntry::Dir(oid) => stack.push(*oid),
                            // gitlink 指向外部仓库的提交，对象库中不存在。
                            TreeEntry::Gitlink(_) => {}
                        }
                    }
                }
                ObjectKind::Tag => {
                    if let Some(target) = tag_target(&object.data)? {
                        stack.push(target);
                    }
                }
                ObjectKind::Blob => {}
            }
            exclude.insert(oid);
        }
    }
    Ok(Some((common, exclude)))
}

pub(crate) fn shallow_response(boundaries: &[Oid], unshallow: &[Oid]) -> Vec<u8> {
    let mut out = Vec::new();
    for oid in boundaries {
        out.extend(proto::pkt_str(&format!("shallow {}\n", oid.to_hex())));
    }
    for oid in unshallow {
        out.extend(proto::pkt_str(&format!("unshallow {}\n", oid.to_hex())));
    }
    out
}

/// protocol v2 的 packfile 数据必须走 sideband pkt-line：
/// 4 字节长度 + 1 字节 channel + 数据；单包数据上限 65515 字节。
fn sideband_pack(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    for chunk in data.chunks(65_515) {
        let mut payload = Vec::with_capacity(chunk.len() + 1);
        payload.push(1);
        payload.extend_from_slice(chunk);
        out.extend(proto::pkt(&payload));
    }
    out.extend(proto::flush());
    out
}

/// v0 upload-pack。
/// upload_pack 的返回：协商头部与 pack 分开放，
/// 让上层可以直接把 pack 作为 Bytes 写出，避免整块复制进响应缓冲。
pub struct PackResponse {
    pub head: Vec<u8>,
    pub pack: Arc<Bytes>,
    /// v2 的 packfile 段走 sideband 编码（每块带 pkt 头 + 通道号），
    /// v0 直接裸发 pack。
    pub sideband: bool,
}

pub async fn upload_pack(pool: &PgPool, project: &Project, body: &[u8]) -> Result<PackResponse> {
    let request = proto::parse_upload_request(body)?;
    upload_pack_request(pool, project, &request).await
}

/// 已解析请求版本的上传处理。
///
/// SSH 的会话式 upload-pack 需要把多轮 want/have/done 累积成**一个**请求
/// 再处理（客户端发 `done` 时不会重复 wants，HTTP 的无状态 RPC 不存在
/// 这个问题），所以把「解析」和「处理」拆开，两边共用同一套遍历逻辑。
pub(crate) async fn upload_pack_request(
    pool: &PgPool,
    project: &Project,
    request: &proto::UploadRequest,
) -> Result<PackResponse> {
    let mut out = Vec::new();
    if request.wants.is_empty() {
        out.extend(proto::pkt_str("NAK\n"));
        return Ok(PackResponse {
            head: out,
            pack: Arc::new(Bytes::new()),
            sideband: false,
        });
    }
    let mut conn = pool.acquire().await?;
    let (common, exclude) =
        match have_reachable(&mut conn, project.id, &request.haves, &request.shallow).await? {
            Some(value) => value,
            None => (Vec::new(), HashSet::new()),
        };
    let (boundaries, unshallow, shallow) =
        compute_shallow(&mut conn, project.id, &request.wants, &request).await?;

    // `deepen` 请求:必须先回浅边界段并以 flush 收尾,客户端读完这段才进入 ACK/NAK
    // 协商(git-upload-pack 即此顺序)。若把 ACK/NAK 提前,客户端会报
    // "expected shallow/unshallow, got NAK",或在协商结束前就收到 pack 而报错。
    if request.deepen.is_some() {
        out.extend(shallow_response(&boundaries, &unshallow));
        out.extend(proto::flush());
    }

    // 协商轮(请求里没有 `done`)按官方 multi_ack_detailed 序列响应:
    //   只有 want 段      → 空响应;
    //   have 段无公共提交 → NAK(等客户端补发 haves);
    //   have 段有公共提交 → `ACK … common` … `ACK … ready` + `NAK`。
    // `ready`+`NAK` 会让客户端补发 `done` 轮,packfile 只在 `done` 轮发送。
    // 这里绝不能像官方单请求 EOF 形态那样把 final ACK+pack 一并塞进本段:
    // 分轮(stateless)下客户端不消费这些字节,它们会滞留并与 `done` 轮的
    // 响应错位,导致 unpack 读到混杂的两个 pack 而挂死/报
    // "bad line length character: PACK"。
    if !request.done {
        if request.haves.is_empty() {
            return Ok(PackResponse {
                head: out,
                pack: Arc::new(Bytes::new()),
                sideband: false,
            });
        }
        if common.is_empty() {
            out.extend(proto::pkt_str("NAK\n"));
            return Ok(PackResponse {
                head: out,
                pack: Arc::new(Bytes::new()),
                sideband: false,
            });
        }
        for oid in &common {
            out.extend(proto::pkt_str(&format!("ACK {} common\n", oid.to_hex())));
        }
        let last = common.last().expect("common 非空");
        out.extend(proto::pkt_str(&format!("ACK {} ready\n", last.to_hex())));
        out.extend(proto::pkt_str("NAK\n"));
        return Ok(PackResponse {
            head: out,
            pack: Arc::new(Bytes::new()),
            sideband: false,
        });
    }

    // `done` 轮:ACK/NAK 后紧跟 packfile。先归还连接：fetch_pack 内部
    // 要等 singleflight 锁，持有连接等待会让连接池被等待者占满。
    drop(conn);
    let pack = fetch_pack(pool, project, request, &exclude, &shallow).await?;
    match common.last() {
        Some(oid) => out.extend(proto::pkt_str(&format!("ACK {}\n", oid.to_hex()))),
        None => out.extend(proto::pkt_str("NAK\n")),
    }
    Ok(PackResponse {
        head: out,
        pack,
        sideband: false,
    })
}

/// v2 `ls-refs`。
async fn ls_refs(conn: &mut PgConnection, project: &Project, args: &[String]) -> Result<Vec<u8>> {
    let mut prefixes: Vec<String> = Vec::new();
    let mut symrefs = false;
    let mut peel = false;
    let mut unborn = false;
    for arg in args {
        match arg.as_str() {
            "symrefs" => symrefs = true,
            "peel" => peel = true,
            "unborn" => unborn = true,
            _ => {
                if let Some(value) = arg.strip_prefix("ref-prefix ") {
                    prefixes.push(value.to_string());
                }
            }
        }
    }

    let refs = store::list_refs(conn, project.id).await?;
    let default_ref = format!("refs/heads/{}", project.default_branch);
    let head_target = refs
        .iter()
        .find(|(name, _)| name == &default_ref)
        .map(|(_, oid)| *oid);

    let mut lines: Vec<String> = Vec::new();
    if symrefs {
        match head_target {
            Some(oid) => lines.push(format!(
                "{} HEAD symref-target:{}\n",
                oid.to_hex(),
                default_ref
            )),
            None if unborn => lines.push(format!("unborn HEAD symref-target:{}\n", default_ref)),
            None => {}
        }
    }

    for (name, oid) in &refs {
        if !name.starts_with("refs/heads/") && !name.starts_with("refs/tags/") {
            continue;
        }
        if !prefixes.is_empty() && !prefixes.iter().any(|prefix| name.starts_with(prefix)) {
            continue;
        }
        let mut line = format!("{} {}", oid.to_hex(), name);
        if peel && name.starts_with("refs/tags/") {
            let peeled = peel_tag_once(conn, project.id, *oid).await?;
            if peeled != *oid {
                line.push_str(&format!(" peeled:{}", peeled.to_hex()));
            }
        }
        line.push('\n');
        lines.push(line);
    }

    let mut out = Vec::new();
    for line in lines {
        out.extend(proto::pkt_str(&line));
    }
    out.extend(proto::flush());
    Ok(out)
}

/// v2 `fetch`。
async fn v2_fetch(pool: &PgPool, project: &Project, args: &[String]) -> Result<PackResponse> {
    let mut request = proto::UploadRequest::default();
    for arg in args {
        if let Some(rest) = arg.strip_prefix("want ") {
            request
                .wants
                .push(Oid::from_hex(rest.split(' ').next().unwrap_or_default())?);
        } else if let Some(rest) = arg.strip_prefix("have ") {
            request
                .haves
                .push(Oid::from_hex(rest.split(' ').next().unwrap_or_default())?);
        } else if let Some(rest) = arg.strip_prefix("shallow ") {
            request
                .shallow
                .push(Oid::from_hex(rest.split(' ').next().unwrap_or_default())?);
        } else if let Some(rest) = arg.strip_prefix("deepen ") {
            request.deepen = rest.trim().parse().ok();
        } else if arg == "deepen-relative" {
            request.deepen_relative = true;
        } else if arg == "done" {
            request.done = true;
        } else if arg.starts_with("filter blob:none") {
            request.filter_blob_none = true;
        }
    }

    let mut out = Vec::new();
    if request.wants.is_empty() {
        out.extend(proto::pkt_str("acknowledgments\n"));
        out.extend(proto::pkt_str("NAK\n"));
        out.extend(proto::flush());
        return Ok(PackResponse {
            head: out,
            pack: Arc::new(Bytes::new()),
            sideband: true,
        });
    }

    let mut conn = pool.acquire().await?;
    let (common, exclude) =
        match have_reachable(&mut conn, project.id, &request.haves, &request.shallow).await? {
            Some(value) => value,
            None => (vec![Oid::zero()], HashSet::new()),
        };
    let common_known = common.iter().any(|oid| !oid.is_zero());
    let (boundaries, unshallow, shallow) =
        compute_shallow(&mut conn, project.id, &request.wants, &request).await?;
    // 协商阶段结束，连接先还回去：组包可能要等 singleflight 锁。
    drop(conn);

    // 还没 done 又没有公共提交时只回复 NAK，让客户端继续协商。
    if !request.done && !common_known {
        out.extend(proto::pkt_str("acknowledgments\n"));
        out.extend(proto::pkt_str("NAK\n"));
        out.extend(proto::flush());
        return Ok(PackResponse {
            head: out,
            pack: Arc::new(Bytes::new()),
            sideband: true,
        });
    }

    let pack = fetch_pack(pool, project, &request, &exclude, &shallow).await?;

    // packfile 段：ready 与 done 两条路径共用（v2 规范要求 ready 之后
    // 必须紧跟 delim 并在同一响应里带上 shallow-info / packfile 段，
    // 与真实 upload-pack 的 process_haves_and_send_acks 一致）。
    let pack_sections = |out: &mut Vec<u8>| {
        if !boundaries.is_empty() || !unshallow.is_empty() {
            out.extend(proto::pkt_str("shallow-info\n"));
            for oid in &boundaries {
                out.extend(proto::pkt_str(&format!("shallow {}\n", oid.to_hex())));
            }
            for oid in &unshallow {
                out.extend(proto::pkt_str(&format!("unshallow {}\n", oid.to_hex())));
            }
            out.extend(proto::delim());
        }
        out.extend(proto::pkt_str("packfile\n"));
    };

    if !request.done {
        out.extend(proto::pkt_str("acknowledgments\n"));
        if common_known {
            for oid in common.iter().filter(|oid| !oid.is_zero()) {
                out.extend(proto::pkt_str(&format!("ACK {}\n", oid.to_hex())));
            }
            // 只有客户端已有的对象能覆盖全部 wants（ok_to_give_up）时才能
            // 发 ready；ready 后跟 delim + packfile，本轮响应直接收尾。
            if request.wants.iter().all(|oid| exclude.contains(oid)) {
                out.extend(proto::pkt_str("ready\n"));
                out.extend(proto::delim());
                pack_sections(&mut out);
                return Ok(PackResponse {
                    head: out,
                    pack,
                    sideband: true,
                });
            }
        } else {
            out.extend(proto::pkt_str("NAK\n"));
        }
        out.extend(proto::flush());
        return Ok(PackResponse {
            head: out,
            pack: Arc::new(Bytes::new()),
            sideband: true,
        });
    }

    // done 之后不再回 acknowledgments；客户端已经在等 packfile 段。
    pack_sections(&mut out);
    Ok(PackResponse {
        head: out,
        pack,
        sideband: true,
    })
}

/// v2 请求入口：根据 `command=` 分发。
pub async fn upload_pack_v2(pool: &PgPool, project: &Project, body: &[u8]) -> Result<PackResponse> {
    let request = proto::parse_v2_request(body)?;
    let mut conn = pool.acquire().await?;
    match request.command.as_str() {
        "ls-refs" => Ok(PackResponse {
            head: ls_refs(&mut conn, project, &request.args).await?,
            pack: Arc::new(Bytes::new()),
            sideband: false,
        }),
        "fetch" => {
            drop(conn);
            v2_fetch(pool, project, &request.args).await
        }
        other => bail!("不支持的 protocol v2 命令: {other}"),
    }
}

/// 在**写事务外**把 push 的 pack 解析成待入库行。
///
/// 解析、delta 还原、UTF-8 校验与 zlib 压缩都是纯 CPU，过去全在持有
/// `pg_advisory_xact_lock` 的事务里做，同项目并发 push 会互相排队。
/// 现在只有一次只读查询（REF delta 的 base 对象）留在锁外，事务内
/// 只做一次批量 INSERT；失败由调用方转成 `unpack <error>` 报告。
async fn prepare_receive_pack(
    pool: &PgPool,
    project_id: Uuid,
    data: Vec<u8>,
) -> Result<Vec<store::PreparedObject>> {
    if data.is_empty() {
        return Ok(Vec::new());
    }
    let raw = tokio::task::spawn_blocking(move || proto::parse_pack(&data))
        .await
        .context("pack 解析任务失败")??;

    // REF delta 的 base 可能已在库里；去重后一次批量取，不占写事务。
    let bases: Vec<Oid> = raw
        .entries
        .iter()
        .filter_map(|entry| match entry {
            proto::RawEntry::RefDelta { base, .. } => Some(*base),
            _ => None,
        })
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let mut external = HashMap::new();
    if !bases.is_empty() {
        let mut conn = pool.acquire().await?;
        for (oid, object) in store::get_objects(&mut conn, project_id, &bases).await? {
            external.insert(oid, (object.kind, object.data));
        }
    }

    let objects = tokio::task::spawn_blocking(move || {
        let resolved = proto::resolve(&raw, &external)?;
        let mut objects = Vec::with_capacity(resolved.len());
        for (_oid, kind, data) in resolved {
            match kind {
                ObjectKind::Blob | ObjectKind::Commit | ObjectKind::Tag => ensure_text(&data)?,
                ObjectKind::Tree => {}
            }
            objects.push(Object { kind, data });
        }
        Ok::<_, anyhow::Error>(objects)
    })
    .await
    .context("pack 解包任务失败")??;

    // 压缩同样移出写事务；返回可直接批量写入的行。
    tokio::task::spawn_blocking(move || store::prepare_objects(&objects))
        .await
        .context("对象压缩任务失败")?
}

async fn is_ancestor(
    conn: &mut PgConnection,
    project_id: Uuid,
    ancestor: Oid,
    descendant: Oid,
) -> Result<bool> {
    // 沿父链按批取 commit，替代过去「每个提交一次 SELECT」的线性往返。
    // 祖先关系仍走 git_objects 权威数据，不依赖提交索引表是否完整。
    const BATCH: usize = 256;
    let mut seen = HashSet::new();
    let mut stack = vec![descendant];
    while !stack.is_empty() {
        let take = stack.len().min(BATCH);
        let candidates: Vec<Oid> = stack.drain(stack.len() - take..).collect();
        let mut fetch = Vec::with_capacity(candidates.len());
        for oid in candidates {
            if oid == ancestor {
                return Ok(true);
            }
            if seen.len() >= MAX_COMMIT_WALK {
                bail!("提交历史过深，暂时无法校验快进关系");
            }
            if seen.insert(oid) {
                fetch.push(oid);
            }
        }
        if fetch.is_empty() {
            continue;
        }
        let found: HashMap<Oid, Object> = store::get_objects(conn, project_id, &fetch)
            .await?
            .into_iter()
            .collect();
        for oid in fetch {
            let Some(object) = found.get(&oid) else {
                // 与 require_object 保持同样的报错语义。
                bail!("Git 对象不存在: {oid}");
            };
            if object.kind != ObjectKind::Commit {
                continue;
            }
            stack.extend(super::object::commit_parents(&object.data)?);
        }
    }
    Ok(false)
}

/// 解析一个对象的有向边，同时给出子对象必须具备的类型。
///
/// gitlink 指向外部仓库，不进入本仓库的对象图。tag 的 `type` 头也参与校验，
/// 避免把指向 blob 的附注标签伪装成可推送引用。
fn object_links(object: &Object) -> Result<Vec<(Oid, ObjectKind)>> {
    match object.kind {
        ObjectKind::Blob => Ok(Vec::new()),
        ObjectKind::Commit => {
            let mut children = vec![(commit_tree(&object.data)?, ObjectKind::Tree)];
            children.extend(
                super::object::commit_parents(&object.data)?
                    .into_iter()
                    .map(|parent| (parent, ObjectKind::Commit)),
            );
            Ok(children)
        }
        ObjectKind::Tree => {
            let tree = Tree::parse(&object.data)?;
            Ok(tree
                .entries
                .values()
                .filter_map(|entry| match entry {
                    TreeEntry::Blob(child)
                    | TreeEntry::Executable(child)
                    | TreeEntry::Symlink(child) => Some((*child, ObjectKind::Blob)),
                    TreeEntry::Dir(child) => Some((*child, ObjectKind::Tree)),
                    TreeEntry::Gitlink(_) => None,
                })
                .collect())
        }
        ObjectKind::Tag => {
            let text = std::str::from_utf8(&object.data)
                .map_err(|_| anyhow::anyhow!("tag 对象不是 UTF-8"))?;
            let mut target = None;
            let mut kind = None;
            for line in text.lines() {
                if line.is_empty() {
                    break;
                }
                if let Some(value) = line.strip_prefix("object ") {
                    if target.replace(Oid::from_hex(value.trim())?).is_some() {
                        bail!("tag 对象包含重复 object 头");
                    }
                } else if let Some(value) = line.strip_prefix("type ") {
                    let parsed = match value.trim() {
                        "commit" => ObjectKind::Commit,
                        "tree" => ObjectKind::Tree,
                        "blob" => ObjectKind::Blob,
                        "tag" => ObjectKind::Tag,
                        other => bail!("tag 对象包含未知目标类型: {other}"),
                    };
                    if kind.replace(parsed).is_some() {
                        bail!("tag 对象包含重复 type 头");
                    }
                }
            }
            Ok(vec![(
                target.ok_or_else(|| anyhow::anyhow!("tag 对象缺少 object 行"))?,
                kind.ok_or_else(|| anyhow::anyhow!("tag 对象缺少 type 行"))?,
            )])
        }
    }
}

/// 校验一批已取回的对象，返回下一批待查询 OID；缺失或类型错误立即失败。
fn check_graph_batch(
    pending: &[Oid],
    seen: &mut HashSet<Oid>,
    expected_kinds: &mut HashMap<Oid, ObjectKind>,
    found: HashMap<Oid, Object>,
) -> Result<Vec<Oid>> {
    let mut next = Vec::new();
    for oid in pending {
        let Some(object) = found.get(oid) else {
            bail!("推送的对象图不完整，缺少对象: {oid}");
        };
        // 对象内容哈希必须与引用它的 OID 一致，防止错误类型的同名对象混入。
        if object.oid() != *oid {
            bail!("Git 对象内容与 OID 不匹配: {oid}");
        }
        if expected_kinds
            .get(oid)
            .is_some_and(|expected| *expected != object.kind)
        {
            bail!("对象 {oid} 类型错误，应为 {:?}", expected_kinds[oid]);
        }
        for (child, expected_kind) in object_links(object)? {
            match expected_kinds.insert(child, expected_kind) {
                Some(previous) if previous != expected_kind => {
                    bail!(
                        "对象 {child} 被同时要求为 {:?} 和 {:?}",
                        previous,
                        expected_kind
                    );
                }
                _ => {}
            }
            if seen.insert(child) {
                next.push(child);
                if seen.len() > MAX_OBJECT_WALK {
                    bail!("推送的对象图过大，无法校验完整性");
                }
            }
        }
    }
    Ok(next)
}

/// receive-pack 前置闭包校验：ref 指向的所有 commit/tree/blob/tag 必须存在。
async fn validate_receive_graph(
    conn: &mut PgConnection,
    project_id: Uuid,
    targets: &[Oid],
) -> Result<()> {
    let mut seen = HashSet::new();
    let mut expected_kinds = HashMap::new();
    let mut pending = targets.to_vec();
    const BATCH: usize = 512;
    while !pending.is_empty() {
        if seen.len() > MAX_OBJECT_WALK {
            bail!("推送的对象图过大，无法校验完整性");
        }
        let take = pending.len().min(BATCH);
        let batch: Vec<Oid> = pending.drain(pending.len() - take..).collect();
        let found: HashMap<Oid, Object> = store::get_objects(conn, project_id, &batch)
            .await?
            .into_iter()
            .collect();
        pending.extend(check_graph_batch(
            &batch,
            &mut seen,
            &mut expected_kinds,
            found,
        )?);
    }
    Ok(())
}

/// 把新提交补进索引表；遇到已索引的提交就停止向上遍历。
pub(crate) async fn index_commits(
    conn: &mut PgConnection,
    project_id: Uuid,
    tip: Oid,
    user: &User,
) -> Result<()> {
    let mut seen = HashSet::new();
    let mut stack = vec![tip];
    while let Some(oid) = stack.pop() {
        if !seen.insert(oid) {
            continue;
        }
        if seen.len() > MAX_COMMIT_WALK {
            bail!("提交历史过深，无法建立索引");
        }
        let known: Option<(i32,)> =
            sqlx::query_as("SELECT 1 FROM git_commits WHERE project_id = $1 AND oid = $2")
                .bind(project_id)
                .bind(&oid.as_bytes()[..])
                .fetch_optional(&mut *conn)
                .await?;
        if known.is_some() {
            continue;
        }
        let object = store::require_object(conn, project_id, oid).await?;
        if object.kind != ObjectKind::Commit {
            continue;
        }
        let info = parse_commit(&object.data)?;
        store::insert_commit_index(
            conn,
            project_id,
            oid,
            info.parents.first().copied(),
            info.parents.get(1).copied(),
            info.tree,
            Some(user.id),
            &info.author,
            &info.message,
            info.committed_at,
        )
        .await?;
        for parent in info.parents {
            stack.push(parent);
        }
    }
    Ok(())
}

/// 校验一条推送命令；通过时返回要执行的动作。
enum CommandAction {
    Delete(String),
    Set {
        name: String,
        target: Oid,
        is_head: bool,
    },
}

fn validate_command(
    name: &str,
    _old: Oid,
    new: Oid,
    default_branch: &str,
) -> Result<CommandAction, String> {
    let kind = if name.starts_with("refs/heads/") {
        "head"
    } else if name.starts_with("refs/tags/") {
        "tag"
    } else {
        return Err("只允许推送分支与标签".to_string());
    };
    let short = if kind == "head" {
        &name["refs/heads/".len()..]
    } else {
        &name["refs/tags/".len()..]
    };
    if !crate::project::valid_branch(short) {
        return Err("非法的引用名".to_string());
    }
    if new.is_zero() {
        if kind == "head" && short == default_branch {
            return Err("不能删除默认分支".to_string());
        }
        return Ok(CommandAction::Delete(name.to_string()));
    }
    Ok(CommandAction::Set {
        name: name.to_string(),
        target: new,
        is_head: kind == "head",
    })
}

pub async fn receive_pack(
    pool: &PgPool,
    project: &Project,
    user: &User,
    body: &[u8],
) -> Result<ReceiveOutcome> {
    let mut request = proto::parse_receive_request(body)?;
    let atomic = request
        .capabilities
        .iter()
        .any(|capability| capability == "atomic");
    if !request.options.is_empty() {
        tracing::info!(
            project = %project.slug,
            options = ?request.options,
            "收到 push-option"
        );
    }

    // 解析 / delta 还原 / 文本校验 / 压缩全部在事务外完成，
    // 写事务里只做一次批量 INSERT，持锁时间与 pack 大小解耦。
    let pack = std::mem::take(&mut request.pack);
    let (mut unpack_error, prepared) = match prepare_receive_pack(pool, project.id, pack).await {
        Ok(rows) => (None, rows),
        Err(error) => (Some(error.to_string()), Vec::new()),
    };

    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)")
        .bind(project.id.to_string())
        .fetch_one(&mut *tx)
        .await?;

    if !prepared.is_empty() {
        store::insert_prepared(&mut tx, project.id, &prepared).await?;
    }

    // 仅插入成功还不够：pack 可以不包含其 ref 依赖的全部对象。必须在同一
    // 项目锁内校验所有待发布 ref 的完整对象图，否则会发布无法 clone 的历史。
    if unpack_error.is_none() {
        let targets: Vec<Oid> = request
            .commands
            .iter()
            .filter_map(|(_, new, _)| (!new.is_zero()).then_some(*new))
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        if let Err(error) = validate_receive_graph(&mut tx, project.id, &targets).await {
            unpack_error = Some(format!("对象图校验失败: {error}"));
        }
    }

    // 第一轮只做校验，收集每条命令的校验结果；atomic 推送据此决定是否整体放弃。
    // 同时保留 old/new，供 ref 变更后构造 RefUpdate（tag 与 delete 也需要）。
    let mut checked: Vec<(String, Oid, Oid, Result<CommandAction, String>)> = Vec::new();
    for (old, new, name) in &request.commands {
        let name = name.clone();
        let result = match &unpack_error {
            Some(error) => Err(error.clone()),
            None => match validate_command(&name, *old, *new, &project.default_branch) {
                Err(reason) => Err(reason),
                Ok(action) => {
                    let current = store::get_ref(&mut tx, project.id, &name)
                        .await
                        .unwrap_or(None)
                        .unwrap_or_else(Oid::zero);
                    if current != *old {
                        Err("远端引用已变化，请先 fetch 后重试".to_string())
                    } else if let CommandAction::Set {
                        target, is_head, ..
                    } = &action
                    {
                        let peeled = peel_tag_once(&mut tx, project.id, *target)
                            .await
                            .unwrap_or(*target);
                        let commit_ok = matches!(
                            store::get_object(&mut tx, project.id, peeled).await,
                            Ok(Some(object)) if object.kind == ObjectKind::Commit
                        );
                        if !commit_ok {
                            Err("引用只能指向提交或标签".to_string())
                        } else if *is_head
                            && *old != Oid::zero()
                            && !is_ancestor(&mut tx, project.id, *old, peeled)
                                .await
                                .unwrap_or(false)
                        {
                            Err("只接受快进推送".to_string())
                        } else {
                            Ok(action)
                        }
                    } else {
                        Ok(action)
                    }
                }
            },
        };
        checked.push((name, *old, *new, result));
    }

    let has_failure = checked.iter().any(|(_, _, _, result)| result.is_err());
    let mut statuses: Vec<(String, bool, String)> = Vec::new();
    let mut updates: Vec<crate::workflow::event::RefUpdate> = Vec::new();

    if atomic && has_failure {
        // 原子推送：任何一条失败都不落库，其余命令报告回滚。
        for (name, _, _, result) in checked {
            match result {
                Err(reason) => statuses.push((name, false, reason)),
                Ok(_) => statuses.push((name, false, "原子推送失败，所有引用均未更新".to_string())),
            }
        }
    } else {
        for (name, old, _new, result) in checked {
            match result {
                Err(reason) => statuses.push((name, false, reason)),
                Ok(CommandAction::Delete(name)) => {
                    store::delete_ref(&mut tx, project.id, &name).await?;
                    updates.push(crate::workflow::event::RefUpdate {
                        name: name.clone(),
                        before: Some(old.as_bytes().to_vec()),
                        after: None,
                    });
                    statuses.push((name, true, String::new()));
                }
                Ok(CommandAction::Set { name, target, .. }) => {
                    store::set_ref(&mut tx, project.id, &name, target).await?;
                    let peeled = peel_tag_once(&mut tx, project.id, target).await?;
                    index_commits(&mut tx, project.id, peeled, user).await?;
                    updates.push(crate::workflow::event::RefUpdate {
                        name: name.clone(),
                        before: if old == Oid::zero() {
                            None
                        } else {
                            Some(old.as_bytes().to_vec())
                        },
                        after: Some(target.as_bytes().to_vec()),
                    });
                    statuses.push((name, true, String::new()));
                }
            }
        }
    }

    sqlx::query("UPDATE projects SET updated_at = now() WHERE id = $1")
        .bind(project.id)
        .execute(&mut *tx)
        .await?;

    // 事件与 refs 更新同事务：提交失败不会触发构建，构建也不会读到旧 refs。
    for u in &updates {
        let kind = if u.name.starts_with("refs/tags/") {
            "tag"
        } else {
            "push"
        };
        let payload = serde_json::json!({
            "ref": u.name,
            "before": u.before.as_ref().map(hex::encode),
            "after": u.after.as_ref().map(hex::encode),
            "kychnet": { "trigger": kind, "snapshot_source": "api" },
        });
        crate::workflow::event::enqueue(
            &mut tx,
            &crate::workflow::event::WorkflowEvent {
                project_id: project.id,
                kind: kind.to_string(),
                ref_name: u.name.clone(),
                before_oid: u.before.clone(),
                after_oid: u.after.clone(),
                pr_number: None,
                actor_id: Some(user.id),
                payload,
                dedupe_key: Some(crate::workflow::event::dedupe_key(
                    project.id, kind, &u.name, None,
                )),
            },
        )
        .await?;
    }

    // 来源分支有新提交时，通知该分支上的开放 PR（对齐 pull_request.synchronize）。
    for u in &updates {
        let Some(after) = u.after.as_ref() else {
            continue;
        };
        let Some(branch) = u.name.strip_prefix("refs/heads/") else {
            continue;
        };
        let prs: Vec<(i32,)> = sqlx::query_as(
            "SELECT number FROM pull_requests
              WHERE project_id = $1 AND source_branch = $2 AND status = 'open'",
        )
        .bind(project.id)
        .bind(branch)
        .fetch_all(&mut *tx)
        .await?;
        for (number,) in prs {
            crate::workflow::event::enqueue(
                &mut tx,
                &crate::workflow::event::WorkflowEvent {
                    project_id: project.id,
                    kind: "pr_sync".to_string(),
                    ref_name: u.name.clone(),
                    before_oid: u.before.clone(),
                    after_oid: u.after.clone(),
                    pr_number: Some(number),
                    actor_id: Some(user.id),
                    payload: serde_json::json!({
                        "action": "synchronize",
                        "number": number,
                        "after": hex::encode(after),
                        "pull_request": { "head": { "ref": branch } },
                    }),
                    dedupe_key: Some(crate::workflow::event::dedupe_key(
                        project.id,
                        "pr_sync",
                        &u.name,
                        Some(number),
                    )),
                },
            )
            .await?;
        }
    }
    tx.commit().await?;
    // 提交后再失效一次：堵住「提交前失效 → 并发 fetch 用旧 ref 重建缓存」的窗口。
    if let Err(error) = store::invalidate_project_caches(project.id) {
        tracing::warn!(%error, "提交后作废项目缓存失败");
    }

    let mut out = Vec::new();
    match &unpack_error {
        Some(error) => out.extend(proto::pkt_str(&format!("unpack {error}\n"))),
        None => out.extend(proto::pkt_str("unpack ok\n")),
    }
    for (name, ok, reason) in statuses {
        if ok {
            out.extend(proto::pkt_str(&format!("ok {name}\n")));
        } else {
            out.extend(proto::pkt_str(&format!("ng {name} {reason}\n")));
        }
    }
    out.extend(proto::flush());
    Ok(ReceiveOutcome { response: out })
}

/// `/git/` 下并列的两类通道。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitChannel {
    /// `<slug>.git/...`：Git 客户端用的 smart HTTP（info/refs、upload-pack、
    /// receive-pack、LFS），保留原有 Git 协议行为。
    Smart,
    /// `<slug>/...`：站内文件树接口（tree / file / archive），可读；
    /// 登录用户可写。
    Worktree,
}

/// 解析 `/git/<...>/...` 为项目名、动作与通道。
///
/// 以 `.git` 结尾的是 Git 客户端的仓库地址；不带后缀的是文件树接口。
/// 两者读的是同一份 PG `git_objects`，只是输出形式不同（packfile /
/// 展开后的文件树）。
pub fn split_git_path(path: &str) -> Result<(String, String, GitChannel)> {
    let (repo, action) = path
        .split_once('/')
        .ok_or_else(|| anyhow::anyhow!("Git 路径不完整"))?;
    let (slug, channel) = match repo.strip_suffix(".git") {
        Some(value) => (value, GitChannel::Smart),
        None => (repo, GitChannel::Worktree),
    };
    if slug.is_empty() {
        bail!("缺少项目名");
    }
    Ok((percent_decode(slug)?, action.to_string(), channel))
}

/// 只接受 `%XX` 形式的百分号编码，避免把项目名里的 `+` 误当成空格。
fn percent_decode(value: &str) -> Result<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = *bytes
                .get(index + 1)
                .ok_or_else(|| anyhow::anyhow!("百分号编码被截断"))?;
            let low = *bytes
                .get(index + 2)
                .ok_or_else(|| anyhow::anyhow!("百分号编码被截断"))?;
            let high = (high as char)
                .to_digit(16)
                .ok_or_else(|| anyhow::anyhow!("百分号编码非法"))?;
            let low = (low as char)
                .to_digit(16)
                .ok_or_else(|| anyhow::anyhow!("百分号编码非法"))?;
            out.push((high * 16 + low) as u8);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).map_err(|_| anyhow::anyhow!("项目名不是合法 UTF-8"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_git_target_and_decodes_unicode() {
        let (slug, action, channel) =
            split_git_path("%E6%88%91%E7%9A%84%E9%A1%B9%E7%9B%AE.git/info/refs").unwrap();
        assert_eq!(slug, "我的项目");
        assert_eq!(action, "info/refs");
        assert_eq!(channel, GitChannel::Smart);
    }

    #[test]
    fn splits_worktree_target_without_dot_git() {
        let (slug, action, channel) =
            split_git_path("%E6%88%91%E7%9A%84%E9%A1%B9%E7%9B%AE/tree").unwrap();
        assert_eq!(slug, "我的项目");
        assert_eq!(action, "tree");
        assert_eq!(channel, GitChannel::Worktree);
    }

    #[test]
    fn percent_decode_keeps_plus() {
        assert_eq!(percent_decode("a+b").unwrap(), "a+b");
        assert_eq!(percent_decode("a%2Bb").unwrap(), "a+b");
    }

    #[test]
    fn parses_commit_metadata() {
        let data = b"tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\
parent 0000000000000000000000000000000000000001\n\
author Kych <a@b.c> 100 +0000\n\
committer Kych <a@b.c> 200 +0000\n\
\n\
hello\n";
        let info = parse_commit(data).unwrap();
        assert_eq!(info.parents.len(), 1);
        assert_eq!(info.author, "Kych");
        assert_eq!(info.message, "hello");
        assert_eq!(info.committed_at.timestamp(), 200);
    }

    #[test]
    fn validates_branch_and_tag_push_commands() {
        let target = Oid::from_hex("1111111111111111111111111111111111111111").unwrap();
        let zero = Oid::zero();
        assert!(matches!(
            validate_command("refs/heads/main", zero, target, "main"),
            Ok(CommandAction::Set { is_head: true, .. })
        ));
        assert!(matches!(
            validate_command("refs/tags/v1", zero, target, "main"),
            Ok(CommandAction::Set { is_head: false, .. })
        ));
        assert!(validate_command("refs/notes/x", zero, target, "main").is_err());
        assert!(matches!(
            validate_command("refs/heads/main", target, zero, "main"),
            Err(_)
        ));
        assert!(matches!(
            validate_command("refs/tags/v1", target, zero, "main"),
            Ok(CommandAction::Delete(_))
        ));
    }

    #[test]
    fn parses_tag_object_target() {
        let oid = Oid::from_hex("2222222222222222222222222222222222222222").unwrap();
        let data = format!(
            "object {}\ntype commit\ntag v1\ntagger Kych <a@b.c> 1 +0000\n\nmsg\n",
            oid.to_hex()
        );
        assert_eq!(tag_target(data.as_bytes()).unwrap(), Some(oid));
    }

    fn graph_map(objects: &[Object]) -> HashMap<Oid, Object> {
        objects
            .iter()
            .cloned()
            .map(|object| {
                let oid = object.oid();
                (oid, object)
            })
            .collect()
    }

    fn check_graph(targets: &[Oid], objects: &[Object]) -> Result<()> {
        let mut seen = HashSet::new();
        let mut expected_kinds = HashMap::new();
        let mut pending = targets.to_vec();
        while !pending.is_empty() {
            pending =
                check_graph_batch(&pending, &mut seen, &mut expected_kinds, graph_map(objects))?;
        }
        Ok(())
    }

    #[test]
    fn receive_graph_rejects_missing_tree_and_blob() {
        let tree = Object {
            kind: ObjectKind::Tree,
            data: b"missing tree".to_vec(),
        };
        let tree_oid = tree.oid();
        let commit = Object::commit(encode_commit(tree_oid, &[], "Kych <a@b.c>", "test", 1));
        let commit_oid = commit.oid();
        let error = check_graph(&[commit_oid], &[commit])
            .unwrap_err()
            .to_string();
        assert!(error.contains(&tree_oid.to_hex()));

        let missing_blob = Oid::from_hex("1111111111111111111111111111111111111111").unwrap();
        let mut incomplete = Tree::default();
        incomplete
            .entries
            .insert("gone".into(), TreeEntry::Blob(missing_blob));
        let tree = Object::tree(incomplete.encode());
        let tree_oid = tree.oid();
        let error = check_graph(&[tree_oid], &[tree]).unwrap_err().to_string();
        assert!(error.contains(&missing_blob.to_hex()));
    }

    #[test]
    fn receive_graph_checks_child_types_and_skips_gitlink() {
        let wrong = Object::blob(b"not a tree");
        let wrong_oid = wrong.oid();
        let commit = Object::commit(encode_commit(wrong_oid, &[], "Kych <a@b.c>", "test", 1));
        let commit_oid = commit.oid();
        let error = check_graph(&[commit_oid], &[commit, wrong])
            .unwrap_err()
            .to_string();
        assert!(error.contains("类型错误"));

        let external = Oid::from_hex("3333333333333333333333333333333333333333").unwrap();
        let mut tree = Tree::default();
        tree.entries
            .insert("submodule".into(), TreeEntry::Gitlink(external));
        let tree = Object::tree(tree.encode());
        let tree_oid = tree.oid();
        assert!(check_graph(&[tree_oid], &[tree]).is_ok());
    }

    #[test]
    fn receive_graph_follows_annotated_tags_and_validates_type() {
        let target = Object::blob(b"payload");
        let target_oid = target.oid();
        let tag = Object::commit(format!(
            "object {}\ntype blob\ntag v1\ntagger Kych <a@b.c> 1 +0000\n\nmsg\n",
            target_oid.to_hex()
        ));
        // 上面构造的是 commit，确保 object_links 拒绝声明类型与实际类型不符的 tag。
        let declared_tag = Object {
            kind: ObjectKind::Tag,
            data: tag.data,
        };
        let tag_oid = declared_tag.oid();
        assert!(check_graph(&[tag_oid], &[declared_tag, target.clone()]).is_ok());

        let bad = Object {
            kind: ObjectKind::Tag,
            data: format!(
                "object {}\ntype tree\ntag bad\n\nmsg\n",
                target_oid.to_hex()
            )
            .into_bytes(),
        };
        let bad_oid = bad.oid();
        let error = check_graph(&[bad_oid], &[bad, target])
            .unwrap_err()
            .to_string();
        assert!(error.contains("类型错误"));
    }
}
