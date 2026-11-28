use anyhow::{bail, Context, Result};
use sqlx::{PgConnection, PgPool, Row};
use std::collections::HashSet;
use std::path::Path;

use super::object::{commit_tree, ObjectKind, Oid, Tree, TreeEntry};
use super::{lfs, store};
use crate::project::Project;

/// gc 的统计结果，CLI 直接打印。
pub struct GcStats {
    pub objects_removed: usize,
    pub commits_removed: usize,
    pub paths_removed: usize,
    pub lfs_removed: usize,
}

/// 从所有引用出发标记可达对象。
///
/// 调用方负责连接与锁：gc 路径必须在持有项目 advisory lock 的事务里调用，
/// 否则标记与删除之间并发 push 提交的新对象会被误删。
pub(crate) async fn mark_reachable(
    conn: &mut PgConnection,
    project_id: uuid::Uuid,
    extra: Vec<Oid>,
) -> Result<(HashSet<Oid>, HashSet<Oid>, HashSet<String>)> {
    let refs = store::list_refs(conn, project_id).await?;
    let mut reachable = HashSet::new();
    let mut commits = HashSet::new();
    let mut lfs_oids = HashSet::new();
    let mut stack: Vec<Oid> = refs.into_iter().map(|(_, oid)| oid).collect();
    // 排队 / 执行中的工作流 run 引用的 commit 也要连同其树一起保留，
    // 否则 gc 会删掉快照接口尚未读取的 Git 对象。
    stack.extend(extra);

    // 按批拉取：GC 遍历的对象数可能上万，逐对象一次 SELECT 会让
    // 持锁时间显著变长（push 也被这把锁挡住）。
    const BATCH: usize = 512;
    while !stack.is_empty() {
        let take = stack.len().min(BATCH);
        let batch: Vec<Oid> = stack.drain(stack.len() - take..).collect();
        let mut fetch = Vec::with_capacity(batch.len());
        for oid in batch {
            if reachable.insert(oid) {
                fetch.push(oid);
            }
        }
        if fetch.is_empty() {
            continue;
        }
        let rows = store::get_objects(conn, project_id, &fetch).await?;
        let mut found = std::collections::HashMap::with_capacity(rows.len());
        for (oid, object) in rows {
            found.insert(oid, object);
        }
        for oid in fetch {
            let Some(object) = found.remove(&oid) else {
                continue;
            };
            match object.kind {
                ObjectKind::Commit => {
                    commits.insert(oid);
                    stack.push(commit_tree(&object.data)?);
                    stack.extend(super::object::commit_parents(&object.data)?);
                }
                ObjectKind::Tree => {
                    let tree = Tree::parse(&object.data)?;
                    for entry in tree.entries.values() {
                        match entry {
                            TreeEntry::Blob(oid)
                            | TreeEntry::Executable(oid)
                            | TreeEntry::Symlink(oid)
                            | TreeEntry::Dir(oid) => stack.push(*oid),
                            // gitlink 指向外部仓库的提交，本仓库无此对象。
                            TreeEntry::Gitlink(_) => {}
                        }
                    }
                }
                ObjectKind::Tag => {
                    if let Some(target) = tag_target(&object.data)? {
                        stack.push(target);
                    }
                }
                ObjectKind::Blob => {
                    if let Some(oid) = lfs::pointer_oid(&object.data) {
                        lfs_oids.insert(oid);
                    }
                }
            }
        }
    }
    Ok((reachable, commits, lfs_oids))
}

fn tag_target(data: &[u8]) -> Result<Option<Oid>> {
    let text = std::str::from_utf8(data).map_err(|_| anyhow::anyhow!("tag 对象不是 UTF-8"))?;
    let mut target = None;
    let mut seen_type = false;
    for line in text.lines() {
        if line.is_empty() {
            break;
        }
        if let Some(value) = line.strip_prefix("object ") {
            if target.replace(Oid::from_hex(value.trim())?).is_some() {
                bail!("tag 对象包含重复 object 头");
            }
        } else if line.starts_with("type ") {
            if seen_type {
                bail!("tag 对象包含重复 type 头");
            }
            seen_type = true;
        }
    }
    Ok(target)
}

struct LfsTrash {
    files: Vec<(std::path::PathBuf, std::path::PathBuf)>,
    committed: bool,
}

impl LfsTrash {
    fn mark_committed(&mut self) {
        self.committed = true;
    }
}

impl Drop for LfsTrash {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        for (original, trash) in &self.files {
            if let Err(error) = std::fs::rename(trash, original) {
                tracing::warn!(path = %original.display(), %error, "恢复 GC 暂存 LFS 文件失败");
            }
        }
    }
}

/// 清理项目内不可达对象、孤立提交索引与无引用的 LFS 文件。
///
/// 标记与删除在同一个持有项目 advisory lock 的事务里完成，与 push/导入/
/// 合并共用同一把锁：否则标记之后、删除之前并发 push 提交的新对象会被误删，
/// 留下悬空引用。LFS 的数据库行与文件都在同一把项目锁覆盖的事务内
/// 处理，文件删除失败会回滚索引删除，避免误删并发上传的同 OID 对象。
pub async fn run(pool: &PgPool, root: &Path, project: &Project) -> Result<GcStats> {
    // 同一个项目锁覆盖标记、数据库删除和 LFS 文件删除；store/load 也使用
    // 这把锁，文件删除后才会提交，期间不会有并发上传覆盖同一路径。
    let mut lock = store::ProjectLock::acquire(pool, project.id).await?;
    let conn = lock.conn();
    let pending = crate::workflow::dispatch::pending_commits(conn, project.id)
        .await?
        .into_iter()
        .filter_map(|bytes| Oid::from_slice(&bytes).ok())
        .collect();
    let (reachable, commits, lfs_oids) = mark_reachable(conn, project.id, pending).await?;

    let mut objects_removed = 0usize;
    let rows = sqlx::query("SELECT oid FROM git_objects WHERE project_id = $1")
        .bind(project.id)
        .fetch_all(&mut *conn)
        .await?;
    // 逐条 DELETE 会把持锁时间拉到与对象数成正比；按批 ANY($2) 一次删一批。
    let mut dead: Vec<Vec<u8>> = Vec::new();
    for row in rows {
        let bytes: Vec<u8> = row.try_get("oid")?;
        let oid = Oid::from_slice(&bytes)?;
        if !reachable.contains(&oid) {
            dead.push(oid.as_bytes().to_vec());
        }
    }
    for chunk in dead.chunks(512) {
        let removed =
            sqlx::query("DELETE FROM git_objects WHERE project_id = $1 AND oid = ANY($2::bytea[])")
                .bind(project.id)
                .bind(chunk.to_vec())
                .execute(&mut *conn)
                .await?
                .rows_affected() as usize;
        objects_removed += removed;
    }

    let mut commits_removed = 0usize;
    let rows = sqlx::query("SELECT oid FROM git_commits WHERE project_id = $1")
        .bind(project.id)
        .fetch_all(&mut *conn)
        .await?;
    let mut dead_commits: Vec<Vec<u8>> = Vec::new();
    for row in rows {
        let bytes: Vec<u8> = row.try_get("oid")?;
        let oid = Oid::from_slice(&bytes)?;
        if !commits.contains(&oid) {
            dead_commits.push(oid.as_bytes().to_vec());
        }
    }
    for chunk in dead_commits.chunks(512) {
        let removed =
            sqlx::query("DELETE FROM git_commits WHERE project_id = $1 AND oid = ANY($2::bytea[])")
                .bind(project.id)
                .bind(chunk.to_vec())
                .execute(&mut *conn)
                .await?
                .rows_affected() as usize;
        commits_removed += removed;
    }

    let paths_removed = sqlx::query(
        "DELETE FROM git_commit_paths p
         WHERE p.project_id = $1
           AND NOT EXISTS (
               SELECT 1 FROM git_commits c
               WHERE c.project_id = p.project_id AND c.oid = p.commit_oid
           )",
    )
    .bind(project.id)
    .execute(&mut *conn)
    .await?
    .rows_affected() as usize;

    let mut lfs_removed = 0usize;
    let mut lfs_files: Vec<String> = Vec::new();
    let rows = sqlx::query("SELECT oid FROM lfs_objects WHERE project_id = $1")
        .bind(project.id)
        .fetch_all(&mut *conn)
        .await?;
    for row in rows {
        let oid: String = row.try_get("oid")?;
        if !lfs_oids.contains(&oid) {
            lfs::remove_row(&mut *conn, project.id, &oid).await?;
            lfs_files.push(oid);
            lfs_removed += 1;
        }
    }
    let mut trash = LfsTrash {
        files: Vec::new(),
        committed: false,
    };
    for oid in &lfs_files {
        let original = lfs::object_path(root, project.id, oid);
        let staged = original.with_extension(format!(
            "gc-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        match std::fs::rename(&original, &staged) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error).context("暂存待删除 LFS 文件失败"),
        }
        if let Some(parent) = staged.parent() {
            std::fs::File::open(parent)?.sync_all()?;
        }
        trash.files.push((original, staged));
    }
    lock.commit().await?;
    trash.mark_committed();
    for (_, staged) in &trash.files {
        if let Err(error) = std::fs::remove_file(staged) {
            tracing::warn!(path = %staged.display(), %error, "清理 GC 暂存 LFS 文件失败");
        }
    }

    Ok(GcStats {
        objects_removed,
        commits_removed,
        paths_removed,
        lfs_removed,
    })
}
