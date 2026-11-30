mod api;
mod auth;
mod build;
mod cli_cn;
mod collab;
mod config;
mod db;
mod deploy;
mod deploy_api;
mod git;
mod history;
mod mcp;
mod models;
mod network_guard;
mod oauth;
mod project;
#[cfg(target_os = "linux")]
mod publish_static;
mod rate;
mod render;
mod render_cache;
mod service;
mod svg;
mod workflow;

use anyhow::{Context, Result};
use clap::{CommandFactory, Parser, Subcommand};
use std::path::PathBuf;
use tracing_subscriber::EnvFilter;

use config::Config;

/// 站点后端与管理命令行的唯一入口。
///
/// 中文命令先经 `cli_cn` 翻译成英文参数，再交给同一个 clap 解析器，
/// 因此中英文共用同一条执行路径与同一个 service 层。
#[derive(Parser)]
#[command(name = "kych-net", version, about = "站点后端与管理 CLI")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// 启动 HTTP API 服务
    Serve,
    /// 生成静态站点
    Build {
        #[arg(long, default_value = "dist")]
        out: PathBuf,
        /// 只编译这一页（输出路径，例如 xef/index.html）
        #[arg(long)]
        only: Option<String>,
        /// 同时删除这个旧路径的产物（改路径时使用）
        #[arg(long)]
        remove: Option<String>,
    },
    /// 数据库操作
    Db {
        #[command(subcommand)]
        command: DbCommand,
    },
    /// 邀请码管理
    Invite {
        #[command(subcommand)]
        command: InviteCommand,
    },
    /// 用户管理
    User {
        #[command(subcommand)]
        command: UserCommand,
    },
    /// 通行密钥管理
    Passkey {
        #[command(subcommand)]
        command: PasskeyCommand,
    },
    /// 清理项目仓库中的不可达对象与孤立 LFS 文件
    Gc {
        /// 项目名（slug）
        #[arg(long)]
        project: String,
    },
    /// 由 root 批准或处理前后端构建产物部署请求
    Deploy {
        #[command(subcommand)]
        command: DeployCommand,
    },
    /// 巡检公网 IPv6、持久网络配置和关键监听端口（root）
    NetworkGuard {
        #[arg(long, default_value = "/var/lib/kychnet-network/status.json")]
        state_file: PathBuf,
        #[arg(long, default_value = "/var/log/kychnet-network/events.jsonl")]
        log_file: PathBuf,
        #[arg(long, env = "NETWORK_GUARD_INTERFACE", default_value = "eth0")]
        interface: String,
        #[arg(long, env = "NETWORK_GUARD_ADDRESS")]
        expected_address: String,
        #[arg(long, env = "NETWORK_GUARD_GATEWAY")]
        gateway: std::net::Ipv6Addr,
        #[arg(
            long,
            env = "NETWORK_GUARD_NETPLAN_FILE",
            default_value = "/etc/netplan/60-kychnet-ipv6.yaml"
        )]
        netplan_file: PathBuf,
        #[arg(
            long,
            env = "NETWORK_GUARD_PROBE_HOST",
            default_value = "2606:4700:4700::1111"
        )]
        probe_host: String,
        #[arg(long, env = "NETWORK_GUARD_PROBE_PORT", default_value_t = 53)]
        probe_port: u16,
    },
    /// 原子发布管理端或编辑器静态目录（root）
    #[cfg(target_os = "linux")]
    PublishStatic,
    /// 从 stdin 原子写入 root 独占备份文件
    #[cfg(target_os = "linux")]
    #[command(hide = true)]
    BackupWrite {
        #[arg(long)]
        directory: PathBuf,
        #[arg(long)]
        filename: String,
    },
}

#[derive(Subcommand)]
enum DeployCommand {
    /// 处理 root 已批准的部署快照
    Run {
        #[arg(long)]
        artifact_dir: PathBuf,
        #[arg(long)]
        request_dir: PathBuf,
        #[arg(long)]
        approval_dir: PathBuf,
        #[arg(long)]
        result_dir: PathBuf,
        #[arg(long)]
        binary: PathBuf,
        #[arg(long, default_value = "/opt/kych-admin")]
        admin_dir: PathBuf,
        #[arg(long, default_value = "/opt/kych-editor")]
        editor_dir: PathBuf,
        #[arg(long, default_value = "kych-net")]
        service: String,
        /// 部署新二进制后同步升级的 root 部署 API 服务
        #[arg(long)]
        api_service: Option<String>,
        #[arg(long)]
        api_health_url: Option<String>,
        #[arg(long, default_value = "http://127.0.0.1:8080/api/health")]
        health_url: String,
        #[arg(long, default_value_t = 180)]
        timeout_secs: u64,
    },
    /// 校验服务账号提交的产物，并把请求快照复制到 root 独占目录
    Approve {
        #[arg(long)]
        artifact_dir: PathBuf,
        #[arg(long)]
        request_dir: PathBuf,
        #[arg(long)]
        approval_dir: PathBuf,
        id: String,
    },
    /// 启动仅回环监听、由 Nginx 提供 HTTPS 的 root 部署批准 API
    Api {
        #[arg(long, default_value = "127.0.0.1:18081")]
        bind: std::net::SocketAddr,
        #[arg(long)]
        artifact_dir: PathBuf,
        #[arg(long)]
        request_dir: PathBuf,
        #[arg(long)]
        approval_dir: PathBuf,
    },
}

#[derive(Subcommand)]
enum DbCommand {
    Migrate,
    /// 把历史遗留的未压缩 Git 对象压成 zlib（可重复执行）
    Compress,
    /// 把项目对象导出成磁盘全量 pack（需 GIT_OBJECT_BACKEND=disk）
    Offload {
        /// 项目名（slug）
        #[arg(long)]
        project: String,
        /// 删掉冷行，让 PG 只留默认分支 tip 快照作热缓存
        #[arg(long)]
        drop_cold: bool,
    },
    /// 把项目的磁盘 pack 合并成一个，重做全局 delta
    Repack {
        /// 项目名（slug）
        #[arg(long)]
        project: String,
        /// 只保留 refs 可达的对象
        #[arg(long)]
        prune: bool,
    },
}

#[derive(Subcommand)]
enum InviteCommand {
    Create {
        #[arg(long, default_value_t = 1)]
        uses: i32,
        /// 有效期,例如 7d、24h,或 never
        #[arg(long, default_value = "7d")]
        expires: String,
    },
    List,
    Revoke {
        code: String,
    },
}

#[derive(Subcommand)]
enum UserCommand {
    Create {
        username: String,
        /// 授予管理员权限
        #[arg(long)]
        admin: bool,
    },
    List,
    Disable {
        username: String,
    },
    Enable {
        username: String,
    },
}

#[derive(Subcommand)]
enum PasskeyCommand {
    /// 清除某用户全部通行密钥
    Reset { username: String },
}

/// 把原始命令行参数翻译成 clap 能吃的参数列表。
///
/// 纯英文调用原样透传（保留 clap 自己的 `--help` / `--version` 行为）；
/// 带中文的调用交给 `cli_cn` 翻译。返回值第一个元素是程序名，clap 靠它拼 usage。
fn translate_args(raw: &[String]) -> Result<cli_cn::Dispatch, String> {
    // 彩色输出在任何分支之前定好，避免英文路径下帮助文本没有颜色。
    cli_cn::setup_color(raw);

    // clap 的 parse_from 把第一个元素当程序名，所以参数表必须以它开头。
    let mut argv = Vec::with_capacity(raw.len() + 1);
    argv.push("kych-net".to_string());

    // 没有任何参数：打印中英合并的完整帮助。
    if raw.is_empty() {
        return Ok(cli_cn::Dispatch::FullHelp);
    }

    // 英文命令即使带中文参数（用户名、输出目录等）也必须原样交给 clap，
    // 不能被 has_cjk 误判成中文命令。
    if cli_cn::is_english_command(&raw[0]) {
        argv.extend(raw.iter().cloned());
        return Ok(cli_cn::Dispatch::Argv(argv));
    }

    // 纯英文调用原样透传，保留 clap 自己的子命令帮助与报错行为。
    // 顶层 `--help` / `-h` 走合并帮助，子命令级帮助仍交给 clap。
    if !cli_cn::has_cjk(raw) {
        let is_top_help = raw.len() == 1 && matches!(raw[0].as_str(), "--help" | "-h");
        if is_top_help {
            return Ok(cli_cn::Dispatch::FullHelp);
        }
        argv.extend(raw.iter().cloned());
        return Ok(cli_cn::Dispatch::Argv(argv));
    }

    match cli_cn::dispatch(raw)? {
        // 翻译结果不含程序名，补上再交给 clap。
        cli_cn::Dispatch::Argv(translated) => {
            argv.extend(translated);
            Ok(cli_cn::Dispatch::Argv(argv))
        }
        other => Ok(other),
    }
}

/// 完整帮助：clap 的英文子命令列表 + 中文命令一览。
///
/// 英文部分直接取自 clap 自己的命令树，中文部分由 `cli_cn` 提供，
/// 两边共用同一份子命令定义，不会各说各话。
fn print_full_help() {
    let mut cmd = Cli::command();
    cmd = cmd.after_long_help(cli_cn::help_text());
    print!("{}", cmd.render_long_help());
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    // 中文命令连写、不加空格，先翻译成英文参数再交给 clap。
    // 纯英文调用原样透传，行为与改动前一致。
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let cli = match translate_args(&raw) {
        Ok(cli_cn::Dispatch::Argv(argv)) => Cli::parse_from(argv),
        Ok(cli_cn::Dispatch::Print(text)) => {
            println!("{text}");
            return Ok(());
        }
        Ok(cli_cn::Dispatch::FullHelp) => {
            print_full_help();
            return Ok(());
        }
        Err(msg) => {
            eprintln!("{}", cli_cn::error_text(&msg));
            std::process::exit(1);
        }
    };

    if matches!(&cli.command, Command::Deploy { .. }) {
        let Command::Deploy { command } = cli.command else {
            unreachable!();
        };
        return match command {
            DeployCommand::Run {
                artifact_dir,
                request_dir,
                approval_dir,
                result_dir,
                binary,
                admin_dir,
                editor_dir,
                service,
                api_service,
                api_health_url,
                health_url,
                timeout_secs,
            } => deploy::run(deploy::DeployConfig {
                artifact_dir,
                request_dir,
                approval_dir,
                result_dir,
                binary,
                admin_dir,
                editor_dir,
                service,
                api_service,
                api_health_url,
                health_url,
                timeout: std::time::Duration::from_secs(timeout_secs.clamp(60, 900)),
            }),
            DeployCommand::Approve {
                artifact_dir,
                request_dir,
                approval_dir,
                id,
            } => deploy::approve(deploy::ApprovalConfig {
                artifact_dir,
                request_dir,
                approval_dir,
                id,
            }),
            DeployCommand::Api {
                bind,
                artifact_dir,
                request_dir,
                approval_dir,
            } => {
                deploy_api::serve(deploy_api::DeployApiConfig::from_env(
                    bind,
                    artifact_dir,
                    request_dir,
                    approval_dir,
                )?)
                .await
            }
        };
    }

    if let Command::NetworkGuard {
        state_file,
        log_file,
        interface,
        expected_address,
        gateway,
        netplan_file,
        probe_host,
        probe_port,
    } = cli.command
    {
        let (address, expected_prefix) = expected_address
            .split_once('/')
            .context("NETWORK_GUARD_ADDRESS 必须使用 地址/前缀长度 格式")?;
        return network_guard::run(network_guard::Config {
            state_file,
            log_file,
            interface,
            expected_address: address.parse().context("预期 IPv6 地址无效")?,
            expected_prefix: expected_prefix.parse().context("预期 IPv6 前缀长度无效")?,
            gateway,
            netplan_file,
            probe_host,
            probe_port,
        });
    }

    #[cfg(target_os = "linux")]
    if matches!(&cli.command, Command::PublishStatic) {
        return publish_static::publish();
    }

    #[cfg(target_os = "linux")]
    if matches!(&cli.command, Command::BackupWrite { .. }) {
        let Command::BackupWrite {
            directory,
            filename,
        } = cli.command
        else {
            unreachable!();
        };
        return publish_static::write_backup(directory, filename);
    }

    let cfg = Config::from_env()?;
    // 磁盘对象存储是显式开关：不设置时全局 OnceLock 为空，所有读写路径
    // 都与升级前完全一致，线上可以随时回退到纯 PG。
    if cfg.git_object_backend.eq_ignore_ascii_case("disk") {
        let store = git::store::init_disk_store(cfg.git_root.clone());
        tracing::info!(
            root = %store.root().display(),
            "已启用磁盘 Git 对象存储（packfile + idx v2）"
        );
    } else if !cfg.git_object_backend.eq_ignore_ascii_case("pg") {
        anyhow::bail!(
            "GIT_OBJECT_BACKEND 只支持 pg 或 disk，当前为 {}",
            cfg.git_object_backend
        );
    }

    match cli.command {
        Command::Serve => api::serve(cfg).await,
        Command::Build { out, only, remove } => {
            let pool = db::connect(&cfg.database_url).await?;
            match only {
                Some(only) => build::run_one(&pool, &cfg, &out, &only, remove.as_deref()).await,
                None => build::run(&pool, &cfg, &out).await,
            }
        }
        Command::Db { command } => {
            let pool = db::connect(&cfg.database_url).await?;
            match command {
                DbCommand::Migrate => db::migrate(&pool).await,
                DbCommand::Compress => {
                    let (done, skipped) =
                        crate::git::store::compress_existing_objects(&pool).await?;
                    println!("已压缩 {done} 个 Git 对象，{skipped} 个压不动，保持原样");
                    if done > 0 {
                        println!(
                            "提示：批量 UPDATE 会留下 TOAST 死元组，磁盘空间需在运维窗口执行 \
                             VACUUM FULL git_objects 后才会回收（该命令会锁表）"
                        );
                    }
                    Ok(())
                }
                DbCommand::Offload { project, drop_cold } => {
                    let disk = git::store::disk_store()
                        .context("需设置 GIT_OBJECT_BACKEND=disk 才能 offload")?;
                    let project = project::find_project_by_slug(&pool, &project)
                        .await?
                        .context("项目不存在")?;
                    let stats = git::disk::offload(&pool, &project, disk, drop_cold).await?;
                    println!(
                        "已导出 {} 个对象到磁盘全量 pack；PG 保留热集 {} 个，删除冷行 {} 个",
                        stats.objects_written, stats.hot_kept, stats.cold_dropped
                    );
                    if !drop_cold {
                        println!(
                            "提示：PG 仍保留全量字节（双写观察期）。确认稳定后加 --drop-cold 才真正切到 S3"
                        );
                    }
                    Ok(())
                }
                DbCommand::Repack { project, prune } => {
                    let disk = git::store::disk_store()
                        .context("需设置 GIT_OBJECT_BACKEND=disk 才能 repack")?;
                    let project = project::find_project_by_slug(&pool, &project)
                        .await?
                        .context("项目不存在")?;
                    // prune 与磁盘重排共用项目锁，并保护排队事件/run 的提交，
                    // 避免标记后并发 push 或分发引用被删除。
                    let mut lock = git::store::ProjectLock::acquire(&pool, project.id).await?;
                    let keep = if prune {
                        let pending = workflow::dispatch::pending_commits(lock.conn(), project.id)
                            .await?
                            .into_iter()
                            .filter_map(|bytes| git::object::Oid::from_slice(&bytes).ok())
                            .collect();
                        Some(
                            git::gc::mark_reachable(lock.conn(), project.id, pending)
                                .await?
                                .0,
                        )
                    } else {
                        None
                    };
                    let project_id = project.id;
                    let count =
                        tokio::task::spawn_blocking(move || disk.repack(project_id, keep.as_ref()))
                            .await
                            .context("repack 任务失败")??;
                    lock.commit().await?;
                    println!("已合并为 1 个 pack，保留 {count} 个对象");
                    Ok(())
                }
            }
        }
        Command::Invite { command } => {
            let pool = db::connect(&cfg.database_url).await?;
            match command {
                InviteCommand::Create { uses, expires } => {
                    let expires_at = service::parse_expiry(&expires)?;
                    let created = service::create_invite(&pool, None, uses, expires_at).await?;
                    println!("{}", created.code);
                    Ok(())
                }
                InviteCommand::List => {
                    for invite in service::list_invites(&pool).await? {
                        println!(
                            "{}…\t{}/{}\t过期: {}\t作废: {}",
                            invite.code_prefix,
                            invite.used_count,
                            invite.max_uses,
                            invite
                                .expires_at
                                .map(|t| t.to_rfc3339())
                                .unwrap_or_else(|| "never".into()),
                            invite.revoked_at.is_some()
                        );
                    }
                    Ok(())
                }
                InviteCommand::Revoke { code } => {
                    service::revoke_invite_by_code(&pool, &code).await
                }
            }
        }
        Command::User { command } => {
            let pool = db::connect(&cfg.database_url).await?;
            match command {
                UserCommand::Create { username, admin } => {
                    let user = service::create_user(&pool, &username, admin).await?;
                    let (url, secret) =
                        auth::provision_totp(&pool, user.id, &user.username).await?;
                    println!("{}", serde_json::to_string_pretty(&user)?);
                    println!("TOTP 密钥: {secret}");
                    println!("otpauth URL: {url}");
                    Ok(())
                }
                UserCommand::List => {
                    for user in service::list_users(&pool).await? {
                        println!("{}\t{}\t{}", user.id, user.username, user.disabled);
                    }
                    Ok(())
                }
                UserCommand::Disable { username } => {
                    let user = service::find_user_by_username(&pool, &username)
                        .await?
                        .context("用户不存在")?;
                    service::set_user_disabled(&pool, user.id, true).await
                }
                UserCommand::Enable { username } => {
                    let user = service::find_user_by_username(&pool, &username)
                        .await?
                        .context("用户不存在")?;
                    service::set_user_disabled(&pool, user.id, false).await
                }
            }
        }
        Command::Passkey { command } => {
            let pool = db::connect(&cfg.database_url).await?;
            match command {
                PasskeyCommand::Reset { username } => {
                    let user = service::find_user_by_username(&pool, &username)
                        .await?
                        .context("用户不存在")?;
                    service::delete_passkeys(&pool, user.id).await
                }
            }
        }
        Command::Gc { project } => {
            let pool = db::connect(&cfg.database_url).await?;
            let project = project::find_project_by_slug(&pool, &project)
                .await?
                .context("项目不存在")?;
            let stats = git::gc::run(&pool, &cfg.lfs_root, &project).await?;
            println!(
                "已清理项目 {}：对象 {}、提交 {}、路径记录 {}、LFS {}",
                project.slug,
                stats.objects_removed,
                stats.commits_removed,
                stats.paths_removed,
                stats.lfs_removed
            );
            Ok(())
        }
        Command::Deploy { .. } => unreachable!("部署命令已在加载业务配置前处理"),
        Command::NetworkGuard { .. } => unreachable!("网络巡检命令已在加载业务配置前处理"),
        #[cfg(target_os = "linux")]
        Command::PublishStatic | Command::BackupWrite { .. } => {
            unreachable!("静态发布命令已在加载业务配置前处理")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_guard_parses_address_and_gateway_without_business_config() {
        let cli = Cli::try_parse_from([
            "kych-net",
            "network-guard",
            "--expected-address",
            "2001:db8::1/128",
            "--gateway",
            "fe80::1",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::NetworkGuard {
                expected_address,
                ..
            } if expected_address == "2001:db8::1/128"
        ));
    }

    #[test]
    fn english_command_with_chinese_args_passes_through() {
        let raw = vec![
            "user".to_string(),
            "create".to_string(),
            "爱丽丝".to_string(),
        ];
        match translate_args(&raw).unwrap() {
            cli_cn::Dispatch::Argv(argv) => {
                assert_eq!(argv, ["kych-net", "user", "create", "爱丽丝"]);
            }
            _ => panic!("英文命令带中文参数应原样透传"),
        }
    }
}
