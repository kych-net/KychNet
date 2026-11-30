use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::*;

const JOURNALCTL: &str = "/usr/bin/journalctl";
const MAX_LOGS: usize = 500;
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

const SERVICES: &[&str] = &[
    "kych-net.service",
    "kych-net-deploy-api.service",
    "kych-net-deploy.service",
    "kychnet-network-guard.service",
    "nginx.service",
    "postgresql.service",
    "ssh.service",
];

#[derive(Deserialize)]
pub(crate) struct LogsQuery {
    service: Option<String>,
    level: Option<String>,
    hours: Option<u32>,
    q: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct LogEntry {
    pub timestamp: String,
    pub service: String,
    pub priority: String,
    pub request_id: Option<String>,
    pub message: String,
}

#[derive(Serialize)]
pub(crate) struct LogsResponse {
    pub items: Vec<LogEntry>,
    pub retention_hint: String,
}

pub(crate) async fn system_logs(
    State(state): State<AppState>,
    session: Session,
    Query(query): Query<LogsQuery>,
) -> ApiResult<Json<LogsResponse>> {
    let admin = current_admin(&state, &session).await?;
    if state
        .limits
        .check(
            &format!("system-logs:{}", admin.id),
            30,
            Duration::from_secs(60),
        )
        .is_some()
    {
        return Err(ApiError::with_status(
            StatusCode::TOO_MANY_REQUESTS,
            "日志查询过于频繁",
        ));
    }
    let units = match query.service.as_deref() {
        None | Some("") | Some("all") => SERVICES.to_vec(),
        Some(service) => {
            if !SERVICES.contains(&service) {
                return Err(ApiError::with_status(
                    StatusCode::BAD_REQUEST,
                    "日志来源不合法",
                ));
            }
            vec![service]
        }
    };
    let hours = query.hours.unwrap_or(24);
    if !matches!(hours, 1 | 24 | 168) {
        return Err(ApiError::with_status(
            StatusCode::BAD_REQUEST,
            "时间范围不合法",
        ));
    }
    let level = query.level.as_deref().unwrap_or("info");
    if !matches!(
        level,
        "emerg" | "alert" | "crit" | "err" | "warning" | "notice" | "info" | "debug"
    ) {
        return Err(ApiError::with_status(
            StatusCode::BAD_REQUEST,
            "日志级别不合法",
        ));
    }
    let mut keyword = query.q.unwrap_or_default();
    if keyword.trim().is_empty() {
        keyword.clear();
    } else {
        if keyword.chars().count() > 100 || keyword.chars().any(|c| c.is_control()) {
            return Err(ApiError::with_status(
                StatusCode::BAD_REQUEST,
                "关键词过长或包含非法字符",
            ));
        }
    }
    let since = Utc::now() - chrono::Duration::hours(i64::from(hours));
    let items = tokio::time::timeout(
        Duration::from_secs(8),
        query_journal(units, &since, level, &keyword),
    )
    .await
    .map_err(|_| ApiError::with_status(StatusCode::GATEWAY_TIMEOUT, "日志查询超时"))??;
    Ok(Json(LogsResponse {
        items,
        retention_hint: "journald 上限 200 MiB，按系统可用空间保留；工作流构建明细另有保留期。"
            .to_string(),
    }))
}

async fn query_journal(
    units: Vec<&str>,
    since: &DateTime<Utc>,
    level: &str,
    keyword: &str,
) -> ApiResult<Vec<LogEntry>> {
    let mut command = Command::new(JOURNALCTL);
    command
        .args([
            "--output=json",
            "--no-pager",
            "--quiet",
            "--reverse",
            "--lines",
        ])
        .arg(MAX_LOGS.to_string())
        .arg("--since")
        .arg(since.to_rfc3339_opts(SecondsFormat::Secs, true))
        .arg("--priority")
        .arg(level);
    for unit in units {
        command.arg("--unit").arg(unit);
    }
    if !keyword.is_empty() {
        command.arg("--grep").arg(regex_escape(keyword));
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            tracing::error!(%error, "无法启动日志查询");
            ApiError::with_status(StatusCode::INTERNAL_SERVER_ERROR, "日志服务不可用")
        })?;
    let stdout = child.stdout.take().expect("stdout 已配置");
    let stderr = child.stderr.take().expect("stderr 已配置");
    let read_output = async {
        let mut output = Vec::new();
        let mut errors = Vec::new();
        let mut stdout = stdout.take(MAX_OUTPUT_BYTES as u64 + 1);
        let mut stderr = stderr.take(8192);
        let (out, err) = tokio::join!(
            stdout.read_to_end(&mut output),
            stderr.read_to_end(&mut errors),
        );
        (out, err, output, errors)
    };
    let (out, err, output, errors) = read_output.await;
    if out.as_ref().is_ok_and(|read| *read > MAX_OUTPUT_BYTES) || err.is_err() {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err(ApiError::with_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "日志输出超出限制",
        ));
    }
    let status = child.wait().await.map_err(|error| {
        tracing::error!(%error, "等待日志查询失败");
        ApiError::with_status(StatusCode::INTERNAL_SERVER_ERROR, "日志查询失败")
    })?;
    if !status.success() {
        tracing::error!(status = %status, stderr = %String::from_utf8_lossy(&errors), "日志查询失败");
        return Err(ApiError::with_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            "日志查询失败",
        ));
    }
    let mut entries = Vec::new();
    for line in output.split(|byte| *byte == b'\n') {
        if line.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        let Some(message) = value.get("MESSAGE").and_then(Value::as_str) else {
            continue;
        };
        let service = value
            .get("_SYSTEMD_UNIT")
            .and_then(Value::as_str)
            .or_else(|| value.get("_SYSTEMD_USER_UNIT").and_then(Value::as_str))
            .unwrap_or("system")
            .to_string();
        let request_id = value
            .get("REQUEST_ID")
            .and_then(Value::as_str)
            .or_else(|| extract_request_id(message))
            .map(|id| id.chars().take(64).collect());
        entries.push(LogEntry {
            timestamp: value
                .get("__REALTIME_TIMESTAMP")
                .and_then(Value::as_str)
                .and_then(|value| value.parse::<i64>().ok())
                .and_then(DateTime::from_timestamp_micros)
                .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true))
                .unwrap_or_default(),
            service,
            priority: priority_label(value.get("PRIORITY").and_then(Value::as_u64).unwrap_or(6)),
            request_id,
            message: redact(message).chars().take(2000).collect(),
        });
        if entries.len() == MAX_LOGS {
            break;
        }
    }
    entries.reverse();
    Ok(entries)
}

fn priority_label(priority: u64) -> String {
    match priority {
        0 | 1 => "emerg",
        2 => "crit",
        3 => "err",
        4 => "warning",
        5 => "notice",
        7 => "debug",
        _ => "info",
    }
    .to_string()
}

fn regex_escape(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    for character in input.chars() {
        if "\\.^$|?*+()[]{}".contains(character) {
            output.push('\\');
        }
        output.push(character);
    }
    output
}

fn extract_request_id(message: &str) -> Option<&str> {
    let (_, rest) = message.split_once("request_id=")?;
    let id: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    Uuid::parse_str(&id).ok()?;
    let start = message.len() - rest.len();
    Some(&message[start..start + id.len()])
}

fn redact(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut index = 0;
    let bytes = input.as_bytes();
    while index < bytes.len() {
        if bytes[index] == b'?' {
            let end = input[index + 1..]
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '\\'))
                .map(|offset| index + 1 + offset)
                .unwrap_or(input.len());
            output.push_str("?[已脱敏]");
            index = end;
            continue;
        }
        if bytes[index].is_ascii_alphabetic() {
            let start = index;
            while index < bytes.len()
                && (bytes[index].is_ascii_alphanumeric()
                    || bytes[index] == b'_'
                    || bytes[index] == b'-')
            {
                index += 1;
            }
            let key = input[start..index].to_ascii_lowercase();
            let sensitive = [
                "authorization",
                "cookie",
                "password",
                "passwd",
                "token",
                "secret",
                "session",
                "code",
                "api_key",
                "apikey",
            ]
            .iter()
            .any(|name| {
                key == *name
                    || key.ends_with(&format!("_{name}"))
                    || key.ends_with(&format!("-{name}"))
            });
            if sensitive {
                if input[index..].starts_with("\":") {
                    index += 1;
                }
                let separator = input[index..].trim_start_matches(|c: char| c.is_whitespace());
                let mut chars = separator.char_indices();
                if let Some((_, first)) = chars.next() {
                    if matches!(first, '=' | ':') {
                        let rest = &separator[first.len_utf8()..];
                        let rest = rest.trim_start();
                        let end = if key == "authorization"
                            && (rest.starts_with("Bearer ") || rest.starts_with("bearer "))
                        {
                            rest.find(|c: char| {
                                c.is_whitespace() || matches!(c, ',' | ';' | '"' | '\'')
                            })
                            .map(|space| {
                                let token = rest[space..].trim_start();
                                rest.len() - token.len()
                                    + token
                                        .find(|c: char| {
                                            c.is_whitespace() || matches!(c, ',' | ';' | '"' | '\'')
                                        })
                                        .unwrap_or(token.len())
                            })
                            .unwrap_or(rest.len())
                        } else if rest.starts_with('"') || rest.starts_with('\'') {
                            rest[1..]
                                .find(rest.as_bytes()[0] as char)
                                .map(|end| end + 2)
                                .unwrap_or(rest.len())
                        } else {
                            rest.find(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '&'))
                                .unwrap_or(rest.len())
                        };
                        output.push_str(&input[start..index]);
                        output.push_str(&input[index..index + separator.len() - rest.len()]);
                        output.push_str("[敏感字段已脱敏]");
                        index += separator.len() - rest.len() + end;
                        continue;
                    }
                }
            }
            if key == "bearer" {
                let rest = input[index..].trim_start();
                if !rest.is_empty()
                    && !rest.starts_with(|c: char| {
                        c.is_whitespace() || matches!(c, ',' | ';' | '"' | '\'')
                    })
                {
                    let end = rest
                        .find(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '"' | '\''))
                        .unwrap_or(rest.len());
                    output.push_str(&input[start..index]);
                    output.push_str("[认证信息已脱敏]");
                    index += input[index..].len() - rest.len() + end;
                    continue;
                }
            }
            output.push_str(&input[start..index]);
            continue;
        }
        let character = input[index..].chars().next().expect("有效 UTF-8 边界");
        output.push(character);
        index += character.len_utf8();
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_url_queries_and_authentication_fields() {
        assert_eq!(
            redact("GET /callback?code=abc&state=xyz HTTP/1.1"),
            "GET /callback?[已脱敏] HTTP/1.1"
        );
        assert_eq!(
            redact("authorization=Bearer abc password=foo"),
            "authorization=[敏感字段已脱敏] password=[敏感字段已脱敏]"
        );
        assert_eq!(
            redact("Cookie: session=abc; theme=dark"),
            "Cookie: [敏感字段已脱敏]; theme=dark"
        );
        assert_eq!(
            redact("Authorization: Bearer abc"),
            "Authorization: [敏感字段已脱敏]"
        );
        assert_eq!(
            redact("{\"access_token\":\"abc\",\"ok\":true}"),
            "{\"access_token\":[敏感字段已脱敏],\"ok\":true}"
        );
        assert_eq!(redact("正常日志 request_id=123"), "正常日志 request_id=123");
    }

    #[test]
    fn escapes_keywords_and_reads_request_ids() {
        assert_eq!(regex_escape("a.*[b]"), "a\\.\\*\\[b\\]");
        assert!(extract_request_id("request_id=550e8400-e29b-41d4-a716-446655440000 ok").is_some());
        assert!(extract_request_id("request_id=not-a-uuid").is_none());
    }
}
