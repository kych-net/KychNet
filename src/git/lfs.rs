use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::path::{Path, PathBuf};
use uuid::Uuid;

use crate::git::store;
use crate::project::Project;

/// LFS 指针文件的首行。
pub const POINTER_PREFIX: &str = "version https://git-lfs.github.com/spec/v1";
/// Git LFS 规范建议指针不超过 1 KiB；归档预检绝不信任更大的异常值。
pub const MAX_POINTER_BYTES: usize = 1024;

pub(crate) fn has_pointer_prefix(data: &[u8]) -> bool {
    std::str::from_utf8(data)
        .ok()
        .and_then(|text| text.lines().next())
        .is_some_and(|line| line.trim() == POINTER_PREFIX)
}

/// 严格解析 LFS 指针，返回 `(sha256 OID, 声明大小)`。
pub(crate) fn pointer_info(data: &[u8]) -> Result<Option<(String, u64)>> {
    if !has_pointer_prefix(data) {
        return Ok(None);
    }
    if data.len() > MAX_POINTER_BYTES {
        bail!("LFS 指针超过 {MAX_POINTER_BYTES} 字节");
    }
    let text = std::str::from_utf8(data).context("LFS 指针不是 UTF-8")?;
    let mut oid = None;
    let mut size = None;
    for line in text.lines().skip(1) {
        if let Some(value) = line.strip_prefix("oid sha256:") {
            if oid.is_some() {
                bail!("LFS 指针包含重复 oid");
            }
            let value = value.trim();
            if !valid_oid(value) {
                bail!("LFS 指针 oid 非法");
            }
            oid = Some(value.to_string());
        } else if let Some(value) = line.strip_prefix("size ") {
            if size.is_some() {
                bail!("LFS 指针包含重复 size");
            }
            let value = value.trim();
            if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
                bail!("LFS 指针 size 非法");
            }
            size = Some(value.parse::<u64>().context("LFS 指针 size 超出范围")?);
        } else if !line.starts_with("ext-") {
            bail!("LFS 指针包含未知字段");
        }
    }
    Ok(Some((
        oid.context("LFS 指针缺少 oid")?,
        size.context("LFS 指针缺少 size")?,
    )))
}

/// 判断一个文件内容是否是格式完整的 Git LFS 指针。
pub fn is_pointer(data: &[u8]) -> bool {
    pointer_info(data).is_ok_and(|info| info.is_some())
}

/// 从 LFS 指针里取出 sha256 OID。
pub fn pointer_oid(data: &[u8]) -> Option<String> {
    pointer_info(data).ok().flatten().map(|(oid, _)| oid)
}

/// 校验并读取指针声明的大小；非指针返回 None。
pub fn pointer_size(data: &[u8]) -> Result<Option<u64>> {
    pointer_info(data).map(|info| info.map(|(_, size)| size))
}

pub fn valid_oid(oid: &str) -> bool {
    oid.len() == 64
        && oid
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// 磁盘路径：`<根>/<项目>/<前2位>/<次2位>/<完整 OID>`，避免单目录文件过多。
pub fn object_path(root: &Path, project_id: Uuid, oid: &str) -> PathBuf {
    root.join(project_id.to_string())
        .join(&oid[..2])
        .join(&oid[2..4])
        .join(oid)
}

#[derive(Debug, Deserialize)]
pub struct BatchRequest {
    pub operation: String,
    #[serde(default)]
    pub transfers: Vec<String>,
    #[serde(default)]
    pub objects: Vec<BatchObject>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct BatchObject {
    pub oid: String,
    #[serde(default)]
    pub size: i64,
    #[serde(default)]
    pub authenticated: Option<bool>,
}

/// 批量接口的返回：`unauthorized` 由 HTTP 层翻译成 401。
pub struct BatchResponse {
    pub body: Value,
    pub unauthorized: bool,
}

async fn exists(pool: &PgPool, project_id: Uuid, oid: &str) -> Result<bool> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT size FROM lfs_objects WHERE project_id = $1 AND oid = $2")
            .bind(project_id)
            .bind(oid)
            .fetch_optional(pool)
            .await?;
    Ok(row.is_some())
}

/// `POST /info/lfs/objects/batch`。
pub async fn batch(
    pool: &PgPool,
    root: &Path,
    project: &Project,
    body: &[u8],
    base_url: &str,
    authenticated: bool,
) -> Result<BatchResponse> {
    let request: BatchRequest =
        serde_json::from_slice(body).context("LFS 批量请求不是合法 JSON")?;
    let upload = match request.operation.as_str() {
        "upload" => true,
        "download" => false,
        other => bail!("不支持的 LFS 操作: {other}"),
    };
    if upload && !authenticated {
        return Ok(BatchResponse {
            body: json!({ "message": "上传 LFS 对象需要 Git 令牌" }),
            unauthorized: true,
        });
    }

    // 客户端可能请求多种传输方式，目前只实现 basic。
    if !request.transfers.is_empty() && !request.transfers.iter().any(|item| item == "basic") {
        bail!("只支持 basic 传输方式");
    }

    let mut objects = Vec::with_capacity(request.objects.len());
    for object in &request.objects {
        if !valid_oid(&object.oid) {
            objects.push(json!({
                "oid": object.oid,
                "size": object.size,
                "error": { "code": 422, "message": "OID 必须是 64 位小写十六进制" },
            }));
            continue;
        }
        let present = exists(pool, project.id, &object.oid).await?;
        if upload {
            objects.push(json!({
                "oid": object.oid,
                "size": object.size,
                "authenticated": true,
                "actions": {
                    "upload": {
                        "href": format!("{base_url}/{}", object.oid),
                    }
                },
            }));
        } else if present && object_path(root, project.id, &object.oid).exists() {
            objects.push(json!({
                "oid": object.oid,
                "size": object.size,
                "actions": {
                    "download": {
                        "href": format!("{base_url}/{}", object.oid),
                    }
                },
            }));
        } else {
            objects.push(json!({
                "oid": object.oid,
                "size": object.size,
                "error": { "code": 404, "message": "对象不存在" },
            }));
        }
    }

    Ok(BatchResponse {
        body: json!({ "transfer": "basic", "objects": objects }),
        unauthorized: false,
    })
}

fn verify_object(oid: &str, data: &[u8], expected_size: Option<u64>) -> Result<()> {
    if hex::encode(Sha256::digest(data)) != oid {
        bail!("LFS 对象内容与 OID 不匹配");
    }
    if expected_size.is_some_and(|size| size != data.len() as u64) {
        bail!("LFS 对象大小与登记记录或指针不一致");
    }
    Ok(())
}

pub(crate) struct PendingLfsObject {
    temp: std::path::PathBuf,
    path: std::path::PathBuf,
    preserve_existing: bool,
    committed: bool,
}

impl PendingLfsObject {
    pub(crate) fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for PendingLfsObject {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.temp);
        if !self.committed && !self.preserve_existing {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// 保存一个上传的 LFS 对象，并校验 SHA-256。
pub async fn store(
    pool: &PgPool,
    root: &Path,
    project_id: Uuid,
    oid: &str,
    data: &[u8],
) -> Result<()> {
    let mut lock = store::ProjectLock::acquire(pool, project_id).await?;
    let pending = store_in_transaction(lock.conn(), root, project_id, oid, data).await?;
    lock.commit().await?;
    pending.commit();
    Ok(())
}

/// 在调用方已持有的项目锁事务内登记 LFS，供随后提交 Git 指针的流程复用。
/// 返回的 guard 必须在外层事务提交成功后 commit，否则删除本次新增文件。
pub(crate) async fn store_in_transaction(
    conn: &mut sqlx::PgConnection,
    root: &Path,
    project_id: Uuid,
    oid: &str,
    data: &[u8],
) -> Result<PendingLfsObject> {
    if !valid_oid(oid) {
        bail!("LFS OID 必须是 64 位小写十六进制");
    }
    verify_object(oid, data, Some(data.len() as u64))?;

    // 锁覆盖「登记查询 → 原子落盘 → 登记提交」全过程，与 GC 的
    // mark/delete/file-remove 共用同一项目锁，GC 不可能删掉刚上传的对象。
    if let Some((size,)) = sqlx::query_as::<_, (i64,)>(
        "SELECT size FROM lfs_objects WHERE project_id = $1 AND oid = $2",
    )
    .bind(project_id)
    .bind(oid)
    .fetch_optional(&mut *conn)
    .await?
    {
        if size != data.len() as i64 {
            bail!("LFS 对象大小与已登记记录不一致");
        }
    }

    let path = object_path(root, project_id, oid);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .with_context(|| format!("无法创建 LFS 目录: {}", parent.display()))?;
    }
    let temp = path.with_extension(format!("tmp-{}", Uuid::new_v4()));
    let pending = PendingLfsObject {
        temp: temp.clone(),
        path: path.clone(),
        preserve_existing: path.exists(),
        committed: false,
    };
    tokio::fs::write(&temp, data)
        .await
        .with_context(|| format!("无法写入 LFS 临时文件: {}", temp.display()))?;
    tokio::fs::rename(&temp, &path)
        .await
        .with_context(|| format!("无法保存 LFS 文件: {}", path.display()))?;

    sqlx::query(
        "INSERT INTO lfs_objects (project_id, oid, size)
         VALUES ($1, $2, $3)
         ON CONFLICT (project_id, oid) DO UPDATE SET size = EXCLUDED.size",
    )
    .bind(project_id)
    .bind(oid)
    .bind(data.len() as i64)
    .execute(&mut *conn)
    .await?;
    Ok(pending)
}

/// 读取 LFS 对象；不存在时返回 None。读取期间持项目锁，避免与 GC 删除竞争。
pub async fn load(
    pool: &PgPool,
    root: &Path,
    project_id: Uuid,
    oid: &str,
) -> Result<Option<Vec<u8>>> {
    load_expected(pool, root, project_id, oid, None).await
}

/// 工作树还原可额外传入指针声明大小，在读取前拒绝异常登记值。
pub(crate) async fn load_expected(
    pool: &PgPool,
    root: &Path,
    project_id: Uuid,
    oid: &str,
    expected_size: Option<u64>,
) -> Result<Option<Vec<u8>>> {
    if !valid_oid(oid) {
        return Ok(None);
    }
    let mut lock = store::ProjectLock::acquire(pool, project_id).await?;
    let conn = lock.conn();
    let Some((size,)) = sqlx::query_as::<_, (i64,)>(
        "SELECT size FROM lfs_objects WHERE project_id = $1 AND oid = $2",
    )
    .bind(project_id)
    .bind(oid)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };
    if size < 0 {
        bail!("LFS 登记大小非法");
    }
    let registered = size as u64;
    if expected_size.is_some_and(|expected| expected != registered) {
        bail!("LFS 对象大小与指针不一致");
    }
    let path = object_path(root, project_id, oid);
    let data = match tokio::fs::read(&path).await {
        Ok(data) => data,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("无法读取 LFS 文件: {}", path.display()))
        }
    };
    verify_object(oid, &data, Some(registered))?;
    Ok(Some(data))
}

/// 只删数据库索引行。gc 在持有项目锁的事务里调用，文件以可恢复方式暂存后提交。
pub async fn remove_row(
    conn: impl sqlx::PgExecutor<'_>,
    project_id: Uuid,
    oid: &str,
) -> Result<()> {
    sqlx::query("DELETE FROM lfs_objects WHERE project_id = $1 AND oid = $2")
        .bind(project_id)
        .bind(oid)
        .execute(conn)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_lfs_pointer() {
        let data = b"version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n";
        assert!(is_pointer(data));
        assert_eq!(
            pointer_oid(data).as_deref(),
            Some("4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393")
        );
    }

    #[test]
    fn rejects_normal_text() {
        assert!(!is_pointer(b"hello world\n"));
        assert!(!is_pointer(&vec![0u8; 2000]));
    }

    #[test]
    fn validates_oids() {
        assert!(valid_oid(
            "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393"
        ));
        assert!(!valid_oid("ABCDEF"));
        assert!(!valid_oid("zz"));
    }

    #[test]
    fn pointer_size_is_strictly_bounded_and_parsed() {
        let oid = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";
        let valid = format!("{POINTER_PREFIX}\noid sha256:{oid}\nsize 123\n");
        assert_eq!(pointer_size(valid.as_bytes()).unwrap(), Some(123));
        for bad in [
            format!("{POINTER_PREFIX}\noid sha256:{oid}\nsize -1\n"),
            format!("{POINTER_PREFIX}\noid sha256:{oid}\nsize 18446744073709551616\n"),
            format!("{POINTER_PREFIX}\noid sha256:{oid}\nsize 1\nsize 2\n"),
            format!("{POINTER_PREFIX}\noid sha256:{oid}\n"),
        ] {
            assert!(pointer_size(bad.as_bytes()).is_err(), "应拒绝 {bad:?}");
        }
        let oversized = format!(
            "{POINTER_PREFIX}\noid sha256:{oid}\nsize 1\n{}",
            "x".repeat(1024)
        );
        assert!(pointer_size(oversized.as_bytes()).is_err());
    }

    #[test]
    fn pending_object_cleans_up_unless_transaction_commits() {
        let dir = std::env::temp_dir().join(format!("kychnet-lfs-guard-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("object");
        let temp = dir.join("object.tmp");
        std::fs::write(&path, b"payload").unwrap();
        std::fs::write(&temp, b"partial").unwrap();
        drop(PendingLfsObject {
            temp: temp.clone(),
            path: path.clone(),
            preserve_existing: false,
            committed: false,
        });
        assert!(!path.exists());
        assert!(!temp.exists());

        std::fs::write(&path, b"payload").unwrap();
        PendingLfsObject {
            temp: temp.clone(),
            path: path.clone(),
            preserve_existing: false,
            committed: false,
        }
        .commit();
        assert_eq!(std::fs::read(&path).unwrap(), b"payload");

        std::fs::write(&temp, b"partial").unwrap();
        drop(PendingLfsObject {
            temp,
            path,
            preserve_existing: true,
            committed: false,
        });
        assert_eq!(std::fs::read(dir.join("object")).unwrap(), b"payload");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn load_verification_rejects_corruption_and_size_mismatch() {
        let data = b"verified LFS payload";
        let oid = hex::encode(Sha256::digest(data));
        verify_object(&oid, data, Some(data.len() as u64)).unwrap();
        assert!(verify_object(&oid, b"corrupted", Some(data.len() as u64)).is_err());
        assert!(verify_object(&oid, data, Some(data.len() as u64 + 1)).is_err());
    }
}
