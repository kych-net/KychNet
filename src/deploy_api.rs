use anyhow::{bail, Context, Result};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tower_sessions::session::{Id, Record};
use uuid::Uuid;

use crate::api::step_up_fresh;
use crate::deploy::{self, ApprovalConfig, DeployFrontend, DeploymentRequest};
use crate::rate::RateLimiter;

const SESSION_COOKIE: &str = "id";
const MAX_SESSION_BYTES: i64 = 64 * 1024;

#[derive(Debug, Clone)]
pub(crate) struct DeployApiConfig {
    pub(crate) bind: SocketAddr,
    pub(crate) database_url: String,
    pub(crate) admin_origin: String,
    pub(crate) artifact_dir: PathBuf,
    pub(crate) request_dir: PathBuf,
    pub(crate) approval_dir: PathBuf,
    pub(crate) audit_log: PathBuf,
}

impl DeployApiConfig {
    pub(crate) fn from_env(
        bind: SocketAddr,
        artifact_dir: PathBuf,
        request_dir: PathBuf,
        approval_dir: PathBuf,
    ) -> Result<Self> {
        validate_bind(bind)?;
        let database_url = std::env::var("DEPLOY_API_DATABASE_URL")
            .context("DEPLOY_API_DATABASE_URL 未设置；必须使用仅可读会话与用户表的数据库角色")?;
        let mut admin_origin = url::Url::parse(
            &std::env::var("DEPLOY_API_ADMIN_ORIGIN")
                .unwrap_or_else(|_| "https://kych.net".to_string()),
        )
        .context("DEPLOY_API_ADMIN_ORIGIN 不合法")?;
        validate_admin_origin(admin_origin.as_str())?;
        admin_origin.set_port(None).ok();
        let admin_origin = admin_origin.to_string().trim_end_matches('/').to_string();
        let audit_log = approval_dir.join("audit.jsonl");
        Ok(Self {
            bind,
            database_url,
            admin_origin,
            artifact_dir,
            request_dir,
            approval_dir,
            audit_log,
        })
    }

    fn approval(&self, id: String) -> ApprovalConfig {
        ApprovalConfig {
            artifact_dir: self.artifact_dir.clone(),
            request_dir: self.request_dir.clone(),
            approval_dir: self.approval_dir.clone(),
            id,
        }
    }
}

#[derive(Clone)]
struct ApiState {
    pool: PgPool,
    config: Arc<DeployApiConfig>,
    limits: RateLimiter,
}

struct Admin {
    id: Uuid,
    username: String,
}

#[derive(Serialize)]
struct PendingResponse {
    items: Vec<DeploymentRequest>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovalInput {
    sha256: String,
    #[serde(default)]
    frontends: Vec<DeployFrontend>,
}

impl ApprovalInput {
    fn validate(&self) -> Result<(), ApiError> {
        if self.sha256.is_empty() {
            if self.frontends.is_empty() {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "部署请求至少包含后端或前端产物",
                ));
            }
        } else if !deploy::valid_sha256(&self.sha256) {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "部署产物 SHA-256 不合法",
            ));
        }
        deploy::validate_frontends(&self.frontends)
            .map_err(|error| ApiError::new(StatusCode::BAD_REQUEST, error.to_string()))?;
        Ok(())
    }
}

#[derive(Serialize)]
struct ApprovalResponse {
    approved: bool,
    rejected: bool,
    request_id: String,
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn internal(error: anyhow::Error) -> Self {
        let internal = error
            .chain()
            .any(|cause| cause.is::<sqlx::Error>() || cause.is::<std::io::Error>());
        if internal {
            tracing::error!("部署 API 内部错误: {error:#}");
            Self::new(StatusCode::INTERNAL_SERVER_ERROR, "服务器内部错误")
        } else {
            Self::new(StatusCode::BAD_REQUEST, error.to_string())
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(error: anyhow::Error) -> Self {
        Self::internal(error)
    }
}

fn router(state: ApiState) -> Router {
    Router::new()
        .route("/api/deploy/health", get(health))
        .route("/api/deploy/requests", get(list_requests))
        .route("/api/deploy/requests/{id}/approve", post(approve_request))
        .route("/api/deploy/requests/{id}/reject", post(reject_request))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            guard_browser_origin,
        ))
        .layer(middleware::from_fn(no_store))
        .layer(DefaultBodyLimit::max(4096))
        .layer(middleware::from_fn(access_log))
        .with_state(state)
}

pub(crate) async fn serve(config: DeployApiConfig) -> Result<()> {
    if !cfg!(target_os = "linux") {
        bail!("部署 API 只支持 Linux");
    }
    if unsafe { libc::geteuid() } != 0 {
        bail!("部署 API 必须由 root 执行");
    }
    deploy::ensure_root_controlled_directory(
        config
            .audit_log
            .parent()
            .context("部署 API 审计日志没有父目录")?,
    )?;
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(4)
        .connect(&config.database_url)
        .await
        .context("部署 API 数据库连接失败")?;
    let bind = config.bind;
    let state = ApiState {
        pool,
        config: Arc::new(config),
        limits: RateLimiter::default(),
    };
    let app = router(state);
    let listener = tokio::net::TcpListener::bind(bind).await?;
    tracing::info!(address = %bind, "root 部署批准 API 监听回环地址");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

async fn access_log(request: axum::extract::Request, next: Next) -> Response {
    let request_id = Uuid::new_v4().to_string();
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|connect| connect.0);
    let started = std::time::Instant::now();
    let mut response = next.run(request).await;
    let status = response.status();
    response.headers_mut().insert(
        "x-request-id",
        HeaderValue::from_str(&request_id).expect("UUID 是合法 header 值"),
    );
    tracing::info!(
        %request_id,
        method = %method,
        path = %path,
        ?peer,
        status = status.as_u16(),
        duration_ms = started.elapsed().as_millis(),
        "root 部署 API 请求"
    );
    response
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true }))
}

async fn no_store(request: axum::extract::Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

async fn guard_browser_origin(
    State(state): State<ApiState>,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    let method = request.method().clone();
    let headers = request.headers().clone();
    if headers.contains_key("sec-fetch-site")
        && headers
            .get("sec-fetch-site")
            .and_then(|value| value.to_str().ok())
            != Some("same-origin")
    {
        return ApiError::new(StatusCode::FORBIDDEN, "拒绝跨站部署请求").into_response();
    }
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if (method == Method::POST || headers.contains_key(header::ORIGIN))
        && origin != Some(state.config.admin_origin.as_str())
    {
        return ApiError::new(StatusCode::FORBIDDEN, "部署请求 Origin 不合法").into_response();
    }
    next.run(request).await
}

async fn authenticate(
    state: &ApiState,
    headers: &HeaderMap,
) -> std::result::Result<Admin, ApiError> {
    let id = session_cookie(headers)?;
    let data: Option<(Vec<u8>,)> = sqlx::query_as(
        "SELECT data FROM tower_sessions.session
         WHERE id = $1 AND expiry_date > now() AND octet_length(data) <= $2",
    )
    .bind(id.to_string())
    .bind(MAX_SESSION_BYTES)
    .fetch_optional(&state.pool)
    .await
    .map_err(|error| ApiError::internal(error.into()))?;
    let record: Record = data
        .map(|(data,)| rmp_serde::from_slice(&data))
        .transpose()
        .map_err(|_| ApiError::new(StatusCode::UNAUTHORIZED, "登录会话无效"))?
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "登录会话已过期"))?;
    if record.id != id {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "登录会话无效"));
    }
    let user_id = session_user_id(&record.data, Utc::now().timestamp())?;
    let user: Option<(Uuid, String)> = sqlx::query_as(
        "SELECT id, username FROM users
         WHERE id = $1 AND is_admin AND NOT disabled",
    )
    .bind(user_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|error| ApiError::internal(error.into()))?;
    user.map(|(id, username)| Admin { id, username })
        .ok_or_else(|| ApiError::new(StatusCode::FORBIDDEN, "需要管理员权限"))
}

fn session_cookie(headers: &HeaderMap) -> std::result::Result<Id, ApiError> {
    headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|cookies| {
            cookies.split(';').find_map(|part| {
                let (name, value) = part.trim().split_once('=')?;
                (name == SESSION_COOKIE).then_some(value)
            })
        })
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "请先登录管理端"))?
        .parse::<Id>()
        .map_err(|_| ApiError::new(StatusCode::UNAUTHORIZED, "登录会话无效"))
}

fn session_user_id(
    data: &HashMap<String, serde_json::Value>,
    now: i64,
) -> std::result::Result<Uuid, ApiError> {
    let user_id = data
        .get("user_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| Uuid::parse_str(value).ok())
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "请先登录管理端"))?;
    let auth_at = data.get("auth_at").and_then(serde_json::Value::as_i64);
    if !step_up_fresh(auth_at, now) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "批准或拒绝部署需要重新验证身份（登录后的 5 分钟内有效）",
        ));
    }
    Ok(user_id)
}

async fn list_requests(
    State(state): State<ApiState>,
    headers: HeaderMap,
) -> std::result::Result<Json<PendingResponse>, ApiError> {
    let admin = authenticate(&state, &headers).await?;
    if state
        .limits
        .check(
            &format!("deploy-list:{}", admin.id),
            30,
            Duration::from_secs(60),
        )
        .is_some()
    {
        return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "请求过于频繁"));
    }
    let config = state.config.clone();
    let items = tokio::task::spawn_blocking(move || {
        deploy::pending_requests(&config.approval(Uuid::new_v4().to_string()))
    })
    .await
    .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "服务器内部错误"))?
    .map_err(|error| ApiError::internal(error.into()))?;
    Ok(Json(PendingResponse { items }))
}

async fn approve_request(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<ApprovalInput>,
) -> std::result::Result<Json<ApprovalResponse>, ApiError> {
    let admin = authenticate(&state, &headers).await?;
    if state
        .limits
        .check(
            &format!("deploy-decision:{}", admin.id),
            5,
            Duration::from_secs(300),
        )
        .is_some()
    {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "部署审批请求过于频繁",
        ));
    }
    if Uuid::parse_str(&id)
        .ok()
        .as_ref()
        .map(Uuid::to_string)
        .as_deref()
        != Some(id.as_str())
    {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "部署请求 ID 不合法"));
    }
    input.validate()?;
    let config = state.config.clone();
    let approval_id = id.clone();
    let expected_sha256 = input.sha256.clone();
    let frontends = input.frontends.clone();
    let result = tokio::task::spawn_blocking(move || {
        deploy::approve_with_digest(
            config.approval(approval_id),
            Some(&expected_sha256),
            Some(&frontends),
        )
    })
    .await
    .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "服务器内部错误"))?;
    let (status, message) = match &result {
        Ok(()) => (
            StatusCode::OK,
            format!(
                "管理员 {} 批准部署 {}，SHA-256 {}",
                admin.username, id, input.sha256
            ),
        ),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            format!("管理员 {} 批准部署 {} 失败：{error:#}", admin.username, id),
        ),
    };
    let audit_result = write_audit(&state.config.audit_log, &admin.id, &id, status, &message);
    tracing::info!(%message, "部署审批事件");
    match result {
        Ok(()) => {
            if let Err(error) = audit_result {
                tracing::error!(%error, "部署已批准但审计日志写入失败");
                return Err(ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "部署已批准，但审计日志写入失败；请刷新部署状态并检查服务器",
                ));
            }
            Ok(Json(ApprovalResponse {
                approved: true,
                rejected: false,
                request_id: id,
            }))
        }
        Err(error) => {
            if let Err(audit_error) = audit_result {
                tracing::error!(%audit_error, "写入部署批准失败审计日志失败");
            }
            Err(ApiError::internal(error))
        }
    }
}

async fn reject_request(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<ApprovalInput>,
) -> std::result::Result<Json<ApprovalResponse>, ApiError> {
    let admin = authenticate(&state, &headers).await?;
    if state
        .limits
        .check(
            &format!("deploy-decision:{}", admin.id),
            5,
            Duration::from_secs(300),
        )
        .is_some()
    {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "部署审批请求过于频繁",
        ));
    }
    if Uuid::parse_str(&id)
        .ok()
        .as_ref()
        .map(Uuid::to_string)
        .as_deref()
        != Some(id.as_str())
    {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "部署请求 ID 不合法"));
    }
    input.validate()?;
    let config = state.config.clone();
    let rejection_id = id.clone();
    let expected_sha256 = input.sha256.clone();
    let frontends = input.frontends.clone();
    let result = tokio::task::spawn_blocking(move || {
        deploy::reject_with_digest(
            config.approval(rejection_id),
            Some(&expected_sha256),
            Some(&frontends),
        )
    })
    .await
    .map_err(|_| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "服务器内部错误"))?;
    let (status, message) = match &result {
        Ok(()) => (
            StatusCode::OK,
            format!(
                "管理员 {} 拒绝部署 {}，SHA-256 {}",
                admin.username, id, input.sha256
            ),
        ),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            format!("管理员 {} 拒绝部署 {} 失败：{error:#}", admin.username, id),
        ),
    };
    let audit_result = write_audit(&state.config.audit_log, &admin.id, &id, status, &message);
    tracing::info!(%message, "部署审批事件");
    match result {
        Ok(()) => {
            if let Err(error) = audit_result {
                tracing::error!(%error, "部署已拒绝但审计日志写入失败");
                return Err(ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "部署已拒绝，但审计日志写入失败；请刷新部署状态并检查服务器",
                ));
            }
            Ok(Json(ApprovalResponse {
                approved: false,
                rejected: true,
                request_id: id,
            }))
        }
        Err(error) => {
            if let Err(audit_error) = audit_result {
                tracing::error!(%audit_error, "写入部署拒绝失败审计日志失败");
            }
            Err(ApiError::internal(error))
        }
    }
}

fn write_audit(
    path: &PathBuf,
    admin_id: &Uuid,
    request_id: &str,
    status: StatusCode,
    message: &str,
) -> Result<()> {
    let line = serde_json::to_vec(&json!({
        "at": Utc::now().timestamp(),
        "admin_id": admin_id,
        "request_id": request_id,
        "status": status.as_u16(),
        "message": message,
    }))?;
    deploy::append_api_audit(path, &line)
}

fn validate_bind(bind: SocketAddr) -> Result<()> {
    if !bind.ip().is_loopback() {
        bail!("部署 API 只能监听回环地址，HTTPS 必须由 Nginx 终止");
    }
    Ok(())
}

fn validate_admin_origin(value: &str) -> Result<()> {
    let parsed = url::Url::parse(value).context("DEPLOY_API_ADMIN_ORIGIN 不合法")?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none()
        || !matches!(parsed.port_or_known_default(), Some(443))
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || !parsed.query().is_none()
        || parsed.fragment().is_some()
    {
        bail!("DEPLOY_API_ADMIN_ORIGIN 必须是 https://主机[:443] 形式的纯 origin");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_origin_requires_plain_https_origin() {
        assert!(validate_admin_origin("https://kych.net").is_ok());
        assert!(validate_admin_origin("https://kych.net:443").is_ok());
        for value in [
            "http://kych.net",
            "https://kych.net/管理/",
            "https://user@kych.net",
            "https://kych.net?x=1",
            "https://kych.net#x",
            "https://kych.net:8443",
            "not a url",
        ] {
            assert!(validate_admin_origin(value).is_err(), "{value}");
        }
    }

    #[test]
    fn api_bind_must_be_loopback() {
        for value in ["127.0.0.1:18081", "[::1]:18081"] {
            assert!(validate_bind(value.parse().unwrap()).is_ok());
        }
        for value in ["0.0.0.0:18081", "[::]:18081", "192.0.2.1:18081"] {
            assert!(validate_bind(value.parse().unwrap()).is_err());
        }
    }

    fn test_state() -> ApiState {
        ApiState {
            pool: PgPoolOptions::new()
                .connect_lazy("postgres://deploy:deploy@127.0.0.1/deploy")
                .unwrap(),
            config: Arc::new(DeployApiConfig {
                bind: "127.0.0.1:18081".parse().unwrap(),
                database_url: "postgres://deploy:deploy@127.0.0.1/deploy".to_string(),
                admin_origin: "https://kych.net".to_string(),
                artifact_dir: PathBuf::from("/tmp/deploy-artifacts"),
                request_dir: PathBuf::from("/tmp/deploy-requests"),
                approval_dir: PathBuf::from("/tmp/deploy-approvals"),
                audit_log: PathBuf::from("/tmp/deploy-approvals/audit.jsonl"),
            }),
            limits: RateLimiter::default(),
        }
    }

    async fn browser_request(
        method: Method,
        uri: &str,
        origin: Option<&str>,
        fetch_site: Option<&str>,
    ) -> Response {
        use axum::body::Body;
        use tower::ServiceExt;
        let mut builder = axum::http::Request::builder().method(&method).uri(uri);
        if method == Method::POST {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        if let Some(origin) = origin {
            builder = builder.header(header::ORIGIN, origin);
        }
        if let Some(site) = fetch_site {
            builder = builder.header("sec-fetch-site", site);
        }
        let body = if method == Method::POST {
            Body::from(format!(r#"{{"sha256":"{}"}}"#, "0".repeat(64)))
        } else {
            Body::empty()
        };
        router(test_state())
            .oneshot(builder.body(body).unwrap())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn browser_origin_guard_rejects_cross_site_requests() {
        let response = browser_request(
            Method::POST,
            "/api/deploy/requests/00000000-0000-0000-0000-000000000000/approve",
            Some("https://evil.example"),
            Some("same-origin"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let response = browser_request(
            Method::POST,
            "/api/deploy/requests/00000000-0000-0000-0000-000000000000/reject",
            Some("https://evil.example"),
            Some("same-origin"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let response = browser_request(
            Method::POST,
            "/api/deploy/requests/00000000-0000-0000-0000-000000000000/approve",
            Some("https://kych.net"),
            Some("cross-site"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let response = browser_request(Method::GET, "/api/deploy/health", None, Some("管理")).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let response = browser_request(
            Method::POST,
            "/api/deploy/requests/00000000-0000-0000-0000-000000000000/approve",
            None,
            None,
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn browser_origin_guard_allows_only_the_admin_origin() {
        let response = browser_request(
            Method::GET,
            "/api/deploy/health",
            Some("https://kych.net"),
            Some("same-origin"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        for (method, uri) in [
            (Method::GET, "/api/deploy/requests"),
            (
                Method::POST,
                "/api/deploy/requests/00000000-0000-0000-0000-000000000000/approve",
            ),
            (
                Method::POST,
                "/api/deploy/requests/00000000-0000-0000-0000-000000000000/reject",
            ),
        ] {
            let response = browser_request(
                method,
                uri,
                Some("https://kych.net/管理/"),
                Some("same-origin"),
            )
            .await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
    }

    #[tokio::test]
    async fn reject_route_requires_a_session() {
        let response = browser_request(
            Method::POST,
            "/api/deploy/requests/00000000-0000-0000-0000-000000000000/reject",
            Some("https://kych.net"),
            Some("same-origin"),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn session_cookie_is_required_and_must_decode() {
        let mut headers = HeaderMap::new();
        assert_eq!(
            session_cookie(&headers).unwrap_err().status,
            StatusCode::UNAUTHORIZED
        );
        headers.insert(header::COOKIE, "theme=classic".parse().unwrap());
        assert_eq!(
            session_cookie(&headers).unwrap_err().status,
            StatusCode::UNAUTHORIZED
        );
        headers.insert(header::COOKIE, "id=not-base64".parse().unwrap());
        assert_eq!(
            session_cookie(&headers).unwrap_err().status,
            StatusCode::UNAUTHORIZED
        );
        let id = Id::default();
        headers.insert(
            header::COOKIE,
            format!("theme=classic; id={id}").parse().unwrap(),
        );
        assert_eq!(session_cookie(&headers).unwrap(), id);
    }

    #[test]
    fn session_snapshot_requires_known_user_and_fresh_step_up() {
        let user_id = Uuid::new_v4();
        let now = 1_800_000_000;
        let fresh = HashMap::from_iter([
            ("user_id".to_string(), json!(user_id.to_string())),
            ("auth_at".to_string(), json!(now - 299)),
        ]);
        assert_eq!(session_user_id(&fresh, now).unwrap(), user_id);
        for data in [
            HashMap::from_iter([("auth_at".to_string(), json!(now))]),
            HashMap::from_iter([
                ("user_id".to_string(), json!("not-a-uuid")),
                ("auth_at".to_string(), json!(now)),
            ]),
        ] {
            assert_eq!(
                session_user_id(&data, now).unwrap_err().status,
                StatusCode::UNAUTHORIZED
            );
        }
        for auth_at in [None, Some(now - 300), Some(now + 300)] {
            let data = HashMap::from_iter([
                ("user_id".to_string(), json!(user_id.to_string())),
                ("auth_at".to_string(), json!(auth_at)),
            ]);
            assert_eq!(
                session_user_id(&data, now).unwrap_err().status,
                StatusCode::FORBIDDEN
            );
        }
    }

    #[test]
    fn stored_session_id_must_match_the_cookie() {
        let cookie_id = Id::default();
        let other_id = Id::default();
        let data: HashMap<String, serde_json::Value> = HashMap::from_iter([
            ("user_id".to_string(), json!(Uuid::new_v4().to_string())),
            ("auth_at".to_string(), json!(1_800_000_000)),
        ]);
        let expiry = time::OffsetDateTime::from_unix_timestamp(1_800_000_000).unwrap();
        let bytes = rmp_serde::to_vec(&(other_id, data, expiry)).unwrap();
        let record: Record = rmp_serde::from_slice(&bytes).unwrap();
        assert_ne!(record.id, cookie_id);
    }

    #[test]
    fn approval_input_rejects_unknown_fields() {
        let input: ApprovalInput =
            serde_json::from_value(json!({"sha256": "a".repeat(64)})).unwrap();
        assert!(input.frontends.is_empty());
        assert!(deploy::valid_sha256(&input.sha256));
        assert!(!deploy::valid_sha256("short"));
        assert!(serde_json::from_value::<ApprovalInput>(
            json!({"sha256": "a".repeat(64), "admin": true})
        )
        .is_err());
    }

    fn frontend(name: &str) -> DeployFrontend {
        DeployFrontend {
            name: name.to_string(),
            filename: format!("kych-{name}-{}.tar.gz", Uuid::new_v4()),
            size: 1,
            sha256: "a".repeat(64),
        }
    }

    #[test]
    fn approval_input_accepts_frontend_only_empty_backend_digest() {
        let input = ApprovalInput {
            sha256: String::new(),
            frontends: vec![frontend("admin")],
        };
        input.validate().unwrap();
    }

    #[test]
    fn approval_input_rejects_missing_artifacts_and_invalid_digests() {
        let input = ApprovalInput {
            sha256: String::new(),
            frontends: Vec::new(),
        };
        assert!(input.validate().is_err());

        let input = ApprovalInput {
            sha256: "short".to_string(),
            frontends: vec![frontend("admin")],
        };
        assert!(input.validate().is_err());

        let input = ApprovalInput {
            sha256: String::new(),
            frontends: vec![frontend("editor")],
        };
        assert!(input.validate().is_err());

        let mut input = ApprovalInput {
            sha256: String::new(),
            frontends: vec![frontend("admin")],
        };
        input.frontends[0].sha256 = "short".to_string();
        assert!(input.validate().is_err());
    }
}
