use anyhow::{bail, Context, Result};
use sqlx::PgConnection;
use std::collections::BTreeMap;
use uuid::Uuid;

use super::object::{commit_tree, ensure_text, Object, Oid, Tree, TreeEntry};
use super::store::{get_object, put_object, require_object};

pub async fn read_tree(conn: &mut PgConnection, project_id: Uuid, oid: Oid) -> Result<Tree> {
    let object = require_object(conn, project_id, oid).await?;
    if object.kind != super::object::ObjectKind::Tree {
        bail!("{oid} 不是 tree 对象");
    }
    Tree::parse(&object.data)
}

pub async fn read_commit_tree(
    conn: &mut PgConnection,
    project_id: Uuid,
    commit: Oid,
) -> Result<Oid> {
    let object = require_object(conn, project_id, commit).await?;
    if object.kind != super::object::ObjectKind::Commit {
        bail!("{commit} 不是 commit 对象");
    }
    commit_tree(&object.data)
}

/// 读取某个提交的完整文件快照，路径相对于仓库根。
pub async fn read_files(
    conn: &mut PgConnection,
    project_id: Uuid,
    commit: Oid,
) -> Result<BTreeMap<String, Vec<u8>>> {
    let root = read_commit_tree(conn, project_id, commit).await?;
    let mut files = BTreeMap::new();
    let mut stack = vec![(String::new(), root)];
    while let Some((prefix, tree_oid)) = stack.pop() {
        let tree = read_tree(conn, project_id, tree_oid).await?;
        for (name, entry) in tree.entries {
            // Tree::parse 已经校验过；这里在拼接完整路径前再复检一次，
            // 防止未来新增的 tree 构造路径绕开解析层。
            if !super::object::valid_tree_entry_name(&name) {
                bail!("tree 对象包含非法条目名: {name:?}");
            }
            let path = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            if path
                .split('/')
                .any(|part| !super::object::valid_tree_entry_name(part))
            {
                bail!("tree 对象拼接出非法路径: {path:?}");
            }
            match entry {
                TreeEntry::Dir(oid) => stack.push((path, oid)),
                // 子模块占位：不参与归档/快照内容。
                TreeEntry::Gitlink(_) => {}
                entry => {
                    let oid = entry.blob_oid().context("文件条目缺少 blob OID")?;
                    let object = require_object(conn, project_id, oid).await?;
                    if object.kind != super::object::ObjectKind::Blob {
                        bail!("{oid} 不是 blob 对象");
                    }
                    files.insert(path, object.data);
                }
            }
        }
    }
    Ok(files)
}

/// 返回某个目录下的直接子项。`dir` 为空表示仓库根。
pub async fn list_dir(
    conn: &mut PgConnection,
    project_id: Uuid,
    commit: Oid,
    dir: &str,
) -> Result<Vec<DirItem>> {
    let mut current = read_commit_tree(conn, project_id, commit).await?;
    if !dir.is_empty() {
        for part in dir.split('/') {
            let tree = read_tree(conn, project_id, current).await?;
            let Some(entry) = tree.get(part) else {
                return Ok(Vec::new());
            };
            match entry {
                TreeEntry::Dir(oid) => current = oid,
                TreeEntry::Blob(_) | TreeEntry::Executable(_) | TreeEntry::Symlink(_) => {
                    bail!("{dir} 不是目录")
                }
                TreeEntry::Gitlink(_) => bail!("{dir} 是子模块，站内不托管其内容"),
            }
        }
    }

    let tree = read_tree(conn, project_id, current).await?;
    // 先把所有 blob 的 size 批量查出来（只读 size 列，不解压正文），
    // 只有查不到的（已 offload 到磁盘的对象）才回退到完整读取。
    let blob_oids: Vec<Oid> = tree
        .entries
        .values()
        .filter_map(|entry| entry.blob_oid())
        .collect();
    let sizes = super::store::get_object_sizes(conn, project_id, &blob_oids).await?;

    let mut items = Vec::with_capacity(tree.entries.len());
    for (name, entry) in tree.entries {
        let path = if dir.is_empty() {
            name.clone()
        } else {
            format!("{dir}/{name}")
        };
        match entry {
            TreeEntry::Dir(oid) => items.push(DirItem {
                name,
                path,
                is_dir: true,
                size: 0,
                oid: oid.to_hex(),
            }),
            TreeEntry::Blob(oid) | TreeEntry::Executable(oid) | TreeEntry::Symlink(oid) => {
                let size = match sizes.get(&oid) {
                    Some(size) => *size,
                    // 磁盘后端里的对象不在 PG：这里只能完整读一次。
                    None => get_object(conn, project_id, oid)
                        .await?
                        .map(|object| object.data.len())
                        .unwrap_or(0),
                };
                items.push(DirItem {
                    name,
                    path,
                    is_dir: false,
                    size,
                    oid: oid.to_hex(),
                });
            }
            // 子模块：工作树里是目录占位，列表里按目录展示，
            // 深入时由上面的 Gitlink 分支给出明确报错。
            TreeEntry::Gitlink(oid) => {
                items.push(DirItem {
                    name,
                    path,
                    is_dir: true,
                    size: 0,
                    oid: oid.to_hex(),
                });
            }
        }
    }
    items.sort_by(|left, right| {
        right
            .is_dir
            .cmp(&left.is_dir)
            .then_with(|| left.name.cmp(&right.name))
    });
    Ok(items)
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct DirItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: usize,
    pub oid: String,
}

/// 读取单个文件；路径不存在时返回 None。
pub async fn find_file(
    conn: &mut PgConnection,
    project_id: Uuid,
    commit: Oid,
    path: &str,
) -> Result<Option<(Oid, Vec<u8>)>> {
    let mut current = read_commit_tree(conn, project_id, commit).await?;
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    if parts.is_empty() {
        return Ok(None);
    }
    for (index, part) in parts.iter().enumerate() {
        let tree = read_tree(conn, project_id, current).await?;
        let Some(entry) = tree.get(part) else {
            return Ok(None);
        };
        if index + 1 == parts.len() {
            return match entry {
                TreeEntry::Dir(_) | TreeEntry::Gitlink(_) => Ok(None),
                entry => {
                    let oid = entry.blob_oid().context("文件条目缺少 blob OID")?;
                    let object = require_object(conn, project_id, oid).await?;
                    if object.kind != super::object::ObjectKind::Blob {
                        bail!("{oid} 不是 blob 对象");
                    }
                    Ok(Some((oid, object.data)))
                }
            };
        }
        match entry {
            TreeEntry::Dir(oid) => current = oid,
            _ => return Ok(None),
        }
    }
    Ok(None)
}

/// 只取某个路径的 blob OID，不读对象内容。
///
/// 单文件写入只需要「原文件是否存在、OID 是否匹配」，没必要把内容也
/// 解压出来——仓库大时那是成 MB 的无谓读取。
pub async fn find_blob_oid(
    conn: &mut PgConnection,
    project_id: Uuid,
    commit: Oid,
    path: &str,
) -> Result<Option<Oid>> {
    let mut current = read_commit_tree(conn, project_id, commit).await?;
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    if parts.is_empty() {
        return Ok(None);
    }
    for (index, part) in parts.iter().enumerate() {
        let tree = read_tree(conn, project_id, current).await?;
        let Some(entry) = tree.get(part) else {
            return Ok(None);
        };
        if index + 1 == parts.len() {
            return Ok(match entry {
                TreeEntry::Dir(_) | TreeEntry::Gitlink(_) => None,
                entry => entry.blob_oid(),
            });
        }
        match entry {
            TreeEntry::Dir(oid) => current = oid,
            _ => return Ok(None),
        }
    }
    Ok(None)
}

/// 列出仓库内全部文件路径，不读取任何 blob 内容。
///
/// 输出冲突检查只用到路径集合，用这个代替 `read_files` 可以省掉
/// 整个仓库的解压开销。
pub async fn list_paths(
    conn: &mut PgConnection,
    project_id: Uuid,
    commit: Oid,
) -> Result<std::collections::BTreeSet<String>> {
    let root = read_commit_tree(conn, project_id, commit).await?;
    let mut paths = std::collections::BTreeSet::new();
    let mut stack = vec![(String::new(), root)];
    while let Some((prefix, tree_oid)) = stack.pop() {
        let tree = read_tree(conn, project_id, tree_oid).await?;
        for (name, entry) in tree.entries {
            let path = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            match entry {
                TreeEntry::Dir(oid) => stack.push((path, oid)),
                TreeEntry::Blob(_) | TreeEntry::Executable(_) | TreeEntry::Symlink(_) => {
                    paths.insert(path);
                }
                TreeEntry::Gitlink(_) => {}
            }
        }
    }
    Ok(paths)
}

/// 在已有 tree 上增删一个普通文件路径，只重建沿途节点。
///
/// `blob` 为 None 表示删除。返回新的根 tree OID。
pub async fn update_path(
    conn: &mut PgConnection,
    project_id: Uuid,
    root: Option<Oid>,
    path: &str,
    blob: Option<Oid>,
) -> Result<Oid> {
    update_entry(conn, project_id, root, path, blob.map(TreeEntry::Blob)).await
}

/// 在已有 tree 上增删一个条目，保留执行位、symlink 与 gitlink 等真实 mode。
///
/// `entry` 为 None 表示删除。返回新的根 tree OID。
pub async fn update_entry(
    conn: &mut PgConnection,
    project_id: Uuid,
    root: Option<Oid>,
    path: &str,
    entry: Option<TreeEntry>,
) -> Result<Oid> {
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    if parts.is_empty() {
        bail!("文件路径不能为空");
    }

    let mut current = match root {
        Some(oid) => read_tree(conn, project_id, oid).await?,
        None => Tree::default(),
    };

    // 记录从根到叶子目录的每一层，用于自底向上回写。
    let mut parents: Vec<Tree> = Vec::new();
    for part in &parts[..parts.len() - 1] {
        match current.get(part) {
            Some(TreeEntry::Dir(oid)) => {
                parents.push(current.clone());
                current = read_tree(conn, project_id, oid).await?;
            }
            Some(
                TreeEntry::Blob(_)
                | TreeEntry::Executable(_)
                | TreeEntry::Symlink(_)
                | TreeEntry::Gitlink(_),
            ) => {
                bail!("路径 {path} 的中间段是文件")
            }
            None => {
                parents.push(current.clone());
                current = Tree::default();
            }
        }
    }

    let leaf = parts[parts.len() - 1];
    match entry {
        Some(TreeEntry::Blob(oid)) => match current.get(leaf) {
            Some(TreeEntry::Executable(_)) => {
                current
                    .entries
                    .insert(leaf.to_string(), TreeEntry::Executable(oid));
            }
            Some(TreeEntry::Symlink(_)) => {
                current
                    .entries
                    .insert(leaf.to_string(), TreeEntry::Symlink(oid));
            }
            _ => {
                current
                    .entries
                    .insert(leaf.to_string(), TreeEntry::Blob(oid));
            }
        },
        Some(entry) => {
            current.entries.insert(leaf.to_string(), entry);
        }
        None => {
            current.entries.remove(leaf);
            // 文件本来就不存在时，删除是幂等的。
            if current.entries.is_empty() && parents.is_empty() {
                return write_tree(conn, project_id, &current).await;
            }
        }
    }

    let mut child = if current.entries.is_empty() {
        None
    } else {
        Some(write_tree(conn, project_id, &current).await?)
    };

    for index in (0..parents.len()).rev() {
        let mut parent = parents[index].clone();
        let name = parts[index];
        match child {
            Some(oid) => {
                parent.entries.insert(name.to_string(), TreeEntry::Dir(oid));
            }
            None => {
                parent.entries.remove(name);
            }
        }
        child = if parent.entries.is_empty() {
            None
        } else {
            Some(write_tree(conn, project_id, &parent).await?)
        };
    }

    match child {
        Some(oid) => Ok(oid),
        None => write_tree(conn, project_id, &Tree::default()).await,
    }
}

pub async fn write_tree(conn: &mut PgConnection, project_id: Uuid, tree: &Tree) -> Result<Oid> {
    put_object(conn, project_id, &Object::tree(tree.encode())).await
}

pub async fn write_blob(conn: &mut PgConnection, project_id: Uuid, content: &[u8]) -> Result<Oid> {
    ensure_text(content)?;
    put_object(conn, project_id, &Object::blob(content.to_vec())).await
}

/// 从空的仓库一次性构建整棵树；仅用于初始提交与导入。
pub async fn build_from_files(
    conn: &mut PgConnection,
    project_id: Uuid,
    files: &BTreeMap<String, Vec<u8>>,
) -> Result<Oid> {
    let mut root: Option<Oid> = None;
    for (path, content) in files {
        let blob = write_blob(conn, project_id, content).await?;
        root = Some(update_path(conn, project_id, root, path, Some(blob)).await?);
    }
    match root {
        Some(oid) => Ok(oid),
        None => write_tree(conn, project_id, &Tree::default()).await,
    }
}
