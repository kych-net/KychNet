//! 项目协作：Pull Request 与项目讨论。
//!
//! PR 差异使用三点比较（merge-base → 来源分支）。合并时能快进就快进；
//! 不能快进时以 merge-base 为基点做逐文件三方合并，生成双亲 merge commit。
//! 两侧同时改动同一文件且结果不同时判定为冲突并拒绝合并，绝不静默丢弃
//! 目标分支独有的改动；详情接口用 `conflicts` 把冲突文件列给前端。
//! 所有写操作都在项目级 advisory lock 下串行执行，与 `project.rs` 的文件编辑共用同一把锁。

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use similar::{ChangeTag, TextDiff};
use sqlx::{PgConnection, PgPool};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use uuid::Uuid;

use crate::git::object::{
    encode_commit, identity_name, is_text, Object, ObjectKind, Oid, Tree, TreeEntry,
};
use crate::git::store;
use crate::git::tree;
use crate::models::User;
use crate::project::valid_branch;

/// 与 `git/http.rs` 保持一致的提交遍历上限，防止过深历史拖垮请求。
const MAX_COMMIT_WALK: usize = 5000;

/// 行级差异的展示上限：超过任一限制就只显示文件名，不生成 hunks。
const DIFF_MAX_BYTES: usize = 200 * 1024;
const DIFF_MAX_LINES: usize = 4000;
/// 每个 hunk 上下保留的相等行数。
const DIFF_CONTEXT: usize = 3;

const PR_SELECT: &str = "SELECT pr.id, pr.project_id, pr.number, pr.title, pr.body,
        pr.source_branch, pr.target_branch, pr.status, pr.created_at, pr.updated_at,
        pr.merged_at, COALESCE(u.username, '已注销用户') AS author_name
     FROM pull_requests pr
     LEFT JOIN users u ON u.id = pr.author_id";

const DISCUSSION_SELECT: &str = "SELECT d.id, d.project_id, d.title, d.body,
        COALESCE(u.username, '已注销用户') AS author_name,
        d.created_at, d.closed_at,
        (SELECT COUNT(*) FROM discussion_comments c WHERE c.discussion_id = d.id) AS comment_count
     FROM project_discussions d
     LEFT JOIN users u ON u.id = d.author_id";

#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow)]
pub struct PullRequest {
    pub id: Uuid,
    pub project_id: Uuid,
    pub number: i32,
    pub title: String,
    pub body: String,
    pub source_branch: String,
    pub target_branch: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub merged_at: Option<DateTime<Utc>>,
    pub author_name: String,
}

#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow)]
pub struct PrComment {
    pub id: Uuid,
    pub author_name: String,
    pub body: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct DiffLine {
    /// `context` / `add` / `del`
    pub kind: String,
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub text: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct DiffHunk {
    /// 形如 `@@ -1,3 +1,4 @@`。
    pub header: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct FileDiff {
    pub path: String,
    /// `add` / `modify` / `delete`
    pub status: String,
    pub old_oid: Option<String>,
    pub new_oid: Option<String>,
    pub additions: usize,
    pub deletions: usize,
    /// 文件过大或不是文本时置为 true，此时 `hunks` 为空。
    pub truncated: bool,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct PrDetail {
    #[serde(flatten)]
    pub pr: PullRequest,
    pub files: Vec<FileDiff>,
    /// 两个分支都存在且没有冲突时就可以合并（非快进会生成 merge commit）。
    pub mergeable: bool,
    /// 目标分支是否已经是来源分支的祖先。
    pub is_fast_forward: bool,
    /// 保留字段以兼容旧前端；三方合并后恒为 false，不再覆盖目标分支。
    pub overwrites_target: bool,
    /// 两侧相对合并基点都有不同改动的文件；非空时禁止合并。
    pub conflicts: Vec<String>,
    pub merge_base: Option<String>,
    pub comments: Vec<PrComment>,
}

/// 合并结果。`overwrote_target` 保留以兼容旧前端，三方合并后恒为 false。
pub struct MergeOutcome {
    pub pr: PullRequest,
    pub overwrote_target: bool,
}

#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow)]
pub struct Discussion {
    pub id: Uuid,
    pub project_id: Uuid,
    pub title: String,
    pub body: String,
    pub author_name: String,
    pub created_at: DateTime<Utc>,
    pub closed_at: Option<DateTime<Utc>>,
    pub comment_count: i64,
}

#[derive(Debug, Clone, serde::Serialize, sqlx::FromRow)]
pub struct DiscussionComment {
    pub id: Uuid,
    pub author_name: String,
    pub body: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct DiscussionDetail {
    #[serde(flatten)]
    pub discussion: Discussion,
    pub comments: Vec<DiscussionComment>,
}

async fn lock_project(conn: &mut PgConnection, project_id: Uuid) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)")
        .bind(project_id.to_string())
        .fetch_one(conn)
        .await?;
    Ok(())
}

fn workflow_checks_allowed(gating: bool, has_head: bool, required_ok: bool) -> bool {
    !gating || (has_head && required_ok)
}

fn validate_title(title: &str, what: &str) -> Result<String> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 200 {
        bail!("{what}需为 1-200 个字符");
    }
    Ok(title.to_string())
}

fn validate_body(body: &str, what: &str, max: usize) -> Result<String> {
    let body = body.trim();
    if body.is_empty() {
        bail!("{what}不能为空");
    }
    if body.chars().count() > max {
        bail!("{what}不能超过 {max} 个字符");
    }
    Ok(body.to_string())
}

async fn is_ancestor(
    conn: &mut PgConnection,
    project_id: Uuid,
    ancestor: Oid,
    descendant: Oid,
) -> Result<bool> {
    let mut seen = HashSet::new();
    let mut stack = vec![descendant];
    while let Some(oid) = stack.pop() {
        if oid == ancestor {
            return Ok(true);
        }
        if seen.len() >= MAX_COMMIT_WALK {
            bail!("提交历史过深，暂时无法校验快进关系");
        }
        if !seen.insert(oid) {
            continue;
        }
        let object = store::require_object(conn, project_id, oid).await?;
        if object.kind != crate::git::object::ObjectKind::Commit {
            continue;
        }
        for parent in crate::git::object::commit_parents(&object.data)? {
            stack.push(parent);
        }
    }
    Ok(false)
}

/// 读取提交父关系图，同时记录到起点的深度。
async fn walk_graph(
    conn: &mut PgConnection,
    project_id: Uuid,
    start: Oid,
    graph: &mut HashMap<Oid, Vec<Oid>>,
    depths: &mut HashMap<Oid, usize>,
) -> Result<HashSet<Oid>> {
    let mut seen = HashSet::new();
    let mut stack = vec![(start, 0usize)];
    while let Some((oid, depth)) = stack.pop() {
        if seen.len() >= MAX_COMMIT_WALK {
            bail!("提交历史过深，无法计算合并基点");
        }
        if !seen.insert(oid) {
            continue;
        }
        depths.entry(oid).or_insert(depth);
        if let Some(parents) = graph.get(&oid) {
            for parent in parents {
                stack.push((*parent, depth + 1));
            }
            continue;
        }
        let object = store::require_object(conn, project_id, oid).await?;
        if object.kind != ObjectKind::Commit {
            graph.insert(oid, Vec::new());
            continue;
        }
        let parents = crate::git::object::commit_parents(&object.data)?;
        for parent in &parents {
            stack.push((*parent, depth + 1));
        }
        graph.insert(oid, parents);
    }
    Ok(seen)
}

fn reachable_in_graph(graph: &HashMap<Oid, Vec<Oid>>, from: Oid, target: Oid) -> bool {
    let mut seen = HashSet::new();
    let mut stack = vec![from];
    while let Some(oid) = stack.pop() {
        if oid == target {
            return true;
        }
        if !seen.insert(oid) {
            continue;
        }
        if let Some(parents) = graph.get(&oid) {
            stack.extend(parents.iter().copied());
        }
    }
    false
}

/// 计算两个提交的合并基点；没有公共祖先时返回 None。
pub(crate) async fn merge_base(
    conn: &mut PgConnection,
    project_id: Uuid,
    a: Oid,
    b: Oid,
) -> Result<Option<Oid>> {
    if a == b {
        return Ok(Some(a));
    }
    let mut graph = HashMap::new();
    let mut depths_a = HashMap::new();
    let mut depths_b = HashMap::new();
    let set_a = walk_graph(conn, project_id, a, &mut graph, &mut depths_a).await?;
    let set_b = walk_graph(conn, project_id, b, &mut graph, &mut depths_b).await?;

    let mut common: Vec<Oid> = set_a.intersection(&set_b).copied().collect();
    if common.is_empty() {
        return Ok(None);
    }
    // 公共祖先很多时用「到两侧距离之和」近似挑选最近的基点，
    // 避免在大仓库上做平方级的祖先判定。
    if common.len() > 64 {
        common.sort_by_key(|oid| {
            depths_a
                .get(oid)
                .copied()
                .unwrap_or(usize::MAX)
                .saturating_add(depths_b.get(oid).copied().unwrap_or(usize::MAX))
        });
        return Ok(common.first().copied());
    }

    let candidates = common.clone();
    for candidate in &candidates {
        let is_ancestor_of_other = candidates
            .iter()
            .any(|other| other != candidate && reachable_in_graph(&graph, *other, *candidate));
        if !is_ancestor_of_other {
            return Ok(Some(*candidate));
        }
    }
    Ok(candidates.first().copied())
}

/// 收集某棵树下的全部非目录条目，并保留完整 mode 与 gitlink OID。
async fn entry_map(
    conn: &mut PgConnection,
    project_id: Uuid,
    root: Oid,
) -> Result<BTreeMap<String, TreeEntry>> {
    let mut entries = BTreeMap::new();
    let mut stack = vec![(String::new(), root)];
    while let Some((prefix, tree_oid)) = stack.pop() {
        let tree = tree::read_tree(conn, project_id, tree_oid).await?;
        for (name, entry) in tree.entries {
            let path = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            match entry {
                TreeEntry::Dir(oid) => stack.push((path, oid)),
                entry => {
                    entries.insert(path, entry);
                }
            }
        }
    }
    Ok(entries)
}

/// 逐条目三方合并。
///
/// 以 merge-base 的快照为基准：只有一侧改动的路径取改动过的一侧；两侧改动
/// 结果相同也直接采用；两侧都改了同一路径且结果不同则记入冲突。返回值保留
/// 完整 `TreeEntry`，因此执行位、symlink 与 gitlink 不会在合并时被归一化；
/// 冲突时返回冲突路径列表，由调用方拒绝合并，绝不静默丢弃目标分支独有的改动。
fn three_way_merge<T>(
    base: &BTreeMap<String, T>,
    target: &BTreeMap<String, T>,
    source: &BTreeMap<String, T>,
) -> std::result::Result<BTreeMap<String, T>, Vec<String>>
where
    T: Clone + Eq,
{
    let mut paths = BTreeSet::new();
    paths.extend(base.keys().cloned());
    paths.extend(target.keys().cloned());
    paths.extend(source.keys().cloned());

    let mut merged = BTreeMap::new();
    let mut conflicts = Vec::new();
    for path in paths {
        let b = base.get(&path);
        let t = target.get(&path);
        let s = source.get(&path);
        let chosen = if t == s {
            t
        } else if t == b {
            s
        } else if s == b {
            t
        } else {
            conflicts.push(path);
            continue;
        };
        if let Some(value) = chosen {
            merged.insert(path, value.clone());
        }
    }
    if conflicts.is_empty() {
        Ok(merged)
    } else {
        Err(conflicts)
    }
}

/// 读取某个提交的 `路径 → TreeEntry` 快照。
async fn commit_files(
    conn: &mut PgConnection,
    project_id: Uuid,
    commit: Oid,
) -> Result<BTreeMap<String, TreeEntry>> {
    let root = tree::read_commit_tree(conn, project_id, commit).await?;
    entry_map(conn, project_id, root).await
}

/// 计算三方合并的冲突文件；没有共同祖先时视为整体冲突。
async fn merge_conflicts(
    conn: &mut PgConnection,
    project_id: Uuid,
    base: Option<Oid>,
    target: Oid,
    source: Oid,
) -> Result<Vec<String>> {
    let Some(base) = base else {
        return Ok(vec!["<两个分支没有共同祖先>".to_string()]);
    };
    let base_files = commit_files(conn, project_id, base).await?;
    let target_files = commit_files(conn, project_id, target).await?;
    let source_files = commit_files(conn, project_id, source).await?;
    Ok(
        match three_way_merge(&base_files, &target_files, &source_files) {
            Ok(_) => Vec::new(),
            Err(conflicts) => conflicts,
        },
    )
}

/// 生成三方合并后的根 tree；冲突时直接返回错误，事务会整体回滚。
async fn merged_tree(
    conn: &mut PgConnection,
    project_id: Uuid,
    base: Option<Oid>,
    target: Oid,
    source: Oid,
) -> Result<Oid> {
    let base = base.context("两个分支没有共同祖先，无法合并；请先 rebase")?;
    let base_files = commit_files(conn, project_id, base).await?;
    let target_files = commit_files(conn, project_id, target).await?;
    let source_files = commit_files(conn, project_id, source).await?;
    let merged =
        three_way_merge(&base_files, &target_files, &source_files).map_err(|conflicts| {
            anyhow::anyhow!(
                "合并存在冲突，请先把目标分支合并到来源分支后重试：{}",
                conflicts.join("、")
            )
        })?;
    // 复用已有对象 OID 重建树，不重写对象内容，也不受 UTF-8 校验限制；
    // 直接写回 TreeEntry，保留执行位、symlink 与 gitlink mode。
    let mut root: Option<Oid> = None;
    for (path, entry) in &merged {
        root = Some(tree::update_entry(conn, project_id, root, path, Some(*entry)).await?);
    }
    match root {
        Some(oid) => Ok(oid),
        None => tree::write_tree(conn, project_id, &Tree::default()).await,
    }
}

async fn diff_roots(
    conn: &mut PgConnection,
    project_id: Uuid,
    old_root: Option<Oid>,
    new_root: Oid,
) -> Result<Vec<FileDiff>> {
    let old = match old_root {
        Some(root) => entry_map(conn, project_id, root).await?,
        None => BTreeMap::new(),
    };
    let new = entry_map(conn, project_id, new_root).await?;

    let mut paths: BTreeSet<&String> = BTreeSet::new();
    paths.extend(old.keys());
    paths.extend(new.keys());

    let mut diffs = Vec::new();
    for path in paths {
        let old_entry = old.get(path).copied();
        let new_entry = new.get(path).copied();
        // mode 变化即使 OID 不变也必须出现在差异里。
        if old_entry == new_entry {
            continue;
        }
        let status = match (old_entry, new_entry) {
            (None, Some(_)) => "add",
            (Some(_), None) => "delete",
            _ => "modify",
        };
        let old_blob = old_entry.and_then(TreeEntry::blob_oid);
        let new_blob = new_entry.and_then(TreeEntry::blob_oid);

        // 新增/删除时缺失的一侧按空文件处理，只有真实存在却读不出文本才视为无法展示。
        let old_text = match old_blob {
            None => Some(String::new()),
            Some(oid) => blob_text(conn, project_id, oid).await?,
        };
        let new_text = match new_blob {
            None => Some(String::new()),
            Some(oid) => blob_text(conn, project_id, oid).await?,
        };
        let (additions, deletions, hunks, truncated) = match (old_text, new_text) {
            (Some(old_text), Some(new_text)) => {
                if old_text.len() > DIFF_MAX_BYTES
                    || new_text.len() > DIFF_MAX_BYTES
                    || old_text.lines().count() > DIFF_MAX_LINES
                    || new_text.lines().count() > DIFF_MAX_LINES
                {
                    (0, 0, Vec::new(), true)
                } else {
                    let (hunks, additions, deletions) = compute_diff(&old_text, &new_text);
                    (additions, deletions, hunks, false)
                }
            }
            _ => (0, 0, Vec::new(), true),
        };

        diffs.push(FileDiff {
            path: path.clone(),
            status: status.to_string(),
            old_oid: old_entry.map(|entry| entry.oid().to_hex()),
            new_oid: new_entry.map(|entry| entry.oid().to_hex()),
            additions,
            deletions,
            truncated,
            hunks,
        });
    }
    Ok(diffs)
}

/// 比较两个提交；`base` 为 None 时按空树处理（根提交）。
pub async fn diff_commits(
    conn: &mut PgConnection,
    project_id: Uuid,
    base: Option<Oid>,
    head: Oid,
) -> Result<Vec<FileDiff>> {
    let new_root = tree::read_commit_tree(conn, project_id, head).await?;
    let old_root = match base {
        Some(base) => Some(tree::read_commit_tree(conn, project_id, base).await?),
        None => None,
    };
    diff_roots(conn, project_id, old_root, new_root).await
}

/// 读取 blob 的文本内容；不是 blob 或不是合法 UTF-8 时返回 None。
async fn blob_text(conn: &mut PgConnection, project_id: Uuid, oid: Oid) -> Result<Option<String>> {
    let object = store::require_object(conn, project_id, oid).await?;
    if object.kind != ObjectKind::Blob || !is_text(&object.data) {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&object.data).into_owned()))
}

/// 生成按 hunk 分组的行级差异，并统计新增/删除行数。
fn compute_diff(old: &str, new: &str) -> (Vec<DiffHunk>, usize, usize) {
    let diff = TextDiff::from_lines(old, new);
    let mut additions = 0;
    let mut deletions = 0;
    for change in diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Insert => additions += 1,
            ChangeTag::Delete => deletions += 1,
            ChangeTag::Equal => {}
        }
    }

    let mut hunks = Vec::new();
    for hunk in diff
        .unified_diff()
        .context_radius(DIFF_CONTEXT)
        .iter_hunks()
    {
        let mut lines = Vec::new();
        for line in hunk.iter_changes() {
            let kind = match line.tag() {
                ChangeTag::Insert => "add",
                ChangeTag::Delete => "del",
                ChangeTag::Equal => "context",
            };
            lines.push(DiffLine {
                kind: kind.to_string(),
                old_line: line.old_index().map(|index| index + 1),
                new_line: line.new_index().map(|index| index + 1),
                // 行内容已按行切分，尾部换行不属于展示内容。
                text: line.to_string().trim_end_matches('\n').to_string(),
            });
        }
        hunks.push(DiffHunk {
            header: hunk.header().to_string(),
            lines,
        });
    }
    (hunks, additions, deletions)
}

async fn fetch_pr(
    conn: &mut PgConnection,
    project_id: Uuid,
    number: i32,
) -> Result<Option<PullRequest>> {
    Ok(sqlx::query_as::<_, PullRequest>(&format!(
        "{PR_SELECT} WHERE pr.project_id = $1 AND pr.number = $2"
    ))
    .bind(project_id)
    .bind(number)
    .fetch_optional(conn)
    .await?)
}

async fn list_pr_comments(conn: &mut PgConnection, pr_id: Uuid) -> Result<Vec<PrComment>> {
    Ok(sqlx::query_as::<_, PrComment>(
        "SELECT c.id, COALESCE(u.username, '已注销用户') AS author_name,
                c.body, c.created_at
         FROM pr_comments c
         LEFT JOIN users u ON u.id = c.author_id
         WHERE c.pr_id = $1
         ORDER BY c.created_at ASC",
    )
    .bind(pr_id)
    .fetch_all(conn)
    .await?)
}

pub async fn list_prs(
    pool: &PgPool,
    project_id: Uuid,
    limit: i64,
    offset: i64,
) -> Result<Vec<PullRequest>> {
    Ok(sqlx::query_as::<_, PullRequest>(&format!(
        "{PR_SELECT} WHERE pr.project_id = $1 ORDER BY pr.number DESC LIMIT $2 OFFSET $3"
    ))
    .bind(project_id)
    .bind(limit.clamp(1, 500))
    .bind(offset.max(0))
    .fetch_all(pool)
    .await?)
}

#[allow(clippy::too_many_arguments)]
pub async fn create_pr(
    pool: &PgPool,
    user: &User,
    project_id: Uuid,
    title: &str,
    body: &str,
    source_branch: &str,
    target_branch: &str,
) -> Result<PullRequest> {
    let title = validate_title(title, "标题")?;
    if body.chars().count() > 20000 {
        bail!("说明不能超过 20000 个字符");
    }
    if !valid_branch(source_branch) || !valid_branch(target_branch) {
        bail!("非法分支名");
    }
    if source_branch == target_branch {
        bail!("来源分支与目标分支不能相同");
    }

    let mut tx = pool.begin().await?;
    lock_project(&mut tx, project_id).await?;

    let Some(source_oid) = store::resolve_branch(&mut tx, project_id, source_branch).await? else {
        bail!("来源分支不存在: {source_branch}");
    };
    if store::resolve_branch(&mut tx, project_id, target_branch)
        .await?
        .is_none()
    {
        bail!("目标分支不存在: {target_branch}");
    }

    let duplicate: Option<(i32,)> = sqlx::query_as(
        "SELECT 1 FROM pull_requests
         WHERE project_id = $1 AND source_branch = $2 AND target_branch = $3
           AND status = 'open'
         LIMIT 1",
    )
    .bind(project_id)
    .bind(source_branch)
    .bind(target_branch)
    .fetch_optional(&mut *tx)
    .await?;
    if duplicate.is_some() {
        bail!("已存在相同来源分支与目标分支的开放 PR");
    }

    let (number,): (i32,) = sqlx::query_as(
        "SELECT COALESCE(MAX(number), 0) + 1 FROM pull_requests WHERE project_id = $1",
    )
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO pull_requests
            (id, project_id, number, title, body, source_branch, target_branch, author_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(Uuid::new_v4())
    .bind(project_id)
    .bind(number)
    .bind(&title)
    .bind(body.trim())
    .bind(source_branch)
    .bind(target_branch)
    .bind(user.id)
    .execute(&mut *tx)
    .await?;

    crate::workflow::event::enqueue(
        &mut tx,
        &crate::workflow::event::WorkflowEvent {
            project_id,
            kind: "pr_opened".to_string(),
            ref_name: format!("refs/heads/{source_branch}"),
            before_oid: None,
            after_oid: Some(source_oid.as_bytes().to_vec()),
            pr_number: Some(number),
            actor_id: Some(user.id),
            payload: serde_json::json!({
                "action": "opened",
                "number": number,
                "pull_request": {
                    "number": number,
                    "title": title,
                    "body": body.trim(),
                    "head": { "ref": source_branch, "sha": source_oid.to_hex() },
                    "base": { "ref": target_branch },
                },
                "sender": { "login": user.username },
            }),
            dedupe_key: Some(crate::workflow::event::dedupe_key(
                project_id,
                "pr_opened",
                &format!("refs/heads/{source_branch}"),
                Some(number),
            )),
        },
    )
    .await?;

    tx.commit().await?;
    let mut conn = pool.acquire().await?;
    fetch_pr(&mut conn, project_id, number)
        .await?
        .context("PR 创建后无法读取")
}

pub async fn pr_detail(pool: &PgPool, project_id: Uuid, number: i32) -> Result<Option<PrDetail>> {
    let mut conn = pool.acquire().await?;
    let Some(pr) = fetch_pr(&mut conn, project_id, number).await? else {
        return Ok(None);
    };
    let comments = list_pr_comments(&mut conn, pr.id).await?;

    let source = store::resolve_branch(&mut conn, project_id, &pr.source_branch).await?;
    let target = store::resolve_branch(&mut conn, project_id, &pr.target_branch).await?;
    let (files, mergeable, is_fast_forward, conflicts, merge_base) = match (source, target) {
        (Some(source_oid), Some(target_oid)) => {
            // 三点差异：以两个分支的合并基点为基准，避免把目标分支
            // 独有的历史算进 PR 的改动里。
            let base = merge_base(&mut conn, project_id, target_oid, source_oid).await?;
            let files = diff_commits(&mut conn, project_id, base, source_oid).await?;
            let fast_forward = source_oid == target_oid
                || is_ancestor(&mut conn, project_id, target_oid, source_oid).await?;
            // 非快进合并要逐文件三方合并；提前把冲突文件列给前端，
            // 让「合并」按钮在冲突时不再是可点的假动作。
            let conflicts = if fast_forward {
                Vec::new()
            } else {
                merge_conflicts(&mut conn, project_id, base, target_oid, source_oid).await?
            };
            (
                files,
                conflicts.is_empty(),
                fast_forward,
                conflicts,
                base.map(|oid| oid.to_hex()),
            )
        }
        _ => (
            Vec::new(),
            false,
            false,
            vec!["<来源或目标分支不存在>".to_string()],
            None,
        ),
    };

    Ok(Some(PrDetail {
        pr,
        files,
        mergeable,
        is_fast_forward,
        overwrites_target: false,
        conflicts,
        merge_base,
        comments,
    }))
}

pub async fn add_pr_comment(
    pool: &PgPool,
    user: &User,
    project_id: Uuid,
    number: i32,
    body: &str,
) -> Result<PrComment> {
    let body = validate_body(body, "评论内容", 10000)?;
    let mut conn = pool.acquire().await?;
    let pr = fetch_pr(&mut conn, project_id, number)
        .await?
        .context("PR 不存在")?;
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO pr_comments (id, pr_id, author_id, body) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(pr.id)
        .bind(user.id)
        .bind(&body)
        .execute(&mut *conn)
        .await?;
    Ok(sqlx::query_as::<_, PrComment>(
        "SELECT c.id, COALESCE(u.username, '已注销用户') AS author_name,
                c.body, c.created_at
         FROM pr_comments c
         LEFT JOIN users u ON u.id = c.author_id
         WHERE c.id = $1",
    )
    .bind(id)
    .fetch_one(&mut *conn)
    .await?)
}

pub async fn merge_pr(
    pool: &PgPool,
    user: &User,
    project_id: Uuid,
    number: i32,
) -> Result<MergeOutcome> {
    let mut tx = pool.begin().await?;
    lock_project(&mut tx, project_id).await?;

    let pr = fetch_pr(&mut tx, project_id, number)
        .await?
        .context("PR 不存在")?;
    if pr.status != "open" {
        bail!("只有开放的 PR 可以合并");
    }

    let source = store::resolve_branch(&mut tx, project_id, &pr.source_branch)
        .await?
        .context("来源分支不存在")?;
    let target = store::resolve_branch(&mut tx, project_id, &pr.target_branch)
        .await?
        .context("目标分支不存在")?;

    // 门禁开启时，当前 head 必须存在检查记录且所有 required 检查成功。
    // 「本 PR 从未有过检查」不能成为例外：新 PR 或无工作流项目同样 fail-closed，
    // 否则首次合并可直接绕过配置。关闭门禁时则完全不要求检查。
    let (gating, has_head, required_ok): (bool, bool, bool) = sqlx::query_as(
        r#"SELECT p.require_workflow_checks,
                  EXISTS(SELECT 1 FROM pr_checks c
                          WHERE c.project_id = p.id AND c.pr_number = $2
                            AND c.commit_oid = $3),
                  CASE WHEN EXISTS (
                          SELECT 1 FROM pr_checks c
                           WHERE c.project_id = p.id AND c.pr_number = $2
                             AND c.commit_oid = $3 AND c.required
                        ) THEN COALESCE((
                          SELECT bool_and(c.conclusion = 'success') FROM pr_checks c
                           WHERE c.project_id = p.id AND c.pr_number = $2
                             AND c.commit_oid = $3 AND c.required
                        ), false) ELSE false END
             FROM projects p WHERE p.id = $1"#,
    )
    .bind(project_id)
    .bind(number)
    .bind(&source.as_bytes()[..])
    .fetch_one(&mut *tx)
    .await?;
    if !workflow_checks_allowed(gating, has_head, required_ok) {
        if !has_head {
            bail!("当前来源分支提交没有工作流检查记录，禁止合并");
        }
        bail!("工作流检查未通过，禁止合并");
    }

    let fast_forward = target == source || is_ancestor(&mut tx, project_id, target, source).await?;
    let merge_oid = if fast_forward {
        // 目标分支是来源分支的祖先，source 已包含 target 的全部改动。
        source
    } else {
        // 非快进：以 merge-base 为基点逐文件三方合并，两侧改动都保留；
        // 同一文件两侧改动不同则拒绝合并，绝不拿来源分支的树覆盖目标分支。
        let base = merge_base(&mut tx, project_id, target, source).await?;
        let tree_oid = merged_tree(&mut tx, project_id, base, target, source).await?;
        let identity = format!("{} <noreply@kych.net>", identity_name(&user.username));
        let timestamp = Utc::now().timestamp();
        let message = format!(
            "合并 PR #{number}: {}\n\n来源分支: {}\n目标分支: {}",
            pr.title, pr.source_branch, pr.target_branch
        );
        let data = encode_commit(tree_oid, &[target, source], &identity, &message, timestamp);
        store::put_object(
            &mut tx,
            project_id,
            &Object {
                kind: ObjectKind::Commit,
                data,
            },
        )
        .await?
    };

    store::set_ref(
        &mut tx,
        project_id,
        &format!("refs/heads/{}", pr.target_branch),
        merge_oid,
    )
    .await?;
    crate::git::http::index_commits(&mut tx, project_id, merge_oid, user).await?;
    sqlx::query("UPDATE projects SET updated_at = now() WHERE id = $1")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;

    sqlx::query(
        "UPDATE pull_requests
         SET status = 'merged', merge_commit_oid = $3, merged_at = now(), updated_at = now()
         WHERE project_id = $1 AND number = $2",
    )
    .bind(project_id)
    .bind(number)
    .bind(&merge_oid.as_bytes()[..])
    .execute(&mut *tx)
    .await?;

    crate::workflow::event::enqueue(
        &mut tx,
        &crate::workflow::event::WorkflowEvent {
            project_id,
            kind: "pr_merged".to_string(),
            ref_name: format!("refs/heads/{}", pr.target_branch),
            before_oid: Some(target.as_bytes().to_vec()),
            after_oid: Some(merge_oid.as_bytes().to_vec()),
            pr_number: Some(number),
            actor_id: Some(user.id),
            payload: serde_json::json!({
                "action": "closed",
                "number": number,
                "pull_request": {
                    "merged": true,
                    "head": { "ref": pr.source_branch },
                    "base": { "ref": pr.target_branch },
                },
                "sender": { "login": user.username },
            }),
            dedupe_key: None,
        },
    )
    .await?;

    tx.commit().await?;
    // 提交后再失效一次：堵住「提交前失效 → 并发 fetch 用旧 ref 重建缓存」的窗口。
    if let Err(error) = store::invalidate_project_caches(project_id) {
        tracing::warn!(%error, "提交后作废项目缓存失败");
    }
    let mut conn = pool.acquire().await?;
    let pr = fetch_pr(&mut conn, project_id, number)
        .await?
        .context("PR 合并后无法读取")?;
    Ok(MergeOutcome {
        pr,
        overwrote_target: false,
    })
}

/// 直接把来源分支合并进目标分支（不经 PR）。
///
/// 与 `merge_pr` 共用快进判定、merge-base 和逐文件三方合并：能快进就只移动
/// 目标 ref，不能快进则生成双亲 merge commit；同一文件两侧改动不同会拒绝，
/// 绝不拿来源树覆盖目标分支。返回值供编辑器展示「已最新 / 快进 / 合并提交」。
#[derive(Debug, Clone, serde::Serialize)]
pub struct MergeBranchOutcome {
    pub commit: String,
    pub fast_forward: bool,
    pub already_up_to_date: bool,
}

pub async fn merge_branches(
    pool: &PgPool,
    user: &User,
    project_id: Uuid,
    source_branch: &str,
    target_branch: &str,
    message: Option<&str>,
) -> Result<MergeBranchOutcome> {
    if !valid_branch(source_branch) || !valid_branch(target_branch) {
        bail!("非法分支名");
    }
    if source_branch == target_branch {
        bail!("来源分支与目标分支不能相同");
    }
    let mut tx = pool.begin().await?;
    lock_project(&mut tx, project_id).await?;

    let source = store::resolve_branch(&mut tx, project_id, source_branch)
        .await?
        .with_context(|| format!("来源分支不存在: {source_branch}"))?;
    let target = store::resolve_branch(&mut tx, project_id, target_branch)
        .await?
        .with_context(|| format!("目标分支不存在: {target_branch}"))?;

    // 来源的所有提交已经在目标里：无需产生任何新提交。
    if target == source || is_ancestor(&mut tx, project_id, source, target).await? {
        return Ok(MergeBranchOutcome {
            commit: target.to_hex(),
            fast_forward: true,
            already_up_to_date: true,
        });
    }

    let fast_forward = is_ancestor(&mut tx, project_id, target, source).await?;
    let merge_oid = if fast_forward {
        source
    } else {
        let base = merge_base(&mut tx, project_id, target, source).await?;
        let tree_oid = merged_tree(&mut tx, project_id, base, target, source).await?;
        let identity = format!("{} <noreply@kych.net>", identity_name(&user.username));
        let text = message
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("合并分支 {source_branch} 到 {target_branch}"));
        let data = encode_commit(
            tree_oid,
            &[target, source],
            &identity,
            &text,
            Utc::now().timestamp(),
        );
        store::put_object(
            &mut tx,
            project_id,
            &Object {
                kind: ObjectKind::Commit,
                data,
            },
        )
        .await?
    };

    store::set_ref(
        &mut tx,
        project_id,
        &format!("refs/heads/{target_branch}"),
        merge_oid,
    )
    .await?;
    crate::git::http::index_commits(&mut tx, project_id, merge_oid, user).await?;
    sqlx::query("UPDATE projects SET updated_at = now() WHERE id = $1")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    crate::workflow::event::enqueue(
        &mut tx,
        &crate::workflow::event::WorkflowEvent {
            project_id,
            kind: "push".to_string(),
            ref_name: format!("refs/heads/{target_branch}"),
            before_oid: Some(target.as_bytes().to_vec()),
            after_oid: Some(merge_oid.as_bytes().to_vec()),
            pr_number: None,
            actor_id: Some(user.id),
            payload: serde_json::json!({
                "action": "merge",
                "source_branch": source_branch,
                "target_branch": target_branch,
                "sender": { "login": user.username },
            }),
            dedupe_key: None,
        },
    )
    .await?;
    tx.commit().await?;
    if let Err(error) = store::invalidate_project_caches(project_id) {
        tracing::warn!(%error, "分支合并后作废项目缓存失败");
    }
    Ok(MergeBranchOutcome {
        commit: merge_oid.to_hex(),
        fast_forward,
        already_up_to_date: false,
    })
}

pub async fn close_pr(pool: &PgPool, project_id: Uuid, number: i32) -> Result<PullRequest> {
    let mut tx = pool.begin().await?;
    lock_project(&mut tx, project_id).await?;

    let pr = fetch_pr(&mut tx, project_id, number)
        .await?
        .context("PR 不存在")?;
    if pr.status != "open" {
        bail!("只有开放的 PR 可以关闭");
    }

    sqlx::query(
        "UPDATE pull_requests SET status = 'closed', updated_at = now()
         WHERE project_id = $1 AND number = $2",
    )
    .bind(project_id)
    .bind(number)
    .execute(&mut *tx)
    .await?;

    crate::workflow::event::enqueue(
        &mut tx,
        &crate::workflow::event::WorkflowEvent {
            project_id,
            kind: "pr_closed".to_string(),
            ref_name: format!("refs/heads/{}", pr.source_branch),
            before_oid: None,
            after_oid: None,
            pr_number: Some(number),
            actor_id: None,
            payload: serde_json::json!({
                "action": "closed",
                "number": number,
                "pull_request": { "merged": false },
            }),
            dedupe_key: None,
        },
    )
    .await?;

    tx.commit().await?;
    let mut conn = pool.acquire().await?;
    fetch_pr(&mut conn, project_id, number)
        .await?
        .context("PR 关闭后无法读取")
}

async fn fetch_discussion(
    conn: &mut PgConnection,
    project_id: Uuid,
    discussion_id: Uuid,
) -> Result<Option<Discussion>> {
    Ok(sqlx::query_as::<_, Discussion>(&format!(
        "{DISCUSSION_SELECT} WHERE d.project_id = $1 AND d.id = $2"
    ))
    .bind(project_id)
    .bind(discussion_id)
    .fetch_optional(conn)
    .await?)
}

async fn list_discussion_comments(
    conn: &mut PgConnection,
    discussion_id: Uuid,
) -> Result<Vec<DiscussionComment>> {
    Ok(sqlx::query_as::<_, DiscussionComment>(
        "SELECT c.id, COALESCE(u.username, '已注销用户') AS author_name,
                c.body, c.created_at
         FROM discussion_comments c
         LEFT JOIN users u ON u.id = c.author_id
         WHERE c.discussion_id = $1
         ORDER BY c.created_at ASC",
    )
    .bind(discussion_id)
    .fetch_all(conn)
    .await?)
}

pub async fn list_discussions(
    pool: &PgPool,
    project_id: Uuid,
    limit: i64,
    offset: i64,
) -> Result<Vec<Discussion>> {
    Ok(sqlx::query_as::<_, Discussion>(&format!(
        "{DISCUSSION_SELECT} WHERE d.project_id = $1 ORDER BY d.created_at DESC \
         LIMIT $2 OFFSET $3"
    ))
    .bind(project_id)
    .bind(limit.clamp(1, 500))
    .bind(offset.max(0))
    .fetch_all(pool)
    .await?)
}

pub async fn create_discussion(
    pool: &PgPool,
    user: &User,
    project_id: Uuid,
    title: &str,
    body: &str,
) -> Result<Discussion> {
    let title = validate_title(title, "标题")?;
    let body = validate_body(body, "正文", 20000)?;
    let id = Uuid::new_v4();
    let mut conn = pool.acquire().await?;
    sqlx::query(
        "INSERT INTO project_discussions (id, project_id, title, body, author_id)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(project_id)
    .bind(&title)
    .bind(&body)
    .bind(user.id)
    .execute(&mut *conn)
    .await?;
    fetch_discussion(&mut conn, project_id, id)
        .await?
        .context("讨论创建后无法读取")
}

pub async fn discussion_detail(
    pool: &PgPool,
    project_id: Uuid,
    discussion_id: Uuid,
) -> Result<Option<DiscussionDetail>> {
    let mut conn = pool.acquire().await?;
    let Some(discussion) = fetch_discussion(&mut conn, project_id, discussion_id).await? else {
        return Ok(None);
    };
    let comments = list_discussion_comments(&mut conn, discussion_id).await?;
    Ok(Some(DiscussionDetail {
        discussion,
        comments,
    }))
}

pub async fn add_discussion_comment(
    pool: &PgPool,
    user: &User,
    project_id: Uuid,
    discussion_id: Uuid,
    body: &str,
) -> Result<DiscussionComment> {
    let body = validate_body(body, "评论内容", 10000)?;
    let mut conn = pool.acquire().await?;
    let discussion = fetch_discussion(&mut conn, project_id, discussion_id)
        .await?
        .context("讨论不存在")?;
    if discussion.closed_at.is_some() {
        bail!("讨论已关闭，不能再评论");
    }
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO discussion_comments (id, discussion_id, author_id, body)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(id)
    .bind(discussion_id)
    .bind(user.id)
    .bind(&body)
    .execute(&mut *conn)
    .await?;
    Ok(sqlx::query_as::<_, DiscussionComment>(
        "SELECT c.id, COALESCE(u.username, '已注销用户') AS author_name,
                c.body, c.created_at
         FROM discussion_comments c
         LEFT JOIN users u ON u.id = c.author_id
         WHERE c.id = $1",
    )
    .bind(id)
    .fetch_one(&mut *conn)
    .await?)
}

pub async fn close_discussion(
    pool: &PgPool,
    project_id: Uuid,
    discussion_id: Uuid,
) -> Result<Discussion> {
    let mut conn = pool.acquire().await?;
    let closed: Option<(Uuid,)> = sqlx::query_as(
        "UPDATE project_discussions
         SET closed_at = COALESCE(closed_at, now())
         WHERE project_id = $1 AND id = $2
         RETURNING id",
    )
    .bind(project_id)
    .bind(discussion_id)
    .fetch_optional(&mut *conn)
    .await?;
    if closed.is_none() {
        bail!("讨论不存在");
    }
    fetch_discussion(&mut conn, project_id, discussion_id)
        .await?
        .context("讨论关闭后无法读取")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workflow_checks_are_fail_closed_only_when_enabled() {
        assert!(workflow_checks_allowed(false, false, false));
        assert!(workflow_checks_allowed(false, true, false));
        assert!(!workflow_checks_allowed(true, false, true));
        assert!(!workflow_checks_allowed(true, true, false));
        assert!(workflow_checks_allowed(true, true, true));
    }

    #[test]
    fn computes_line_numbers_and_stats() {
        let old = "a\nb\nc\nd\n";
        let new = "a\nB\nc\nd\ne\n";
        let (hunks, additions, deletions) = compute_diff(old, new);
        assert_eq!(additions, 2);
        assert_eq!(deletions, 1);
        assert_eq!(hunks.len(), 1);
        let lines = &hunks[0].lines;
        // 3 行上下文 + 1 删 + 2 增。
        assert_eq!(lines.len(), 6);
        assert!(lines.iter().any(|line| line.kind == "del"
            && line.old_line == Some(2)
            && line.new_line.is_none()
            && line.text == "b"));
        assert!(lines.iter().any(|line| line.kind == "add"
            && line.old_line.is_none()
            && line.new_line == Some(2)
            && line.text == "B"));
        assert_eq!(hunks[0].header, "@@ -1,4 +1,5 @@");
    }

    #[test]
    fn added_file_marks_every_line() {
        let (hunks, additions, deletions) = compute_diff("", "x\ny\n");
        assert_eq!((additions, deletions), (2, 0));
        assert_eq!(hunks.len(), 1);
        assert!(hunks[0]
            .lines
            .iter()
            .all(|line| line.kind == "add" && line.old_line.is_none()));
    }

    #[test]
    fn walks_parent_graph_for_ancestry() {
        let a = Oid::from_hex("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa").unwrap();
        let b = Oid::from_hex("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb").unwrap();
        let c = Oid::from_hex("cccccccccccccccccccccccccccccccccccccccc").unwrap();
        let mut graph = HashMap::new();
        graph.insert(b, vec![a]);
        graph.insert(c, vec![b]);
        assert!(reachable_in_graph(&graph, c, a));
        assert!(!reachable_in_graph(&graph, a, c));
    }

    fn entries(items: &[(&str, u8)]) -> BTreeMap<String, TreeEntry> {
        items
            .iter()
            .map(|(path, byte)| {
                (
                    (*path).to_string(),
                    TreeEntry::Blob(Oid::from_hex(&format!("{byte:040x}")).unwrap()),
                )
            })
            .collect()
    }

    #[test]
    fn three_way_merge_keeps_changes_from_both_sides() {
        // 回归：旧实现直接用来源分支的树，目标分支独有的 target-only.txt 会丢失。
        let base = entries(&[("shared.txt", 1)]);
        let target = entries(&[("shared.txt", 1), ("target-only.txt", 2)]);
        let source = entries(&[("shared.txt", 1), ("source-only.txt", 3)]);
        let merged = three_way_merge(&base, &target, &source).unwrap();
        assert_eq!(
            merged.keys().cloned().collect::<Vec<_>>(),
            vec!["shared.txt", "source-only.txt", "target-only.txt"]
        );
        assert_eq!(merged["target-only.txt"], target["target-only.txt"]);
        assert_eq!(merged["source-only.txt"], source["source-only.txt"]);
    }

    #[test]
    fn three_way_merge_takes_the_changed_side() {
        let base = entries(&[("a.txt", 1), ("b.txt", 1)]);
        let target = entries(&[("a.txt", 1), ("b.txt", 2)]);
        let source = entries(&[("a.txt", 3), ("b.txt", 1)]);
        let merged = three_way_merge(&base, &target, &source).unwrap();
        assert_eq!(merged["a.txt"], source["a.txt"]);
        assert_eq!(merged["b.txt"], target["b.txt"]);
    }

    #[test]
    fn three_way_merge_reports_conflicting_edits() {
        let base = entries(&[("a.txt", 1)]);
        let target = entries(&[("a.txt", 2)]);
        let source = entries(&[("a.txt", 3)]);
        assert_eq!(
            three_way_merge(&base, &target, &source).unwrap_err(),
            vec!["a.txt".to_string()]
        );
    }

    #[test]
    fn three_way_merge_handles_identical_edits_and_deletes() {
        let base = entries(&[("a.txt", 1), ("gone.txt", 1)]);
        // 两侧改动相同不算冲突。
        let target = entries(&[("a.txt", 2)]);
        let source = entries(&[("a.txt", 2)]);
        let merged = three_way_merge(&base, &target, &source).unwrap();
        assert_eq!(merged["a.txt"], target["a.txt"]);
        assert!(!merged.contains_key("gone.txt"));

        // 一侧删除、另一侧修改必须判冲突，避免静默丢改动。
        let source = entries(&[("a.txt", 2), ("gone.txt", 3)]);
        assert_eq!(
            three_way_merge(&base, &entries(&[("a.txt", 2)]), &source).unwrap_err(),
            vec!["gone.txt".to_string()]
        );
    }

    #[test]
    fn three_way_merge_preserves_modes_and_gitlinks() {
        let shared = Oid::from_hex("1111111111111111111111111111111111111111").unwrap();
        let target_module = Oid::from_hex("2222222222222222222222222222222222222222").unwrap();
        let base = entries(&[("run.sh", 1), ("link", 1), ("module", 1)]);
        let mut target = base.clone();
        target.insert("run.sh".into(), TreeEntry::Executable(shared));
        target.insert("module".into(), TreeEntry::Gitlink(target_module));
        let mut source = base.clone();
        source.insert("link".into(), TreeEntry::Symlink(shared));

        let merged = three_way_merge(&base, &target, &source).unwrap();
        assert_eq!(merged["run.sh"], TreeEntry::Executable(shared));
        assert_eq!(merged["link"], TreeEntry::Symlink(shared));
        assert_eq!(merged["module"], TreeEntry::Gitlink(target_module));

        // 同一 blob 仅 mode 不同也算双边冲突，不能静默选一侧。
        source.insert("run.sh".into(), TreeEntry::Symlink(shared));
        assert_eq!(
            three_way_merge(&base, &target, &source).unwrap_err(),
            vec!["run.sh".to_string()]
        );
    }

    #[test]
    fn three_way_merge_is_byte_safe() {
        // 合并比较的是 blob OID / 原始字节，非 UTF-8 内容同样成立。
        let mut base = BTreeMap::new();
        base.insert("bin".to_string(), vec![0u8, 159, 255]);
        let mut target = base.clone();
        target.insert("bin".to_string(), vec![0u8, 1, 255]);
        let mut source = base.clone();
        source.insert("bin".to_string(), vec![0u8, 2, 255]);
        assert_eq!(
            three_way_merge(&base, &target, &source).unwrap_err(),
            vec!["bin".to_string()]
        );
    }
}
