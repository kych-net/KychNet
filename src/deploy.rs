use anyhow::{bail, Context, Result};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};
use uuid::Uuid;

const MAX_REQUEST_BYTES: u64 = 64 * 1024;
const MAX_ARTIFACT_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_FRONTEND_BYTES: u64 = 100 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 20_000;
const RESULT_PREFIX: &str = "deploy-result-";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DeploymentState {
    Queued,
    Succeeded,
    Failed,
    RolledBack,
    Rejected,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct DeployFrontend {
    pub(crate) name: String,
    pub(crate) filename: String,
    pub(crate) size: u64,
    pub(crate) sha256: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(crate) struct DeploymentRequest {
    pub(crate) id: String,
    /// 后端产物三字段留空表示「仅前端」请求；旧请求始终带后端。
    #[serde(default)]
    pub(crate) filename: String,
    #[serde(default)]
    pub(crate) size: u64,
    #[serde(default)]
    pub(crate) sha256: String,
    pub(crate) requested_at: i64,
    #[serde(default)]
    pub(crate) frontends: Vec<DeployFrontend>,
}

impl DeploymentRequest {
    pub(crate) fn has_backend(&self) -> bool {
        !self.filename.is_empty()
    }

    pub(crate) fn validate(&self) -> Result<()> {
        Uuid::parse_str(&self.id).context("部署请求 ID 不是 UUID")?;
        if self.has_backend() {
            if !valid_artifact_filename(&self.filename) {
                bail!("部署产物文件名不合法");
            }
            if self.size == 0 || self.size > MAX_ARTIFACT_BYTES {
                bail!("部署产物大小不合法");
            }
            if !valid_sha256(&self.sha256) {
                bail!("部署产物 SHA-256 不合法");
            }
        } else if self.size != 0 || !self.sha256.is_empty() {
            bail!("仅前端部署请求不能携带后端产物字段");
        }
        if !self.has_backend() && self.frontends.is_empty() {
            bail!("部署请求至少包含后端或前端产物");
        }
        validate_frontends(&self.frontends)
    }
}

fn validate_frontends(frontends: &[DeployFrontend]) -> Result<()> {
    if frontends.is_empty() {
        return Ok(());
    }
    if frontends.len() != 2 {
        bail!("前端部署必须恰好包含 admin 和 editor");
    }
    let mut names = HashSet::new();
    for frontend in frontends {
        if !matches!(frontend.name.as_str(), "admin" | "editor") {
            bail!("前端名称只允许 admin 或 editor");
        }
        if !names.insert(frontend.name.as_str()) {
            bail!("前端名称不能重复");
        }
        if !valid_frontend_filename(&frontend.name, &frontend.filename) {
            bail!("前端产物文件名不合法");
        }
        if frontend.size == 0 || frontend.size > MAX_FRONTEND_BYTES {
            bail!("前端归档大小不合法");
        }
        if !valid_sha256(&frontend.sha256) {
            bail!("前端产物 SHA-256 不合法");
        }
    }
    if names.len() != 2 {
        bail!("前端部署必须恰好包含 admin 和 editor");
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DeploymentRejection {
    pub(crate) rejected: bool,
    pub(crate) artifact_sha256: String,
    #[serde(default)]
    pub(crate) frontends: Vec<DeployFrontend>,
}

impl DeploymentRejection {
    fn validate(&self, id: &str) -> Result<()> {
        if !self.rejected {
            bail!("部署拒绝标记无效");
        }
        if Uuid::parse_str(id)
            .ok()
            .as_ref()
            .map(Uuid::to_string)
            .as_deref()
            != Some(id)
        {
            bail!("部署请求 ID 必须使用规范 UUID 格式");
        }
        if self.artifact_sha256.is_empty() {
            if self.frontends.is_empty() {
                bail!("部署拒绝标记缺少产物摘要");
            }
        } else if !valid_sha256(&self.artifact_sha256) {
            bail!("部署产物 SHA-256 不合法");
        }
        validate_frontends(&self.frontends)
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
            message: "等待管理员在网站上重新验证并批准或拒绝部署".to_string(),
            finished_at: None,
        }
    }

    pub(crate) fn validate(&self) -> Result<()> {
        Uuid::parse_str(&self.id).context("部署结果 ID 不是 UUID")?;
        // 仅前端部署的结果没有后端摘要，空串是其标记；读取时仍逐请求比对摘要。
        if !self.artifact_sha256.is_empty() && !valid_sha256(&self.artifact_sha256) {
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
    pub(crate) approval_dir: PathBuf,
    pub(crate) result_dir: PathBuf,
    pub(crate) binary: PathBuf,
    pub(crate) admin_dir: PathBuf,
    pub(crate) editor_dir: PathBuf,
    pub(crate) service: String,
    pub(crate) api_service: Option<String>,
    pub(crate) api_health_url: Option<String>,
    pub(crate) health_url: String,
    pub(crate) timeout: Duration,
}

pub(crate) struct ApprovalConfig {
    pub(crate) artifact_dir: PathBuf,
    pub(crate) request_dir: PathBuf,
    pub(crate) approval_dir: PathBuf,
    pub(crate) id: String,
}

pub(crate) fn pending_requests(config: &ApprovalConfig) -> Result<Vec<DeploymentRequest>> {
    ensure_directory(&config.artifact_dir)?;
    ensure_directory(&config.request_dir)?;
    ensure_root_private_directory(&config.approval_dir)?;
    validate_approval_directories(
        &config.approval_dir,
        &[&config.artifact_dir, &config.request_dir],
    )?;
    collect_pending_requests(&config.request_dir, &config.approval_dir)
}

fn collect_pending_requests(
    request_dir: &Path,
    approval_dir: &Path,
) -> Result<Vec<DeploymentRequest>> {
    let mut pending = Vec::new();
    for entry in std::fs::read_dir(request_dir)? {
        let entry = entry?;
        let Some(id) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_suffix(".json"))
            .map(str::to_string)
        else {
            continue;
        };
        if Uuid::parse_str(&id)
            .ok()
            .as_ref()
            .map(Uuid::to_string)
            .as_deref()
            != Some(id.as_str())
        {
            continue;
        }
        if approval_dir.join(request_filename(&id)).exists() {
            continue;
        }
        let Ok(bytes) = read_request_bytes(&entry.path()) else {
            continue;
        };
        let Ok(request) = serde_json::from_slice::<DeploymentRequest>(&bytes) else {
            continue;
        };
        if request.id == id && request.validate().is_ok() {
            pending.push(request);
        }
    }
    pending.sort_by(|left, right| {
        right
            .requested_at
            .cmp(&left.requested_at)
            .then_with(|| left.id.cmp(&right.id))
    });
    pending.truncate(100);
    Ok(pending)
}

pub(crate) fn valid_artifact_filename(filename: &str) -> bool {
    (8..=200).contains(&filename.len())
        && filename.starts_with("kych-net-")
        && filename
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

pub(crate) fn valid_frontend_filename(name: &str, filename: &str) -> bool {
    if filename.len() > 200 {
        return false;
    }
    let Some(remainder) = filename.strip_prefix(&format!("kych-{name}-")) else {
        return false;
    };
    let Some(id) = remainder.strip_suffix(".tar.gz") else {
        return false;
    };
    if !id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return false;
    }
    Uuid::parse_str(id)
        .map(|parsed| parsed.to_string() == id)
        .unwrap_or(false)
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
        bail!("部署只支持 Linux");
    }
    if !is_root() {
        bail!("部署必须由 root 执行");
    }
    ensure_directory(&config.artifact_dir)?;
    ensure_directory(&config.request_dir)?;
    ensure_root_private_directory(&config.approval_dir)?;
    ensure_root_readable_directory(&config.result_dir)?;
    ensure_regular_file(&config.binary)?;
    validate_service_name(&config.service)?;
    if let Some(service) = &config.api_service {
        validate_service_name(service)?;
        if service == &config.service {
            bail!("部署 API 服务不能与后端服务相同");
        }
    }
    if config.api_service.is_some() != config.api_health_url.is_some() {
        bail!("部署 API 服务与健康检查地址必须同时配置");
    }
    validate_deploy_targets(&config)?;
    let health_url = parse_health_url(&config.health_url)?;
    let api_health_url = config
        .api_health_url
        .as_deref()
        .map(parse_health_url)
        .transpose()?;

    let mut entries =
        std::fs::read_dir(&config.approval_dir)?.collect::<std::io::Result<Vec<_>>>()?;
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
            tracing::warn!(%name, "忽略文件名不合法的部署批准");
            continue;
        }
        let Err(error) = deploy_one(&config, &health_url, api_health_url.as_deref(), &path, id)
        else {
            break;
        };
        tracing::error!(%id, error = %format_args!("{error:#}"), "处理已批准部署失败，隔离请求并保留恢复材料");
        if let Err(quarantine_error) = quarantine_failed_approval(&config, &path, id) {
            tracing::error!(%id, error = %format_args!("{quarantine_error:#}"), "隔离失败请求时出错");
        }
        return Err(error);
    }
    Ok(())
}

fn quarantine_failed_approval(config: &DeployConfig, path: &Path, id: &str) -> Result<()> {
    write_failure(
        config,
        id,
        None,
        "部署执行失败；请求已隔离，恢复标记与备份保留，请人工检查后恢复",
    )?;
    let directory = config.approval_dir.join("failed");
    ensure_private_directory(&directory)?;
    let destination = directory.join(format!("{id}-{}.json", Uuid::new_v4()));
    std::fs::rename(path, &destination).with_context(|| {
        format!(
            "隔离部署请求失败：{} -> {}",
            path.display(),
            destination.display()
        )
    })?;
    File::open(&directory)?.sync_all()?;
    Ok(())
}

pub(crate) fn approve(config: ApprovalConfig) -> Result<()> {
    approve_with_digest(config, None, None)
}

pub(crate) fn approve_with_digest(
    config: ApprovalConfig,
    expected_sha256: Option<&str>,
    expected_frontends: Option<&[DeployFrontend]>,
) -> Result<()> {
    if !cfg!(target_os = "linux") {
        bail!("部署只支持 Linux");
    }
    if !is_root() {
        bail!("部署批准必须由 root 执行");
    }
    ensure_directory(&config.artifact_dir)?;
    ensure_directory(&config.request_dir)?;
    ensure_root_private_directory(&config.approval_dir)?;
    validate_approval_directories(
        &config.approval_dir,
        &[&config.artifact_dir, &config.request_dir],
    )?;
    let parsed = Uuid::parse_str(&config.id).context("部署请求 ID 不是 UUID")?;
    if parsed.to_string() != config.id {
        bail!("部署请求 ID 必须使用规范 UUID 格式");
    }
    let source = config.request_dir.join(request_filename(&config.id));
    let bytes = read_request_bytes(&source)?;
    let request: DeploymentRequest = serde_json::from_slice(&bytes).context("解析部署请求失败")?;
    if request.id != config.id {
        bail!("部署请求 ID 与文件名不一致");
    }
    request.validate()?;
    validate_confirmed_request(&request, expected_sha256, expected_frontends)?;
    let deadline = Instant::now() + Duration::from_secs(300);
    if request.has_backend() {
        verify_approval_artifact(
            &config.artifact_dir.join(&request.filename),
            request.size,
            &request.sha256,
            MAX_ARTIFACT_BYTES,
            true,
            deadline,
        )?;
    }
    for frontend in &request.frontends {
        verify_approval_artifact(
            &config.artifact_dir.join(&frontend.filename),
            frontend.size,
            &frontend.sha256,
            MAX_FRONTEND_BYTES,
            false,
            deadline,
        )?;
    }
    let destination = config.approval_dir.join(request_filename(&config.id));
    if destination.exists() {
        if read_request_bytes(&destination)? == bytes {
            println!("部署请求已批准：{}", config.id);
            return Ok(());
        }
        bail!("同一 ID 已批准过不同内容");
    }
    if request.has_backend() {
        println!(
            "后端产物：{}，{} 字节，SHA-256 {}",
            request.filename, request.size, request.sha256
        );
    }
    for frontend in &request.frontends {
        println!(
            "前端产物：{}，{} 字节，SHA-256 {}",
            frontend.filename, frontend.size, frontend.sha256
        );
    }
    write_approved_request(&destination, &bytes)?;
    println!("部署请求已批准：{}", config.id);
    Ok(())
}

pub(crate) fn reject_with_digest(
    config: ApprovalConfig,
    expected_sha256: Option<&str>,
    expected_frontends: Option<&[DeployFrontend]>,
) -> Result<()> {
    if !cfg!(target_os = "linux") {
        bail!("部署拒绝只支持 Linux");
    }
    if !is_root() {
        bail!("部署拒绝必须由 root 执行");
    }
    reject_request(config, expected_sha256, expected_frontends)
}

fn reject_request(
    config: ApprovalConfig,
    expected_sha256: Option<&str>,
    expected_frontends: Option<&[DeployFrontend]>,
) -> Result<()> {
    ensure_directory(&config.artifact_dir)?;
    ensure_directory(&config.request_dir)?;
    ensure_root_private_directory(&config.approval_dir)?;
    validate_approval_directories(
        &config.approval_dir,
        &[&config.artifact_dir, &config.request_dir],
    )?;
    let parsed = Uuid::parse_str(&config.id).context("部署请求 ID 不是 UUID")?;
    if parsed.to_string() != config.id {
        bail!("部署请求 ID 必须使用规范 UUID 格式");
    }
    let source = config.request_dir.join(request_filename(&config.id));
    let bytes = read_request_bytes(&source)?;
    let request: DeploymentRequest = serde_json::from_slice(&bytes).context("解析部署请求失败")?;
    if request.id != config.id {
        bail!("部署请求 ID 与文件名不一致");
    }
    request.validate()?;
    validate_confirmed_request(&request, expected_sha256, expected_frontends)?;
    let rejection = DeploymentRejection {
        rejected: true,
        artifact_sha256: request.sha256,
        frontends: request.frontends,
    };
    let decision = serde_json::to_vec(&rejection)?;
    let destination = config.approval_dir.join(request_filename(&config.id));
    if destination.exists() {
        if read_request_bytes(&destination)? == decision {
            println!("部署请求已拒绝：{}", config.id);
            return Ok(());
        }
        bail!("同一 ID 已批准或拒绝过不同内容");
    }
    write_approved_request(&destination, &decision)?;
    println!("部署请求已拒绝：{}", config.id);
    Ok(())
}

fn validate_confirmed_request(
    request: &DeploymentRequest,
    expected_sha256: Option<&str>,
    expected_frontends: Option<&[DeployFrontend]>,
) -> Result<()> {
    if expected_sha256.is_some_and(|expected| expected != request.sha256) {
        bail!("部署请求摘要与网站确认内容不一致");
    }
    if expected_frontends.is_some_and(|expected| expected != request.frontends) {
        bail!("前端产物摘要与网站确认内容不一致");
    }
    Ok(())
}

fn verify_approval_artifact(
    path: &Path,
    size: u64,
    sha256: &str,
    limit: u64,
    elf: bool,
    deadline: Instant,
) -> Result<()> {
    ensure_regular_file(path)?;
    let mut file = open_regular(path)?;
    let metadata = file.metadata()?;
    if metadata.len() != size || size == 0 || size > limit {
        bail!("部署产物大小不合法：{}", path.display());
    }
    if elf && cfg!(target_os = "linux") {
        let mut header = [0_u8; 64];
        file.read_exact(&mut header)
            .context("读取产物 ELF 头失败")?;
        validate_elf_header(&header)?;
        file.seek(std::io::SeekFrom::Start(0))?;
    }
    let mut hash = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        remaining(deadline)?;
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    if hex::encode(hash.finalize()) != sha256 {
        bail!("部署产物摘要不匹配：{}", path.display());
    }
    Ok(())
}

fn validate_elf_header(header: &[u8]) -> Result<()> {
    if header.len() < 64 || &header[..4] != b"\x7fELF" {
        bail!("部署产物不是有效的 Linux ELF");
    }
    let (class, header_size, expected_machine) = match header[4] {
        1 => (1_u8, 52_u16, host_elf_machine(false)),
        2 => (2_u8, 64_u16, host_elf_machine(true)),
        _ => bail!("部署产物 ELF 类别无效"),
    };
    let header_size_offset = if class == 1 { 40 } else { 52 };
    if expected_machine == 0
        || header[5] != if cfg!(target_endian = "little") { 1 } else { 2 }
        || header[6] != 1
        || u16::from_le_bytes([header[16], header[17]]) < 2
        || u16::from_le_bytes([header[16], header[17]]) > 3
        || u16::from_le_bytes(header[18..20].try_into().unwrap()) != expected_machine
        || u32::from_le_bytes(header[20..24].try_into().unwrap()) != 1
        || u16::from_le_bytes(
            header[header_size_offset..header_size_offset + 2]
                .try_into()
                .unwrap(),
        ) != header_size
    {
        bail!("部署产物 ELF 与当前主机架构或类型不匹配");
    }
    Ok(())
}

fn host_elf_machine(is_64_bit: bool) -> u16 {
    match (std::env::consts::ARCH, is_64_bit) {
        ("x86_64", true) => 62,
        ("aarch64", true) => 183,
        ("x86", false) => 3,
        ("arm", false) => 40,
        ("riscv64", true) => 243,
        _ => 0,
    }
}

fn write_approved_request(path: &Path, bytes: &[u8]) -> Result<()> {
    let temporary = path.with_file_name(format!(".approval-{}.part", Uuid::new_v4()));
    let _guard = TemporaryPath(temporary.clone());
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(bytes)?;
    set_permissions(&temporary, 0o600)?;
    file.sync_all()?;
    std::fs::hard_link(&temporary, path).context("部署请求已批准或批准目录写入失败")?;
    File::open(path.parent().context("部署批准路径没有父目录")?)?.sync_all()?;
    Ok(())
}

fn validate_approval_directories(approval_dir: &Path, writable_dirs: &[&Path]) -> Result<()> {
    let approval = std::fs::canonicalize(approval_dir)?;
    for directory in writable_dirs {
        let writable = std::fs::canonicalize(directory)?;
        if approval.starts_with(&writable) || writable.starts_with(&approval) {
            bail!("部署批准目录必须与服务账号可写目录分离");
        }
    }
    Ok(())
}

fn validate_deploy_targets(config: &DeployConfig) -> Result<()> {
    if config.admin_dir == config.editor_dir
        || config.admin_dir.starts_with(&config.editor_dir)
        || config.editor_dir.starts_with(&config.admin_dir)
    {
        bail!("admin 和 editor 发布目录不能相同或相互包含");
    }
    validate_approval_directories(
        &config.approval_dir,
        &[
            &config.artifact_dir,
            &config.request_dir,
            &config.result_dir,
        ],
    )?;
    let staging = deploy_staging_dir(config)?;
    let backups = deploy_backup_dir(config)?;
    let managed = [
        &config.artifact_dir,
        &config.request_dir,
        &config.approval_dir,
        &config.result_dir,
        &config.binary,
        &staging,
        &backups,
    ];
    for target in [&config.admin_dir, &config.editor_dir] {
        validate_frontend_target(target)?;
        if target.parent().is_none()
            || managed
                .iter()
                .any(|path| path.starts_with(target) || target.starts_with(path))
        {
            bail!("前端发布目录与部署管理路径重叠");
        }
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

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum FrontendRecoveryState {
    Pending,
    BackedUp,
    Published,
    Restored,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct FrontendRecovery {
    name: String,
    state: FrontendRecoveryState,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct RecoveryMarker {
    phase: RecoveryPhase,
    #[serde(default)]
    frontends: Vec<FrontendRecovery>,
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

fn frontend_recovery_action(
    phase: Option<RecoveryPhase>,
    states: &[FrontendRecovery],
    has_backups: bool,
    binary_recovery: Option<RecoveryAction>,
) -> bool {
    if phase == Some(RecoveryPhase::Verified) {
        return states.len() != 2
            || !states.iter().all(|state| {
                matches!(state.name.as_str(), "admin" | "editor")
                    && state.state == FrontendRecoveryState::Published
            });
    }
    if phase.is_none() {
        return binary_recovery == Some(RecoveryAction::Complete)
            || has_backups
            || states
                .iter()
                .any(|state| state.state != FrontendRecoveryState::Pending);
    }
    has_backups
        || !states.is_empty()
        || matches!(
            phase,
            Some(RecoveryPhase::Installing | RecoveryPhase::RollingBack)
        )
}

struct StagedFrontend {
    spec: DeployFrontend,
    release: PathBuf,
}

#[derive(Clone)]
struct FrontendDeployment {
    name: String,
    target: PathBuf,
    backup: PathBuf,
}

fn reject_one(
    config: &DeployConfig,
    request_path: &Path,
    id: &str,
    rejection: &DeploymentRejection,
) -> Result<()> {
    rejection.validate(id)?;
    let original = config.request_dir.join(request_filename(id));
    let request = read_request(&original)?;
    request.validate()?;
    if request.id != id {
        bail!("部署请求 ID 与文件名不一致");
    }
    if rejection.artifact_sha256 != request.sha256 || rejection.frontends != request.frontends {
        bail!("部署拒绝标记与原始请求不一致");
    }
    write_result(
        &config.result_dir.join(result_filename(id)),
        &DeploymentResult {
            id: id.to_string(),
            artifact_sha256: request.sha256,
            state: DeploymentState::Rejected,
            message: "管理员已在网站上拒绝部署；未安装任何产物".to_string(),
            finished_at: Some(chrono::Utc::now().timestamp()),
        },
    )?;
    clear_recovery_phase(config, id)?;
    archive_approved_request(config, request_path, id, false)?;
    if original.exists() {
        archive_request(config, &original, id, false)?;
    }
    println!("部署请求已拒绝：{id}");
    Ok(())
}

fn deploy_one(
    config: &DeployConfig,
    health_url: &str,
    api_health_url: Option<&str>,
    request_path: &Path,
    id: &str,
) -> Result<()> {
    if let Ok(bytes) = read_request_bytes(request_path) {
        if let Ok(rejection) = serde_json::from_slice::<DeploymentRejection>(&bytes) {
            if rejection.rejected {
                return reject_one(config, request_path, id, &rejection);
            }
        }
    }
    let result_path = config.result_dir.join(result_filename(id));
    if result_path.exists() {
        match read_recovery_marker(config, id) {
            Ok(Some(marker))
                if matches!(
                    marker.phase,
                    RecoveryPhase::Installing | RecoveryPhase::RollingBack
                ) => {}
            Err(error) => {
                tracing::warn!(%error, "读取部署恢复标记失败，将尝试继续恢复");
            }
            _ => {
                clear_recovery_phase(config, id)?;
                archive_approved_request(config, request_path, id, true)?;
                return Ok(());
            }
        }
    }
    let request = match read_request(request_path) {
        Ok(request) if request.id == id => request,
        Ok(_) => {
            write_failure(config, id, None, "部署请求 ID 与文件名不一致")?;
            archive_approved_request(config, request_path, id, false)?;
            return Ok(());
        }
        Err(error) => {
            write_failure(config, id, None, &format!("部署请求无效：{error:#}"))?;
            archive_approved_request(config, request_path, id, false)?;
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
        archive_approved_request(config, request_path, id, false)?;
        return Ok(());
    }

    let deadline = Instant::now() + config.timeout;
    let staging_dir = deploy_staging_dir(config)?;
    ensure_private_directory(&staging_dir)?;
    set_permissions(&staging_dir, 0o700)?;
    let run_dir = staging_dir.join(format!("deploy-{id}-{}", Uuid::new_v4()));
    create_private_directory(&run_dir)?;
    let _run_guard = TemporaryTree(run_dir.clone());

    let backup_dir = deploy_backup_dir(config)?;
    ensure_private_directory(&backup_dir)?;
    set_permissions(&backup_dir, 0o700)?;
    let backup = backup_dir.join(format!("kych-net.pre-{id}"));
    let frontends: Vec<FrontendDeployment> = request
        .frontends
        .iter()
        .map(|frontend| {
            Ok(FrontendDeployment {
                name: frontend.name.clone(),
                target: frontend_target(config, &frontend.name)?,
                backup: frontend_backup_path(&backup_dir, id, &frontend.name),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let (read_phase, mut frontend_states) = match read_recovery_marker(config, id) {
        Ok(Some(marker)) => (Some(marker.phase), marker.frontends),
        Ok(None) => (None, Vec::new()),
        Err(error) => {
            tracing::warn!(%error, "读取部署恢复标记失败，将按回滚中断处理");
            (Some(RecoveryPhase::RollingBack), Vec::new())
        }
    };
    ensure_frontend_states(&request, &mut frontend_states);
    let has_frontend_backups = frontends
        .iter()
        .any(|frontend| path_exists(&frontend.backup));
    let mut recovery = match std::fs::symlink_metadata(&backup) {
        Ok(_) if request.has_backend() => {
            ensure_regular_file(&backup)?;
            let current = file_sha256(&config.binary, deadline)?;
            let previous = file_sha256(&backup, deadline)?;
            Some(recovery_action(
                &current,
                &previous,
                &request.sha256,
                read_phase,
            ))
        }
        Ok(_) => None,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if !request.frontends.is_empty()
        && frontend_recovery_action(read_phase, &frontend_states, has_frontend_backups, recovery)
    {
        recovery = Some(RecoveryAction::Restore);
    }
    if matches!(
        recovery,
        Some(RecoveryAction::Restore | RecoveryAction::CompleteRollback)
    ) {
        let reason = if recovery == Some(RecoveryAction::CompleteRollback) {
            "检测到回滚中断，继续恢复旧产物并检查服务健康状态"
        } else {
            "检测到部署中断，恢复备份并检查服务健康状态"
        };
        let state = rollback_and_record(
            config,
            &request,
            &backup,
            &frontends,
            &mut frontend_states,
            health_url,
            api_health_url,
            reason,
        )?;
        finish_recovery_request(config, request_path, id, state)?;
        return Ok(());
    }
    if recovery == Some(RecoveryAction::Complete) {
        let state = finish_installed_deployment(
            config,
            &request,
            &backup,
            &frontends,
            &mut frontend_states,
            health_url,
            api_health_url,
            deadline,
        )?;
        finish_recovery_request(config, request_path, id, state)?;
        return Ok(());
    }

    let (staged, staged_frontends) = match stage_request(config, &request, &run_dir, deadline) {
        Ok(staged) => staged,
        Err(error) => {
            write_failure(
                config,
                id,
                Some(&request.sha256),
                &format!("产物校验或安全解包失败：{error:#}"),
            )?;
            archive_approved_request(config, request_path, id, false)?;
            return Ok(());
        }
    };
    if recovery.is_none() && request.has_backend() {
        if let Err(error) = copy_regular_file(&config.binary, &backup, deadline) {
            write_failure(
                config,
                id,
                Some(&request.sha256),
                &format!("备份旧二进制失败：{error:#}"),
            )?;
            archive_approved_request(config, request_path, id, false)?;
            return Ok(());
        }
    }
    if let Err(error) =
        write_recovery_marker(config, id, RecoveryPhase::Installing, &frontend_states)
    {
        write_failure(
            config,
            id,
            Some(&request.sha256),
            &format!("写入部署恢复标记失败：{error:#}"),
        )?;
        archive_approved_request(config, request_path, id, false)?;
        return Ok(());
    }
    if request.has_backend() {
        if let Err(error) = install_binary(&staged, &config.binary, deadline) {
            let state = rollback_and_record(
                config,
                &request,
                &backup,
                &frontends,
                &mut frontend_states,
                health_url,
                api_health_url,
                &format!("安装新二进制失败：{error:#}"),
            )?;
            finish_recovery_request(config, request_path, id, state)?;
            return Ok(());
        }
    }
    if let Err(error) = publish_frontends(
        config,
        id,
        &frontends,
        &staged_frontends,
        &mut frontend_states,
        deadline,
    ) {
        let state = rollback_and_record(
            config,
            &request,
            &backup,
            &frontends,
            &mut frontend_states,
            health_url,
            api_health_url,
            &format!("发布前端失败：{error:#}"),
        )?;
        finish_recovery_request(config, request_path, id, state)?;
        return Ok(());
    }

    let state = finish_installed_deployment(
        config,
        &request,
        &backup,
        &frontends,
        &mut frontend_states,
        health_url,
        api_health_url,
        deadline,
    )?;
    finish_recovery_request(config, request_path, id, state)
}

fn finish_recovery_request(
    config: &DeployConfig,
    request_path: &Path,
    id: &str,
    state: DeploymentState,
) -> Result<()> {
    let original = config.request_dir.join(request_filename(id));
    match state {
        DeploymentState::Succeeded | DeploymentState::RolledBack | DeploymentState::Rejected => {
            archive_approved_request(config, request_path, id, false)?;
            if original.exists() {
                archive_request(config, &original, id, false)?;
            }
            Ok(())
        }
        DeploymentState::Failed => {
            quarantine_approved_request(config, request_path, id)?;
            if original.exists() {
                quarantine_request(config, &original, id)?;
            }
            Ok(())
        }
        DeploymentState::Queued => unreachable!(),
    }
}

fn stage_request(
    config: &DeployConfig,
    request: &DeploymentRequest,
    run_dir: &Path,
    deadline: Instant,
) -> Result<(PathBuf, Vec<StagedFrontend>)> {
    let staged = run_dir.join("kych-net.new");
    if request.has_backend() {
        copy_verified_artifact(
            &config.artifact_dir.join(&request.filename),
            &staged,
            request.size,
            &request.sha256,
            deadline,
        )?;
    }
    let mut frontends = Vec::with_capacity(request.frontends.len());
    for frontend in &request.frontends {
        let archive = run_dir.join(format!("{}.tar.gz", frontend.name));
        copy_verified_frontend(
            &config.artifact_dir.join(&frontend.filename),
            &archive,
            frontend.size,
            &frontend.sha256,
            deadline,
        )?;
        let unpacked = run_dir.join(format!("{}-unpacked-{}", frontend.name, Uuid::new_v4()));
        unpack_frontend(&archive, &unpacked, deadline)?;
        let release = run_dir.join(format!("{}-release-{}", frontend.name, Uuid::new_v4()));
        std::fs::rename(unpacked, &release)?;
        frontends.push(StagedFrontend {
            spec: frontend.clone(),
            release,
        });
    }
    Ok((staged, frontends))
}

fn ensure_frontend_states(request: &DeploymentRequest, states: &mut Vec<FrontendRecovery>) {
    for frontend in &request.frontends {
        if !states.iter().any(|state| state.name == frontend.name) {
            states.push(FrontendRecovery {
                name: frontend.name.clone(),
                state: FrontendRecoveryState::Pending,
            });
        }
    }
}

fn set_frontend_state(
    states: &mut [FrontendRecovery],
    name: &str,
    state: FrontendRecoveryState,
) -> Result<()> {
    let recovery = states
        .iter_mut()
        .find(|recovery| recovery.name == name)
        .context("缺少前端恢复状态")?;
    recovery.state = state;
    Ok(())
}

fn publish_frontends(
    config: &DeployConfig,
    id: &str,
    frontends: &[FrontendDeployment],
    staged: &[StagedFrontend],
    states: &mut [FrontendRecovery],
    deadline: Instant,
) -> Result<()> {
    for frontend in frontends {
        remaining(deadline)?;
        let staged = staged
            .iter()
            .find(|staged| staged.spec.name == frontend.name)
            .context("缺少前端暂存目录")?;
        let old_metadata = validate_frontend_target(&frontend.target)?;
        if path_exists(&frontend.backup) {
            bail!("前端备份路径已存在");
        }
        if let Some(ref metadata) = old_metadata {
            chown_tree_like(&staged.release, &metadata)?;
        }
        if old_metadata.is_some() {
            std::fs::rename(&frontend.target, &frontend.backup)?;
            set_frontend_state(states, &frontend.name, FrontendRecoveryState::BackedUp)?;
            write_recovery_marker(config, id, RecoveryPhase::Installing, states)?;
        }
        set_frontend_state(states, &frontend.name, FrontendRecoveryState::Published)?;
        write_recovery_marker(config, id, RecoveryPhase::Installing, states)?;
        std::fs::rename(&staged.release, &frontend.target)?;
    }
    Ok(())
}

fn finish_installed_deployment(
    config: &DeployConfig,
    request: &DeploymentRequest,
    backup: &Path,
    frontends: &[FrontendDeployment],
    states: &mut [FrontendRecovery],
    health_url: &str,
    api_health_url: Option<&str>,
    deadline: Instant,
) -> Result<DeploymentState> {
    let result_path = config.result_dir.join(result_filename(&request.id));
    match deploy_and_check_health(
        config,
        health_url,
        api_health_url,
        deadline,
        request.has_backend(),
    ) {
        Ok(()) => {
            write_recovery_marker(config, &request.id, RecoveryPhase::Verified, states)?;
            write_result(
                &result_path,
                &DeploymentResult {
                    id: request.id.clone(),
                    artifact_sha256: request.sha256.clone(),
                    state: DeploymentState::Succeeded,
                    message: match (request.has_backend(), request.frontends.is_empty()) {
                        (true, true) => "新二进制已安装，服务已通过健康检查".to_string(),
                        (true, false) => "后端、admin 和 editor 已发布，服务已通过健康检查".to_string(),
                        (false, _) => "admin 和 editor 已发布，未重启后端服务".to_string(),
                    },
                    finished_at: Some(chrono::Utc::now().timestamp()),
                },
            )?;
            clear_recovery_phase(config, &request.id)?;
            if path_exists(backup) {
                if let Err(error) = std::fs::remove_file(backup) {
                    tracing::warn!(%error, "清理部署备份失败");
                }
            }
            for frontend in frontends {
                if path_exists(&frontend.backup) {
                    if let Err(error) = std::fs::remove_dir_all(&frontend.backup) {
                        tracing::warn!(%error, "清理前端部署备份失败");
                    }
                }
            }
            println!("部署成功：{}", request.id);
            Ok(DeploymentState::Succeeded)
        }
        Err(error) => rollback_and_record(
            config,
            request,
            backup,
            frontends,
            states,
            health_url,
            api_health_url,
            &format!("{error:#}"),
        ),
    }
}

fn rollback_and_record(
    config: &DeployConfig,
    request: &DeploymentRequest,
    backup: &Path,
    frontends: &[FrontendDeployment],
    states: &mut [FrontendRecovery],
    health_url: &str,
    api_health_url: Option<&str>,
    reason: &str,
) -> Result<DeploymentState> {
    if let Err(error) =
        write_recovery_marker(config, &request.id, RecoveryPhase::RollingBack, states)
    {
        tracing::warn!(%error, "写入回滚恢复标记失败");
    }
    let install_deadline = Instant::now() + Duration::from_secs(45);
    let (state, message) = match rollback(
        config,
        &request.id,
        backup,
        &config.binary,
        frontends,
        states,
        &config.service,
        health_url,
        api_health_url,
        install_deadline,
        request.has_backend(),
    ) {
        Ok(()) => (
            DeploymentState::RolledBack,
            format!("部署失败，已恢复旧产物并通过健康检查：{reason}"),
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
        clear_recovery_phase(config, &request.id)?;
        if path_exists(backup) {
            if let Err(error) = std::fs::remove_file(backup) {
                tracing::warn!(%error, "清理回滚备份失败");
            }
        }
        for frontend in frontends {
            if path_exists(&frontend.backup) {
                if let Err(error) = std::fs::remove_dir_all(&frontend.backup) {
                    tracing::warn!(%error, "清理前端回滚备份失败");
                }
            }
        }
    }
    println!("部署失败：{}，{state:?}", request.id);
    Ok(state)
}

fn deploy_and_check_health(
    config: &DeployConfig,
    health_url: &str,
    api_health_url: Option<&str>,
    deadline: Instant,
    backend: bool,
) -> Result<()> {
    // 仅前端部署不重启服务：nginx 静态目录换入即生效，只做健康核对。
    if backend {
        if let Some(service) = &config.api_service {
            systemctl(service, "restart", remaining(deadline)?)?;
            systemctl(
                service,
                "is-active",
                Duration::from_secs(10).min(remaining(deadline)?),
            )?;
            wait_healthy(
                api_health_url.context("缺少部署 API 健康检查地址")?,
                deadline,
            )
            .context("部署 API 健康检查失败")?;
        }
        systemctl(&config.service, "restart", remaining(deadline)?)?;
        systemctl(
            &config.service,
            "is-active",
            Duration::from_secs(10).min(remaining(deadline)?),
        )?;
    }
    wait_healthy(health_url, deadline)
}

fn rollback(
    config: &DeployConfig,
    id: &str,
    backup: &Path,
    binary: &Path,
    frontends: &[FrontendDeployment],
    states: &mut [FrontendRecovery],
    service: &str,
    health_url: &str,
    api_health_url: Option<&str>,
    install_deadline: Instant,
    backend: bool,
) -> Result<()> {
    let mut errors = Vec::new();
    if backend {
        if let Err(error) = install_binary(backup, binary, install_deadline) {
            errors.push(error.context("恢复旧二进制失败"));
        }
    }
    for frontend in frontends {
        let state = states
            .iter()
            .find(|state| state.name == frontend.name)
            .map(|state| state.state)
            .unwrap_or(FrontendRecoveryState::Pending);
        if let Err(error) = restore_frontend_deployment(config, id, frontend, state, states) {
            errors.push(error.context(format!("恢复 {} 前端失败", frontend.name)));
        }
    }
    if backend {
        if let Some(api_service) = &config.api_service {
            if let Err(error) = systemctl(api_service, "restart", Duration::from_secs(45)) {
                errors.push(error.context("恢复部署 API 服务失败"));
            }
            if let Err(error) = systemctl(api_service, "is-active", Duration::from_secs(10)) {
                errors.push(error);
            }
            if let Some(api_health_url) = api_health_url {
                if let Err(error) =
                    wait_healthy(api_health_url, Instant::now() + Duration::from_secs(60))
                {
                    errors.push(error.context("恢复部署 API 健康检查失败"));
                }
            }
        }
        if let Err(error) = systemctl(service, "restart", Duration::from_secs(45)) {
            errors.push(error);
        }
        if let Err(error) = systemctl(service, "is-active", Duration::from_secs(10)) {
            errors.push(error);
        }
    }
    if let Err(error) = wait_healthy(health_url, Instant::now() + Duration::from_secs(60)) {
        errors.push(error);
    }
    if errors.is_empty() {
        Ok(())
    } else {
        bail!(
            "{}",
            errors
                .iter()
                .map(|error| format!("{error:#}"))
                .collect::<Vec<_>>()
                .join("；")
        )
    }
}

fn restore_frontend_deployment(
    config: &DeployConfig,
    id: &str,
    frontend: &FrontendDeployment,
    state: FrontendRecoveryState,
    states: &mut [FrontendRecovery],
) -> Result<()> {
    if path_exists(&frontend.backup) {
        set_frontend_state(states, &frontend.name, FrontendRecoveryState::Restored)?;
        write_recovery_marker(config, id, RecoveryPhase::RollingBack, states)
            .context("写入前端回滚状态失败")?;
        restore_frontend(frontend, state)
    } else {
        restore_frontend(frontend, state)?;
        set_frontend_state(states, &frontend.name, FrontendRecoveryState::Restored)?;
        write_recovery_marker(config, id, RecoveryPhase::RollingBack, states)
            .context("写入前端回滚状态失败")
    }
}

fn restore_frontend(frontend: &FrontendDeployment, state: FrontendRecoveryState) -> Result<()> {
    if path_exists(&frontend.backup) {
        ensure_directory(&frontend.backup)?;
        if path_exists(&frontend.target) {
            ensure_directory(&frontend.target)?;
            std::fs::remove_dir_all(&frontend.target)?;
        }
        std::fs::rename(&frontend.backup, &frontend.target)?;
    } else {
        match state {
            FrontendRecoveryState::Published => {
                if path_exists(&frontend.target) {
                    ensure_directory(&frontend.target)?;
                    std::fs::remove_dir_all(&frontend.target)?;
                }
            }
            FrontendRecoveryState::BackedUp => {
                if path_exists(&frontend.target) {
                    ensure_directory(&frontend.target)?;
                } else {
                    bail!("前端备份缺失且发布目录不存在");
                }
            }
            FrontendRecoveryState::Pending | FrontendRecoveryState::Restored => {}
        }
    }
    Ok(())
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

fn validate_service_name(service: &str) -> Result<()> {
    if service.is_empty()
        || !service
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        bail!("systemd 服务名不合法");
    }
    Ok(())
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
        .context("部署超时")
}

fn copy_verified_artifact(
    source: &Path,
    destination: &Path,
    size: u64,
    sha256: &str,
    deadline: Instant,
) -> Result<()> {
    copy_verified_file(
        source,
        destination,
        size,
        sha256,
        MAX_ARTIFACT_BYTES,
        true,
        deadline,
    )
}

fn copy_verified_frontend(
    source: &Path,
    destination: &Path,
    size: u64,
    sha256: &str,
    deadline: Instant,
) -> Result<()> {
    copy_verified_frontend_limited(
        source,
        destination,
        size,
        sha256,
        MAX_FRONTEND_BYTES,
        deadline,
    )
}

fn copy_verified_frontend_limited(
    source: &Path,
    destination: &Path,
    size: u64,
    sha256: &str,
    limit: u64,
    deadline: Instant,
) -> Result<()> {
    copy_verified_file(source, destination, size, sha256, limit, false, deadline)
}

fn copy_verified_file(
    source: &Path,
    destination: &Path,
    size: u64,
    sha256: &str,
    limit: u64,
    elf: bool,
    deadline: Instant,
) -> Result<()> {
    remaining(deadline)?;
    ensure_regular_file(source)?;
    let mut input = open_regular(source)?;
    let metadata = input.metadata()?;
    if metadata.len() != size {
        bail!("文件大小与部署请求不一致");
    }
    if size == 0 || size > limit {
        bail!("部署产物超过大小上限");
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .context("创建部署暂存文件失败")?;
    let mut hash = Sha256::new();
    let mut copied = 0_u64;
    if elf {
        let mut header = [0_u8; 64];
        input
            .read_exact(&mut header)
            .context("读取产物 ELF 头失败")?;
        validate_elf_header(&header)?;
        hash.update(header);
        output.write_all(&header)?;
        copied = header.len() as u64;
    }
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        remaining(deadline)?;
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        copied += count as u64;
        if copied > limit {
            bail!("部署产物超过大小上限");
        }
        hash.update(&buffer[..count]);
        output.write_all(&buffer[..count])?;
    }
    if copied != size || hex::encode(hash.finalize()) != sha256 {
        bail!("文件摘要与部署请求不一致");
    }
    output.sync_all()?;
    set_permissions(destination, if elf { 0o755 } else { 0o600 })
}

fn unpack_frontend(source: &Path, destination: &Path, deadline: Instant) -> Result<()> {
    unpack_frontend_limited(source, destination, MAX_FRONTEND_BYTES, deadline)
}

fn unpack_frontend_limited(
    source: &Path,
    destination: &Path,
    limit: u64,
    deadline: Instant,
) -> Result<()> {
    ensure_regular_file(source)?;
    create_private_directory(destination)?;
    let input = open_regular(source)?;
    let mut archive = tar::Archive::new(GzDecoder::new(input));
    let mut paths = HashSet::new();
    let mut total = 0_u64;
    let mut entries = 0_usize;
    let mut has_index = false;
    let mut has_asset = false;
    for entry in archive.entries()? {
        remaining(deadline)?;
        entries += 1;
        if entries > MAX_ARCHIVE_ENTRIES {
            bail!("前端归档条目过多");
        }
        let mut entry = entry?;
        let header = entry.header();
        let entry_type = header.entry_type();
        if !entry_type.is_file() && !entry_type.is_dir() {
            bail!("前端归档包含符号链接、硬链接或特殊条目");
        }
        let size = header.size()?;
        let (path, relative) = safe_archive_path(&entry.path_bytes(), entry_type.is_dir())?;
        if !paths.insert(relative.clone()) {
            bail!("前端归档包含重复路径");
        }
        let output = destination.join(relative);
        if entry_type.is_dir() {
            if size != 0 {
                bail!("前端归档目录大小不为零");
            }
            std::fs::create_dir_all(&output)?;
            set_permissions(&output, 0o755)?;
        } else {
            total = total.checked_add(size).context("前端解压总量溢出")?;
            if total > limit {
                bail!("前端解压总量超过大小上限");
            }
            if let Some(parent) = output.parent() {
                std::fs::create_dir_all(parent)?;
                let mut current = PathBuf::new();
                for component in parent.strip_prefix(destination)?.components() {
                    current.push(component);
                    set_permissions(&destination.join(&current), 0o755)?;
                }
            }
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&output)?;
            let copied = copy_stream_limited(&mut entry, &mut file, size, deadline)?;
            if copied != size {
                bail!("前端归档文件内容不完整");
            }
            file.sync_all()?;
            set_permissions(&output, 0o644)?;
            has_index |= path == "index.html";
            has_asset |= path
                .strip_prefix("assets/")
                .is_some_and(|rest| !rest.is_empty());
        }
    }
    if !has_index || !has_asset {
        bail!("前端归档必须包含 index.html 和 assets/ 下的文件");
    }
    validate_frontend_index(destination)?;
    set_permissions(destination, 0o755)?;
    Ok(())
}

fn validate_frontend_index(destination: &Path) -> Result<()> {
    let index_path = destination.join("index.html");
    ensure_regular_file(&index_path)?;
    let metadata = std::fs::symlink_metadata(&index_path)?;
    if metadata.len() > 1024 * 1024 {
        bail!("前端 index.html 过大");
    }
    let html = std::fs::read_to_string(&index_path).context("读取前端 index.html 失败")?;
    let lowercase = html.to_ascii_lowercase();
    let mut references = 0_usize;
    let mut has_entry_asset = false;
    for attribute in ["src", "href"] {
        for (position, _) in lowercase.match_indices(attribute) {
            if position > 0 && !lowercase.as_bytes()[position - 1].is_ascii_whitespace() {
                continue;
            }
            let bytes = lowercase.as_bytes();
            let mut cursor = position + attribute.len();
            while bytes.get(cursor).is_some_and(u8::is_ascii_whitespace) {
                cursor += 1;
            }
            if bytes.get(cursor) != Some(&b'=') {
                continue;
            }
            cursor += 1;
            while bytes.get(cursor).is_some_and(u8::is_ascii_whitespace) {
                cursor += 1;
            }
            let Some(quote @ (b'\'' | b'"')) = bytes.get(cursor).copied() else {
                continue;
            };
            cursor += 1;
            let Some(length) = html[cursor..].find(char::from(quote)) else {
                bail!("前端 index.html 的资源属性未闭合");
            };
            let value = &html[cursor..cursor + length];
            let path = value.split(['?', '#']).next().unwrap_or_default();
            let relative = [
                "/管理/assets/",
                "/编辑器/assets/",
                "/assets/",
                "./assets/",
                "assets/",
            ]
            .into_iter()
            .find_map(|prefix| {
                path.strip_prefix(prefix)
                    .map(|relative| format!("assets/{relative}"))
            });
            let Some(relative) = relative else {
                continue;
            };
            references += 1;
            has_entry_asset |= relative.ends_with(".js") || relative.ends_with(".css");
            let mut target = destination.to_path_buf();
            for segment in relative.split('/') {
                if segment.is_empty()
                    || matches!(segment, "." | "..")
                    || segment.contains('\\')
                    || segment.chars().any(char::is_control)
                {
                    bail!("前端 index.html 引用了不安全的资源路径");
                }
                target.push(segment);
            }
            ensure_regular_file(&target)
                .with_context(|| format!("前端 index.html 引用的资源不存在：{path}"))?;
        }
    }
    if references == 0 || !has_entry_asset {
        bail!("前端 index.html 必须引用 assets/ 下的 JavaScript 或 CSS 文件");
    }
    Ok(())
}

fn safe_archive_path(bytes: &[u8], directory: bool) -> Result<(String, PathBuf)> {
    if bytes.is_empty() || bytes.len() > 4096 {
        bail!("前端归档路径不合法");
    }
    let mut path = std::str::from_utf8(bytes).context("前端归档路径不是 UTF-8")?;
    if directory {
        path = path.strip_suffix('/').unwrap_or(path);
    }
    if path.is_empty()
        || path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || Path::new(path).is_absolute()
    {
        bail!("前端归档路径不合法");
    }
    let mut relative = PathBuf::new();
    for segment in path.split('/') {
        if segment.is_empty() || matches!(segment, "." | ".." | ".git") {
            bail!("前端归档包含不安全路径段");
        }
        relative.push(segment);
    }
    Ok((path.to_string(), relative))
}

fn copy_stream_limited(
    input: &mut impl Read,
    output: &mut File,
    limit: u64,
    deadline: Instant,
) -> Result<u64> {
    let mut buffer = vec![0_u8; 1024 * 1024];
    let mut copied = 0_u64;
    loop {
        remaining(deadline)?;
        let count = input.read(&mut buffer)?;
        if count == 0 {
            return Ok(copied);
        }
        copied += count as u64;
        if copied > limit {
            bail!("前端解压总量超过大小上限");
        }
        output.write_all(&buffer[..count])?;
    }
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

fn deploy_staging_dir(config: &DeployConfig) -> Result<PathBuf> {
    Ok(config
        .binary
        .parent()
        .context("二进制路径没有父目录")?
        .join(".kych-net-deploy"))
}

fn deploy_backup_dir(config: &DeployConfig) -> Result<PathBuf> {
    Ok(config
        .binary
        .parent()
        .context("二进制路径没有父目录")?
        .join("deploy-backups"))
}

fn frontend_target(config: &DeployConfig, name: &str) -> Result<PathBuf> {
    match name {
        "admin" => Ok(config.admin_dir.clone()),
        "editor" => Ok(config.editor_dir.clone()),
        _ => bail!("前端名称不合法"),
    }
}

fn frontend_backup_path(backup_dir: &Path, id: &str, name: &str) -> PathBuf {
    backup_dir.join(format!("kych-{name}.pre-{id}"))
}

fn recovery_phase_path(config: &DeployConfig, id: &str) -> Result<PathBuf> {
    Ok(deploy_staging_dir(config)?.join(format!("phase-{id}.json")))
}

fn read_recovery_marker(config: &DeployConfig, id: &str) -> Result<Option<RecoveryMarker>> {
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
    if let Ok(phase) = serde_json::from_slice::<RecoveryPhase>(&data) {
        return Ok(Some(RecoveryMarker {
            phase,
            frontends: Vec::new(),
        }));
    }
    let marker: RecoveryMarker = serde_json::from_slice(&data)?;
    let mut names = HashSet::new();
    for frontend in &marker.frontends {
        if !matches!(frontend.name.as_str(), "admin" | "editor")
            || !names.insert(frontend.name.as_str())
        {
            bail!("部署恢复标记中的前端状态不合法");
        }
    }
    Ok(Some(marker))
}

fn write_recovery_marker(
    config: &DeployConfig,
    id: &str,
    phase: RecoveryPhase,
    frontends: &[FrontendRecovery],
) -> Result<()> {
    let path = recovery_phase_path(config, id)?;
    ensure_private_directory(path.parent().context("恢复标记没有父目录")?)?;
    let temporary = path.with_file_name(format!(".phase-{id}-{}.part", Uuid::new_v4()));
    let guard = TemporaryPath(temporary.clone());
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    file.write_all(&serde_json::to_vec(&RecoveryMarker {
        phase,
        frontends: frontends.to_vec(),
    })?)?;
    file.sync_all()?;
    set_permissions(&temporary, 0o600)?;
    std::fs::rename(&temporary, &path)?;
    drop(guard);
    Ok(())
}

fn clear_recovery_phase(config: &DeployConfig, id: &str) -> Result<()> {
    let path = recovery_phase_path(config, id)?;
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("清理部署恢复标记失败"),
    }
}

fn read_request(path: &Path) -> Result<DeploymentRequest> {
    let data = read_request_bytes(path)?;
    serde_json::from_slice(&data).context("解析部署请求失败")
}

fn read_request_bytes(path: &Path) -> Result<Vec<u8>> {
    let file = open_regular(path)?;
    let mut data = Vec::new();
    file.take(MAX_REQUEST_BYTES + 1).read_to_end(&mut data)?;
    if data.len() as u64 > MAX_REQUEST_BYTES {
        bail!("部署请求超过大小上限");
    }
    Ok(data)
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

fn quarantine_request(config: &DeployConfig, path: &Path, id: &str) -> Result<()> {
    let failed = config.request_dir.join("failed");
    ensure_private_directory(&failed)?;
    std::fs::rename(path, failed.join(format!("{id}.json")))?;
    Ok(())
}

fn quarantine_approved_request(config: &DeployConfig, path: &Path, id: &str) -> Result<()> {
    let failed = config.approval_dir.join("failed");
    ensure_private_directory(&failed)?;
    std::fs::rename(path, failed.join(format!("{id}.json")))?;
    Ok(())
}

fn archive_approved_request(
    config: &DeployConfig,
    path: &Path,
    id: &str,
    replay: bool,
) -> Result<()> {
    let processed = config.approval_dir.join("processed");
    ensure_private_directory(&processed)?;
    let name = if replay {
        format!("{id}.replay-{}.json", Uuid::new_v4())
    } else {
        format!("{id}.json")
    };
    std::fs::rename(path, processed.join(name))?;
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

fn validate_frontend_target(path: &Path) -> Result<Option<std::fs::Metadata>> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => Ok(Some(metadata)),
        Ok(_) => bail!("前端发布路径不是普通目录：{}", path.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path.parent().context("前端发布路径没有父目录")?;
            ensure_directory(parent)?;
            Ok(None)
        }
        Err(error) => Err(error.into()),
    }
}

fn ensure_directory(path: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(path)
        .with_context(|| format!("目录不存在：{}", path.display()))?;
    if !metadata.is_dir() || metadata.is_symlink() {
        bail!("路径不是普通目录：{}", path.display());
    }
    Ok(())
}

fn create_private_directory(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => {}
        Ok(_) => bail!("路径不是普通目录：{}", path.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(path)?;
        }
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

fn ensure_private_directory(path: &Path) -> Result<()> {
    create_private_directory(path)?;
    set_permissions(path, 0o700)
}

fn ensure_root_private_directory(path: &Path) -> Result<()> {
    ensure_private_directory(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = std::fs::symlink_metadata(path)?;
        if metadata.uid() != 0 || metadata.mode() & 0o077 != 0 {
            bail!("部署批准目录必须由 root 独占：{}", path.display());
        }
    }
    ensure_root_controlled_directory(path)
}

fn ensure_root_readable_directory(path: &Path) -> Result<()> {
    ensure_directory(path)?;
    ensure_root_controlled_directory(path)
}

pub(crate) fn ensure_root_controlled_directory(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mut current = std::fs::canonicalize(path)?;
        loop {
            let metadata = std::fs::symlink_metadata(&current)?;
            if metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
                bail!(
                    "部署目录及其父目录必须由 root 所有且禁止非 root 写入：{}",
                    current.display()
                );
            }
            if !current.pop() {
                break;
            }
        }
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

pub(crate) fn append_api_audit(path: &Path, line: &[u8]) -> Result<()> {
    if path.exists() {
        ensure_regular_file(path)?;
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = std::fs::symlink_metadata(path)?;
            if metadata.uid() != 0 || metadata.mode() & 0o077 != 0 {
                bail!("部署批准审计日志必须由 root 独占");
            }
        }
    }
    crate::network_guard::rotate_log_if_needed(path, line.len(), 5 * 1024 * 1024, 3)?;
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    let mut file = options.open(path).context("打开部署批准审计日志失败")?;
    ensure_regular_file(path)?;
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata()?;
        if metadata.uid() != 0 || metadata.mode() & 0o077 != 0 {
            bail!("部署批准审计日志必须由 root 独占");
        }
    }
    file.write_all(line)?;
    file.write_all(b"\n")?;
    file.sync_all()?;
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

fn path_exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

fn set_permissions(path: &Path, mode: u32) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
    }
    Ok(())
}

fn chown_tree_like(path: &Path, target: &std::fs::Metadata) -> Result<()> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.is_symlink() || (!metadata.is_dir() && !metadata.is_file()) {
        bail!("前端暂存目录包含特殊文件");
    }
    chown_like(path, target)?;
    if metadata.is_dir() {
        for entry in std::fs::read_dir(path)? {
            chown_tree_like(&entry?.path(), target)?;
        }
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

struct TemporaryTree(PathBuf);

impl Drop for TemporaryTree {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tar::{Builder, EntryType, Header};

    fn request() -> DeploymentRequest {
        DeploymentRequest {
            id: Uuid::new_v4().to_string(),
            filename: artifact_filename(),
            size: 4,
            sha256: "0".repeat(64),
            requested_at: 1,
            frontends: Vec::new(),
        }
    }

    #[test]
    fn frontends_only_result_validates() {
        let result = DeploymentResult {
            id: Uuid::new_v4().to_string(),
            artifact_sha256: String::new(),
            state: DeploymentState::Succeeded,
            message: "admin 和 editor 已发布，未重启后端服务".to_string(),
            finished_at: Some(1),
        };
        assert!(result.validate().is_ok());
        let mut bad = result.clone();
        bad.artifact_sha256 = "zz".to_string();
        assert!(bad.validate().is_err());
    }

    #[test]
    fn frontends_only_request_validates() {
        let mut request = request();
        request.filename = String::new();
        request.size = 0;
        request.sha256 = String::new();
        request.frontends = vec![frontend("admin"), frontend("editor")];
        assert!(request.validate().is_ok());
        assert!(!request.has_backend());
        // 既无后端也无前端：拒绝。
        request.frontends.clear();
        assert!(request.validate().is_err());
        // 仅前端请求不能携带后端字段。
        request.frontends = vec![frontend("admin"), frontend("editor")];
        request.size = 4;
        assert!(request.validate().is_err());
    }

    fn frontend(name: &str) -> DeployFrontend {
        DeployFrontend {
            name: name.to_string(),
            filename: format!("kych-{name}-{}.tar.gz", Uuid::new_v4()),
            size: 1,
            sha256: "0".repeat(64),
        }
    }

    fn artifact_filename() -> String {
        "kych-net-0.4.0-x86_64-unknown-linux-gnu-12345678-1234-1234-1234-123456789abc".to_string()
    }

    fn config(root: &Path) -> DeployConfig {
        DeployConfig {
            artifact_dir: root.join("artifacts"),
            request_dir: root.join("requests"),
            approval_dir: root.join("approvals"),
            result_dir: root.join("deploy-results"),
            binary: root.join("kych-net"),
            admin_dir: root.join("admin"),
            editor_dir: root.join("editor"),
            service: "kych-net".to_string(),
            api_service: None,
            api_health_url: None,
            health_url: "http://127.0.0.1:8080/api/health".to_string(),
            timeout: Duration::from_secs(10),
        }
    }

    fn temp_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!("kychnet-deploy-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn archive(entries: &[(&str, EntryType, &[u8])]) -> Vec<u8> {
        let mut builder = Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
        for (path, kind, contents) in entries {
            let mut header = Header::new_gnu();
            header.set_entry_type(*kind);
            header.set_size(contents.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, *contents).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn archive_with_unsafe_path(path: &str) -> Vec<u8> {
        let mut builder = Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::file());
        header.set_size(3);
        header.set_mode(0o644);
        header.as_old_mut().name[..path.len()].copy_from_slice(path.as_bytes());
        header.set_cksum();
        builder.append(&header, &b"bad"[..]).unwrap();
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn valid_elf_bytes() -> [u8; 64] {
        let mut header = [0_u8; 64];
        header[..4].copy_from_slice(b"\x7fELF");
        header[4] = 2;
        header[5] = 1;
        header[6] = 1;
        header[16..18].copy_from_slice(&2_u16.to_le_bytes());
        header[18..20].copy_from_slice(&host_elf_machine(true).to_le_bytes());
        header[20..24].copy_from_slice(&1_u32.to_le_bytes());
        header[52..54].copy_from_slice(&64_u16.to_le_bytes());
        header
    }

    fn valid_archive() -> Vec<u8> {
        archive(&[
            (
                "index.html",
                EntryType::file(),
                br#"<html><head><script type="module" src="/assets/app.js"></script></head></html>"#,
            ),
            ("assets/", EntryType::dir(), b"" as &[u8]),
            ("assets/app.js", EntryType::file(), b"console.log('ok')"),
        ])
    }

    fn unpack(root: &Path, bytes: &[u8], limit: u64) -> Result<PathBuf> {
        let source = root.join("frontend.tar.gz");
        let destination = root.join("dist");
        std::fs::write(&source, bytes).unwrap();
        unpack_frontend_limited(
            &source,
            &destination,
            limit,
            Instant::now() + Duration::from_secs(10),
        )?;
        Ok(destination)
    }

    #[test]
    fn approval_snapshot_preserves_the_exact_request_bytes() {
        let root = temp_root();
        let path = root
            .join("approvals")
            .join(format!("{}.json", Uuid::new_v4()));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let bytes = br#"{"id":"00000000-0000-0000-0000-000000000000"}"#;
        write_approved_request(&path, bytes).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn approval_directory_cannot_live_inside_service_writable_paths() {
        let root = temp_root();
        let mut config = config(&root);
        std::fs::create_dir_all(&config.artifact_dir).unwrap();
        std::fs::create_dir_all(&config.request_dir).unwrap();
        std::fs::create_dir_all(&config.result_dir).unwrap();
        config.approval_dir = config.artifact_dir.join("approvals");
        std::fs::create_dir_all(&config.approval_dir).unwrap();
        assert!(validate_deploy_targets(&config).is_err());
        config.approval_dir = root.join("approvals");
        config.result_dir = config.approval_dir.join("results");
        std::fs::create_dir_all(&config.result_dir).unwrap();
        std::fs::create_dir_all(&config.approval_dir).unwrap();
        assert!(validate_deploy_targets(&config).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn request_frontends_are_optional_and_strictly_validated() {
        let mut value = request();
        value.validate().unwrap();
        let mut json = serde_json::to_value(&value).unwrap();
        json.as_object_mut().unwrap().remove("frontends");
        let old: DeploymentRequest = serde_json::from_value(json).unwrap();
        assert!(old.frontends.is_empty());
        old.validate().unwrap();

        value.frontends = vec![frontend("admin"), frontend("editor")];
        value.validate().unwrap();
        value.frontends.pop();
        assert!(value.validate().is_err());
        value.frontends = vec![frontend("admin"), frontend("admin")];
        assert!(value.validate().is_err());
        value.frontends = vec![frontend("admin"), frontend("other")];
        assert!(value.validate().is_err());
        value.frontends = vec![frontend("admin"), frontend("editor")];
        value.frontends[0].filename = "kych-editor-../x.tar.gz".to_string();
        assert!(value.validate().is_err());
        value.frontends[0] = frontend("admin");
        value.frontends[0].size = MAX_FRONTEND_BYTES + 1;
        assert!(value.validate().is_err());
        value.frontends[0] = frontend("admin");
        value.frontends[0].sha256 = "bad".to_string();
        assert!(value.validate().is_err());
    }

    #[test]
    fn frontend_filenames_require_the_matching_canonical_uuid() {
        let id = Uuid::new_v4();
        assert!(valid_frontend_filename(
            "admin",
            &format!("kych-admin-{id}.tar.gz")
        ));
        assert!(!valid_frontend_filename(
            "admin",
            &format!("kych-editor-{id}.tar.gz")
        ));
        assert!(!valid_frontend_filename(
            "admin",
            &format!("kych-admin-{id}.tar.gz/extra")
        ));
        assert!(!valid_frontend_filename(
            "admin",
            &format!("kych-admin-{}.tar.gz", id.simple())
        ));
        assert!(!valid_frontend_filename(
            "admin",
            &format!("kych-admin-{}.tar.gz", "a".repeat(180))
        ));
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
    fn frontend_archive_is_safely_unpacked() {
        let root = temp_root();
        let dist = unpack(&root, &valid_archive(), MAX_FRONTEND_BYTES).unwrap();
        assert_eq!(
            std::fs::read_to_string(dist.join("index.html")).unwrap(),
            r#"<html><head><script type="module" src="/assets/app.js"></script></head></html>"#
        );
        assert_eq!(
            std::fs::read_to_string(dist.join("assets/app.js")).unwrap(),
            "console.log('ok')"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&dist).unwrap().permissions().mode() & 0o777,
                0o755
            );
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn frontend_archive_rejects_index_references_to_missing_assets() {
        let root = temp_root();
        let bytes = archive(&[
            (
                "index.html",
                EntryType::file(),
                br#"<script type="module" src="/assets/missing.js"></script>"#,
            ),
            ("assets/app.js", EntryType::file(), b"app"),
        ]);
        assert!(unpack(&root, &bytes, MAX_FRONTEND_BYTES).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn frontend_index_accepts_deployment_base_paths() {
        for prefix in ["/管理", "/编辑器", ""] {
            let root = temp_root();
            std::fs::create_dir_all(root.join("assets")).unwrap();
            std::fs::write(root.join("assets/app.js"), b"app").unwrap();
            std::fs::write(
                root.join("index.html"),
                format!(r#"<script type="module" src="{prefix}/assets/app.js"></script>"#),
            )
            .unwrap();
            validate_frontend_index(&root).unwrap();
            let _ = std::fs::remove_dir_all(root);
        }
    }

    #[test]
    fn frontend_implicit_parent_directories_are_world_traversable() {
        let root = temp_root();
        let bytes = archive(&[
            (
                "index.html",
                EntryType::file(),
                br#"<script type="module" src="./assets/nested/app.js"></script>"#,
            ),
            ("assets/nested/app.js", EntryType::file(), b"app"),
        ]);
        let dist = unpack(&root, &bytes, MAX_FRONTEND_BYTES).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for directory in ["assets", "assets/nested"] {
                assert_eq!(
                    std::fs::metadata(dist.join(directory))
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o755
                );
            }
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn elf_requires_matching_host_architecture_and_executable_type() {
        let mut header = valid_elf_bytes();
        validate_elf_header(&header).unwrap();

        header[16..18].copy_from_slice(&1_u16.to_le_bytes());
        assert!(validate_elf_header(&header).is_err());
        header[16..18].copy_from_slice(&2_u16.to_le_bytes());
        let wrong_machine: u16 = if host_elf_machine(true) == 62 {
            183
        } else {
            62
        };
        header[18..20].copy_from_slice(&wrong_machine.to_le_bytes());
        assert!(validate_elf_header(&header).is_err());
    }

    #[test]
    fn frontend_archive_rejects_unsafe_paths() {
        for path in [
            "../escape",
            "/absolute",
            "assets//app.js",
            "assets/./app.js",
            ".git/config",
            "assets/.git/config",
            "assets\\app.js",
            "assets/\u{1}app.js",
        ] {
            let root = temp_root();
            let bytes = archive_with_unsafe_path(path);
            assert!(unpack(&root, &bytes, MAX_FRONTEND_BYTES).is_err(), "{path}");
            assert!(!root.join("escape").exists());
            let _ = std::fs::remove_dir_all(root);
        }
    }

    #[test]
    fn frontend_archive_rejects_links_and_special_entries() {
        for kind in [
            EntryType::symlink(),
            EntryType::hard_link(),
            EntryType::fifo(),
            EntryType::character_special(),
            EntryType::block_special(),
        ] {
            let root = temp_root();
            let bytes = archive(&[
                ("index.html", EntryType::file(), b"index"),
                ("assets/", EntryType::dir(), b"" as &[u8]),
                ("assets/bad", kind, b""),
            ]);
            assert!(
                unpack(&root, &bytes, MAX_FRONTEND_BYTES).is_err(),
                "{kind:?}"
            );
            let _ = std::fs::remove_dir_all(root);
        }
    }

    #[test]
    fn frontend_archive_enforces_compressed_and_uncompressed_limits() {
        let root = temp_root();
        let bytes = valid_archive();
        let source = root.join("source");
        let destination = root.join("copy");
        std::fs::write(&source, &bytes).unwrap();
        let digest = hex::encode(Sha256::digest(&bytes));
        assert!(copy_verified_frontend_limited(
            &source,
            &destination,
            bytes.len() as u64,
            &digest,
            bytes.len() as u64 - 1,
            Instant::now() + Duration::from_secs(10),
        )
        .is_err());
        assert!(unpack(&root, &bytes, 5).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn frontend_archive_requires_index_and_asset_files() {
        let cases: Vec<Vec<(&str, EntryType, &[u8])>> = vec![
            vec![("index.html", EntryType::file(), b"index" as &[u8])],
            vec![
                ("assets/", EntryType::dir(), b"" as &[u8]),
                ("assets/app.js", EntryType::file(), b"asset" as &[u8]),
            ],
        ];
        for entries in cases {
            let root = temp_root();
            let refs: Vec<_> = entries
                .iter()
                .map(|(path, kind, data)| (*path, *kind, *data))
                .collect();
            assert!(unpack(&root, &archive(&refs), MAX_FRONTEND_BYTES).is_err());
            let _ = std::fs::remove_dir_all(root);
        }
    }

    #[test]
    fn frontend_archive_rejects_duplicate_paths() {
        let root = temp_root();
        let bytes = archive(&[
            ("index.html", EntryType::file(), b"index"),
            ("assets/app.js", EntryType::file(), b"one"),
            ("assets/app.js", EntryType::file(), b"two"),
        ]);
        assert!(unpack(&root, &bytes, MAX_FRONTEND_BYTES).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn frontend_publication_replaces_the_whole_directory_and_can_restore() {
        let root = temp_root();
        std::fs::create_dir_all(root.join("deploy-results")).unwrap();
        let config = config(&root);
        std::fs::create_dir_all(config.admin_dir.join("assets")).unwrap();
        std::fs::write(config.admin_dir.join("index.html"), b"old").unwrap();
        std::fs::write(config.admin_dir.join("assets/old.js"), b"old").unwrap();
        let release = root.join("release");
        std::fs::create_dir_all(release.join("assets")).unwrap();
        std::fs::write(release.join("index.html"), b"new").unwrap();
        std::fs::write(release.join("assets/new.js"), b"new").unwrap();
        let deployment = FrontendDeployment {
            name: "admin".to_string(),
            target: config.admin_dir.clone(),
            backup: root.join("admin-backup"),
        };
        let staged = vec![StagedFrontend {
            spec: frontend("admin"),
            release,
        }];
        let mut states = vec![FrontendRecovery {
            name: "admin".to_string(),
            state: FrontendRecoveryState::Pending,
        }];
        publish_frontends(
            &config,
            &Uuid::new_v4().to_string(),
            &[deployment.clone()],
            &staged,
            &mut states,
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap();
        assert_eq!(
            std::fs::read(config.admin_dir.join("index.html")).unwrap(),
            b"new"
        );
        assert!(!config.admin_dir.join("assets/old.js").exists());
        assert_eq!(
            std::fs::read(deployment.backup.join("assets/old.js")).unwrap(),
            b"old"
        );
        assert_eq!(states[0].state, FrontendRecoveryState::Published);
        restore_frontend(&deployment, states[0].state).unwrap();
        assert_eq!(
            std::fs::read(config.admin_dir.join("index.html")).unwrap(),
            b"old"
        );
        assert!(config.admin_dir.join("assets/old.js").exists());
        assert!(!deployment.backup.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn frontend_rollback_removes_a_new_directory_when_none_existed() {
        let root = temp_root();
        let deployment = FrontendDeployment {
            name: "admin".to_string(),
            target: root.join("admin"),
            backup: root.join("backup"),
        };
        std::fs::create_dir_all(&deployment.target).unwrap();
        std::fs::write(deployment.target.join("index.html"), b"new").unwrap();
        restore_frontend(&deployment, FrontendRecoveryState::Published).unwrap();
        assert!(!deployment.target.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn frontend_rollback_without_backup_survives_restored_marker_write_failure() {
        let root = temp_root();
        let config = config(&root);
        let id = Uuid::new_v4().to_string();
        let deployment = FrontendDeployment {
            name: "admin".to_string(),
            target: config.admin_dir.clone(),
            backup: root.join("admin-backup"),
        };
        std::fs::create_dir_all(&deployment.target).unwrap();
        std::fs::write(deployment.target.join("index.html"), b"new").unwrap();
        let mut states = vec![FrontendRecovery {
            name: "admin".to_string(),
            state: FrontendRecoveryState::Published,
        }];
        write_recovery_marker(&config, &id, RecoveryPhase::Installing, &states).unwrap();
        let staging = deploy_staging_dir(&config).unwrap();
        let saved_staging = root.join("saved-staging");
        std::fs::rename(&staging, &saved_staging).unwrap();
        std::fs::write(&staging, b"not a directory").unwrap();

        assert!(restore_frontend_deployment(
            &config,
            &id,
            &deployment,
            states[0].state,
            &mut states,
        )
        .is_err());
        assert!(!deployment.target.exists());
        assert_eq!(states[0].state, FrontendRecoveryState::Restored);

        std::fs::remove_file(&staging).unwrap();
        std::fs::rename(&saved_staging, &staging).unwrap();
        let marker = read_recovery_marker(&config, &id).unwrap().unwrap();
        assert_eq!(marker.phase, RecoveryPhase::Installing);
        assert_eq!(marker.frontends[0].state, FrontendRecoveryState::Published);
        states[0].state = marker.frontends[0].state;
        restore_frontend_deployment(&config, &id, &deployment, states[0].state, &mut states)
            .unwrap();
        assert!(!deployment.target.exists());
        let marker = read_recovery_marker(&config, &id).unwrap().unwrap();
        assert_eq!(marker.phase, RecoveryPhase::RollingBack);
        assert_eq!(marker.frontends[0].state, FrontendRecoveryState::Restored);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn frontend_recovery_is_conservative_after_partial_publication() {
        let published = vec![
            FrontendRecovery {
                name: "admin".to_string(),
                state: FrontendRecoveryState::Published,
            },
            FrontendRecovery {
                name: "editor".to_string(),
                state: FrontendRecoveryState::Pending,
            },
        ];
        assert!(frontend_recovery_action(
            Some(RecoveryPhase::Installing),
            &published,
            false,
            None
        ));
        assert!(frontend_recovery_action(None, &published, false, None));
        assert!(!frontend_recovery_action(None, &[], false, None));
        let pending = vec![
            FrontendRecovery {
                name: "admin".to_string(),
                state: FrontendRecoveryState::Pending,
            },
            FrontendRecovery {
                name: "editor".to_string(),
                state: FrontendRecoveryState::Pending,
            },
        ];
        assert!(!frontend_recovery_action(None, &pending, false, None));
        assert!(frontend_recovery_action(
            Some(RecoveryPhase::Installing),
            &pending,
            false,
            None
        ));
        assert!(frontend_recovery_action(
            None,
            &pending,
            false,
            Some(RecoveryAction::Complete)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn frontend_target_rejects_symlinks() {
        let root = temp_root();
        let real = root.join("real");
        std::fs::create_dir(&real).unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(validate_frontend_target(&link).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn artifact_copy_checks_size_and_digest() {
        let root = temp_root();
        let source = root.join("artifact");
        let bytes: &[u8] = &valid_elf_bytes();
        std::fs::write(&source, &bytes).unwrap();
        let digest = hex::encode(Sha256::digest(&bytes));
        let destination = root.join("staged");
        let deadline = Instant::now() + Duration::from_secs(10);
        copy_verified_artifact(&source, &destination, bytes.len() as u64, &digest, deadline)
            .unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), bytes);
        let other = root.join("other");
        assert!(copy_verified_artifact(
            &source,
            &other,
            bytes.len() as u64 + 1,
            &digest,
            Instant::now() + Duration::from_secs(10)
        )
        .is_err());
        assert!(copy_verified_artifact(
            &source,
            &root.join("other-digest"),
            bytes.len() as u64,
            &"0".repeat(64),
            Instant::now() + Duration::from_secs(10)
        )
        .is_err());
        assert!(copy_verified_artifact(
            &source,
            &root.join("expired"),
            bytes.len() as u64,
            &digest,
            Instant::now()
        )
        .is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn failed_rollback_request_is_quarantined_without_losing_recovery_data() {
        let root = temp_root();
        let config = config(&root);
        std::fs::create_dir_all(&config.request_dir).unwrap();
        std::fs::create_dir_all(config.binary.parent().unwrap().join("deploy-backups")).unwrap();
        let id = Uuid::new_v4().to_string();
        let path = config.request_dir.join(format!("{id}.json"));
        std::fs::write(&path, b"request").unwrap();
        std::fs::create_dir_all(&config.approval_dir).unwrap();
        let approved = config.approval_dir.join(format!("{id}.json"));
        std::fs::write(&approved, b"approved request").unwrap();
        let marker = config.binary.parent().unwrap().join(".kych-net-deploy");
        std::fs::create_dir_all(&marker).unwrap();
        std::fs::write(marker.join(format!("phase-{id}.json")), b"rolling_back").unwrap();
        let backup = config.binary.parent().unwrap().join("deploy-backups/old");
        std::fs::write(&backup, b"old").unwrap();

        finish_recovery_request(&config, &approved, &id, DeploymentState::Failed).unwrap();

        assert!(!path.exists());
        assert!(!approved.exists());
        assert_eq!(
            std::fs::read(config.request_dir.join(format!("failed/{id}.json"))).unwrap(),
            b"request"
        );
        assert_eq!(
            std::fs::read(config.approval_dir.join(format!("failed/{id}.json"))).unwrap(),
            b"approved request"
        );
        assert_eq!(std::fs::read(&backup).unwrap(), b"old");
        assert!(marker.join(format!("phase-{id}.json")).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn failed_approval_is_quarantined_on_the_same_filesystem() {
        let root = temp_root();
        let config = config(&root);
        std::fs::create_dir_all(&config.approval_dir).unwrap();
        std::fs::create_dir_all(&config.result_dir).unwrap();
        let id = Uuid::new_v4().to_string();
        let approved = config.approval_dir.join(format!("{id}.json"));
        std::fs::write(&approved, b"approved request").unwrap();

        quarantine_failed_approval(&config, &approved, &id).unwrap();

        assert!(!approved.exists());
        let failed: Vec<_> = std::fs::read_dir(config.approval_dir.join("failed"))
            .unwrap()
            .collect::<std::io::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(failed.len(), 1);
        assert_eq!(
            std::fs::read(failed[0].path()).unwrap(),
            b"approved request"
        );
        assert!(config.result_dir.join(result_filename(&id)).exists());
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
        let root = temp_root();
        std::fs::create_dir_all(root.join("deploy-results")).unwrap();
        let config = config(&root);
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
        let root = temp_root();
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

    #[test]
    fn website_approval_binds_backend_and_frontend_digests() {
        let mut request = request();
        request.frontends = vec![frontend("admin"), frontend("editor")];
        validate_confirmed_request(&request, Some(&request.sha256), Some(&request.frontends))
            .unwrap();
        assert!(validate_confirmed_request(&request, Some(&"1".repeat(64)), None).is_err());
        assert!(validate_confirmed_request(&request, None, Some(&[])).is_err());
        let mut changed = request.frontends.clone();
        changed[0].sha256 = "1".repeat(64);
        assert!(validate_confirmed_request(&request, None, Some(&changed)).is_err());
    }

    #[test]
    fn website_rejection_finishes_without_installing() {
        let root = temp_root();
        let config = config(&root);
        for directory in [
            &config.artifact_dir,
            &config.request_dir,
            &config.approval_dir,
            &config.result_dir,
        ] {
            std::fs::create_dir_all(directory).unwrap();
        }
        std::fs::write(&config.binary, b"old").unwrap();
        let request = request();
        let original = config.request_dir.join(request_filename(&request.id));
        std::fs::write(&original, serde_json::to_vec(&request).unwrap()).unwrap();
        let rejection = DeploymentRejection {
            rejected: true,
            artifact_sha256: request.sha256.clone(),
            frontends: request.frontends.clone(),
        };
        let decision = config.approval_dir.join(request_filename(&request.id));
        std::fs::write(&decision, serde_json::to_vec(&rejection).unwrap()).unwrap();

        reject_one(&config, &decision, &request.id, &rejection).unwrap();

        assert_eq!(std::fs::read(&config.binary).unwrap(), b"old");
        let result: DeploymentResult = serde_json::from_slice(
            &std::fs::read(config.result_dir.join(result_filename(&request.id))).unwrap(),
        )
        .unwrap();
        assert_eq!(result.state, DeploymentState::Rejected);
        assert!(result.finished_at.is_some());
        assert!(!original.exists());
        assert!(!decision.exists());
        assert!(
            collect_pending_requests(&config.request_dir, &config.approval_dir)
                .unwrap()
                .is_empty()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pending_requests_skip_invalid_and_approved_entries() {
        let root = temp_root();
        let requests = root.join("requests");
        let approvals = root.join("approvals");
        std::fs::create_dir_all(&requests).unwrap();
        std::fs::create_dir_all(&approvals).unwrap();
        let older = request();
        let mut older = older;
        older.requested_at = 1;
        let mut newer = request();
        newer.requested_at = 2;
        let mut approved = request();
        approved.requested_at = 3;
        std::fs::write(
            requests.join(request_filename(&older.id)),
            serde_json::to_vec(&older).unwrap(),
        )
        .unwrap();
        std::fs::write(
            requests.join(request_filename(&newer.id)),
            serde_json::to_vec(&newer).unwrap(),
        )
        .unwrap();
        std::fs::write(
            requests.join(request_filename(&approved.id)),
            serde_json::to_vec(&approved).unwrap(),
        )
        .unwrap();
        std::fs::write(
            approvals.join(request_filename(&approved.id)),
            serde_json::to_vec(&approved).unwrap(),
        )
        .unwrap();
        std::fs::write(requests.join("not-a-uuid.json"), b"{}").unwrap();
        std::fs::write(requests.join(format!("{}.json", Uuid::new_v4())), b"bad").unwrap();
        let pending = collect_pending_requests(&requests, &approvals).unwrap();
        assert_eq!(pending, vec![newer, older]);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn approved_request_write_never_overwrites_existing_content() {
        let root = temp_root();
        let path = root.join(format!("{}.json", Uuid::new_v4()));
        write_approved_request(&path, b"first").unwrap();
        assert!(write_approved_request(&path, b"second").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        assert!(!std::fs::read_dir(&root).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".part")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn audit_log_rejects_symlink_and_writes_private_lines() {
        let root = temp_root();
        let target = root.join("target");
        let link = root.join("audit.jsonl");
        std::fs::write(&target, b"unchanged").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(append_api_audit(&link, b"bad").is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"unchanged");
        std::fs::remove_file(&link).unwrap();
        append_api_audit(&link, b"first").unwrap();
        append_api_audit(&link, b"second").unwrap();
        assert_eq!(std::fs::read(&link).unwrap(), b"first\nsecond\n");
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&link).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn artifact_copy_rejects_symlinks() {
        let root = temp_root();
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
