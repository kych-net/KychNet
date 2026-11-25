use anyhow::{bail, Context, Result};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::TryFutureExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::*;

const LOG_TAIL_BYTES: usize = 8192;
const COMMAND_OUTPUT_LIMIT: usize = 1024 * 1024;
const MIN_FREE_DISK_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const ARTIFACT_METADATA_FILE: &str = ".server-build-artifact.json";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct ServerArtifact {
    filename: String,
    version: String,
    target: String,
    size: u64,
    sha256: String,
    built_at: i64,
}

#[derive(Clone, Serialize)]
struct ServerBuildRecord {
    started_at: i64,
    finished_at: Option<i64>,
    exit_code: Option<i32>,
    tail: String,
}

#[derive(Serialize)]
pub(crate) struct ServerBuildStatus {
    available: bool,
    unavailable_reason: Option<String>,
    source_dir: String,
    out_dir: String,
    timeout_secs: u64,
    running: bool,
    step_up_required: bool,
    target: Option<String>,
    artifact: Option<ServerArtifact>,
    last: Option<ServerBuildRecord>,
}

pub(crate) struct ServerBuildCtl {
    source_dir: PathBuf,
    out_dir: PathBuf,
    timeout: Duration,
    cargo: Option<PathBuf>,
    rustc: Option<PathBuf>,
    unavailable_reason: Option<String>,
    running: AtomicBool,
    last: Mutex<Option<ServerBuildRecord>>,
    artifact: Mutex<Option<ServerArtifact>>,
}

impl ServerBuildCtl {
    pub(crate) fn new(source_dir: PathBuf, out_dir: PathBuf, timeout_secs: u64) -> Self {
        let source_dir = std::fs::canonicalize(&source_dir).unwrap_or(source_dir);
        let out_dir = std::fs::canonicalize(&out_dir).unwrap_or(out_dir);
        let mut unavailable_reason = None;
        if source_dir.as_os_str().is_empty() {
            unavailable_reason = Some("SERVER_BUILD_SOURCE_DIR 不能为空".to_string());
        } else if !source_dir.join("Cargo.toml").is_file() {
            unavailable_reason = Some("配置的源码目录中没有 Cargo.toml".to_string());
        } else if out_dir.as_os_str().is_empty() {
            unavailable_reason = Some("SERVER_BUILD_OUT_DIR 不能为空".to_string());
        }
        let cargo = find_program("cargo");
        if cargo.is_none() && unavailable_reason.is_none() {
            unavailable_reason = Some("服务器 PATH 中找不到 cargo".to_string());
        }
        let rustc = find_program("rustc");
        if rustc.is_none() && unavailable_reason.is_none() {
            unavailable_reason = Some("服务器 PATH 中找不到 rustc".to_string());
        }
        let artifact = restore_artifact(&out_dir);
        Self {
            source_dir,
            out_dir,
            timeout: Duration::from_secs(timeout_secs),
            cargo,
            rustc,
            unavailable_reason,
            running: AtomicBool::new(false),
            last: Mutex::new(None),
            artifact: Mutex::new(artifact),
        }
    }

    async fn status(&self) -> ServerBuildStatus {
        let artifact = self.artifact.lock().await;
        ServerBuildStatus {
            available: self.unavailable_reason.is_none(),
            unavailable_reason: self.unavailable_reason.clone(),
            source_dir: self.source_dir.display().to_string(),
            out_dir: self.out_dir.display().to_string(),
            timeout_secs: self.timeout.as_secs(),
            running: self.running.load(Ordering::SeqCst),
            step_up_required: false,
            target: artifact.as_ref().map(|item| item.target.clone()),
            artifact: artifact.clone(),
            last: self.last.lock().await.clone(),
        }
    }

    async fn status_for_session(&self, session: &Session) -> ApiResult<ServerBuildStatus> {
        let auth_at: Option<i64> = session.get("auth_at").await.map_err(anyhow::Error::from)?;
        let fresh = step_up_fresh(auth_at, Utc::now().timestamp());
        let mut status = self.status().await;
        status.step_up_required = !fresh;
        if !fresh {
            status.source_dir.clear();
            status.out_dir.clear();
            status.target = None;
            status.artifact = None;
            if let Some(last) = status.last.as_mut() {
                last.tail.clear();
            }
        }
        Ok(status)
    }

    pub(crate) async fn start(self: &Arc<Self>, user_id: Uuid) -> ApiResult<ServerBuildStatus> {
        if let Some(reason) = &self.unavailable_reason {
            api_reject!(StatusCode::CONFLICT, "{reason}");
        }
        if self.running.swap(true, Ordering::SeqCst) {
            api_reject!(
                StatusCode::CONFLICT,
                "已有一次二进制构建在进行，请等待其结束"
            );
        }
        *self.last.lock().await = Some(ServerBuildRecord {
            started_at: Utc::now().timestamp(),
            finished_at: None,
            exit_code: None,
            tail: String::new(),
        });
        let ctl = Arc::clone(self);
        tokio::spawn(async move {
            let user_label = user_id.to_string();
            if let Err(error) = ctl.execute().await {
                tracing::warn!(%user_label, error = %format_args!("{error:#}"), "服务端二进制构建失败");
                ctl.finish(None, format!("{error:#}")).await;
            }
        });
        Ok(self.status().await)
    }

    async fn execute(&self) -> Result<()> {
        let deadline = Instant::now() + self.timeout;
        let cargo = self.cargo.as_ref().context("cargo 不可用")?;
        let rustc = self.rustc.as_ref().context("rustc 不可用")?;
        let host = host_target(rustc, deadline).await?;
        let metadata = cargo_metadata(cargo, &self.source_dir, deadline).await?;
        let version = metadata
            .packages
            .iter()
            .find(|package| package.name == "kych-net")
            .map(|package| package.version.clone())
            .context("Cargo.toml 中找不到 kych-net 包")?;
        let binary = metadata
            .target_directory
            .join(&host)
            .join("release")
            .join(if cfg!(windows) {
                "kych-net.exe"
            } else {
                "kych-net"
            });

        tokio::fs::create_dir_all(&self.out_dir).await?;
        self.check_disk_space(&metadata.target_directory)?;
        let (status, log) = run_build_command(
            build_command(cargo, &self.source_dir, &host),
            remaining(deadline)?,
        )
        .await?;
        if !status.success() {
            bail!(
                "cargo build 失败（退出码 {}）\n{log}",
                status.code().unwrap_or(-1)
            );
        }
        if !binary.is_file() {
            bail!("编译成功但未找到产物 {}", binary.display());
        }

        let filename = artifact_filename(&version, &host);
        let destination = self.out_dir.join(&filename);
        let temporary = self.out_dir.join(format!(".{filename}.part"));
        let temporary_guard = TemporaryFile(temporary.clone());
        let prepared = tokio::time::timeout(remaining(deadline)?, async {
            tokio::fs::copy(&binary, &temporary).await?;
            set_executable(&temporary).await?;
            let mut file = tokio::fs::File::open(&temporary).await?;
            let sha256 = file_sha256(&mut file).await?;
            let size = file.metadata().await?.len();
            Ok::<_, anyhow::Error>((sha256, size))
        })
        .await;
        let (sha256, size) = match prepared {
            Ok(result) => result?,
            Err(_) => bail!("二进制构建超时"),
        };
        remaining(deadline)?;
        tokio::fs::rename(&temporary, &destination).await?;

        let artifact = ServerArtifact {
            filename,
            version,
            target: host,
            size,
            sha256,
            built_at: Utc::now().timestamp(),
        };
        if let Err(error) = persist_artifact(&self.out_dir, &artifact).await {
            let _ = tokio::fs::remove_file(&destination).await;
            return Err(error);
        }
        let mut current = self.artifact.lock().await;
        let previous = current.replace(artifact);
        if let Some(previous) = previous {
            if let Err(error) = tokio::fs::remove_file(self.out_dir.join(previous.filename)).await {
                tracing::warn!(%error, "清理旧的服务端二进制失败");
            }
        }
        drop(current);
        drop(temporary_guard);
        self.finish(Some(0), log).await;
        Ok(())
    }

    fn check_disk_space(&self, target_dir: &Path) -> Result<()> {
        let mut paths = vec![
            target_dir.to_path_buf(),
            self.out_dir.clone(),
            std::env::temp_dir(),
        ];
        if let Some(cargo_home) = std::env::var_os("CARGO_HOME") {
            paths.push(PathBuf::from(cargo_home));
        } else if let Some(home) = std::env::var_os("HOME") {
            paths.push(PathBuf::from(home).join(".cargo"));
        }
        for path in paths {
            ensure_disk_space(&path)?;
        }
        Ok(())
    }

    async fn finish(&self, exit_code: Option<i32>, tail: String) {
        let mut last = self.last.lock().await;
        if let Some(record) = last.as_mut() {
            record.finished_at = Some(Utc::now().timestamp());
            record.exit_code = exit_code;
            record.tail = truncate_tail(&tail, LOG_TAIL_BYTES);
        }
        drop(last);
        self.running.store(false, Ordering::SeqCst);
    }
}

struct TemporaryFile(PathBuf);

impl Drop for TemporaryFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

struct ProcessGuard {
    child: Child,
}

impl ProcessGuard {
    fn new(child: Child) -> Self {
        Self { child }
    }

    fn signal_group(&self) {
        if let Some(process_id) = self.child.id() {
            let result = unsafe { libc::kill(-(process_id as i32), libc::SIGKILL) };
            if result != 0 {
                tracing::warn!(process_id, "终止构建进程组失败");
            }
        }
    }

    async fn terminate(&mut self) {
        self.signal_group();
        let _ = self.child.start_kill();
        if self.child.id().is_some() {
            let _ = self.child.wait().await;
        }
    }
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        self.signal_group();
        let _ = self.child.start_kill();
    }
}

struct CommandOutput {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

fn find_program(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).find_map(|dir| {
        let candidate = dir.join(name);
        let metadata = std::fs::metadata(&candidate).ok()?;
        if metadata.is_file() {
            Some(candidate)
        } else {
            None
        }
    })
}

fn build_command(cargo: &Path, source_dir: &Path, host: &str) -> Command {
    let mut command = Command::new(cargo);
    command
        .arg("build")
        .arg("--release")
        .arg("--locked")
        .arg("--jobs")
        .arg("1")
        .arg("--package")
        .arg("kych-net")
        .arg("--bin")
        .arg("kych-net")
        .arg("--manifest-path")
        .arg(source_dir.join("Cargo.toml"))
        .arg("--target")
        .arg(host)
        .current_dir(source_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    isolate_environment(&mut command);
    command
}

fn isolate_environment(command: &mut Command) {
    command.env_clear();
    command.process_group(0);
    for key in [
        "PATH",
        "HOME",
        "CARGO_HOME",
        "RUSTUP_HOME",
        "TMPDIR",
        "CARGO_TARGET_DIR",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
}

async fn run_command(mut command: Command, timeout: Duration) -> Result<CommandOutput> {
    let mut child = ProcessGuard::new(command.spawn().context("命令启动失败")?);
    let stdout = child.child.stdout.take().context("无法读取命令标准输出")?;
    let stderr = child.child.stderr.take().context("无法读取命令标准错误")?;
    let result = tokio::time::timeout(timeout, async {
        let (stdout, stderr, status) = tokio::try_join!(
            read_capped(stdout, COMMAND_OUTPUT_LIMIT),
            read_capped(stderr, COMMAND_OUTPUT_LIMIT),
            child.child.wait().map_err(anyhow::Error::from),
        )?;
        Ok::<_, anyhow::Error>(CommandOutput {
            status,
            stdout,
            stderr,
        })
    })
    .await;
    match result {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(error)) => {
            child.terminate().await;
            Err(error)
        }
        Err(_) => {
            child.terminate().await;
            bail!("命令执行超时")
        }
    }
}

async fn run_build_command(
    mut command: Command,
    timeout: Duration,
) -> Result<(std::process::ExitStatus, String)> {
    let mut child = ProcessGuard::new(command.spawn().context("命令启动失败")?);
    let stdout = child.child.stdout.take().context("无法读取构建标准输出")?;
    let stderr = child.child.stderr.take().context("无法读取构建标准错误")?;
    let result = tokio::time::timeout(timeout, async {
        let (stdout, stderr, status) = tokio::try_join!(
            read_tail(stdout, LOG_TAIL_BYTES),
            read_tail(stderr, LOG_TAIL_BYTES),
            child.child.wait().map_err(anyhow::Error::from),
        )?;
        let log = format!(
            "{}{}",
            String::from_utf8_lossy(&stdout),
            String::from_utf8_lossy(&stderr)
        );
        Ok::<_, anyhow::Error>((status, log))
    })
    .await;
    match result {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(error)) => {
            child.terminate().await;
            Err(error)
        }
        Err(_) => {
            child.terminate().await;
            bail!("命令执行超时")
        }
    }
}

async fn read_capped(mut reader: impl AsyncReadExt + Unpin, limit: usize) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    let mut buffer = [0_u8; 8192];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            return Ok(output);
        }
        if output.len() + count > limit {
            bail!("命令输出超过 {limit} 字节上限");
        }
        output.extend_from_slice(&buffer[..count]);
    }
}

async fn read_tail(mut reader: impl AsyncReadExt + Unpin, limit: usize) -> Result<Vec<u8>> {
    let mut tail = Vec::with_capacity(limit);
    let mut buffer = [0_u8; 8192];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            return Ok(tail);
        }
        let chunk = &buffer[..count];
        if chunk.len() >= limit {
            tail.clear();
            tail.extend_from_slice(&chunk[chunk.len() - limit..]);
        } else {
            let overflow = (tail.len() + chunk.len()).saturating_sub(limit);
            if overflow > 0 {
                tail.drain(..overflow);
            }
            tail.extend_from_slice(chunk);
        }
    }
}

fn remaining(deadline: Instant) -> Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .context("二进制构建超时")
}

async fn host_target(rustc: &Path, deadline: Instant) -> Result<String> {
    let mut command = Command::new(rustc);
    command
        .arg("-vV")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    isolate_environment(&mut command);
    let output = run_command(command, remaining(deadline)?).await?;
    if !output.status.success() {
        bail!(
            "rustc -vV 失败: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .find_map(|line| line.strip_prefix("host: ").map(str::trim))
        .filter(|host| !host.is_empty())
        .map(str::to_string)
        .context("无法解析 rustc 主机目标")
}

#[derive(Deserialize)]
struct CargoMetadata {
    packages: Vec<CargoPackage>,
    target_directory: PathBuf,
}

#[derive(Deserialize)]
struct CargoPackage {
    name: String,
    version: String,
}

async fn cargo_metadata(
    cargo: &Path,
    source_dir: &Path,
    deadline: Instant,
) -> Result<CargoMetadata> {
    let mut command = Command::new(cargo);
    command
        .arg("metadata")
        .arg("--format-version")
        .arg("1")
        .arg("--no-deps")
        .arg("--locked")
        .arg("--manifest-path")
        .arg(source_dir.join("Cargo.toml"))
        .current_dir(source_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    isolate_environment(&mut command);
    let output = run_command(command, remaining(deadline)?).await?;
    if !output.status.success() {
        bail!(
            "读取 Cargo 元数据失败: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    serde_json::from_slice(&output.stdout).context("解析 Cargo 元数据失败")
}

fn truncate_tail(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let cut = text.len() - max_bytes;
    let start = (cut..=text.len())
        .find(|&index| text.is_char_boundary(index))
        .unwrap_or(text.len());
    format!("…{}", &text[start..])
}

async fn set_executable(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).await?;
    }
    Ok(())
}

async fn file_sha256(file: &mut tokio::fs::File) -> Result<String> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 1024 * 1024];
    loop {
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(hex::encode(hash.finalize()))
}

fn artifact_filename(version: &str, host: &str) -> String {
    format!("kych-net-{version}-{host}-{}", Uuid::new_v4())
}

fn valid_artifact_filename(filename: &str) -> bool {
    filename.starts_with("kych-net-") && Path::new(filename).components().count() == 1
}

fn restore_artifact(out_dir: &Path) -> Option<ServerArtifact> {
    let metadata = out_dir.join(ARTIFACT_METADATA_FILE);
    let artifact = std::fs::read(&metadata)
        .ok()
        .and_then(|data| serde_json::from_slice::<ServerArtifact>(&data).ok())
        .filter(|item| valid_artifact_filename(&item.filename))
        .and_then(|item| {
            let path = out_dir.join(&item.filename);
            let info = std::fs::symlink_metadata(path).ok()?;
            if info.is_file() && !info.is_symlink() && info.len() == item.size {
                Some(item)
            } else {
                None
            }
        });
    if let Ok(entries) = std::fs::read_dir(out_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if !valid_artifact_filename(name)
                || artifact.as_ref().is_some_and(|item| item.filename == name)
            {
                continue;
            }
            if let Err(error) = std::fs::remove_file(entry.path()) {
                tracing::warn!(%error, "清理遗留的服务端二进制失败");
            }
        }
    }
    artifact
}

async fn persist_artifact(out_dir: &Path, artifact: &ServerArtifact) -> Result<()> {
    let temporary = out_dir.join(format!(".{ARTIFACT_METADATA_FILE}.{}.part", Uuid::new_v4()));
    let guard = TemporaryFile(temporary.clone());
    let data = serde_json::to_vec_pretty(artifact)?;
    tokio::fs::write(&temporary, data).await?;
    tokio::fs::rename(&temporary, out_dir.join(ARTIFACT_METADATA_FILE)).await?;
    drop(guard);
    Ok(())
}

fn ensure_disk_space(path: &Path) -> Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let mut existing = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    while !existing.is_dir() && !existing.pop() {}
    let c_path =
        std::ffi::CString::new(existing.as_os_str().as_bytes()).context("路径包含非法字节")?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let code = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if code != 0 {
        bail!("无法检查磁盘可用空间: {}", existing.display());
    }
    let available = stat.f_bavail as u64 * stat.f_frsize as u64;
    if available < MIN_FREE_DISK_BYTES {
        bail!("磁盘可用空间不足（{}），至少需要 2 GiB", available);
    }
    Ok(())
}

pub(crate) async fn server_build_status(
    State(state): State<AppState>,
    session: Session,
) -> ApiResult<Json<ServerBuildStatus>> {
    current_admin(&state, &session).await?;
    Ok(Json(
        state.server_build_ctl.status_for_session(&session).await?,
    ))
}

pub(crate) async fn start_server_build(
    State(state): State<AppState>,
    session: Session,
) -> ApiResult<Json<ServerBuildStatus>> {
    let user = current_admin(&state, &session).await?;
    require_step_up(&session).await?;
    limited(&state, &format!("server-build:{}", user.id), (5, 300))?;
    Ok(Json(state.server_build_ctl.start(user.id).await?))
}

#[derive(Deserialize)]
pub(crate) struct DownloadArtifactQuery {
    sha256: String,
}

pub(crate) async fn download_server_build(
    State(state): State<AppState>,
    session: Session,
    Query(expected): Query<DownloadArtifactQuery>,
) -> ApiResult<Response> {
    current_admin(&state, &session).await?;
    require_step_up(&session).await?;
    let (artifact, mut file) = {
        let current = state.server_build_ctl.artifact.lock().await;
        let artifact = current
            .clone()
            .ok_or_else(|| ApiError::with_status(StatusCode::NOT_FOUND, "还没有可下载的二进制"))?;
        if artifact.sha256 != expected.sha256 {
            api_reject!(StatusCode::CONFLICT, "构建产物已更新，请重新下载");
        }
        let path = state.server_build_ctl.out_dir.join(&artifact.filename);
        let metadata = tokio::fs::symlink_metadata(&path).await.map_err(|_| {
            ApiError::with_status(StatusCode::NOT_FOUND, "构建产物已不存在，请重新编译")
        })?;
        if !metadata.is_file() || metadata.is_symlink() {
            api_reject!(StatusCode::NOT_FOUND, "构建产物不可用，请重新编译");
        }
        let file = tokio::fs::File::open(path).await?;
        if file.metadata().await?.len() != artifact.size {
            api_reject!(StatusCode::CONFLICT, "构建产物大小不一致，请重新编译");
        }
        (artifact, file)
    };
    if file_sha256(&mut file).await? != artifact.sha256 {
        api_reject!(StatusCode::CONFLICT, "构建产物校验失败，请重新编译");
    }
    file.seek(std::io::SeekFrom::Start(0)).await?;
    let stream = futures_util::stream::try_unfold(file, |mut file| async move {
        let mut buffer = vec![0; 64 * 1024];
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            return Ok::<_, std::io::Error>(None);
        }
        Ok(Some((
            axum::body::Bytes::from(buffer[..count].to_vec()),
            file,
        )))
    });
    let disposition =
        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", artifact.filename))
            .context("构建产物文件名不是合法 HTTP 头")?;
    let checksum =
        HeaderValue::from_str(&artifact.sha256).context("构建产物摘要不是合法 HTTP 头")?;
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            ),
            (header::CONTENT_DISPOSITION, disposition),
            (
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&artifact.size.to_string()).unwrap(),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::HeaderName::from_static("x-content-sha256"),
                checksum,
            ),
        ],
        axum::body::Body::from_stream(stream),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_tail_respects_utf8_boundaries() {
        let text = format!("{}编译失败", "日志".repeat(5000));
        let tail = truncate_tail(&text, 100);
        assert!(tail.starts_with('…'));
        assert!(tail.len() <= 103);
        assert!(tail.ends_with("编译失败"));
    }

    #[tokio::test]
    async fn missing_source_is_reported_without_blocking_startup() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = ServerBuildCtl::new(root.clone(), root.join("out"), 60);
        assert!(!ctl.status().await.available);
        assert!(ctl.status().await.unavailable_reason.is_some());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn artifact_names_are_unique_and_reject_paths() {
        let first = artifact_filename("0.4.0", "x86_64-unknown-linux-gnu");
        let second = artifact_filename("0.4.0", "x86_64-unknown-linux-gnu");
        assert_ne!(first, second);
        assert!(valid_artifact_filename(&first));
        assert!(!valid_artifact_filename("../kych-net-test"));
    }

    #[tokio::test]
    async fn host_target_reads_rustc_output() {
        let rustc = find_program("rustc").expect("测试环境需要 rustc");
        let host = host_target(&rustc, Instant::now() + Duration::from_secs(10))
            .await
            .unwrap();
        assert!(host.contains('-'));
    }

    #[tokio::test]
    async fn command_output_tail_is_bounded() {
        let input = vec![b'x'; COMMAND_OUTPUT_LIMIT + 8192];
        let tail = read_tail(&input[..], LOG_TAIL_BYTES).await.unwrap();
        assert_eq!(tail, vec![b'x'; LOG_TAIL_BYTES]);
        assert_eq!(
            read_tail(&b"short"[..], LOG_TAIL_BYTES).await.unwrap(),
            b"short"
        );
    }

    #[tokio::test]
    async fn artifact_metadata_survives_restart_and_removes_stale_files() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let artifact = ServerArtifact {
            filename: artifact_filename("0.4.0", "aarch64-apple-darwin"),
            version: "0.4.0".to_string(),
            target: "aarch64-apple-darwin".to_string(),
            size: 4,
            sha256: "0".repeat(64),
            built_at: 1,
        };
        std::fs::write(root.join(&artifact.filename), b"test").unwrap();
        std::fs::write(root.join("kych-net-stale"), b"stale").unwrap();
        persist_artifact(&root, &artifact).await.unwrap();
        assert_eq!(restore_artifact(&root), Some(artifact));
        assert!(!root.join("kych-net-stale").exists());
        let _ = std::fs::remove_dir_all(root);
    }
}
