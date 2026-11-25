use anyhow::{bail, Context, Result};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::Mutex;
use uuid::Uuid;

use super::*;

const LOG_TAIL_BYTES: usize = 8192;

#[derive(Clone, Serialize)]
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
        let mut unavailable_reason = None;
        if !source_dir.join("Cargo.toml").is_file() {
            unavailable_reason = Some(format!("源码目录 {} 中没有 Cargo.toml", source_dir.display()));
        }
        let cargo = find_program("cargo");
        if cargo.is_none() && unavailable_reason.is_none() {
            unavailable_reason = Some("服务器 PATH 中找不到 cargo".to_string());
        }
        let rustc = find_program("rustc");
        if rustc.is_none() && unavailable_reason.is_none() {
            unavailable_reason = Some("服务器 PATH 中找不到 rustc".to_string());
        }
        Self {
            source_dir,
            out_dir,
            timeout: Duration::from_secs(timeout_secs),
            cargo,
            rustc,
            unavailable_reason,
            running: AtomicBool::new(false),
            last: Mutex::new(None),
            artifact: Mutex::new(None),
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
            target: artifact.as_ref().map(|item| item.target.clone()),
            artifact: artifact.clone(),
            last: self.last.lock().await.clone(),
        }
    }

    pub(crate) async fn start(self: &Arc<Self>, user_id: Uuid) -> ApiResult<ServerBuildStatus> {
        if let Some(reason) = &self.unavailable_reason {
            api_reject!(StatusCode::CONFLICT, "{reason}");
        }
        if self.running.swap(true, Ordering::SeqCst) {
            api_reject!(StatusCode::CONFLICT, "已有一次二进制构建在进行，请等待其结束");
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
            .join(if cfg!(windows) { "kych-net.exe" } else { "kych-net" });
        let mut log = String::new();

        let output = run_command(
            build_command(cargo, &self.source_dir, &host),
            remaining(deadline)?,
        )
        .await?;
        append_output(&mut log, &output);
        if !output.status.success() {
            bail!("cargo build 失败（退出码 {}）\n{log}", output.status.code().unwrap_or(-1));
        }
        if !binary.is_file() {
            bail!("编译成功但未找到产物 {}", binary.display());
        }
        tokio::fs::create_dir_all(&self.out_dir).await?;
        let filename = format!("kych-net-{version}-{host}");
        let destination = self.out_dir.join(&filename);
        let temporary = self.out_dir.join(format!(".{filename}.part"));
        let _ = tokio::fs::remove_file(&temporary).await;
        tokio::fs::copy(&binary, &temporary).await?;
        set_executable(&temporary).await?;
        let sha256 = file_sha256(&temporary).await?;
        let size = tokio::fs::metadata(&temporary).await?.len();
        tokio::fs::rename(&temporary, &destination).await?;

        let artifact = ServerArtifact {
            filename,
            version,
            target: host,
            size,
            sha256,
            built_at: Utc::now().timestamp(),
        };
        let filename = artifact.filename.clone();
        let previous = self.artifact.lock().await.replace(artifact);
        if let Some(previous) = previous {
            if previous.filename != filename {
                if let Err(error) = tokio::fs::remove_file(self.out_dir.join(previous.filename)).await {
                    tracing::warn!(%error, "清理旧的服务端二进制失败");
                }
            }
        }
        self.finish(Some(0), log).await;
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
    use std::os::unix::process::CommandExt;
    command.env_clear();
    command.process_group(0);
    for key in ["PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME", "TMPDIR", "CARGO_TARGET_DIR"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
}

async fn run_command(mut command: Command, timeout: Duration) -> Result<std::process::Output> {
    let mut child = command.spawn().context("命令启动失败")?;
    let process_id = child.id();
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(output) => output.context("读取命令输出失败"),
        Err(_) => {
            if let Some(process_id) = process_id {
                // 超时必须连同 rustc、构建脚本等子进程一起终止，避免下一轮构建与残留编译并发。
                let result = unsafe { libc::kill(-(process_id as i32), libc::SIGKILL) };
                if result != 0 {
                    tracing::warn!(process_id, "终止超时构建进程组失败");
                }
            }
            bail!("命令执行超时")
        }
    }
}

fn remaining(deadline: Instant) -> Result<Duration> {
    deadline.checked_duration_since(Instant::now()).context("二进制构建超时")
}

async fn host_target(rustc: &Path, deadline: Instant) -> Result<String> {
    let mut command = Command::new(rustc);
    command.arg("-vV").stdin(Stdio::null()).kill_on_drop(true);
    isolate_environment(&mut command);
    let output = run_command(command, remaining(deadline)?).await?;
    if !output.status.success() {
        bail!("rustc -vV 失败: {}", String::from_utf8_lossy(&output.stderr));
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

async fn cargo_metadata(cargo: &Path, source_dir: &Path, deadline: Instant) -> Result<CargoMetadata> {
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
        bail!("读取 Cargo 元数据失败: {}", String::from_utf8_lossy(&output.stderr));
    }
    serde_json::from_slice(&output.stdout).context("解析 Cargo 元数据失败")
}

fn append_output(log: &mut String, output: &std::process::Output) {
    log.push_str(&String::from_utf8_lossy(&output.stdout));
    log.push_str(&String::from_utf8_lossy(&output.stderr));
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

async fn file_sha256(path: &Path) -> Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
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

pub(crate) async fn server_build_status(
    State(state): State<AppState>,
    session: Session,
) -> ApiResult<Json<ServerBuildStatus>> {
    current_admin(&state, &session).await?;
    Ok(Json(state.server_build_ctl.status().await))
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

pub(crate) async fn download_server_build(
    State(state): State<AppState>,
    session: Session,
) -> ApiResult<Response> {
    current_admin(&state, &session).await?;
    let artifact = state
        .server_build_ctl
        .artifact
        .lock()
        .await
        .clone()
        .ok_or_else(|| ApiError::with_status(StatusCode::NOT_FOUND, "还没有可下载的二进制"))?;
    let path = state.server_build_ctl.out_dir.join(&artifact.filename);
    let metadata = tokio::fs::symlink_metadata(&path).await.map_err(|_| {
        ApiError::with_status(StatusCode::NOT_FOUND, "构建产物已不存在，请重新编译")
    })?;
    if !metadata.is_file() || metadata.is_symlink() {
        api_reject!(StatusCode::NOT_FOUND, "构建产物不可用，请重新编译");
    }
    let file = tokio::fs::File::open(path).await?;
    let stream = futures_util::stream::try_unfold(file, |mut file| async move {
        let mut buffer = vec![0; 64 * 1024];
        let count = file.read(&mut buffer).await?;
        if count == 0 {
            return Ok::<_, std::io::Error>(None);
        }
        Ok(Some((axum::body::Bytes::from(buffer[..count].to_vec()), file)))
    });
    let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{}\"", artifact.filename))
        .context("构建产物文件名不是合法 HTTP 头")?;
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream")),
            (header::CONTENT_DISPOSITION, disposition),
            (header::CONTENT_LENGTH, HeaderValue::from_str(&artifact.size.to_string()).unwrap()),
            (header::CACHE_CONTROL, HeaderValue::from_static("private, no-store")),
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

    #[test]
    fn missing_source_is_reported_without_blocking_startup() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = ServerBuildCtl::new(root.clone(), root.join("out"), 60);
        assert!(!ctl.status.blocking_lock().available);
        assert!(ctl.status.blocking_lock().unavailable_reason.is_some());
        let _ = std::fs::remove_dir_all(root);
    }
}
