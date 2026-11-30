use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{Ipv6Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const DEFAULT_LISTEN_PORTS: [u16; 4] = [22, 80, 443, 2222];
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
const LOG_GENERATIONS: u32 = 3;
const EVENT_LIMIT: usize = 100;

#[derive(Debug, Clone)]
pub(crate) struct Config {
    pub state_file: PathBuf,
    pub log_file: PathBuf,
    pub interface: String,
    pub expected_address: Ipv6Addr,
    pub expected_prefix: u8,
    pub gateway: Ipv6Addr,
    pub netplan_file: PathBuf,
    pub probe_host: String,
    pub probe_port: u16,
}

impl Config {
    pub fn validate(&self) -> Result<()> {
        if self.interface.is_empty()
            || self.interface == "."
            || self.interface == ".."
            || self.interface.contains(['/', '\\', '\0'])
        {
            bail!("网络接口名称不合法");
        }
        if self.expected_address.is_unspecified()
            || self.expected_address.is_multicast()
            || self.expected_prefix == 0
            || self.expected_prefix > 128
        {
            bail!("预期 IPv6 地址不合法");
        }
        if self.gateway.is_unspecified() || self.gateway.is_multicast() {
            bail!("预期 IPv6 网关不合法");
        }
        if self.probe_host.is_empty() || self.probe_host.contains(['/', '\\', '\0', ' ']) {
            bail!("公网探测主机名不合法");
        }
        if self.probe_port == 0 {
            bail!("公网探测端口不合法");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct NetworkCheck {
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EventSeverity {
    Info,
    Warning,
    Critical,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct NetworkEvent {
    pub at: i64,
    pub severity: EventSeverity,
    pub message: String,
    pub failed_checks: Vec<String>,
    pub consecutive_failures: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct NetworkStatus {
    pub checked_at: i64,
    pub healthy: bool,
    pub interface: String,
    pub expected_address: String,
    pub gateway: String,
    pub consecutive_failures: u32,
    pub last_healthy_at: Option<i64>,
    pub last_change_at: i64,
    pub checks: Vec<NetworkCheck>,
    pub recent_events: Vec<NetworkEvent>,
}

impl NetworkStatus {
    fn signature(&self) -> Vec<(String, bool)> {
        self.checks
            .iter()
            .map(|check| (check.name.clone(), check.ok))
            .collect()
    }
}

pub(crate) fn run(config: Config) -> Result<()> {
    config.validate()?;
    let now = chrono::Utc::now().timestamp();
    let previous = read_status(&config.state_file).ok();
    let checks = collect_checks(&config);
    let healthy = checks.iter().all(|check| check.ok);
    let failed_checks: Vec<String> = checks
        .iter()
        .filter(|check| !check.ok)
        .map(|check| check.name.clone())
        .collect();
    let changed = previous
        .as_ref()
        .map(|status| status.signature() != checks_signature(&checks))
        .unwrap_or(true);
    let mut status = NetworkStatus {
        checked_at: now,
        healthy,
        interface: config.interface.clone(),
        expected_address: format!("{}/{}", config.expected_address, config.expected_prefix),
        gateway: config.gateway.to_string(),
        consecutive_failures: if healthy {
            0
        } else {
            previous
                .as_ref()
                .map(|status| status.consecutive_failures.saturating_add(1))
                .unwrap_or(1)
        },
        last_healthy_at: if healthy {
            Some(now)
        } else {
            previous.as_ref().and_then(|status| status.last_healthy_at)
        },
        last_change_at: if changed {
            now
        } else {
            previous
                .as_ref()
                .map(|status| status.last_change_at)
                .unwrap_or(now)
        },
        checks,
        recent_events: previous
            .as_ref()
            .map(|status| status.recent_events.clone())
            .unwrap_or_default(),
    };
    let event = update_events(previous.as_ref(), &mut status, now);
    write_status(&config.state_file, &status)?;
    if let Some(event) = event {
        match event.severity {
            EventSeverity::Info => tracing::info!(
                consecutive_failures = event.consecutive_failures,
                "{}",
                event.message
            ),
            EventSeverity::Warning => tracing::warn!(
                failed_checks = ?event.failed_checks,
                consecutive_failures = event.consecutive_failures,
                "{}",
                event.message
            ),
            EventSeverity::Critical => tracing::error!(
                failed_checks = ?event.failed_checks,
                consecutive_failures = event.consecutive_failures,
                "{}",
                event.message
            ),
        }
        let line = serde_json::to_vec(&event)?;
        append_rotating_log(&config.log_file, &line, MAX_LOG_BYTES, LOG_GENERATIONS)?;
    }
    tracing::info!(healthy, failed_checks = failed_checks.len(), "网络巡检完成");
    if !healthy {
        bail!("网络巡检失败：{}", failed_checks.join("、"));
    }
    Ok(())
}

fn collect_checks(config: &Config) -> Vec<NetworkCheck> {
    vec![
        check_address(config),
        check_default_route(config),
        check_netplan(config),
        check_generated_config(config),
        check_listeners(),
        check_public_probe(config),
    ]
}

fn checks_signature(checks: &[NetworkCheck]) -> Vec<(String, bool)> {
    checks
        .iter()
        .map(|check| (check.name.clone(), check.ok))
        .collect()
}

fn check_address(config: &Config) -> NetworkCheck {
    let output = match run_command(&["-6", "-o", "address", "show", "dev", &config.interface]) {
        Ok(output) => output,
        Err(error) => return NetworkCheck::new("ipv6_address", false, error.to_string()),
    };
    let expected = format!("{}/{}", config.expected_address, config.expected_prefix);
    let mut found = false;
    let mut usable = false;
    let mut details = Vec::new();
    for line in output.lines() {
        let Some(index) = line.find("inet6 ") else {
            continue;
        };
        let address = line[index + 6..].split_whitespace().next().unwrap_or("");
        if address.eq_ignore_ascii_case(&expected) {
            found = true;
            let flags = line.to_ascii_lowercase();
            let address_usable = !flags.contains("tentative") && !flags.contains("dadfailed");
            usable = address_usable;
            details.push(if address_usable {
                format!("{address} 已分配且可用")
            } else {
                format!("{address} 存在但处于 tentative/dadfailed 状态")
            });
        }
    }
    match (found, usable) {
        (true, true) => NetworkCheck::new("ipv6_address", true, details.join("；")),
        (true, false) => NetworkCheck::new("ipv6_address", false, details.join("；")),
        (false, _) => NetworkCheck::new(
            "ipv6_address",
            false,
            format!("接口 {} 上未找到 {expected}", config.interface),
        ),
    }
}

fn check_default_route(config: &Config) -> NetworkCheck {
    let output = match run_command(&["-6", "route", "show", "default"]) {
        Ok(output) => output,
        Err(error) => return NetworkCheck::new("ipv6_route", false, error.to_string()),
    };
    let found = output.lines().any(|line| route_matches(line, config));
    if found {
        NetworkCheck::new(
            "ipv6_route",
            true,
            format!("默认路由经过 {}", config.gateway),
        )
    } else {
        NetworkCheck::new(
            "ipv6_route",
            false,
            format!("默认路由不经过预期网关 {}", config.gateway),
        )
    }
}

fn check_netplan(config: &Config) -> NetworkCheck {
    let metadata = match fs::symlink_metadata(&config.netplan_file) {
        Ok(metadata) => metadata,
        Err(error) => {
            return NetworkCheck::new(
                "netplan_persistent",
                false,
                format!("无法读取 {}：{error}", config.netplan_file.display()),
            )
        }
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return NetworkCheck::new("netplan_persistent", false, "netplan 路径不是普通文件");
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != 0 || metadata.mode() & 0o022 != 0 {
            return NetworkCheck::new(
                "netplan_persistent",
                false,
                "netplan 文件必须由 root 所有且组/其他用户不可写",
            );
        }
    }
    match fs::read_to_string(&config.netplan_file) {
        Ok(text) if config_present(&text, config) => NetworkCheck::new(
            "netplan_persistent",
            true,
            format!("{} 包含预期地址和网关", config.netplan_file.display()),
        ),
        Ok(_) => NetworkCheck::new(
            "netplan_persistent",
            false,
            format!("{} 缺少预期地址或网关", config.netplan_file.display()),
        ),
        Err(error) => NetworkCheck::new("netplan_persistent", false, error.to_string()),
    }
}

fn check_generated_config(config: &Config) -> NetworkCheck {
    let directory = Path::new("/run/systemd/network");
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) => return NetworkCheck::new("netplan_generated", false, format!("{error}")),
    };
    let mut matched = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.contains("netplan") && name.ends_with(".network"))
        {
            continue;
        }
        if let Ok(text) = fs::read_to_string(&path) {
            if config_present(&text, config) {
                matched.push(
                    path.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                );
            }
        }
    }
    if matched.is_empty() {
        NetworkCheck::new(
            "netplan_generated",
            false,
            "systemd 生成的 netplan 网络配置缺少预期地址或网关",
        )
    } else {
        NetworkCheck::new(
            "netplan_generated",
            true,
            format!("已匹配 {}", matched.join("、")),
        )
    }
}

fn check_listeners() -> NetworkCheck {
    match parse_listener_ports("/proc/net/tcp6") {
        Ok(ports) => {
            let missing: Vec<String> = DEFAULT_LISTEN_PORTS
                .iter()
                .filter(|port| !ports.contains(port))
                .map(|port| port.to_string())
                .collect();
            if missing.is_empty() {
                NetworkCheck::new("ipv6_listeners", true, "22、80、443、2222 均在 IPv6 监听")
            } else {
                NetworkCheck::new(
                    "ipv6_listeners",
                    false,
                    format!("IPv6 未监听端口：{}", missing.join("、")),
                )
            }
        }
        Err(error) => NetworkCheck::new("ipv6_listeners", false, error.to_string()),
    }
}

fn check_public_probe(config: &Config) -> NetworkCheck {
    let started = Instant::now();
    let addresses = match (config.probe_host.as_str(), config.probe_port).to_socket_addrs() {
        Ok(addresses) => addresses.filter_map(|address| match address {
            SocketAddr::V6(address) => Some(SocketAddr::V6(address)),
            SocketAddr::V4(_) => None,
        }),
        Err(error) => {
            return NetworkCheck::new(
                "public_ipv6_probe",
                false,
                format!("解析 {} 失败：{error}", config.probe_host),
            )
        }
    };
    let mut addresses: Vec<SocketAddr> = addresses.take(4).collect();
    addresses.sort();
    addresses.dedup();
    for address in addresses {
        match TcpStream::connect_timeout(&address, Duration::from_secs(3)) {
            Ok(_) => {
                return NetworkCheck::new(
                    "public_ipv6_probe",
                    true,
                    format!(
                        "已通过 IPv6 连接 {}，耗时 {} ms",
                        address,
                        started.elapsed().as_millis()
                    ),
                )
            }
            Err(error) => tracing::debug!(%address, %error, "IPv6 公网探测失败"),
        }
    }
    NetworkCheck::new(
        "public_ipv6_probe",
        false,
        format!(
            "无法通过 IPv6 连接 {}:{}",
            config.probe_host, config.probe_port
        ),
    )
}

fn run_command(args: &[&str]) -> Result<String> {
    let output = std::process::Command::new("ip")
        .args(args)
        .output()
        .context("执行 ip 命令失败")?;
    if !output.status.success() {
        bail!(
            "ip {} 失败：{}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn route_matches(line: &str, config: &Config) -> bool {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let expected_gateway = tokens.windows(2).any(|pair| {
        pair[0] == "via"
            && pair[1]
                .parse::<Ipv6Addr>()
                .is_ok_and(|address| address == config.gateway)
    });
    let expected_interface = tokens
        .windows(2)
        .any(|pair| pair[0] == "dev" && pair[1] == config.interface);
    expected_gateway && expected_interface
}

fn config_present(text: &str, config: &Config) -> bool {
    let normalized: String = text
        .chars()
        .filter(|character| !character.is_whitespace() && !matches!(character, '\'' | '"'))
        .flat_map(char::to_lowercase)
        .collect();
    normalized.contains(&config.expected_address.to_string().to_lowercase())
        && normalized.contains(&config.gateway.to_string().to_lowercase())
}

fn parse_listener_ports(path: impl AsRef<Path>) -> Result<Vec<u16>> {
    let mut text = String::new();
    fs::File::open(path)?.read_to_string(&mut text)?;
    let mut ports = Vec::new();
    for line in text.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 4 || fields[3] != "0A" {
            continue;
        }
        let Some((_, port)) = fields[1].rsplit_once(':') else {
            continue;
        };
        if let Ok(port) = u16::from_str_radix(port, 16) {
            ports.push(port);
        }
    }
    ports.sort_unstable();
    ports.dedup();
    Ok(ports)
}

fn update_events(
    previous: Option<&NetworkStatus>,
    status: &mut NetworkStatus,
    now: i64,
) -> Option<NetworkEvent> {
    let previous_healthy = previous.map(|status| status.healthy);
    let event = if status.healthy {
        if previous_healthy == Some(false) {
            Some(NetworkEvent {
                at: now,
                severity: EventSeverity::Info,
                message: "网络巡检已恢复，全部检查通过".to_string(),
                failed_checks: Vec::new(),
                consecutive_failures: 0,
            })
        } else if status
            .recent_events
            .first()
            .is_none_or(|event| now.saturating_sub(event.at) >= 3600)
        {
            Some(NetworkEvent {
                at: now,
                severity: EventSeverity::Info,
                message: "网络巡检正常".to_string(),
                failed_checks: Vec::new(),
                consecutive_failures: 0,
            })
        } else {
            None
        }
    } else if previous_healthy != Some(false) {
        Some(NetworkEvent {
            at: now,
            severity: EventSeverity::Critical,
            message: "网络巡检首次发现异常".to_string(),
            failed_checks: status
                .checks
                .iter()
                .filter(|check| !check.ok)
                .map(|check| check.name.clone())
                .collect(),
            consecutive_failures: status.consecutive_failures,
        })
    } else if previous.is_some_and(|previous| previous.signature() != status.signature()) {
        Some(NetworkEvent {
            at: now,
            severity: EventSeverity::Warning,
            message: "网络巡检失败项发生变化".to_string(),
            failed_checks: status
                .checks
                .iter()
                .filter(|check| !check.ok)
                .map(|check| check.name.clone())
                .collect(),
            consecutive_failures: status.consecutive_failures,
        })
    } else {
        None
    };
    if let Some(event) = event {
        status.recent_events.insert(0, event.clone());
        status.recent_events.truncate(EVENT_LIMIT);
        Some(event)
    } else {
        None
    }
}

fn read_status(path: &Path) -> Result<NetworkStatus> {
    let bytes = fs::read(path)?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn write_status(path: &Path, status: &NetworkStatus) -> Result<()> {
    let parent = path.parent().context("网络状态文件没有父目录")?;
    fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(
        ".status-{}-{}.tmp",
        std::process::id(),
        chrono::Utc::now().timestamp_subsec_nanos()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o644)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    let result = (|| -> Result<()> {
        let mut file = options
            .open(&temporary)
            .context("创建网络状态临时文件失败")?;
        file.write_all(&serde_json::to_vec_pretty(status)?)?;
        file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&temporary, fs::Permissions::from_mode(0o644))?;
        }
        fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn append_rotating_log(path: &Path, line: &[u8], max_bytes: u64, generations: u32) -> Result<()> {
    let parent = path.parent().context("网络日志文件没有父目录")?;
    fs::create_dir_all(parent)?;
    rotate_log_if_needed(path, line.len(), max_bytes, generations)?;
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o640)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    let mut file = options.open(path).context("打开网络日志失败")?;
    file.write_all(line)?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok(())
}

pub(crate) fn rotate_log_if_needed(
    path: &Path,
    incoming_bytes: usize,
    max_bytes: u64,
    generations: u32,
) -> Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error).context("读取日志文件失败"),
    };
    if metadata
        .as_ref()
        .is_some_and(|metadata| !metadata.is_file() || metadata.file_type().is_symlink())
    {
        bail!("日志路径不是普通文件");
    }
    if metadata.is_some_and(|metadata| {
        metadata.len() + incoming_bytes.saturating_add(1) as u64 > max_bytes
    }) {
        for generation in (1..generations).rev() {
            let source = log_path(path, generation);
            let destination = log_path(path, generation + 1);
            if source.exists() {
                let _ = fs::remove_file(&destination);
                fs::rename(&source, &destination)?;
            }
        }
        let destination = log_path(path, 1);
        let _ = fs::remove_file(&destination);
        fs::rename(path, &destination)?;
    }
    Ok(())
}

fn log_path(path: &Path, generation: u32) -> PathBuf {
    path.with_file_name(format!(
        "{}.{generation}",
        path.file_name().unwrap_or_default().to_string_lossy()
    ))
}

impl NetworkCheck {
    fn new(name: &str, ok: bool, detail: impl Into<String>) -> Self {
        Self {
            name: name.to_string(),
            ok,
            detail: detail.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Config {
        Config {
            state_file: PathBuf::from("state.json"),
            log_file: PathBuf::from("events.jsonl"),
            interface: "eth0".to_string(),
            expected_address: "2402:4e00:c054:d100:ba38:3348:6ccc:0".parse().unwrap(),
            expected_prefix: 128,
            gateway: "fe80::feee:ffff:feff:ffff".parse().unwrap(),
            netplan_file: PathBuf::from("netplan.yaml"),
            probe_host: "2606:4700:4700::1111".to_string(),
            probe_port: 53,
        }
    }

    #[test]
    fn config_rejects_prefixes_outside_ipv6_range() {
        let mut cfg = config();
        cfg.expected_prefix = 129;
        assert!(cfg.validate().is_err());
        cfg.expected_prefix = 0;
        assert!(cfg.validate().is_err());
    }

    fn temp_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "kychnet-network-{name}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_subsec_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn address_check_distinguishes_tentative_and_dadfailed() {
        let cfg = config();
        let valid = "2: eth0 inet6 2402:4e00:c054:d100:ba38:3348:6ccc:0/128 scope global dynamic\n";
        assert!(parse_matching_address(valid, &cfg));
        let tentative =
            "2: eth0 inet6 2402:4e00:c054:d100:ba38:3348:6ccc:0/128 scope global tentative\n";
        assert!(!parse_matching_address(tentative, &cfg));
        let dadfailed =
            "2: eth0 inet6 2402:4e00:c054:d100:ba38:3348:6ccc:0/128 scope global dadfailed\n";
        assert!(!parse_matching_address(dadfailed, &cfg));
    }

    fn parse_matching_address(output: &str, cfg: &Config) -> bool {
        let expected = format!("{}/{}", cfg.expected_address, cfg.expected_prefix);
        output.lines().any(|line| {
            let Some(index) = line.find("inet6 ") else {
                return false;
            };
            let address = line[index + 6..].split_whitespace().next().unwrap_or("");
            let lower = line.to_ascii_lowercase();
            address.eq_ignore_ascii_case(&expected)
                && !lower.contains("tentative")
                && !lower.contains("dadfailed")
        })
    }

    #[test]
    fn route_requires_expected_gateway_and_interface() {
        let cfg = config();
        assert!(route_matches(
            "default via fe80::feee:ffff:feff:ffff dev eth0 proto static metric 1024\n",
            &cfg
        ));
        assert!(!route_matches("default via fe80::1 dev eth0\n", &cfg));
        assert!(!route_matches(
            "default via fe80::feee:ffff:feff:ffff dev eth1\n",
            &cfg
        ));
    }

    fn route_matches(line: &str, cfg: &Config) -> bool {
        super::route_matches(line, cfg)
    }

    #[test]
    fn listener_parser_reads_only_listening_ipv6_sockets() {
        let root = temp_root("listeners");
        let path = root.join("tcp6");
        fs::write(
            &path,
            "sl local_address remote_address st\n0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A\n1: 00000000000000000000000000000000:08AE 00000000000000000000000000000000:0000 01\n2: 00000000000000000000000000000000:01BB 00000000000000000000000000000000:0000 0A\n",
        )
        .unwrap();
        assert_eq!(parse_listener_ports(path).unwrap(), vec![80, 443]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn netplan_match_ignores_formatting_but_requires_both_values() {
        let cfg = config();
        assert!(config_present(
            "network:\n  version: 2\n  addresses: ['2402:4e00:c054:d100:ba38:3348:6ccc:0/128']\n  via: FE80::FEEE:FFFF:FEFF:FFFF\n",
            &cfg
        ));
        assert!(!config_present(
            "addresses: [2402:4e00:c054:d100:ba38:3348:6ccc:0/128]\n",
            &cfg
        ));
    }

    #[test]
    fn transitions_log_outage_recovery_and_changed_checks() {
        let mut healthy = NetworkStatus {
            checked_at: 1,
            healthy: true,
            interface: "eth0".to_string(),
            expected_address: "addr".to_string(),
            gateway: "gateway".to_string(),
            consecutive_failures: 0,
            last_healthy_at: Some(1),
            last_change_at: 1,
            checks: vec![NetworkCheck::new("address", true, "ok")],
            recent_events: Vec::new(),
        };
        let first = update_events(None, &mut healthy, 1).unwrap();
        assert_eq!(first.severity, EventSeverity::Info);

        let mut outage = healthy.clone();
        outage.healthy = false;
        outage.consecutive_failures = 1;
        outage.last_healthy_at = None;
        outage.checks[0].ok = false;
        let event = update_events(Some(&healthy), &mut outage, 2).unwrap();
        assert_eq!(event.severity, EventSeverity::Critical);
        assert_eq!(event.failed_checks, vec!["address"]);

        let mut changed = outage.clone();
        changed
            .checks
            .push(NetworkCheck::new("route", false, "missing"));
        let event = update_events(Some(&outage), &mut changed, 3).unwrap();
        assert_eq!(event.severity, EventSeverity::Warning);

        let mut recovered = healthy.clone();
        recovered.checked_at = 4;
        let event = update_events(Some(&changed), &mut recovered, 4).unwrap();
        assert_eq!(event.severity, EventSeverity::Info);
        assert_eq!(event.message, "网络巡检已恢复，全部检查通过");
    }

    #[test]
    fn status_and_logs_are_written_and_rotated() {
        let root = temp_root("files");
        let state = root.join("state.json");
        let log = root.join("events.jsonl");
        let status = NetworkStatus {
            checked_at: 1,
            healthy: true,
            interface: "eth0".to_string(),
            expected_address: "addr".to_string(),
            gateway: "gateway".to_string(),
            consecutive_failures: 0,
            last_healthy_at: Some(1),
            last_change_at: 1,
            checks: Vec::new(),
            recent_events: Vec::new(),
        };
        write_status(&state, &status).unwrap();
        assert_eq!(read_status(&state).unwrap(), status);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&state).unwrap().permissions().mode() & 0o777,
                0o644
            );
        }
        append_rotating_log(&log, b"first", 12, 2).unwrap();
        append_rotating_log(&log, b"second", 12, 2).unwrap();
        append_rotating_log(&log, b"third", 12, 2).unwrap();
        assert_eq!(fs::read_to_string(&log).unwrap(), "third\n");
        assert_eq!(fs::read_to_string(log_path(&log, 1)).unwrap(), "second\n");
        assert_eq!(fs::read_to_string(log_path(&log, 2)).unwrap(), "first\n");
        fs::remove_dir_all(root).unwrap();
    }
}
