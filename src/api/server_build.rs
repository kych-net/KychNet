use anyhow::{bail, Context, Result};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::TryFutureExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read as _;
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
use crate::config::ServerBuildConfig;
use crate::deploy::{
    request_filename, result_filename, valid_artifact_filename, DeploymentRequest,
    DeploymentResult, DeploymentState,
};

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
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    commit: Option<String>,
    #[serde(default)]
    dirty: Option<bool>,
    #[serde(default)]
    build_duration_secs: Option<u64>,
    #[serde(default)]
    deployment_request_id: Option<String>,
}

#[derive(Clone, Serialize)]
struct ServerBuildRecord {
    started_at: i64,
    finished_at: Option<i64>,
    duration_secs: Option<u64>,
    exit_code: Option<i32>,
    tail: String,
}

#[derive(Clone, Default)]
struct SourceRevision {
    branch: Option<String>,
    commit: Option<String>,
    dirty: Option<bool>,
}

#[derive(Serialize)]
pub(crate) struct ServerBuildStatus {
    available: bool,
    unavailable_reason: Option<String>,
    source_dir: String,
    out_dir: String,
    timeout_secs: u64,
    auto_deploy: bool,
    deploy_timeout_secs: u64,
    running: bool,
    step_up_required: bool,
    target: Option<String>,
    artifact: Option<ServerArtifact>,
    deployment: Option<DeploymentResult>,
    last: Option<ServerBuildRecord>,
}

pub(crate) struct ServerBuildCtl {
    source_dir: PathBuf,
    out_dir: PathBuf,
    timeout: Duration,
    cargo: Option<PathBuf>,
    rustc: Option<PathBuf>,
    auto_deploy: bool,
    deploy_timeout: Duration,
    deploy_request_dir: PathBuf,
    deploy_result_dir: PathBuf,
    unavailable_reason: Option<String>,
    running: AtomicBool,
    last: Mutex<Option<ServerBuildRecord>>,
    log: Mutex<Vec<u8>>,
    artifact: Mutex<Option<ServerArtifact>>,
    deployment: Mutex<Option<DeploymentResult>>,
}

impl ServerBuildCtl {
    pub(crate) fn new(config: ServerBuildConfig) -> Self {
        let source_dir = std::fs::canonicalize(&config.source_dir).unwrap_or(config.source_dir);
        let out_dir = std::fs::canonicalize(&config.out_dir).unwrap_or(config.out_dir);
        let mut unavailable_reason = None;
        if source_dir.as_os_str().is_empty() {
            unavailable_reason = Some("SERVER_BUILD_SOURCE_DIR 不能为空".to_string());
        } else if !source_dir.join("Cargo.toml").is_file() {
            unavailable_reason = Some("配置的源码目录中没有 Cargo.toml".to_string());
        } else if out_dir.as_os_str().is_empty() {
            unavailable_reason = Some("SERVER_BUILD_OUT_DIR 不能为空".to_string());
        }
        let cargo = find_program(config.cargo.as_deref(), "cargo");
        if cargo.is_none() && unavailable_reason.is_none() {
            unavailable_reason =
                Some("找不到 cargo，请配置 SERVER_BUILD_CARGO 或 PATH".to_string());
        }
        let rustc = find_program(config.rustc.as_deref(), "rustc");
        if rustc.is_none() && unavailable_reason.is_none() {
            unavailable_reason =
                Some("找不到 rustc，请配置 SERVER_BUILD_RUSTC 或 PATH".to_string());
        }
        let artifact = restore_artifact(&out_dir);
        let deploy_request_dir = out_dir.join("deploy-requests");
        let deploy_result_dir = out_dir.join("deploy-results");
        let pending = artifact
            .as_ref()
            .and_then(|item| pending_request_for_artifact(item, &deploy_request_dir));
        let deployment = restore_deployment(
            &deploy_result_dir,
            artifact.as_ref().map(|item| item.sha256.as_str()),
            pending.as_ref().map(|item| item.id.as_str()),
        )
        .or_else(|| pending.as_ref().map(DeploymentResult::queued));
        Self {
            source_dir,
            out_dir,
            timeout: Duration::from_secs(config.timeout_secs),
            cargo,
            rustc,
            auto_deploy: config.auto_deploy,
            deploy_timeout: Duration::from_secs(config.deploy_timeout_secs),
            deploy_request_dir,
            deploy_result_dir,
            unavailable_reason,
            running: AtomicBool::new(false),
            last: Mutex::new(None),
            log: Mutex::new(Vec::new()),
            artifact: Mutex::new(artifact),
            deployment: Mutex::new(deployment),
        }
    }

    async fn status(&self) -> ServerBuildStatus {
        let artifact = self.artifact.lock().await.clone();
        let mut deployment = self.deployment.lock().await.clone();
        if deployment.as_ref().is_some_and(|item| {
            artifact
                .as_ref()
                .is_none_or(|value| value.sha256 != item.artifact_sha256)
        }) {
            *self.deployment.lock().await = None;
            deployment = None;
        }
        let completed = if deployment
            .as_ref()
            .is_some_and(|item| item.state == DeploymentState::Queued)
        {
            let queued = deployment.as_ref().expect("排队状态已检查");
            match read_deployment_result(&self.deploy_result_dir, &queued.id).await {
                Ok(Some(result)) if result.artifact_sha256 == queued.artifact_sha256 => {
                    Some(result)
                }
                Ok(Some(_)) => Some(failed_deployment(
                    &queued.id,
                    &queued.artifact_sha256,
                    "自动部署结果与本次产物摘要不一致".to_string(),
                )),
                Ok(None) => None,
                Err(error) => {
                    tracing::debug!(%error, "读取自动部署结果失败");
                    None
                }
            }
        } else {
            None
        };
        if let Some(result) = completed {
            self.record_deployment_result(result.clone()).await;
            deployment = Some(result);
        }
        let log = log_text(&self.log.lock().await);
        ServerBuildStatus {
            available: self.unavailable_reason.is_none(),
            unavailable_reason: self.unavailable_reason.clone(),
            source_dir: self.source_dir.display().to_string(),
            out_dir: self.out_dir.display().to_string(),
            timeout_secs: self.timeout.as_secs(),
            auto_deploy: self.auto_deploy,
            deploy_timeout_secs: self.deploy_timeout.as_secs(),
            running: self.running.load(Ordering::SeqCst),
            step_up_required: false,
            target: artifact.as_ref().map(|item| item.target.clone()),
            artifact,
            deployment,
            last: self.last.lock().await.clone().map(|mut record| {
                record.tail = log;
                record
            }),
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
            status.deployment = None;
            if let Some(last) = status.last.as_mut() {
                last.tail.clear();
            }
        }
        Ok(status)
    }

    pub(crate) fn spawn_recovery(self: Arc<Self>) {
        tokio::spawn(async move {
            let Some(request) = self.pending_deployment_request().await else {
                return;
            };
            match read_deployment_result(&self.deploy_result_dir, &request.id).await {
                Ok(Some(result)) if result.artifact_sha256 == request.sha256 => {
                    self.record_deployment_result(result).await;
                    return;
                }
                Ok(Some(_)) => {
                    let result = failed_deployment(
                        &request.id,
                        &request.sha256,
                        "自动部署结果与本次产物摘要不一致".to_string(),
                    );
                    self.record_deployment_result(result).await;
                    return;
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::debug!(%error, "读取自动部署结果失败");
                }
            }
            *self.deployment.lock().await = Some(DeploymentResult::queued(&request));
            if let Err(error) = self.submit_deployment(&request).await {
                let message = format!("自动部署请求恢复失败：{error:#}");
                tracing::warn!(%message, "服务端二进制自动部署失败");
                let result = failed_deployment(&request.id, &request.sha256, message);
                self.record_deployment_result(result).await;
                return;
            }
            self.wait_for_deployment(&request, None).await;
        });
    }

    async fn pending_deployment_request(&self) -> Option<DeploymentRequest> {
        let artifact = self.artifact.lock().await.clone();
        pending_request_for_artifact(artifact.as_ref()?, &self.deploy_request_dir)
    }

    async fn record_deployment_result(&self, result: DeploymentResult) {
        let mut current = self.deployment.lock().await;
        if current.as_ref().is_some_and(|item| {
            item.id == result.id && item.artifact_sha256 == result.artifact_sha256
        }) {
            *current = Some(result.clone());
        }
        drop(current);
        self.clear_deployment_intent(&result.id, &result.artifact_sha256)
            .await;
    }

    async fn clear_deployment_intent(&self, id: &str, sha256: &str) {
        let mut current = self.artifact.lock().await;
        let Some(artifact) = current.as_ref() else {
            return;
        };
        if artifact.sha256 != sha256
            || artifact
                .deployment_request_id
                .as_deref()
                .is_none_or(|value| value != id)
        {
            return;
        }
        let mut updated = artifact.clone();
        updated.deployment_request_id = None;
        if let Err(error) = persist_artifact(&self.out_dir, &updated).await {
            tracing::warn!(%error, "清理自动部署意图失败");
            return;
        }
        *current = Some(updated);
    }

    pub(crate) async fn start(self: &Arc<Self>, user_id: Uuid) -> ApiResult<ServerBuildStatus> {
        if let Some(reason) = &self.unavailable_reason {
            api_reject!(StatusCode::CONFLICT, "{reason}");
        }
        let deployment = self.deployment.lock().await.clone();
        if deployment
            .as_ref()
            .is_some_and(|item| item.state == DeploymentState::Queued)
        {
            api_reject!(StatusCode::CONFLICT, "自动部署结果尚未确认，请稍后重试");
        }
        if let Some(request) = self.pending_deployment_request().await {
            let settled = deployment.as_ref().is_some_and(|item| {
                item.id == request.id
                    && item.artifact_sha256 == request.sha256
                    && item.state != DeploymentState::Queued
            });
            if !settled {
                api_reject!(StatusCode::CONFLICT, "已有一次自动部署在进行，请等待其结束");
            }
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
            duration_secs: None,
            exit_code: None,
            tail: String::new(),
        });
        *self.log.lock().await = Vec::new();
        *self.deployment.lock().await = None;
        let ctl = Arc::clone(self);
        tokio::spawn(async move {
            let user_label = user_id.to_string();
            if let Err(error) = ctl.execute().await {
                tracing::warn!(%user_label, error = %format_args!("{error:#}"), "服务端二进制构建失败");
                ctl.finish(None, format!("\n{error:#}")).await;
            }
        });
        Ok(self.status().await)
    }

    async fn execute(&self) -> Result<()> {
        let deadline = Instant::now() + self.timeout;
        let cargo = self.cargo.as_ref().context("cargo 不可用")?;
        let rustc = self.rustc.as_ref().context("rustc 不可用")?;
        let revision = source_revision(&self.source_dir, deadline).await;
        self.append_log(&format!(
            "源码分支：{} · 提交：{} · 工作区：{}\n",
            revision
                .branch
                .as_deref()
                .unwrap_or("（非 Git 仓库或游离 HEAD）"),
            revision.commit.as_deref().unwrap_or("未知"),
            match revision.dirty {
                Some(false) => "干净",
                Some(true) => "有未提交改动",
                None => "未知",
            }
        ))
        .await;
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
        let build_started = Instant::now();
        let (status, _) = run_build_command(
            build_command(cargo, &self.source_dir, &host),
            remaining(deadline)?,
            &self.log,
        )
        .await?;
        let build_duration_secs = build_started.elapsed().as_secs();
        if !status.success() {
            bail!("cargo build 失败（退出码 {}）", status.code().unwrap_or(-1));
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

        let built_at = Utc::now().timestamp();
        let request = self.auto_deploy.then(|| DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: filename.clone(),
            size,
            sha256: sha256.clone(),
            requested_at: built_at,
        });
        let artifact = ServerArtifact {
            filename,
            version,
            target: host,
            size,
            sha256,
            built_at,
            branch: revision.branch,
            commit: revision.commit,
            dirty: revision.dirty,
            build_duration_secs: Some(build_duration_secs),
            deployment_request_id: request.as_ref().map(|item| item.id.clone()),
        };
        if let Err(error) = persist_artifact(&self.out_dir, &artifact).await {
            let _ = tokio::fs::remove_file(&destination).await;
            return Err(error);
        }
        let mut current = self.artifact.lock().await;
        let previous = current.replace(artifact);
        drop(current);
        drop(temporary_guard);
        let deployment_log = if let Some(request) = request {
            self.deploy_artifact(&request, previous).await
        } else {
            self.remove_previous_artifact(previous).await;
            String::new()
        };
        self.finish(Some(0), deployment_log).await;
        Ok(())
    }

    async fn remove_previous_artifact(&self, previous: Option<ServerArtifact>) {
        if let Some(previous) = previous {
            if let Err(error) = tokio::fs::remove_file(self.out_dir.join(previous.filename)).await {
                tracing::warn!(%error, "清理旧的服务端二进制失败");
            }
        }
    }

    async fn deploy_artifact(
        &self,
        request: &DeploymentRequest,
        previous: Option<ServerArtifact>,
    ) -> String {
        *self.deployment.lock().await = Some(DeploymentResult::queued(request));
        if let Err(error) = self.submit_deployment(request).await {
            let message = format!("自动部署请求提交失败：{error:#}");
            tracing::warn!(%message, "服务端二进制自动部署失败");
            let result = failed_deployment(&request.id, &request.sha256, message.clone());
            self.record_deployment_result(result).await;
            self.remove_previous_artifact(previous).await;
            return format!("\n{message}\n");
        }

        self.remove_previous_artifact(previous).await;
        self.wait_for_deployment(request, Some(self.deploy_timeout))
            .await
    }

    async fn wait_for_deployment(
        &self,
        request: &DeploymentRequest,
        timeout: Option<Duration>,
    ) -> String {
        let deadline = timeout.map(|value| Instant::now() + value);
        loop {
            match read_deployment_result(&self.deploy_result_dir, &request.id).await {
                Ok(Some(result)) if result.artifact_sha256 == request.sha256 => {
                    let message = format!(
                        "\n自动部署{}：{}\n",
                        deployment_state_label(result.state),
                        result.message
                    );
                    if !matches!(result.state, DeploymentState::Succeeded) {
                        tracing::warn!(%message, "服务端二进制自动部署未成功");
                    }
                    self.record_deployment_result(result).await;
                    return message;
                }
                Ok(Some(_)) => {
                    let message = "\n自动部署结果与本次产物摘要不一致\n".to_string();
                    let result = failed_deployment(&request.id, &request.sha256, message.clone());
                    self.record_deployment_result(result).await;
                    return message;
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::debug!(%error, "读取自动部署结果失败");
                }
            }
            if deadline.is_some_and(|value| Instant::now() >= value) {
                let message = format!(
                    "\n自动部署等待超时（{} 秒），请检查 kych-net-deploy.service\n",
                    timeout.unwrap_or_default().as_secs()
                );
                *self.deployment.lock().await = Some(DeploymentResult {
                    id: request.id.clone(),
                    artifact_sha256: request.sha256.clone(),
                    state: DeploymentState::Queued,
                    message: message.clone(),
                    finished_at: None,
                });
                return message;
            }
            let delay = deadline
                .map(|value| {
                    Duration::from_millis(500).min(value.saturating_duration_since(Instant::now()))
                })
                .unwrap_or(Duration::from_millis(500));
            tokio::time::sleep(delay).await;
        }
    }

    async fn submit_deployment(&self, request: &DeploymentRequest) -> Result<()> {
        tokio::fs::create_dir_all(&self.deploy_request_dir).await?;
        tokio::fs::create_dir_all(&self.deploy_result_dir).await?;
        let destination = self.deploy_request_dir.join(request_filename(&request.id));
        let temporary = self
            .deploy_request_dir
            .join(format!(".{}.part", request.id));
        let guard = TemporaryFile(temporary.clone());
        tokio::fs::write(&temporary, serde_json::to_vec_pretty(request)?).await?;
        tokio::fs::rename(&temporary, &destination).await?;
        drop(guard);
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

    async fn append_log(&self, text: &str) {
        let mut log = self.log.lock().await;
        log.extend_from_slice(text.as_bytes());
        truncate_bytes(&mut log, LOG_TAIL_BYTES);
    }

    async fn finish(&self, exit_code: Option<i32>, suffix: String) {
        self.append_log(&suffix).await;
        let finished_at = Utc::now().timestamp();
        let mut last = self.last.lock().await;
        if let Some(record) = last.as_mut() {
            record.finished_at = Some(finished_at);
            record.duration_secs = Some((finished_at - record.started_at).max(0) as u64);
            record.exit_code = exit_code;
            record.tail = log_text(&self.log.lock().await);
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

fn find_program(configured: Option<&Path>, name: &str) -> Option<PathBuf> {
    if let Some(path) = configured {
        return executable_file(path).then(|| path.to_path_buf());
    }
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).find_map(|dir| {
        let candidate = dir.join(name);
        executable_file(&candidate).then_some(candidate)
    })
}

fn executable_file(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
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
    log: &Mutex<Vec<u8>>,
) -> Result<(std::process::ExitStatus, String)> {
    let mut child = ProcessGuard::new(command.spawn().context("命令启动失败")?);
    let stdout = child.child.stdout.take().context("无法读取构建标准输出")?;
    let stderr = child.child.stderr.take().context("无法读取构建标准错误")?;
    let result = tokio::time::timeout(timeout, async {
        let (_, _, status) = tokio::try_join!(
            read_live_tail(stdout, log),
            read_live_tail(stderr, log),
            child.child.wait().map_err(anyhow::Error::from),
        )?;
        let text = log_text(log.lock().await.as_slice());
        Ok::<_, anyhow::Error>((status, text))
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

async fn read_live_tail(mut reader: impl AsyncReadExt + Unpin, log: &Mutex<Vec<u8>>) -> Result<()> {
    let mut buffer = [0_u8; 8192];
    loop {
        let count = reader.read(&mut buffer).await?;
        if count == 0 {
            return Ok(());
        }
        let mut log = log.lock().await;
        log.extend_from_slice(&buffer[..count]);
        truncate_bytes(&mut log, LOG_TAIL_BYTES);
    }
}

fn truncate_bytes(output: &mut Vec<u8>, limit: usize) {
    let overflow = output.len().saturating_sub(limit);
    if overflow > 0 {
        output.drain(..overflow);
    }
}

fn log_text(log: &[u8]) -> String {
    String::from_utf8_lossy(log).into_owned()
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

async fn source_revision(source_dir: &Path, deadline: Instant) -> SourceRevision {
    async fn git_output(source_dir: &Path, args: &[&str], deadline: Instant) -> Option<String> {
        let mut command = Command::new("git");
        command
            .arg("-C")
            .arg(source_dir)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        isolate_environment(&mut command);
        let output = run_command(command, remaining(deadline).ok()?).await.ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
    }

    let branch = git_output(source_dir, &["rev-parse", "--abbrev-ref", "HEAD"], deadline)
        .await
        .filter(|value| value != "HEAD");
    let commit = git_output(source_dir, &["rev-parse", "HEAD"], deadline).await;
    let dirty = git_output(source_dir, &["status", "--porcelain"], deadline)
        .await
        .map(|value| !value.is_empty());
    SourceRevision {
        branch,
        commit,
        dirty,
    }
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

fn restore_artifact(out_dir: &Path) -> Option<ServerArtifact> {
    let metadata = out_dir.join(ARTIFACT_METADATA_FILE);
    let artifact = std::fs::read(&metadata)
        .ok()
        .and_then(|data| serde_json::from_slice::<ServerArtifact>(&data).ok())
        .filter(|item| valid_artifact_filename(&item.filename))
        .filter(|item| {
            item.deployment_request_id
                .as_ref()
                .is_none_or(|id| Uuid::parse_str(id).is_ok())
        })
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

fn pending_request_for_artifact(
    artifact: &ServerArtifact,
    request_dir: &Path,
) -> Option<DeploymentRequest> {
    if let Some(id) = artifact.deployment_request_id.as_deref() {
        if Uuid::parse_str(id).is_err() {
            return None;
        }
        return Some(DeploymentRequest {
            id: id.to_string(),
            filename: artifact.filename.clone(),
            size: artifact.size,
            sha256: artifact.sha256.clone(),
            requested_at: artifact.built_at,
        });
    }
    restore_pending_request(artifact, request_dir)
}

fn restore_pending_request(
    artifact: &ServerArtifact,
    request_dir: &Path,
) -> Option<DeploymentRequest> {
    let entries = std::fs::read_dir(request_dir).ok()?;
    entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            let id = name.strip_suffix(".json")?;
            if Uuid::parse_str(id).is_err() {
                return None;
            }
            let metadata = std::fs::symlink_metadata(entry.path()).ok()?;
            if !metadata.is_file() || metadata.is_symlink() || metadata.len() > 64 * 1024 {
                return None;
            }
            let file = std::fs::File::open(entry.path()).ok()?;
            let mut data = Vec::new();
            file.take(64 * 1024).read_to_end(&mut data).ok()?;
            let request = serde_json::from_slice::<DeploymentRequest>(&data).ok()?;
            request.validate().ok()?;
            if request.id != id
                || request.filename != artifact.filename
                || request.size != artifact.size
                || request.sha256 != artifact.sha256
            {
                return None;
            }
            Some(request)
        })
        .max_by_key(|request| request.requested_at)
}

fn restore_deployment(
    result_dir: &Path,
    expected_sha256: Option<&str>,
    expected_id: Option<&str>,
) -> Option<DeploymentResult> {
    let entries = std::fs::read_dir(result_dir).ok()?;
    entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            let id = name.strip_prefix("deploy-result-")?.strip_suffix(".json")?;
            if Uuid::parse_str(id).is_err() {
                return None;
            }
            let file = std::fs::File::open(entry.path()).ok()?;
            let mut data = Vec::new();
            file.take(64 * 1024).read_to_end(&mut data).ok()?;
            let result = serde_json::from_slice::<DeploymentResult>(&data).ok()?;
            result.validate().ok()?;
            if result.id != id
                || expected_sha256.is_some_and(|value| result.artifact_sha256 != value)
                || expected_id.is_some_and(|value| result.id != value)
            {
                return None;
            }
            Some(result)
        })
        .max_by_key(|result| result.finished_at)
}

async fn read_deployment_result(result_dir: &Path, id: &str) -> Result<Option<DeploymentResult>> {
    let path = result_dir.join(result_filename(id));
    let metadata = match tokio::fs::symlink_metadata(&path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.is_symlink() || metadata.len() > 64 * 1024 {
        anyhow::bail!("部署结果文件不合法");
    }
    let data = tokio::fs::read(&path).await?;
    let result = serde_json::from_slice::<DeploymentResult>(&data)?;
    result.validate()?;
    if result.id != id {
        anyhow::bail!("部署结果 ID 不匹配");
    }
    Ok(Some(result))
}

fn failed_deployment(id: &str, sha256: &str, message: String) -> DeploymentResult {
    DeploymentResult {
        id: id.to_string(),
        artifact_sha256: sha256.to_string(),
        state: DeploymentState::Failed,
        message,
        finished_at: Some(Utc::now().timestamp()),
    }
}

fn deployment_state_label(state: crate::deploy::DeploymentState) -> &'static str {
    match state {
        crate::deploy::DeploymentState::Queued => "已排队",
        crate::deploy::DeploymentState::Succeeded => "成功",
        crate::deploy::DeploymentState::Failed => "失败",
        crate::deploy::DeploymentState::RolledBack => "失败并已回滚",
    }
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
        let ctl = ServerBuildCtl::new(ServerBuildConfig {
            source_dir: root.clone(),
            out_dir: root.join("out"),
            ..ServerBuildConfig::default()
        });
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
        let rustc = find_program(None, "rustc").expect("测试环境需要 rustc");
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
    async fn live_log_is_bounded_and_available_build_command_finishes() {
        let log = Mutex::new(Vec::new());
        read_live_tail(&vec![b'x'; LOG_TAIL_BYTES + 8192][..], &log)
            .await
            .unwrap();
        assert_eq!(log.lock().await.len(), LOG_TAIL_BYTES);

        let mut command = Command::new("sh");
        command
            .args(["-c", "printf first; printf second >&2"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (status, text) = run_build_command(command, Duration::from_secs(5), &log)
            .await
            .unwrap();
        assert!(status.success());
        assert!(text.contains("first"));
        assert!(text.contains("second"));
    }

    #[tokio::test]
    async fn source_revision_reads_the_current_git_commit() {
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let revision = source_revision(&source, Instant::now() + Duration::from_secs(5)).await;
        let commit = revision.commit.expect("当前工作区应能读取 Git 提交");
        assert!(commit.len() == 40 || commit.len() == 64);
        assert!(commit.bytes().all(|byte| byte.is_ascii_hexdigit()));
        if let Some(branch) = revision.branch {
            assert!(!branch.is_empty());
            assert_ne!(branch, "HEAD");
        }
        assert!(revision.dirty.is_some());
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
            branch: Some("main".into()),
            commit: Some("a".repeat(40)),
            dirty: Some(false),
            build_duration_secs: Some(12),
            deployment_request_id: None,
        };
        std::fs::write(root.join(&artifact.filename), b"test").unwrap();
        std::fs::write(root.join("kych-net-stale"), b"stale").unwrap();
        persist_artifact(&root, &artifact).await.unwrap();
        assert_eq!(restore_artifact(&root), Some(artifact.clone()));
        assert!(!root.join("kych-net-stale").exists());
        let mut legacy = serde_json::to_value(&artifact).unwrap();
        for field in [
            "branch",
            "commit",
            "dirty",
            "build_duration_secs",
            "deployment_request_id",
        ] {
            legacy.as_object_mut().unwrap().remove(field);
        }
        std::fs::write(
            root.join(ARTIFACT_METADATA_FILE),
            serde_json::to_vec(&legacy).unwrap(),
        )
        .unwrap();
        let mut legacy_artifact = artifact.clone();
        legacy_artifact.branch = None;
        legacy_artifact.commit = None;
        legacy_artifact.dirty = None;
        legacy_artifact.build_duration_secs = None;
        legacy_artifact.deployment_request_id = None;
        assert_eq!(restore_artifact(&root), Some(legacy_artifact));
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn deployment_request_is_written_as_a_complete_json_file() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = ServerBuildCtl::new(ServerBuildConfig {
            source_dir: root.clone(),
            out_dir: root.join("out"),
            auto_deploy: true,
            ..ServerBuildConfig::default()
        });
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact_filename("0.4.0", "x86_64-unknown-linux-gnu"),
            size: 4,
            sha256: "0".repeat(64),
            requested_at: 1,
        };
        ctl.submit_deployment(&request).await.unwrap();
        let path = ctl.deploy_request_dir.join(request_filename(&request.id));
        let saved: DeploymentRequest =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(saved, request);
        assert_eq!(
            std::fs::read_dir(ctl.deploy_request_dir).unwrap().count(),
            1
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn deployment_result_is_restored_and_bound_to_its_request() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let result_dir = root.join("deploy-results");
        std::fs::create_dir_all(&result_dir).unwrap();
        let result = DeploymentResult {
            id: Uuid::new_v4().to_string(),
            artifact_sha256: "a".repeat(64),
            state: crate::deploy::DeploymentState::Succeeded,
            message: "已通过健康检查".to_string(),
            finished_at: Some(2),
        };
        std::fs::write(
            result_dir.join(result_filename(&result.id)),
            serde_json::to_vec(&result).unwrap(),
        )
        .unwrap();
        assert_eq!(
            restore_deployment(&result_dir, Some(&result.artifact_sha256), Some(&result.id)),
            Some(result.clone())
        );
        assert_eq!(
            read_deployment_result(&result_dir, &result.id)
                .await
                .unwrap(),
            Some(result)
        );
        assert!(
            read_deployment_result(&result_dir, &Uuid::new_v4().to_string())
                .await
                .unwrap()
                .is_none()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn deployment_recovery_observes_a_result_written_after_restart() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let out_dir = root.join("out");
        std::fs::create_dir_all(&out_dir).unwrap();
        let artifact = ServerArtifact {
            filename: artifact_filename("0.4.0", "x86_64-unknown-linux-gnu"),
            version: "0.4.0".to_string(),
            target: "x86_64-unknown-linux-gnu".to_string(),
            size: 4,
            sha256: "a".repeat(64),
            built_at: 1,
            branch: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            deployment_request_id: None,
        };
        std::fs::write(out_dir.join(&artifact.filename), b"test").unwrap();
        persist_artifact(&out_dir, &artifact).await.unwrap();
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact.filename.clone(),
            size: artifact.size,
            sha256: artifact.sha256.clone(),
            requested_at: 2,
        };
        let request_dir = out_dir.join("deploy-requests");
        std::fs::create_dir_all(&request_dir).unwrap();
        std::fs::write(
            request_dir.join(request_filename(&request.id)),
            serde_json::to_vec(&request).unwrap(),
        )
        .unwrap();
        let ctl = Arc::new(ServerBuildCtl::new(ServerBuildConfig {
            source_dir: root.clone(),
            out_dir: out_dir.clone(),
            auto_deploy: true,
            ..ServerBuildConfig::default()
        }));
        assert_eq!(
            ctl.status().await.deployment,
            Some(DeploymentResult::queued(&request))
        );

        let result_dir = out_dir.join("deploy-results");
        std::fs::create_dir_all(&result_dir).unwrap();
        let result = DeploymentResult {
            id: request.id.clone(),
            artifact_sha256: request.sha256.clone(),
            state: DeploymentState::Succeeded,
            message: "已通过健康检查".to_string(),
            finished_at: Some(3),
        };
        let writer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            std::fs::write(
                result_dir.join(result_filename(&result.id)),
                serde_json::to_vec(&result).unwrap(),
            )
            .unwrap();
        });
        ctl.clone().spawn_recovery();
        let deployment = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let deployment = ctl.deployment.lock().await.clone();
                if deployment
                    .as_ref()
                    .is_some_and(|item| item.state == DeploymentState::Succeeded)
                {
                    break deployment;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(deployment.as_ref().unwrap().id, request.id);
        writer.await.unwrap();
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn persisted_deployment_intent_restores_a_missing_request_and_clears_on_completion() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let out_dir = root.join("out");
        std::fs::create_dir_all(&out_dir).unwrap();
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact_filename("0.4.0", "x86_64-unknown-linux-gnu"),
            size: 4,
            sha256: "a".repeat(64),
            requested_at: 1,
        };
        let artifact = ServerArtifact {
            filename: request.filename.clone(),
            version: "0.4.0".to_string(),
            target: "x86_64-unknown-linux-gnu".to_string(),
            size: request.size,
            sha256: request.sha256.clone(),
            built_at: request.requested_at,
            branch: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            deployment_request_id: Some(request.id.clone()),
        };
        std::fs::write(out_dir.join(&artifact.filename), b"test").unwrap();
        persist_artifact(&out_dir, &artifact).await.unwrap();
        let request_path = out_dir
            .join("deploy-requests")
            .join(request_filename(&request.id));
        assert!(!request_path.exists());

        let ctl = Arc::new(ServerBuildCtl::new(ServerBuildConfig {
            source_dir: root.clone(),
            out_dir: out_dir.clone(),
            auto_deploy: true,
            ..ServerBuildConfig::default()
        }));
        assert_eq!(
            ctl.status().await.deployment,
            Some(DeploymentResult::queued(&request))
        );
        ctl.clone().spawn_recovery();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !request_path.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let saved: DeploymentRequest =
            serde_json::from_slice(&std::fs::read(&request_path).unwrap()).unwrap();
        assert_eq!(saved, request);

        let result = DeploymentResult {
            id: request.id.clone(),
            artifact_sha256: request.sha256.clone(),
            state: DeploymentState::Succeeded,
            message: "已通过健康检查".to_string(),
            finished_at: Some(2),
        };
        std::fs::write(
            out_dir
                .join("deploy-results")
                .join(result_filename(&result.id)),
            serde_json::to_vec(&result).unwrap(),
        )
        .unwrap();
        let deployment = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let deployment = ctl.deployment.lock().await.clone();
                if deployment
                    .as_ref()
                    .is_some_and(|item| item.state == DeploymentState::Succeeded)
                {
                    break deployment;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(deployment, Some(result));
        let saved: ServerArtifact =
            serde_json::from_slice(&std::fs::read(out_dir.join(ARTIFACT_METADATA_FILE)).unwrap())
                .unwrap();
        assert_eq!(saved.deployment_request_id, None);
        std::fs::remove_file(&request_path).unwrap();
        assert!(ctl.pending_deployment_request().await.is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn timed_out_deployment_stays_queued_and_status_reads_the_later_result() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = Arc::new(ServerBuildCtl::new(ServerBuildConfig {
            source_dir: PathBuf::from("."),
            out_dir: root.join("out"),
            auto_deploy: true,
            ..ServerBuildConfig::default()
        }));
        let artifact = ServerArtifact {
            filename: artifact_filename("0.4.0", "x86_64-unknown-linux-gnu"),
            version: "0.4.0".to_string(),
            target: "x86_64-unknown-linux-gnu".to_string(),
            size: 4,
            sha256: "a".repeat(64),
            built_at: 1,
            branch: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            deployment_request_id: None,
        };
        *ctl.artifact.lock().await = Some(artifact.clone());
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact.filename,
            size: artifact.size,
            sha256: artifact.sha256.clone(),
            requested_at: 1,
        };
        ctl.submit_deployment(&request).await.unwrap();
        let message = ctl
            .wait_for_deployment(&request, Some(Duration::ZERO))
            .await;
        assert!(message.contains("等待超时"));
        let queued = ctl.status().await.deployment.unwrap();
        assert_eq!(queued.state, DeploymentState::Queued);
        assert_eq!(queued.finished_at, None);
        let error = ctl
            .start(Uuid::new_v4())
            .await
            .err()
            .expect("排队部署应拒绝新构建");
        assert!(format!("{:#}", error.error).contains("结果尚未确认"));
        assert!(!ctl.status().await.running);

        let result = DeploymentResult {
            id: request.id,
            artifact_sha256: request.sha256,
            state: DeploymentState::RolledBack,
            message: "已恢复旧版本".to_string(),
            finished_at: Some(2),
        };
        std::fs::write(
            ctl.deploy_result_dir.join(result_filename(&result.id)),
            serde_json::to_vec(&result).unwrap(),
        )
        .unwrap();
        assert_eq!(ctl.status().await.deployment, Some(result));
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn settled_deployment_with_a_stale_intent_does_not_block_the_running_build_guard() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = Arc::new(ServerBuildCtl::new(ServerBuildConfig {
            source_dir: PathBuf::from("."),
            out_dir: root.join("out"),
            auto_deploy: true,
            ..ServerBuildConfig::default()
        }));
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact_filename("0.4.0", "x86_64-unknown-linux-gnu"),
            size: 4,
            sha256: "a".repeat(64),
            requested_at: 1,
        };
        *ctl.artifact.lock().await = Some(ServerArtifact {
            filename: request.filename.clone(),
            version: "0.4.0".to_string(),
            target: "x86_64-unknown-linux-gnu".to_string(),
            size: request.size,
            sha256: request.sha256.clone(),
            built_at: request.requested_at,
            branch: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            deployment_request_id: Some(request.id.clone()),
        });
        *ctl.deployment.lock().await = Some(DeploymentResult {
            id: request.id.clone(),
            artifact_sha256: request.sha256.clone(),
            state: DeploymentState::Succeeded,
            message: "已通过健康检查".to_string(),
            finished_at: Some(2),
        });
        std::fs::create_dir_all(&ctl.deploy_request_dir).unwrap();
        std::fs::write(
            ctl.deploy_request_dir.join(request_filename(&request.id)),
            serde_json::to_vec(&request).unwrap(),
        )
        .unwrap();
        ctl.running.store(true, Ordering::SeqCst);
        let error = ctl
            .start(Uuid::new_v4())
            .await
            .err()
            .expect("已终态的部署意图不应阻止运行状态检查");
        assert!(format!("{:#}", error.error).contains("二进制构建在进行"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pending_request_is_matched_to_the_current_artifact() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let request_dir = root.join("deploy-requests");
        std::fs::create_dir_all(&request_dir).unwrap();
        let artifact = ServerArtifact {
            filename: artifact_filename("0.4.0", "x86_64-unknown-linux-gnu"),
            version: "0.4.0".to_string(),
            target: "x86_64-unknown-linux-gnu".to_string(),
            size: 4,
            sha256: "a".repeat(64),
            built_at: 1,
            branch: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            deployment_request_id: None,
        };
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact.filename.clone(),
            size: artifact.size,
            sha256: artifact.sha256.clone(),
            requested_at: 2,
        };
        std::fs::write(
            request_dir.join(request_filename(&request.id)),
            serde_json::to_vec(&request).unwrap(),
        )
        .unwrap();
        let mut stale = request.clone();
        stale.id = Uuid::new_v4().to_string();
        stale.requested_at = 3;
        stale.sha256 = "b".repeat(64);
        std::fs::write(
            request_dir.join(request_filename(&stale.id)),
            serde_json::to_vec(&stale).unwrap(),
        )
        .unwrap();
        assert_eq!(
            restore_pending_request(&artifact, &request_dir),
            Some(request)
        );
        let _ = std::fs::remove_dir_all(root);
    }
}
