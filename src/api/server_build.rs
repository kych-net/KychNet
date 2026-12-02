use anyhow::{bail, Context, Result};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::TryFutureExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Read as _;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::*;
use crate::config::ServerBuildConfig;
use crate::deploy::{
    request_filename, result_filename, valid_artifact_filename, valid_frontend_filename,
    DeployFrontend, DeploymentRequest, DeploymentResult, DeploymentState,
};
use crate::git::worktree;

const LOG_TAIL_BYTES: usize = 8192;
const COMMAND_OUTPUT_LIMIT: usize = 1024 * 1024;
const MIN_FREE_DISK_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const ARTIFACT_METADATA_FILE: &str = ".server-build-artifact.json";

/// 构建/部署范围：前后端可以分别更新。
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum BuildScope {
    #[default]
    All,
    Backend,
    Frontends,
}

impl BuildScope {
    fn backend(self) -> bool {
        self != Self::Frontends
    }
    fn frontends(self) -> bool {
        self != Self::Backend
    }
    fn label(self) -> &'static str {
        match self {
            Self::All => "前后端",
            Self::Backend => "仅后端",
            Self::Frontends => "仅前端",
        }
    }
}
const MAX_FRONTEND_ARCHIVE_BYTES: u64 = 100 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct FrontendArtifact {
    name: String,
    filename: String,
    size: u64,
    sha256: String,
    build_duration_secs: Option<u64>,
}

impl FrontendArtifact {
    fn deployment(&self) -> DeployFrontend {
        DeployFrontend {
            name: self.name.clone(),
            filename: self.filename.clone(),
            size: self.size,
            sha256: self.sha256.clone(),
        }
    }
}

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
    repository: Option<String>,
    #[serde(default)]
    commit: Option<String>,
    #[serde(default)]
    dirty: Option<bool>,
    #[serde(default)]
    build_duration_secs: Option<u64>,
    #[serde(default)]
    total_duration_secs: Option<u64>,
    #[serde(default)]
    frontends: Vec<FrontendArtifact>,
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

struct PinnedSnapshot {
    path: PathBuf,
    repository: String,
    branch: String,
    commit: String,
    _guard: TemporaryDirectory,
}

#[derive(Serialize)]
pub(crate) struct ServerBuildStatus {
    available: bool,
    unavailable_reason: Option<String>,
    backend_ready: bool,
    frontends_ready: bool,
    source_repo: String,
    source_branch: String,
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
    /// 排队中的部署请求：组件范围以它为准（产物元数据是合并后的全量）。
    request: Option<DeploymentRequest>,
    last: Option<ServerBuildRecord>,
}

pub(crate) struct ServerBuildCtl {
    default_project_slug: String,
    work_dir: PathBuf,
    pool: PgPool,
    lfs_root: PathBuf,
    out_dir: PathBuf,
    timeout: Duration,
    cargo: Option<PathBuf>,
    rustc: Option<PathBuf>,
    node: Option<PathBuf>,
    pnpm: Option<PathBuf>,
    pnpm_store_dir: PathBuf,
    auto_deploy: bool,
    deploy_timeout: Duration,
    deploy_request_dir: PathBuf,
    deploy_result_dir: PathBuf,
    unavailable_reason: Option<String>,
    running: Arc<AtomicBool>,
    active_source: Mutex<Option<(String, String)>>,
    last: Mutex<Option<ServerBuildRecord>>,
    log: Mutex<Vec<u8>>,
    artifact: Mutex<Option<ServerArtifact>>,
    deployment: Mutex<Option<DeploymentResult>>,
}

impl ServerBuildCtl {
    pub(crate) fn new(config: ServerBuildConfig) -> Self {
        let pool = PgPool::connect_lazy("postgres://postgres:unused@127.0.0.1:5432/unused")
            .expect("测试用延迟数据库连接地址应合法");
        Self::with_repository(config, pool, PathBuf::from("lfs"))
    }

    pub(crate) fn with_repository(
        config: ServerBuildConfig,
        pool: PgPool,
        lfs_root: PathBuf,
    ) -> Self {
        let out_dir = std::fs::canonicalize(&config.out_dir).unwrap_or(config.out_dir.clone());
        let work_dir = std::fs::canonicalize(&config.work_dir).unwrap_or(config.work_dir);
        let pnpm_store_dir =
            std::fs::canonicalize(&config.pnpm_store_dir).unwrap_or(config.pnpm_store_dir);
        let mut unavailable_reason = None;
        if config.project_slug.trim().is_empty() {
            unavailable_reason = Some("SERVER_BUILD_PROJECT 不能为空".to_string());
        } else if work_dir.as_os_str().is_empty() {
            unavailable_reason = Some("SERVER_BUILD_WORK_DIR 不能为空".to_string());
        } else if out_dir.as_os_str().is_empty() {
            unavailable_reason = Some("SERVER_BUILD_OUT_DIR 不能为空".to_string());
        } else if pnpm_store_dir.as_os_str().is_empty() {
            unavailable_reason = Some("SERVER_BUILD_PNPM_STORE_DIR 不能为空".to_string());
        }
        let cargo = find_program(config.cargo.as_deref(), "cargo");
        let rustc = find_program(config.rustc.as_deref(), "rustc");
        let node = find_program(config.node.as_deref(), "node");
        let pnpm = find_program(config.pnpm.as_deref(), "pnpm");
        // 前后端可分别构建：只要有一条工具链齐备就可用，缺哪条在启动对应范围时拒绝。
        let backend_ready = cargo.is_some() && rustc.is_some();
        let frontends_ready = node.is_some() && pnpm.is_some();
        if !backend_ready && !frontends_ready && unavailable_reason.is_none() {
            unavailable_reason = Some(
                "cargo/rustc 与 node/pnpm 均不可用，请配置 SERVER_BUILD_* 或 PATH".to_string(),
            );
        }
        let artifact = restore_artifact(&out_dir);
        let deploy_request_dir = out_dir.join("deploy-requests");
        let deploy_result_dir = config
            .deploy_result_dir
            .clone()
            .unwrap_or_else(|| out_dir.join("deploy-results"));
        let deploy_result_dir =
            std::fs::canonicalize(&deploy_result_dir).unwrap_or(deploy_result_dir);
        if config.deploy_result_dir.is_some()
            && (deploy_result_dir.as_os_str().is_empty()
                || deploy_result_dir.starts_with(&out_dir)
                || deploy_result_dir.starts_with(&work_dir)
                || deploy_result_dir.starts_with(&pnpm_store_dir))
        {
            unavailable_reason =
                Some("SERVER_BUILD_RESULT_DIR 必须位于服务账号可写的构建目录之外".to_string());
        }
        let pending = artifact
            .as_ref()
            .and_then(|item| {
                pending_request_for_artifact(item, &deploy_request_dir, &deploy_result_dir)
            });
        let deployment = restore_deployment(
            &deploy_result_dir,
            pending.as_ref().map(|item| item.sha256.as_str()),
            pending.as_ref().map(|item| item.id.as_str()),
        )
        .or_else(|| pending.as_ref().map(DeploymentResult::queued));
        Self {
            default_project_slug: config.project_slug,
            work_dir,
            pool,
            lfs_root,
            out_dir,
            timeout: Duration::from_secs(config.timeout_secs),
            cargo,
            rustc,
            node,
            pnpm,
            pnpm_store_dir,
            auto_deploy: config.auto_deploy,
            deploy_timeout: Duration::from_secs(config.deploy_timeout_secs),
            deploy_request_dir,
            deploy_result_dir,
            unavailable_reason,
            running: Arc::new(AtomicBool::new(false)),
            active_source: Mutex::new(None),
            last: Mutex::new(None),
            log: Mutex::new(Vec::new()),
            artifact: Mutex::new(artifact),
            deployment: Mutex::new(deployment),
        }
    }

    async fn status(&self) -> ServerBuildStatus {
        let artifact = self.artifact.lock().await.clone();
        let request = self.pending_deployment_request().await;
        let mut deployment = self.deployment.lock().await.clone();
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
                    "部署结果与本次产物摘要不一致".to_string(),
                )),
                Ok(None) => None,
                Err(error) => {
                    tracing::debug!(%error, "读取部署结果失败");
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
        // 先结算结果再清理：只清与当前 pending 请求不符的排队态；
        // 终态保留供界面展示，已处理请求（文件被 root 归档）不再阻塞构建。
        if deployment.as_ref().is_some_and(|item| {
            item.state == DeploymentState::Queued
                && request
                    .as_ref()
                    .is_none_or(|req| req.id != item.id || req.sha256 != item.artifact_sha256)
        }) {
            *self.deployment.lock().await = None;
            deployment = None;
        }
        let log = log_text(&self.log.lock().await);
        ServerBuildStatus {
            available: self.unavailable_reason.is_none(),
            unavailable_reason: self.unavailable_reason.clone(),
            backend_ready: self.cargo.is_some() && self.rustc.is_some(),
            frontends_ready: self.node.is_some() && self.pnpm.is_some(),
            source_repo: self.default_project_slug.clone(),
            source_branch: "main".to_string(),
            source_dir: self.work_dir.display().to_string(),
            out_dir: self.out_dir.display().to_string(),
            timeout_secs: self.timeout.as_secs(),
            auto_deploy: self.auto_deploy,
            deploy_timeout_secs: self.deploy_timeout.as_secs(),
            running: self.running.load(Ordering::SeqCst),
            step_up_required: false,
            target: artifact.as_ref().map(|item| item.target.clone()),
            artifact,
            deployment,
            request,
            last: self.last.lock().await.clone().map(|mut record| {
                record.tail = log;
                record
            }),
        }
    }

    async fn configured_source(&self) -> Result<(String, String)> {
        let settings = service::get_settings(&self.pool).await?;
        Ok(resolve_build_source(&settings, &self.default_project_slug))
    }

    async fn source_for_status(&self, running: bool) -> Result<(String, String)> {
        if running {
            if let Some(source) = self.active_source.lock().await.clone() {
                return Ok(source);
            }
        }
        self.configured_source().await
    }

    async fn status_for_source(
        &self,
        source_repo: String,
        source_branch: String,
    ) -> ServerBuildStatus {
        let mut status = self.status().await;
        status.source_repo = source_repo;
        status.source_branch = source_branch;
        status
    }

    async fn status_for_session(&self, session: &Session) -> ApiResult<ServerBuildStatus> {
        let auth_at: Option<i64> = session.get("auth_at").await.map_err(anyhow::Error::from)?;
        let fresh = step_up_fresh(auth_at, Utc::now().timestamp());
        let mut status = self.status().await;
        let (source_repo, source_branch) = self.source_for_status(status.running).await?;
        status.source_repo = source_repo;
        status.source_branch = source_branch;
        status.step_up_required = !fresh;
        if !fresh {
            status.source_dir.clear();
            status.out_dir.clear();
            status.target = None;
            status.artifact = None;
            status.request = None;
            if status
                .deployment
                .as_ref()
                .is_some_and(|item| item.state != DeploymentState::Queued)
            {
                status.deployment = None;
            }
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
                        "部署结果与本次产物摘要不一致".to_string(),
                    );
                    self.record_deployment_result(result).await;
                    return;
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::debug!(%error, "读取部署结果失败");
                }
            }
            *self.deployment.lock().await = Some(DeploymentResult::queued(&request));
            if let Err(error) = self.submit_deployment(&request).await {
                let message = format!("部署请求恢复失败：{error:#}");
                tracing::warn!(%message, "前后端部署失败");
                let result = failed_deployment(&request.id, &request.sha256, message);
                self.record_deployment_result(result).await;
                return;
            }
            self.wait_for_deployment(&request, None).await;
        });
    }

    async fn pending_deployment_request(&self) -> Option<DeploymentRequest> {
        let artifact = self.artifact.lock().await.clone();
        pending_request_for_artifact(
            artifact.as_ref()?,
            &self.deploy_request_dir,
            &self.deploy_result_dir,
        )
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
            tracing::warn!(%error, "清理部署意图失败");
            return;
        }
        *current = Some(updated);
    }

    pub(crate) async fn start(
        self: &Arc<Self>,
        user_id: Uuid,
        scope: BuildScope,
    ) -> ApiResult<ServerBuildStatus> {
        if let Some(reason) = &self.unavailable_reason {
            api_reject!(StatusCode::CONFLICT, "{reason}");
        }
        if scope.backend() && (self.cargo.is_none() || self.rustc.is_none()) {
            api_reject!(StatusCode::CONFLICT, "后端工具链不可用：找不到 cargo 或 rustc");
        }
        if scope.frontends() && (self.node.is_none() || self.pnpm.is_none()) {
            api_reject!(StatusCode::CONFLICT, "前端工具链不可用：找不到 node 或 pnpm");
        }
        self.status().await;
        let deployment = self.deployment.lock().await.clone();
        if deployment
            .as_ref()
            .is_some_and(|item| item.state == DeploymentState::Queued)
        {
            api_reject!(StatusCode::CONFLICT, "部署结果尚未确认，请稍后重试");
        }
        if let Some(request) = self.pending_deployment_request().await {
            let settled = deployment.as_ref().is_some_and(|item| {
                item.id == request.id
                    && item.artifact_sha256 == request.sha256
                    && item.state != DeploymentState::Queued
            });
            if !settled {
                api_reject!(StatusCode::CONFLICT, "已有一次部署在进行，请等待其结束");
            }
        }
        let running = match super::build::BuildRunning::acquire(Arc::clone(&self.running)) {
            Ok(running) => running,
            Err(_) => {
                api_reject!(
                    StatusCode::CONFLICT,
                    "已有一次前后端构建在进行，请等待其结束"
                );
            }
        };
        let (source_repo, source_branch) = match self.configured_source().await {
            Ok(source) => source,
            Err(error) => return Err(error.into()),
        };
        *self.active_source.lock().await = Some((source_repo.clone(), source_branch.clone()));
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
        let build_source_repo = source_repo.clone();
        let build_source_branch = source_branch.clone();
        tokio::spawn(async move {
            let _running = running;
            let user_label = user_id.to_string();
            if let Err(error) = ctl.execute(build_source_repo, build_source_branch, scope).await {
                tracing::warn!(%user_label, error = %format_args!("{error:#}"), "前后端构建失败");
                ctl.finish(None, format!("\n{error:#}")).await;
            }
        });
        Ok(self.status_for_source(source_repo, source_branch).await)
    }

    async fn execute(
        &self,
        source_repo: String,
        source_branch: String,
        scope: BuildScope,
    ) -> Result<()> {
        let deadline = Instant::now() + self.timeout;
        let total_started = Instant::now();
        let snapshot = self
            .prepare_snapshot(&source_repo, &source_branch, deadline)
            .await?;
        let mut created = Vec::new();
        let built = self
            .build_snapshot(&snapshot, deadline, total_started, &mut created, scope)
            .await;
        drop(snapshot);
        let (artifact, request) = match built {
            Ok(value) => value,
            Err(error) => {
                for filename in created {
                    let _ = tokio::fs::remove_file(self.out_dir.join(filename)).await;
                }
                return Err(error);
            }
        };
        if let Err(error) = persist_artifact(&self.out_dir, &artifact).await {
            // 只清理本次构建写出的文件；合并保留的旧组件产物仍被上一版引用。
            for filename in created {
                let _ = tokio::fs::remove_file(self.out_dir.join(filename)).await;
            }
            return Err(error);
        }
        let keep = artifact.clone();
        let mut current = self.artifact.lock().await;
        let previous = current.replace(artifact);
        drop(current);
        let deployment_log = if let Some(request) = request {
            self.deploy_artifact(&request, previous, Some(&keep)).await
        } else {
            self.remove_previous_artifact(previous, Some(&keep)).await;
            String::new()
        };
        self.finish(Some(0), deployment_log).await;
        Ok(())
    }

    async fn prepare_snapshot(
        &self,
        source_repo: &str,
        source_branch: &str,
        deadline: Instant,
    ) -> Result<PinnedSnapshot> {
        let project = tokio::time::timeout(
            remaining(deadline)?,
            crate::project::find_project_by_slug(&self.pool, source_repo),
        )
        .await
        .context("查询构建仓库超时")??
        .with_context(|| format!("构建仓库不存在：{source_repo}"))?;
        if project.archived_at.is_some() {
            bail!("构建仓库已归档：{source_repo}");
        }
        let ref_name = format!("refs/heads/{source_branch}");
        let commit = tokio::time::timeout(
            remaining(deadline)?,
            worktree::resolve_ref(&self.pool, project.id, &ref_name),
        )
        .await
        .context("解析构建分支超时")??
        .with_context(|| format!("构建仓库没有 {source_branch} 分支：{source_repo}"))?;
        let commit_hex = commit.to_hex();
        self.append_log(&format!(
            "构建源：仓库 {source_repo} · 分支 {source_branch} · 提交 {commit_hex}\n",
        ))
        .await;
        worktree::ensure_within_limit(&self.pool, project.id, commit, worktree::MAX_WORKTREE_BYTES)
            .await
            .context("构建工作树预检失败")?;
        let files = worktree::collect(&self.pool, project.id, commit, &self.lfs_root)
            .await
            .context("读取构建工作树失败")?;
        let total = worktree::total_bytes(&files);
        if total > worktree::MAX_WORKTREE_BYTES {
            bail!(
                "{source_branch} 工作树 {total} 字节超过上限 {}",
                worktree::MAX_WORKTREE_BYTES
            );
        }
        if !files.contains_key("Cargo.toml")
            || !files.contains_key("Cargo.lock")
            || !files.contains_key("admin/package.json")
            || !files.contains_key("editor/package.json")
        {
            bail!("{source_branch} 工作树缺少 Cargo 或前端构建清单");
        }
        self.check_disk_space(Path::new("."))?;
        create_private_directory(&self.work_dir).await?;
        let path = self.work_dir.join(Uuid::new_v4().to_string());
        create_private_directory(&path).await?;
        let guard = TemporaryDirectory(path.clone());
        let file_count = files.len();
        for (relative, data) in files {
            remaining(deadline)?;
            validate_snapshot_path(&relative)?;
            let destination = path.join(&relative);
            if let Some(parent) = destination.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = tokio::fs::OpenOptions::from(options)
                .open(&destination)
                .await?;
            file.write_all(&data).await?;
            file.sync_all().await?;
            drop(file);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                tokio::fs::set_permissions(&destination, std::fs::Permissions::from_mode(0o644))
                    .await?;
            }
        }
        self.append_log(&format!(
            "{source_branch} 快照已展开：{file_count} 个文件，{total} 字节\n"
        ))
        .await;
        Ok(PinnedSnapshot {
            path,
            repository: source_repo.to_string(),
            branch: source_branch.to_string(),
            commit: commit_hex,
            _guard: guard,
        })
    }

    async fn build_snapshot(
        &self,
        snapshot: &PinnedSnapshot,
        deadline: Instant,
        total_started: Instant,
        created: &mut Vec<String>,
        scope: BuildScope,
    ) -> Result<(ServerArtifact, Option<DeploymentRequest>)> {
        let source_dir = &snapshot.path;
        // 分别更新：未构建的组件沿用上一版产物，元数据按组件合并。
        let previous = self.artifact.lock().await.clone();
        let previous_backend = previous
            .as_ref()
            .filter(|item| !item.filename.is_empty())
            .cloned();
        tokio::fs::create_dir_all(&self.out_dir).await?;

        let mut backend = None;
        if scope.backend() {
            let cargo = self.cargo.as_ref().context("cargo 不可用")?;
            let rustc = self.rustc.as_ref().context("rustc 不可用")?;
            let host = host_target(rustc, deadline).await?;
            let metadata = cargo_metadata(cargo, source_dir, deadline).await?;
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
            self.check_disk_space(&metadata.target_directory)?;
            self.append_log("\n[1/4] 编译 Rust 后端\n").await;
            let build_started = Instant::now();
            let mut command = build_command(cargo, source_dir, &host);
            command.env("RUSTC", rustc);
            let (status, _) = run_build_command(command, remaining(deadline)?, &self.log).await?;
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
            drop(temporary_guard);
            created.push(filename.clone());
            backend = Some((filename, version, host, size, sha256, build_duration_secs));
        } else {
            self.append_log("\n[1/4] 跳过 Rust 后端（仅前端构建）\n").await;
        }

        let frontends = if scope.frontends() {
            self.append_log("\n[2/4] 安装依赖并编译管理端\n").await;
            let admin = self
                .build_frontend(source_dir, "admin", deadline, created)
                .await?;
            self.append_log("\n[3/4] 安装依赖并编译编辑器\n").await;
            let editor = self
                .build_frontend(source_dir, "editor", deadline, created)
                .await?;
            vec![admin, editor]
        } else {
            self.append_log("\n[2/4] 跳过管理端（仅后端构建）\n").await;
            self.append_log("\n[3/4] 跳过编辑器（仅后端构建）\n").await;
            previous
                .as_ref()
                .map(|item| item.frontends.clone())
                .unwrap_or_default()
        };
        self.append_log("\n[4/4] 校验并打包产物\n").await;
        let total_duration_secs = total_started.elapsed().as_secs();
        let built_at = Utc::now().timestamp();
        let (filename, version, target, size, sha256, build_duration_secs) = match backend {
            Some(value) => value,
            None => match previous_backend {
                Some(old) => (
                    old.filename,
                    old.version,
                    old.target,
                    old.size,
                    old.sha256,
                    old.build_duration_secs.unwrap_or(0),
                ),
                None => (String::new(), String::new(), String::new(), 0, String::new(), 0),
            },
        };
        let request = self.auto_deploy.then(|| DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: if scope.backend() { filename.clone() } else { String::new() },
            size: if scope.backend() { size } else { 0 },
            sha256: if scope.backend() { sha256.clone() } else { String::new() },
            requested_at: built_at,
            frontends: if scope.frontends() {
                frontends.iter().map(FrontendArtifact::deployment).collect()
            } else {
                Vec::new()
            },
        });
        let artifact = ServerArtifact {
            filename,
            version,
            target,
            size,
            sha256,
            built_at,
            branch: Some(snapshot.branch.clone()),
            repository: Some(snapshot.repository.clone()),
            commit: Some(snapshot.commit.clone()),
            dirty: Some(false),
            build_duration_secs: Some(build_duration_secs),
            total_duration_secs: Some(total_duration_secs),
            frontends,
            deployment_request_id: request.as_ref().map(|item| item.id.clone()),
        };
        let mut summary = format!("产物已就绪（{}）", scope.label());
        if scope.backend() && artifact.size > 0 {
            summary.push_str(&format!("：后端 {} 字节", artifact.size));
        }
        if scope.frontends() {
            for frontend in &artifact.frontends {
                summary.push_str(&format!(" · {} {} 字节", frontend.name, frontend.size));
            }
        }
        summary.push('\n');
        self.append_log(&summary).await;
        Ok((artifact, request))
    }

    async fn build_frontend(
        &self,
        source_dir: &Path,
        name: &str,
        deadline: Instant,
        created: &mut Vec<String>,
    ) -> Result<FrontendArtifact> {
        let pnpm = self.pnpm.as_ref().context("pnpm 不可用")?;
        let directory = source_dir.join(name);
        let started = Instant::now();
        let (status, _) = run_build_command(
            self.frontend_command(pnpm, &["install", "--frozen-lockfile"], &directory, None)?,
            remaining(deadline)?,
            &self.log,
        )
        .await?;
        if !status.success() {
            bail!(
                "{name} pnpm install 失败（退出码 {}）",
                status.code().unwrap_or(-1)
            );
        }
        let (status, _) = run_build_command(
            self.frontend_command(pnpm, &["build"], &directory, Some("https://kych.net"))?,
            remaining(deadline)?,
            &self.log,
        )
        .await?;
        if !status.success() {
            bail!(
                "{name} pnpm build 失败（退出码 {}）",
                status.code().unwrap_or(-1)
            );
        }
        let dist = directory.join("dist");
        let files = Arc::new(collect_frontend_files(&dist, deadline).await?);
        let file_count = files.len();
        let archive_files = Arc::clone(&files);
        let filename = format!("kych-{name}-{}.tar.gz", Uuid::new_v4());
        let destination = self.out_dir.join(&filename);
        let compressed = tokio::time::timeout(
            remaining(deadline)?,
            tokio::task::spawn_blocking(move || write_frontend_archive(&archive_files)),
        )
        .await
        .context("前端打包超时")?
        .context("前端打包任务失败")?
        .context("打包前端产物失败")?;
        remaining(deadline)?;
        if compressed.len() as u64 > MAX_FRONTEND_ARCHIVE_BYTES {
            bail!("{name} 前端归档超过大小上限");
        }
        tokio::fs::write(&destination, &compressed).await?;
        created.push(filename.clone());
        let sha256 = hex::encode(Sha256::digest(&compressed));
        self.append_log(&format!(
            "{name} 构建完成：{file_count} 个文件，归档 {} 字节\n",
            compressed.len()
        ))
        .await;
        Ok(FrontendArtifact {
            name: name.to_string(),
            filename,
            size: compressed.len() as u64,
            sha256,
            build_duration_secs: Some(started.elapsed().as_secs()),
        })
    }

    fn frontend_command(
        &self,
        program: &Path,
        args: &[&str],
        directory: &Path,
        api_base: Option<&str>,
    ) -> Result<Command> {
        let mut command = Command::new(program);
        command
            .args(args)
            .current_dir(directory)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        isolate_environment(&mut command);
        command.process_group(0);
        command.env("CI", "1");
        command.env("npm_config_store_dir", &self.pnpm_store_dir);
        command.env("COREPACK_ENABLE_DOWNLOAD_PROMPT", "0");
        if let Some(value) = api_base {
            command.env("VITE_API_BASE_URL", value);
        }
        if let Some(node) = &self.node {
            if let Some(parent) = node.parent() {
                let current = std::env::var_os("PATH").unwrap_or_default();
                let mut paths = vec![parent.to_path_buf()];
                paths.extend(std::env::split_paths(&current));
                command.env("PATH", std::env::join_paths(paths)?);
            }
        }
        if let Some(parent) = program.parent() {
            let current = command.as_std().get_envs().find_map(|(key, value)| {
                (key == "PATH").then(|| value.map(PathBuf::from)).flatten()
            });
            if let Some(current) = current {
                let mut paths = vec![parent.to_path_buf()];
                paths.extend(std::env::split_paths(&current));
                command.env("PATH", std::env::join_paths(paths)?);
            }
        }
        Ok(command)
    }

    async fn remove_previous_artifact(
        &self,
        previous: Option<ServerArtifact>,
        keep: Option<&ServerArtifact>,
    ) {
        if let Some(previous) = previous {
            for filename in std::iter::once(previous.filename)
                .chain(previous.frontends.iter().map(|item| item.filename.clone()))
            {
                // 合并保留的组件产物仍被当前版本引用，不能删。
                if filename.is_empty()
                    || keep.is_some_and(|item| {
                        item.filename == filename
                            || item.frontends.iter().any(|f| f.filename == filename)
                    })
                {
                    continue;
                }
                if let Err(error) = tokio::fs::remove_file(self.out_dir.join(filename)).await {
                    tracing::warn!(%error, "清理旧的服务端构建产物失败");
                }
            }
        }
    }

    /// 不重新编译，按组件从当前产物提交部署请求：前后端可分别更新。
    pub(crate) async fn deploy_components(
        self: &Arc<Self>,
        scope: BuildScope,
    ) -> ApiResult<ServerBuildStatus> {
        if let Some(reason) = &self.unavailable_reason {
            api_reject!(StatusCode::CONFLICT, "{reason}");
        }
        let artifact = self
            .artifact
            .lock()
            .await
            .clone()
            .ok_or_else(|| {
                ApiError::with_status(StatusCode::CONFLICT, "还没有构建产物，请先构建")
            })?;
        if scope.backend() && artifact.filename.is_empty() {
            api_reject!(StatusCode::CONFLICT, "当前产物不含后端，请先构建后端");
        }
        if scope.frontends() && artifact.frontends.len() != 2 {
            api_reject!(StatusCode::CONFLICT, "当前产物不含齐两个前端，请先构建前端");
        }
        if let Some(request) = self.pending_deployment_request().await {
            let deployment = self.deployment.lock().await.clone();
            let settled = deployment.as_ref().is_some_and(|item| {
                item.id == request.id
                    && item.artifact_sha256 == request.sha256
                    && item.state != DeploymentState::Queued
            });
            if !settled {
                api_reject!(StatusCode::CONFLICT, "已有一次部署在进行，请等待其结束");
            }
        }
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: if scope.backend() {
                artifact.filename.clone()
            } else {
                String::new()
            },
            size: if scope.backend() { artifact.size } else { 0 },
            sha256: if scope.backend() {
                artifact.sha256.clone()
            } else {
                String::new()
            },
            requested_at: Utc::now().timestamp(),
            frontends: if scope.frontends() {
                artifact
                    .frontends
                    .iter()
                    .map(FrontendArtifact::deployment)
                    .collect()
            } else {
                Vec::new()
            },
        };
        request.validate()?;
        let ctl = Arc::clone(self);
        tokio::spawn(async move {
            ctl.deploy_artifact(&request, None, None).await;
        });
        Ok(self.status().await)
    }

    async fn deploy_artifact(
        &self,
        request: &DeploymentRequest,
        previous: Option<ServerArtifact>,
        keep: Option<&ServerArtifact>,
    ) -> String {
        *self.deployment.lock().await = Some(DeploymentResult::queued(request));
        if let Err(error) = self.submit_deployment(request).await {
            let message = format!("部署请求提交失败：{error:#}");
            tracing::warn!(%message, "前后端部署失败");
            let result = failed_deployment(&request.id, &request.sha256, message.clone());
            self.record_deployment_result(result).await;
            self.remove_previous_artifact(previous, keep).await;
            return format!("\n{message}\n");
        }

        self.remove_previous_artifact(previous, keep).await;
        self.append_log("\n部署请求已提交，等待管理员在网站上批准或拒绝\n")
            .await;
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
                        "\n部署{}：{}\n",
                        deployment_state_label(result.state),
                        result.message
                    );
                    if !matches!(result.state, DeploymentState::Succeeded) {
                        tracing::warn!(%message, "前后端部署未成功");
                    }
                    self.record_deployment_result(result).await;
                    return message;
                }
                Ok(Some(_)) => {
                    let message = "\n部署结果与本次产物摘要不一致\n".to_string();
                    let result = failed_deployment(&request.id, &request.sha256, message.clone());
                    self.record_deployment_result(result).await;
                    return message;
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::debug!(%error, "读取部署结果失败");
                }
            }
            if deadline.is_some_and(|value| Instant::now() >= value) {
                let message = format!(
                    "\n等待网站处理超时（{} 秒），请在管理端批准或拒绝部署或检查 kych-net-deploy.service\n",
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
            self.work_dir.clone(),
            self.pnpm_store_dir.clone(),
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
        *self.active_source.lock().await = None;
    }
}

struct TemporaryDirectory(PathBuf);

impl Drop for TemporaryDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn validate_snapshot_path(relative: &str) -> Result<()> {
    if relative.is_empty()
        || relative.contains('\\')
        || relative.chars().any(char::is_control)
        || relative
            .split('/')
            .any(|segment| segment.is_empty() || matches!(segment, "." | ".."))
    {
        bail!("快照路径不合法：{relative:?}");
    }
    let path = Path::new(relative);
    if !path
        .components()
        .all(|component| matches!(component, Component::Normal(_)))
        || path.components().any(|component| {
            component
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(".git")
        })
    {
        bail!("快照路径不合法：{relative:?}");
    }
    Ok(())
}

async fn create_private_directory(path: &Path) -> Result<()> {
    tokio::fs::create_dir_all(path).await?;
    let metadata = tokio::fs::symlink_metadata(path).await?;
    if !metadata.is_dir() || metadata.is_symlink() {
        bail!("路径不是普通目录：{}", path.display());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).await?;
    }
    Ok(())
}

async fn collect_frontend_files(
    dist: &Path,
    deadline: Instant,
) -> Result<BTreeMap<String, Vec<u8>>> {
    let metadata = tokio::fs::symlink_metadata(dist)
        .await
        .with_context(|| format!("前端构建产物不存在：{}", dist.display()))?;
    if !metadata.is_dir() || metadata.is_symlink() {
        bail!("前端 dist 不是普通目录");
    }
    let mut stack = vec![dist.to_path_buf()];
    let mut files = BTreeMap::new();
    let mut total = 0_u64;
    while let Some(directory) = stack.pop() {
        remaining(deadline)?;
        let mut entries = tokio::fs::read_dir(&directory).await?;
        while let Some(entry) = entries.next_entry().await? {
            remaining(deadline)?;
            let metadata = entry.metadata().await?;
            if metadata.is_symlink() {
                bail!("前端产物包含符号链接：{}", entry.path().display());
            }
            let path = entry.path();
            if metadata.is_dir() {
                stack.push(path);
                continue;
            }
            if !metadata.is_file() {
                bail!("前端产物包含特殊文件：{}", path.display());
            }
            let relative = path
                .strip_prefix(dist)
                .context("前端产物路径不在 dist 内")?
                .components()
                .map(|component| {
                    component
                        .as_os_str()
                        .to_str()
                        .context("前端产物路径不是 UTF-8")
                })
                .collect::<Result<Vec<_>>>()?
                .join("/");
            validate_snapshot_path(&relative)?;
            total = total.saturating_add(metadata.len());
            if total > MAX_FRONTEND_ARCHIVE_BYTES || files.len() >= 20_000 {
                bail!("前端产物超过大小或文件数量上限");
            }
            files.insert(relative, tokio::fs::read(path).await?);
        }
    }
    if !files.contains_key("index.html") || !files.keys().any(|path| path.starts_with("assets/")) {
        bail!("前端产物缺少 index.html 或 assets 文件");
    }
    Ok(files)
}

fn write_frontend_archive(files: &BTreeMap<String, Vec<u8>>) -> Result<Vec<u8>> {
    let encoder = GzEncoder::new(Vec::new(), Compression::default());
    let mut archive = tar::Builder::new(encoder);
    for (path, data) in files {
        validate_snapshot_path(path)?;
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_uid(0);
        header.set_gid(0);
        header.set_mtime(0);
        header.set_cksum();
        archive
            .append_data(&mut header, path, &data[..])
            .with_context(|| format!("写入前端归档失败：{path}"))?;
    }
    let encoder = archive.into_inner()?;
    Ok(encoder.finish()?)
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
        .context("前后端构建超时")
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
    let version = version.replace('+', "_");
    format!("kych-net-{version}-{host}-{}", Uuid::new_v4())
}

fn resolve_build_source(
    settings: &crate::models::SiteSettings,
    default_project: &str,
) -> (String, String) {
    let source_repo = settings.source_repo.trim();
    let source_repo = if source_repo.is_empty() {
        default_project.trim()
    } else {
        source_repo
    };
    let source_branch = settings.source_branch.trim();
    let source_branch = if source_branch.is_empty() {
        "main"
    } else {
        source_branch
    };
    (source_repo.to_string(), source_branch.to_string())
}

fn restore_artifact(out_dir: &Path) -> Option<ServerArtifact> {
    let metadata = out_dir.join(ARTIFACT_METADATA_FILE);
    let artifact = std::fs::read(&metadata)
        .ok()
        .and_then(|data| serde_json::from_slice::<ServerArtifact>(&data).ok())
        .filter(|item| {
            // 仅前端产物没有后端文件名，但必须带齐两个前端归档。
            (!item.filename.is_empty() && valid_artifact_filename(&item.filename))
                || (item.filename.is_empty() && item.frontends.len() == 2)
        })
        .filter(|item| {
            item.deployment_request_id
                .as_ref()
                .is_none_or(|id| Uuid::parse_str(id).is_ok())
        })
        .and_then(|item| {
            let request = DeploymentRequest {
                id: "00000000-0000-0000-0000-000000000000".to_string(),
                filename: item.filename.clone(),
                size: item.size,
                sha256: item.sha256.clone(),
                requested_at: item.built_at,
                frontends: item
                    .frontends
                    .iter()
                    .map(FrontendArtifact::deployment)
                    .collect(),
            };
            request.validate().ok()?;
            let mut files = vec![(&item.filename, item.size)];
            files.extend(
                item.frontends
                    .iter()
                    .map(|frontend| (&frontend.filename, frontend.size)),
            );
            for (filename, size) in files {
                if filename.is_empty() {
                    continue;
                }
                let path = out_dir.join(filename);
                let info = std::fs::symlink_metadata(path).ok()?;
                if !info.is_file() || info.is_symlink() || info.len() != size {
                    return None;
                }
            }
            Some(item)
        });
    if let Ok(entries) = std::fs::read_dir(out_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let current = artifact.as_ref().is_some_and(|item| {
                item.filename == name
                    || item
                        .frontends
                        .iter()
                        .any(|frontend| frontend.filename == name)
            });
            let is_build_artifact = valid_artifact_filename(name)
                || valid_frontend_filename("admin", name)
                || valid_frontend_filename("editor", name);
            if !is_build_artifact || current {
                continue;
            }
            if let Err(error) = std::fs::remove_file(entry.path()) {
                tracing::warn!(%error, "清理遗留的服务端构建产物失败");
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
    result_dir: &Path,
) -> Option<DeploymentRequest> {
    if let Some(id) = artifact.deployment_request_id.as_deref() {
        if Uuid::parse_str(id).is_err() {
            return None;
        }
        // 三态：请求文件在=待处理；文件不在但有结果文件=root 已处理；
        // 文件不在且无结果=丢失的意图，交给恢复流程重提，不能当已处理。
        if !request_dir.join(request_filename(id)).is_file()
            && result_dir.join(result_filename(id)).is_file()
        {
            return None;
        }
        return Some(DeploymentRequest {
            id: id.to_string(),
            filename: artifact.filename.clone(),
            size: artifact.size,
            sha256: artifact.sha256.clone(),
            requested_at: artifact.built_at,
            frontends: artifact
                .frontends
                .iter()
                .map(FrontendArtifact::deployment)
                .collect(),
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
                || request.frontends
                    != artifact
                        .frontends
                        .iter()
                        .map(FrontendArtifact::deployment)
                        .collect::<Vec<_>>()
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
        crate::deploy::DeploymentState::Rejected => "已拒绝",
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
    body: Option<Json<StartBuildBody>>,
) -> ApiResult<Json<ServerBuildStatus>> {
    let user = current_admin(&state, &session).await?;
    require_step_up(&session).await?;
    limited(&state, &format!("server-build:{}", user.id), (5, 300))?;
    let scope = body.map(|Json(body)| body.scope).unwrap_or_default();
    Ok(Json(state.server_build_ctl.start(user.id, scope).await?))
}

#[derive(Deserialize)]
pub(crate) struct StartBuildBody {
    #[serde(default)]
    scope: BuildScope,
}

#[derive(Deserialize)]
pub(crate) struct DeployComponentsBody {
    #[serde(default)]
    scope: BuildScope,
}

pub(crate) async fn deploy_server_build(
    State(state): State<AppState>,
    session: Session,
    Json(body): Json<DeployComponentsBody>,
) -> ApiResult<Json<ServerBuildStatus>> {
    let user = current_admin(&state, &session).await?;
    require_step_up(&session).await?;
    limited(&state, &format!("server-deploy:{}", user.id), (5, 300))?;
    Ok(Json(
        state.server_build_ctl.deploy_components(body.scope).await?,
    ))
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
        if artifact.sha256.is_empty() {
            api_reject!(StatusCode::CONFLICT, "当前产物仅前端，没有可下载的后端二进制");
        }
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
    fn processed_request_is_not_pending() {
        let root = std::env::temp_dir().join(format!("kychnet-pending-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let id = Uuid::new_v4().to_string();
        let artifact = ServerArtifact {
            filename: String::new(),
            version: String::new(),
            target: String::new(),
            size: 0,
            sha256: String::new(),
            built_at: 1,
            branch: None,
            repository: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            total_duration_secs: None,
            frontends: Vec::new(),
            deployment_request_id: Some(id.clone()),
        };
        // 请求文件与结果文件都不在：丢失的意图，仍算待处理（恢复流程重提）。
        assert!(pending_request_for_artifact(&artifact, &root, &root).is_some());
        // 有结果文件=root 已处理：不算待处理，构建不被阻塞。
        std::fs::write(root.join(result_filename(&id)), b"{}").unwrap();
        assert!(pending_request_for_artifact(&artifact, &root, &root).is_none());
        std::fs::write(root.join(request_filename(&id)), b"{}").unwrap();
        assert!(pending_request_for_artifact(&artifact, &root, &root).is_some());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn log_tail_respects_utf8_boundaries() {
        let text = format!("{}编译失败", "日志".repeat(5000));
        let tail = truncate_tail(&text, 100);
        assert!(tail.starts_with('…'));
        assert!(tail.len() <= 103);
        assert!(tail.ends_with("编译失败"));
    }

    #[tokio::test]
    async fn missing_toolchain_is_reported_without_blocking_startup() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = ServerBuildCtl::new(ServerBuildConfig {
            work_dir: root.clone(),
            out_dir: root.join("out"),
            cargo: Some(root.join("missing-cargo")),
            rustc: Some(root.join("missing-rustc")),
            node: Some(root.join("missing-node")),
            pnpm: Some(root.join("missing-pnpm")),
            ..ServerBuildConfig::default()
        });
        assert!(!ctl.status().await.available);
        assert!(ctl.status().await.unavailable_reason.is_some());
        assert!(!ctl.status().await.backend_ready);
        assert!(!ctl.status().await.frontends_ready);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn deployment_results_cannot_live_inside_service_writable_build_paths() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let out_dir = root.join("out");
        let ctl = ServerBuildCtl::new(ServerBuildConfig {
            out_dir: out_dir.clone(),
            deploy_result_dir: Some(out_dir.join("deploy-results")),
            ..ServerBuildConfig::default()
        });
        let status = ctl.status().await;
        assert!(!status.available);
        assert!(status
            .unavailable_reason
            .is_some_and(|reason| reason.contains("SERVER_BUILD_RESULT_DIR")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn build_source_uses_settings_and_falls_back_to_defaults() {
        let mut settings = crate::models::SiteSettings::default();
        assert_eq!(
            resolve_build_source(&settings, "KychNet"),
            ("KychNet".to_string(), "main".to_string())
        );

        settings.source_repo = "  demo  ".to_string();
        settings.source_branch = "  release/x  ".to_string();
        assert_eq!(
            resolve_build_source(&settings, "KychNet"),
            ("demo".to_string(), "release/x".to_string())
        );

        settings.source_repo.clear();
        settings.source_branch = "dev".to_string();
        assert_eq!(
            resolve_build_source(&settings, "KychNet"),
            ("KychNet".to_string(), "dev".to_string())
        );
    }

    #[tokio::test]
    async fn running_build_status_keeps_its_pinned_source() {
        let ctl = ServerBuildCtl::new(ServerBuildConfig::default());
        *ctl.active_source.lock().await = Some(("demo".to_string(), "release/x".to_string()));
        assert_eq!(
            ctl.source_for_status(true).await.unwrap(),
            ("demo".to_string(), "release/x".to_string())
        );
    }

    #[test]
    fn artifact_names_are_unique_and_reject_paths() {
        let first = artifact_filename("0.4.0", "x86_64-unknown-linux-gnu");
        let second = artifact_filename("0.4.0", "x86_64-unknown-linux-gnu");
        assert_ne!(first, second);
        assert!(valid_artifact_filename(&first));
        let metadata = artifact_filename("0.4.0+build.7", "x86_64-unknown-linux-gnu");
        assert!(valid_artifact_filename(&metadata));
        assert!(metadata.contains("0.4.0_build.7"));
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

    #[test]
    fn snapshot_paths_reject_unsafe_components() {
        for path in ["../x", "/x", "a//b", "a/./b", ".git/config", "a\\b", "a\0b"] {
            assert!(validate_snapshot_path(path).is_err(), "{path:?}");
        }
        for path in ["Cargo.toml", "admin/src/api.ts", "编辑器/index.html"] {
            assert!(validate_snapshot_path(path).is_ok(), "{path:?}");
        }
    }

    #[tokio::test]
    async fn frontend_archive_contains_only_regular_relative_files() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let dist = root.join("dist");
        std::fs::create_dir_all(dist.join("assets")).unwrap();
        std::fs::write(dist.join("index.html"), b"index").unwrap();
        std::fs::write(dist.join("assets/app.js"), b"app").unwrap();
        let files = collect_frontend_files(&dist, Instant::now() + Duration::from_secs(5))
            .await
            .unwrap();
        let compressed = write_frontend_archive(&files).unwrap();
        let decoder = flate2::read::GzDecoder::new(&compressed[..]);
        let mut archive = tar::Archive::new(decoder);
        let names = archive
            .entries()
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                assert!(entry.header().entry_type().is_file());
                entry.path().unwrap().to_string_lossy().into_owned()
            })
            .collect::<Vec<_>>();
        assert_eq!(names, vec!["assets/app.js", "index.html"]);
        std::fs::remove_file(dist.join("index.html")).unwrap();
        assert!(
            collect_frontend_files(&dist, Instant::now() + Duration::from_secs(5))
                .await
                .is_err()
        );
        let _ = std::fs::remove_dir_all(root);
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
            repository: Some("KychNet".into()),
            commit: Some("a".repeat(40)),
            dirty: Some(false),
            build_duration_secs: Some(12),
            total_duration_secs: Some(20),
            frontends: Vec::new(),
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
            "total_duration_secs",
            "frontends",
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
        legacy_artifact.total_duration_secs = None;
        legacy_artifact.frontends.clear();
        legacy_artifact.deployment_request_id = None;
        assert_eq!(restore_artifact(&root), Some(legacy_artifact));
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn deployment_request_is_written_as_a_complete_json_file() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = ServerBuildCtl::new(ServerBuildConfig {
            work_dir: root.clone(),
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
            frontends: Vec::new(),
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
            repository: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            total_duration_secs: None,
            frontends: Vec::new(),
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
            frontends: Vec::new(),
        };
        let request_dir = out_dir.join("deploy-requests");
        std::fs::create_dir_all(&request_dir).unwrap();
        std::fs::write(
            request_dir.join(request_filename(&request.id)),
            serde_json::to_vec(&request).unwrap(),
        )
        .unwrap();
        let ctl = Arc::new(ServerBuildCtl::new(ServerBuildConfig {
            work_dir: root.clone(),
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
            frontends: Vec::new(),
        };
        let artifact = ServerArtifact {
            filename: request.filename.clone(),
            version: "0.4.0".to_string(),
            target: "x86_64-unknown-linux-gnu".to_string(),
            size: request.size,
            sha256: request.sha256.clone(),
            built_at: request.requested_at,
            branch: None,
            repository: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            total_duration_secs: None,
            frontends: Vec::new(),
            deployment_request_id: Some(request.id.clone()),
        };
        std::fs::write(out_dir.join(&artifact.filename), b"test").unwrap();
        persist_artifact(&out_dir, &artifact).await.unwrap();
        let request_path = out_dir
            .join("deploy-requests")
            .join(request_filename(&request.id));
        assert!(!request_path.exists());

        let ctl = Arc::new(ServerBuildCtl::new(ServerBuildConfig {
            work_dir: root.clone(),
            out_dir: out_dir.clone(),
            auto_deploy: true,
            ..ServerBuildConfig::default()
        }));
        std::fs::create_dir_all(&ctl.deploy_result_dir).unwrap();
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
            ctl.deploy_result_dir.join(result_filename(&result.id)),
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
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let saved: ServerArtifact = serde_json::from_slice(
                    &std::fs::read(out_dir.join(ARTIFACT_METADATA_FILE)).unwrap(),
                )
                .unwrap();
                if saved.deployment_request_id.is_none() {
                    break saved;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let saved: ServerArtifact =
            serde_json::from_slice(&std::fs::read(out_dir.join(ARTIFACT_METADATA_FILE)).unwrap())
                .unwrap();
        assert_eq!(saved.deployment_request_id, None);
        std::fs::remove_file(&request_path).unwrap();
        assert!(ctl.pending_deployment_request().await.is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn timed_out_deployment_stays_queued_and_start_reads_the_later_result() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = Arc::new(ServerBuildCtl::new(ServerBuildConfig {
            work_dir: PathBuf::from("."),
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
            repository: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            total_duration_secs: None,
            frontends: Vec::new(),
            deployment_request_id: None,
        };
        std::fs::create_dir_all(&ctl.deploy_result_dir).unwrap();
        *ctl.artifact.lock().await = Some(artifact.clone());
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact.filename,
            size: artifact.size,
            sha256: artifact.sha256.clone(),
            requested_at: 1,
            frontends: Vec::new(),
        };
        ctl.submit_deployment(&request).await.unwrap();
        let message = ctl
            .wait_for_deployment(&request, Some(Duration::ZERO))
            .await;
        assert!(message.contains("等待网站处理超时"));
        let queued = ctl.status().await.deployment.unwrap();
        assert_eq!(queued.state, DeploymentState::Queued);
        assert_eq!(queued.finished_at, None);
        let error = ctl
            .start(Uuid::new_v4(), BuildScope::All)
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
        ctl.running.store(true, Ordering::SeqCst);
        let error = ctl
            .start(Uuid::new_v4(), BuildScope::All)
            .await
            .err()
            .expect("已结算的部署不应阻止运行状态检查");
        assert!(format!("{:#}", error.error).contains("前后端构建在进行"));
        assert_eq!(ctl.deployment.lock().await.clone(), Some(result));
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn settled_deployment_with_a_stale_intent_does_not_block_the_running_build_guard() {
        let root = std::env::temp_dir().join(format!("kychnet-build-test-{}", Uuid::new_v4()));
        let ctl = Arc::new(ServerBuildCtl::new(ServerBuildConfig {
            work_dir: PathBuf::from("."),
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
            frontends: Vec::new(),
        };
        *ctl.artifact.lock().await = Some(ServerArtifact {
            filename: request.filename.clone(),
            version: "0.4.0".to_string(),
            target: "x86_64-unknown-linux-gnu".to_string(),
            size: request.size,
            sha256: request.sha256.clone(),
            built_at: request.requested_at,
            branch: None,
            repository: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            total_duration_secs: None,
            frontends: Vec::new(),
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
            .start(Uuid::new_v4(), BuildScope::All)
            .await
            .err()
            .expect("已终态的部署意图不应阻止运行状态检查");
        assert!(format!("{:#}", error.error).contains("前后端构建在进行"));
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
            repository: None,
            commit: None,
            dirty: None,
            build_duration_secs: None,
            total_duration_secs: None,
            frontends: Vec::new(),
            deployment_request_id: None,
        };
        let request = DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact.filename.clone(),
            size: artifact.size,
            sha256: artifact.sha256.clone(),
            requested_at: 2,
            frontends: Vec::new(),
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
