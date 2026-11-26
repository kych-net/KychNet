use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};
use uuid::Uuid;

const MAX_REQUEST_BYTES: u64 = 64 * 1024;
const MAX_ARTIFACT_BYTES: u64 = 1024 * 1024 * 1024;
const RESULT_PREFIX: &str = "deploy-result-";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DeploymentState {
    Queued,
    Succeeded,
    Failed,
    RolledBack,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct DeploymentRequest {
    pub(crate) id: String,
    pub(crate) filename: String,
    pub(crate) size: u64,
    pub(crate) sha256: String,
    pub(crate) requested_at: i64,
}

impl DeploymentRequest {
    pub(crate) fn validate(&self) -> Result<()> {
        Uuid::parse_str(&self.id).context("部署请求 ID 不是 UUID")?;
        if !valid_artifact_filename(&self.filename) {
            bail!("部署产物文件名不合法");
        }
        if self.size == 0 || self.size > MAX_ARTIFACT_BYTES {
            bail!("部署产物大小不合法");
        }
        if !valid_sha256(&self.sha256) {
            bail!("部署产物 SHA-256 不合法");
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct DeploymentResult {
    pub(crate) id: String,
    pub(crate) artifact_sha256: String,
    pub(crate) state: DeploymentState,
    pub(crate) message: String,
    pub(crate) finished_at: Option<i64>,
}

impl DeploymentResult {
    pub(crate) fn queued(request: &DeploymentRequest) -> Self {
        Self {
            id: request.id.clone(),
            artifact_sha256: request.sha256.clone(),
            state: DeploymentState::Queued,
            message: "等待 root 部署器处理".to_string(),
            finished_at: None,
        }
    }

    pub(crate) fn validate(&self) -> Result<()> {
        Uuid::parse_str(&self.id).context("部署结果 ID 不是 UUID")?;
        if !valid_sha256(&self.artifact_sha256) {
            bail!("部署结果 SHA-256 不合法");
        }
        if self.message.len() > 16 * 1024 {
            bail!("部署结果说明过长");
        }
        Ok(())
    }
}

pub(crate) struct DeployConfig {
    pub(crate) artifact_dir: PathBuf,
    pub(crate) request_dir: PathBuf,
    pub(crate) result_dir: PathBuf,
    pub(crate) binary: PathBuf,
    pub(crate) service: String,
    pub(crate) health_url: String,
    pub(crate) timeout: Duration,
}

pub(crate) fn valid_artifact_filename(filename: &str) -> bool {
    (8..=200).contains(&filename.len())
        && filename.starts_with("kych-net-")
        && filename
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

pub(crate) fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub(crate) fn request_filename(id: &str) -> String {
    format!("{id}.json")
}

pub(crate) fn result_filename(id: &str) -> String {
    format!("{RESULT_PREFIX}{id}.json")
}

pub(crate) fn run(config: DeployConfig) -> Result<()> {
    if !cfg!(target_os = "linux") {
        bail!("自动部署只支持 Linux");
    }
    if !is_root() {
        bail!("自动部署必须由 root 执行");
    }
    ensure_directory(&config.artifact_dir)?;
    ensure_directory(&config.request_dir)?;
    ensure_directory(&config.result_dir)?;
    ensure_regular_file(&config.binary)?;
    if config.service.is_empty()
        || !config
            .service
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        bail!("systemd 服务名不合法");
    }
    let health_url = parse_health_url(&config.health_url)?;

    let mut entries =
        std::fs::read_dir(&config.request_dir)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(id) = name.strip_suffix(".json") else {
            continue;
        };
        if Uuid::parse_str(id).is_err() {
            tracing::warn!(%name, "忽略文件名不合法的部署请求");
            continue;
        }
        if let Err(error) = deploy_one(&config, &health_url, &path, id) {
            tracing::error!(%id, error = %format_args!("{error:#}"), "处理自动部署请求失败");
        }
        break;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum RecoveryPhase {
    Installing,
    RollingBack,
    Verified,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RecoveryAction {
    Complete,
    CompleteRollback,
    Retry,
    Restore,
}

fn recovery_action(
    current: &str,
    backup: &str,
    target: &str,
    phase: Option<RecoveryPhase>,
) -> RecoveryAction {
    match phase {
        Some(RecoveryPhase::RollingBack) => {
            if current == backup {
                RecoveryAction::CompleteRollback
            } else {
                RecoveryAction::Restore
            }
        }
        Some(RecoveryPhase::Installing) => RecoveryAction::Restore,
        Some(RecoveryPhase::Verified) => {
            if current == target {
                RecoveryAction::Complete
            } else {
                RecoveryAction::Restore
            }
        }
        None => {
            if current == target {
                RecoveryAction::Complete
            } else if current == backup {
                RecoveryAction::Retry
            } else {
                RecoveryAction::Restore
            }
        }
    }
}

fn deploy_one(
    config: &DeployConfig,
    health_url: &str,
    request_path: &Path,
    id: &str,
) -> Result<()> {
    let result_path = config.result_dir.join(result_filename(id));
    if result_path.exists() {
        clear_recovery_phase(config, id);
        archive_request(config, request_path, id, true)?;
        return Ok(());
    }
    let request = match read_request(request_path) {
        Ok(request) if request.id == id => request,
        Ok(_) => {
            write_failure(config, id, None, "部署请求 ID 与文件名不一致")?;
            archive_request(config, request_path, id, false)?;
            return Ok(());
        }
        Err(error) => {
            write_failure(config, id, None, &format!("部署请求无效：{error:#}"))?;
            archive_request(config, request_path, id, false)?;
            return Ok(());
        }
    };
    if let Err(error) = request.validate() {
        write_failure(
            config,
            &request.id,
            Some(&request.sha256),
            &format!("部署请求校验失败：{error:#}"),
        )?;
        archive_request(config, request_path, id, false)?;
        return Ok(());
    }

    let deadline = Instant::now() + config.timeout;
    let staging_dir = config
        .binary
        .parent()
        .context("二进制路径没有父目录")?
        .join(".kych-net-deploy");
    ensure_private_directory(&staging_dir)?;
    set_permissions(&staging_dir, 0o700)?;
    let staged = staging_dir.join(format!("new-{id}"));
    let _staged_guard = TemporaryPath(staged.clone());
    match std::fs::symlink_metadata(&staged) {
        Ok(metadata) if metadata.is_file() && !metadata.is_symlink() => {
            std::fs::remove_file(&staged)?;
        }
        Ok(_) => bail!("部署暂存路径不是普通文件"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    if let Err(error) = copy_verified_artifact(
        &config.artifact_dir.join(&request.filename),
        &staged,
        request.size,
        &request.sha256,
        deadline,
    ) {
        write_failure(
            config,
            id,
            Some(&request.sha256),
            &format!("产物校验失败：{error:#}"),
        )?;
        archive_request(config, request_path, id, false)?;
        return Ok(());
    }

    let backup_dir = config
        .binary
        .parent()
        .context("二进制路径没有父目录")?
        .join("deploy-backups");
    ensure_private_directory(&backup_dir)?;
    set_permissions(&backup_dir, 0o700)?;
    let backup = backup_dir.join(format!("kych-net.pre-{id}"));
    let recovery = match std::fs::symlink_metadata(&backup) {
        Ok(_) => {
            ensure_regular_file(&backup)?;
            let phase = match read_recovery_phase(config, id) {
                Ok(phase) => phase,
                Err(error) => {
                    tracing::warn!(%error, "读取部署恢复标记失败，将按回滚中断处理");
                    Some(RecoveryPhase::RollingBack)
                }
            };
            let current = file_sha256(&config.binary, deadline)?;
            let previous = file_sha256(&backup, deadline)?;
            Some(recovery_action(&current, &previous, &request.sha256, phase))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if recovery.is_none() {
        if let Err(error) = copy_regular_file(&config.binary, &backup, deadline) {
            write_failure(
                config,
                id,
                Some(&request.sha256),
                &format!("备份旧二进制失败：{error:#}"),
            )?;
            archive_request(config, request_path, id, false)?;
            return Ok(());
        }
    }
    if matches!(
        recovery,
        Some(RecoveryAction::Restore | RecoveryAction::CompleteRollback)
    ) {
        let reason = if recovery == Some(RecoveryAction::CompleteRollback) {
            "检测到回滚中断，继续恢复旧二进制并检查服务健康状态"
        } else {
            "检测到部署中断，恢复备份并检查服务健康状态"
        };
        rollback_and_record(config, &request, &backup, health_url, reason)?;
        archive_request(config, request_path, id, false)?;
        return Ok(());
    }
    if recovery != Some(RecoveryAction::Complete) {
        write_recovery_phase(config, id, RecoveryPhase::Installing)?;
        if let Err(error) = install_binary(&staged, &config.binary, deadline) {
            write_failure(
                config,
                id,
                Some(&request.sha256),
                &format!("安装新二进制失败：{error:#}"),
            )?;
            archive_request(config, request_path, id, false)?;
            clear_recovery_phase(config, id);
            return Ok(());
        }
    }

    finish_installed_deployment(config, &request, &backup, health_url, deadline)?;
    archive_request(config, request_path, id, false)
}

fn finish_installed_deployment(
    config: &DeployConfig,
    request: &DeploymentRequest,
    backup: &Path,
    health_url: &str,
    deadline: Instant,
) -> Result<()> {
    let result_path = config.result_dir.join(result_filename(&request.id));
    match deploy_and_check_health(config, health_url, deadline) {
        Ok(()) => {
            write_recovery_phase(config, &request.id, RecoveryPhase::Verified)?;
            write_result(
                &result_path,
                &DeploymentResult {
                    id: request.id.clone(),
                    artifact_sha256: request.sha256.clone(),
                    state: DeploymentState::Succeeded,
                    message: "新二进制已安装，服务已通过健康检查".to_string(),
                    finished_at: Some(chrono::Utc::now().timestamp()),
                },
            )?;
            if let Err(error) = std::fs::remove_file(backup) {
                tracing::warn!(%error, "清理部署备份失败");
            }
            clear_recovery_phase(config, &request.id);
            println!("自动部署成功：{}", request.id);
        }
        Err(error) => {
            rollback_and_record(config, request, backup, health_url, &format!("{error:#}"))?
        }
    }
    Ok(())
}

fn rollback_and_record(
    config: &DeployConfig,
    request: &DeploymentRequest,
    backup: &Path,
    health_url: &str,
    reason: &str,
) -> Result<()> {
    if let Err(error) = write_recovery_phase(config, &request.id, RecoveryPhase::RollingBack) {
        tracing::warn!(%error, "写入回滚恢复标记失败");
    }
    let install_deadline = Instant::now() + Duration::from_secs(45);
    let (state, message) = match rollback(
        backup,
        &config.binary,
        &config.service,
        health_url,
        install_deadline,
    ) {
        Ok(()) => (
            DeploymentState::RolledBack,
            format!("部署失败，已恢复旧二进制并通过健康检查：{reason}"),
        ),
        Err(error) => (
            DeploymentState::Failed,
            format!("部署失败且回滚失败：{reason}；回滚错误：{error:#}"),
        ),
    };
    write_result(
        &config.result_dir.join(result_filename(&request.id)),
        &DeploymentResult {
            id: request.id.clone(),
            artifact_sha256: request.sha256.clone(),
            state,
            message,
            finished_at: Some(chrono::Utc::now().timestamp()),
        },
    )?;
    if state == DeploymentState::RolledBack {
        if let Err(error) = std::fs::remove_file(backup) {
            tracing::warn!(%error, "清理回滚备份失败");
        }
        clear_recovery_phase(config, &request.id);
    }
    println!("自动部署失败：{}，{state:?}", request.id);
    Ok(())
}

fn deploy_and_check_health(
    config: &DeployConfig,
    health_url: &str,
    deadline: Instant,
) -> Result<()> {
    systemctl(&config.service, "restart", remaining(deadline)?)?;
    systemctl(
        &config.service,
        "is-active",
        Duration::from_secs(10).min(remaining(deadline)?),
    )?;
    wait_healthy(health_url, deadline)
}

fn rollback(
    backup: &Path,
    binary: &Path,
    service: &str,
    health_url: &str,
    install_deadline: Instant,
) -> Result<()> {
    install_binary(backup, binary, install_deadline)?;
    systemctl(service, "restart", Duration::from_secs(45))?;
    systemctl(service, "is-active", Duration::from_secs(10))?;
    wait_healthy(health_url, Instant::now() + Duration::from_secs(60))
}

fn wait_healthy(health_url: &str, deadline: Instant) -> Result<()> {
    loop {
        if healthy(health_url) {
            return Ok(());
        }
        let remaining = remaining(deadline)?;
        if remaining.is_zero() {
            bail!("服务在健康检查期限内未恢复");
        }
        std::thread::sleep(remaining.min(Duration::from_secs(1)));
    }
}

fn healthy(url: &str) -> bool {
    let response = match ureq::get(url).timeout(Duration::from_secs(2)).call() {
        Ok(response) if response.status() == 200 => response,
        Ok(_) => return false,
        Err(error) => {
            tracing::debug!(%error, "健康检查尚未通过");
            return false;
        }
    };
    let mut body = Vec::new();
    if response
        .into_reader()
        .take(4096)
        .read_to_end(&mut body)
        .is_err()
    {
        return false;
    }
    serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|value| value.get("ok").and_then(serde_json::Value::as_bool))
        == Some(true)
}

fn systemctl(service: &str, action: &str, timeout: Duration) -> Result<()> {
    let output = run_command(&mut Command::new("systemctl"), &[action, service], timeout)?;
    if !output.status.success() {
        bail!(
            "systemctl {action} {service} 失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

fn run_command(command: &mut Command, args: &[&str], timeout: Duration) -> Result<Output> {
    let mut child = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("启动 systemctl 失败")?;
    let deadline = Instant::now() + timeout;
    loop {
        if child.try_wait()?.is_some() {
            return child.wait_with_output().context("读取 systemctl 输出失败");
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("systemctl 执行超时");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn remaining(deadline: Instant) -> Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .context("自动部署超时")
}

fn copy_verified_artifact(
    source: &Path,
    destination: &Path,
    size: u64,
    sha256: &str,
    deadline: Instant,
) -> Result<()> {
    remaining(deadline)?;
    ensure_regular_file(source)?;
    let mut input = open_regular(source)?;
    let metadata = input.metadata()?;
    if metadata.len() != size {
        bail!("文件大小与部署请求不一致");
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .context("创建部署暂存文件失败")?;
    let mut hash = Sha256::new();
    let mut header = [0_u8; 4];
    input
        .read_exact(&mut header)
        .context("读取产物文件头失败")?;
    if cfg!(target_os = "linux") && header != *b"\x7fELF" {
        bail!("产物不是 Linux ELF 可执行文件");
    }
    hash.update(header);
    output.write_all(&header)?;
    let mut buffer = vec![0_u8; 1024 * 1024];
    let mut copied = header.len() as u64;
    loop {
        remaining(deadline)?;
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        copied += count as u64;
        if copied > MAX_ARTIFACT_BYTES {
            bail!("部署产物超过大小上限");
        }
        hash.update(&buffer[..count]);
        output.write_all(&buffer[..count])?;
    }
    if copied != size || hex::encode(hash.finalize()) != sha256 {
        bail!("文件摘要与部署请求不一致");
    }
    output.sync_all()?;
    set_permissions(destination, 0o755)
}

fn install_binary(source: &Path, binary: &Path, deadline: Instant) -> Result<()> {
    ensure_regular_file(source)?;
    ensure_regular_file(binary)?;
    let parent = binary.parent().context("二进制路径没有父目录")?;
    let temporary = parent.join(format!(".kych-net.install-{}", Uuid::new_v4()));
    let _guard = TemporaryPath(temporary.clone());
    let mut input = open_regular(source)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    copy_stream(&mut input, &mut output, deadline)?;
    let target_metadata = std::fs::metadata(binary)?;
    set_permissions(&temporary, 0o755)?;
    chown_like(&temporary, &target_metadata)?;
    output.sync_all()?;
    remaining(deadline)?;
    std::fs::rename(&temporary, binary)?;
    Ok(())
}

fn copy_regular_file(source: &Path, destination: &Path, deadline: Instant) -> Result<()> {
    ensure_regular_file(source)?;
    let parent = destination.parent().context("备份路径没有父目录")?;
    let temporary = parent.join(format!(".kych-net-backup-{}.part", Uuid::new_v4()));
    let guard = TemporaryPath(temporary.clone());
    let mut input = open_regular(source)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    copy_stream(&mut input, &mut output, deadline)?;
    output.sync_all()?;
    set_permissions(&temporary, 0o755)?;
    std::fs::hard_link(&temporary, destination).context("创建备份文件失败")?;
    drop(guard);
    Ok(())
}

fn copy_stream(input: &mut File, output: &mut File, deadline: Instant) -> Result<()> {
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        remaining(deadline)?;
        let count = input.read(&mut buffer)?;
        if count == 0 {
            return Ok(());
        }
        output.write_all(&buffer[..count])?;
    }
}

fn file_sha256(path: &Path, deadline: Instant) -> Result<String> {
    let mut input = open_regular(path)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        remaining(deadline)?;
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(hex::encode(hash.finalize()))
}

fn recovery_phase_path(config: &DeployConfig, id: &str) -> Result<PathBuf> {
    Ok(config
        .binary
        .parent()
        .context("二进制路径没有父目录")?
        .join(".kych-net-deploy")
        .join(format!("phase-{id}.json")))
}

fn read_recovery_phase(config: &DeployConfig, id: &str) -> Result<Option<RecoveryPhase>> {
    let path = recovery_phase_path(config, id)?;
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.is_symlink() || metadata.len() > 1024 {
        bail!("部署恢复标记不合法");
    }
    let file = open_regular(&path)?;
    let mut data = Vec::new();
    file.take(1024).read_to_end(&mut data)?;
    Ok(Some(serde_json::from_slice(&data)?))
}

fn write_recovery_phase(config: &DeployConfig, id: &str, phase: RecoveryPhase) -> Result<()> {
    let path = recovery_phase_path(config, id)?;
    ensure_private_directory(path.parent().context("恢复标记没有父目录")?)?;
    let temporary = path.with_file_name(format!(".phase-{id}-{}.part", Uuid::new_v4()));
    let guard = TemporaryPath(temporary.clone());
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    file.write_all(&serde_json::to_vec(&phase)?)?;
    file.sync_all()?;
    set_permissions(&temporary, 0o600)?;
    std::fs::rename(&temporary, &path)?;
    drop(guard);
    Ok(())
}

fn clear_recovery_phase(config: &DeployConfig, id: &str) {
    let Ok(path) = recovery_phase_path(config, id) else {
        return;
    };
    if let Err(error) = std::fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(%error, "清理部署恢复标记失败");
        }
    }
}

fn read_request(path: &Path) -> Result<DeploymentRequest> {
    let file = open_regular(path)?;
    let mut data = Vec::new();
    file.take(MAX_REQUEST_BYTES + 1).read_to_end(&mut data)?;
    if data.len() as u64 > MAX_REQUEST_BYTES {
        bail!("部署请求超过大小上限");
    }
    serde_json::from_slice(&data).context("解析部署请求失败")
}

fn write_failure(
    config: &DeployConfig,
    id: &str,
    sha256: Option<&str>,
    message: &str,
) -> Result<()> {
    let unknown_digest = "0".repeat(64);
    let digest = sha256
        .filter(|value| valid_sha256(value))
        .unwrap_or(&unknown_digest);
    write_result(
        &config.result_dir.join(result_filename(id)),
        &DeploymentResult {
            id: id.to_string(),
            artifact_sha256: digest.to_string(),
            state: DeploymentState::Failed,
            message: message.to_string(),
            finished_at: Some(chrono::Utc::now().timestamp()),
        },
    )
}

fn write_result(path: &Path, result: &DeploymentResult) -> Result<()> {
    result.validate()?;
    let temporary = path.with_file_name(format!(".{}-{}", RESULT_PREFIX, Uuid::new_v4()));
    let _guard = TemporaryPath(temporary.clone());
    let data = serde_json::to_vec_pretty(result)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    file.write_all(&data)?;
    file.sync_all()?;
    set_permissions(&temporary, 0o644)?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}

fn archive_request(config: &DeployConfig, path: &Path, id: &str, replay: bool) -> Result<()> {
    let processed = config.request_dir.join("processed");
    ensure_private_directory(&processed)?;
    let name = if replay {
        format!("{id}.replay-{}.json", Uuid::new_v4())
    } else {
        format!("{id}.json")
    };
    std::fs::rename(path, processed.join(name))?;
    Ok(())
}

fn ensure_directory(path: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(path)
        .with_context(|| format!("目录不存在：{}", path.display()))?;
    if !metadata.is_dir() || metadata.is_symlink() {
        bail!("路径不是普通目录：{}", path.display());
    }
    Ok(())
}

fn ensure_private_directory(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => {}
        Ok(_) => bail!("路径不是普通目录：{}", path.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(path)?;
            set_permissions(path, 0o700)?;
        }
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

fn ensure_regular_file(path: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(path)
        .with_context(|| format!("文件不存在：{}", path.display()))?;
    if !metadata.is_file() || metadata.is_symlink() {
        bail!("路径不是普通文件：{}", path.display());
    }
    Ok(())
}

fn open_regular(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    Ok(options.open(path)?)
}

fn set_permissions(path: &Path, mode: u32) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
    }
    Ok(())
}

fn chown_like(path: &Path, target: &std::fs::Metadata) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::MetadataExt;
        let c_path = std::ffi::CString::new(path.as_os_str().as_bytes())?;
        let code = unsafe { libc::chown(c_path.as_ptr(), target.uid(), target.gid()) };
        if code != 0 {
            bail!("设置部署文件属主失败：{}", std::io::Error::last_os_error());
        }
    }
    Ok(())
}

fn is_root() -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn parse_health_url(value: &str) -> Result<String> {
    let parsed = url::Url::parse(value).context("健康检查地址不合法")?;
    if parsed.scheme() != "http" || parsed.host_str() != Some("127.0.0.1") {
        bail!("健康检查地址只允许 http://127.0.0.1");
    }
    Ok(parsed.to_string())
}

struct TemporaryPath(PathBuf);

impl Drop for TemporaryPath {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> DeploymentRequest {
        DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact_filename(),
            size: 4,
            sha256: "0".repeat(64),
            requested_at: 1,
        }
    }

    fn artifact_filename() -> String {
        "kych-net-0.4.0-x86_64-unknown-linux-gnu-12345678-1234-1234-1234-123456789abc".to_string()
    }

    #[test]
    fn request_rejects_traversal_and_invalid_digests() {
        let mut value = request();
        value.validate().unwrap();
        value.filename = "../kych-net-test".to_string();
        assert!(value.validate().is_err());
        value.filename = artifact_filename();
        value.sha256 = "not-a-digest".to_string();
        assert!(value.validate().is_err());
    }

    #[test]
    fn health_url_is_limited_to_loopback_http() {
        assert!(parse_health_url("http://127.0.0.1:8080/api/health").is_ok());
        assert!(parse_health_url("https://127.0.0.1/api/health").is_err());
        assert!(parse_health_url("http://example.com/api/health").is_err());
    }

    #[test]
    fn artifact_copy_checks_size_and_digest() {
        let root = std::env::temp_dir().join(format!("kychnet-deploy-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("artifact");
        let mut bytes = vec![0_u8; 4];
        bytes[..4].copy_from_slice(if cfg!(target_os = "linux") {
            b"\x7fELF"
        } else {
            b"test"
        });
        std::fs::write(&source, &bytes).unwrap();
        let digest = hex::encode(Sha256::digest(&bytes));
        let destination = root.join("staged");
        let deadline = Instant::now() + Duration::from_secs(10);
        copy_verified_artifact(&source, &destination, 4, &digest, deadline).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), bytes);
        let other = root.join("other");
        assert!(copy_verified_artifact(
            &source,
            &other,
            5,
            &digest,
            Instant::now() + Duration::from_secs(10)
        )
        .is_err());
        assert!(copy_verified_artifact(
            &source,
            &root.join("other-digest"),
            4,
            &"0".repeat(64),
            Instant::now() + Duration::from_secs(10)
        )
        .is_err());
        assert!(
            copy_verified_artifact(&source, &root.join("expired"), 4, &digest, Instant::now())
                .is_err()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn interrupted_deployment_is_classified_from_binary_digests() {
        assert_eq!(
            recovery_action("new", "old", "new", None),
            RecoveryAction::Complete
        );
        assert_eq!(
            recovery_action("old", "old", "new", None),
            RecoveryAction::Retry
        );
        assert_eq!(
            recovery_action("other", "old", "new", None),
            RecoveryAction::Restore
        );
    }

    #[test]
    fn interrupted_rollback_never_reinstalls_the_failed_artifact() {
        assert_eq!(
            recovery_action("old", "old", "new", Some(RecoveryPhase::RollingBack)),
            RecoveryAction::CompleteRollback
        );
        assert_eq!(
            recovery_action("new", "old", "new", Some(RecoveryPhase::RollingBack)),
            RecoveryAction::Restore
        );
        assert_eq!(
            recovery_action("new", "old", "new", Some(RecoveryPhase::Installing)),
            RecoveryAction::Restore
        );
        assert_eq!(
            recovery_action("old", "old", "new", Some(RecoveryPhase::Installing)),
            RecoveryAction::Restore
        );
        assert_eq!(
            recovery_action("new", "old", "new", Some(RecoveryPhase::Verified)),
            RecoveryAction::Complete
        );
        assert_eq!(
            recovery_action("old", "old", "new", Some(RecoveryPhase::Verified)),
            RecoveryAction::Restore
        );
    }

    #[test]
    fn invalid_request_digest_produces_a_valid_failure_result() {
        let root = std::env::temp_dir().join(format!("kychnet-deploy-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("deploy-results")).unwrap();
        let config = DeployConfig {
            artifact_dir: root.join("artifacts"),
            request_dir: root.join("requests"),
            result_dir: root.join("deploy-results"),
            binary: root.join("kych-net"),
            service: "kych-net".to_string(),
            health_url: "http://127.0.0.1:8080/api/health".to_string(),
            timeout: Duration::from_secs(1),
        };
        let id = Uuid::new_v4().to_string();
        write_failure(&config, &id, Some("invalid"), "请求摘要无效").unwrap();
        let result: DeploymentResult = serde_json::from_slice(
            &std::fs::read(config.result_dir.join(result_filename(&id))).unwrap(),
        )
        .unwrap();
        result.validate().unwrap();
        assert_eq!(result.artifact_sha256, "0".repeat(64));
        assert_eq!(result.state, DeploymentState::Failed);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn backup_publication_never_overwrites_an_existing_backup() {
        let root = std::env::temp_dir().join(format!("kychnet-deploy-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("source");
        let backup = root.join("backup");
        std::fs::write(&source, b"old").unwrap();
        std::fs::write(&backup, b"existing").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        assert!(copy_regular_file(&source, &backup, deadline).is_err());
        assert_eq!(std::fs::read(&backup).unwrap(), b"existing");
        let _ = std::fs::remove_file(&backup);
        copy_regular_file(&source, &backup, deadline).unwrap();
        assert_eq!(std::fs::read(&backup).unwrap(), b"old");
        assert!(copy_regular_file(&source, &root.join("expired"), Instant::now()).is_err());
        assert!(!std::fs::read_dir(&root).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".part")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn artifact_copy_rejects_symlinks() {
        let root = std::env::temp_dir().join(format!("kychnet-deploy-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("source");
        std::fs::write(&source, b"test").unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&source, &link).unwrap();
        assert!(copy_verified_artifact(
            &link,
            &root.join("out"),
            4,
            &"0".repeat(64),
            Instant::now() + Duration::from_secs(10)
        )
        .is_err());
        let _ = std::fs::remove_dir_all(root);
    }
}
