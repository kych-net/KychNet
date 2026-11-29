//! 标准 MCP OAuth 2.1 授权服务器。
//!
//! MCP 客户端先访问 `/mcp` 得到 401 和资源元数据，再通过动态注册拿 client_id，
//! 走授权码 + PKCE，最后用 access token 调 `/mcp`。不再接受任何静态 token。

use askama::Template;
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::{Form, Json};
use base64::Engine;
use chrono::{Duration, Utc};
use rand::{rngs::OsRng, RngCore};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::net::SocketAddr;
use tower_sessions::Session;
use url::Url;
use uuid::Uuid;

use crate::api::AppState;
use crate::auth;
use crate::service;

pub const MCP_RESOURCE: &str = "https://kych.net/mcp";
const OAUTH_ORIGIN: &str = "https://kych.net";
const SCOPES: &str = "content:read content:write project:read project:write pr:read pr:write";
const ACCESS_TTL_SECS: i64 = 3600;
const REFRESH_TTL_SECS: i64 = 30 * 24 * 3600;
const OAUTH_LOGIN_PER_IP: (u32, u64) = (10, 60);
const OAUTH_LOGIN_PER_USER: (u32, u64) = (5, 900);
const OAUTH_REGISTER_PER_IP: (u32, u64) = (10, 60);

/// 校验并规范化 scope：缺省授予全部权限，去重但保留客户端申请顺序。
fn normalize_scope(raw: &str) -> Result<String, String> {
    let supported: Vec<&str> = SCOPES.split_whitespace().collect();
    let mut scopes: Vec<&str> = Vec::new();
    for scope in raw.split_whitespace() {
        if !supported.contains(&scope) {
            return Err(format!("不支持的 OAuth 权限: {scope}"));
        }
        if !scopes.contains(&scope) {
            scopes.push(scope);
        }
    }
    if scopes.is_empty() {
        scopes = supported;
    }
    Ok(scopes.join(" "))
}

fn scope_descriptions(scope: &str) -> Vec<(&str, &'static str)> {
    scope
        .split_whitespace()
        .filter_map(|scope| {
            let description = match scope {
                "content:read" => "读取站点内容与版本历史",
                "content:write" => "写入/删除站点内容与回滚版本",
                "project:read" => "读取项目文件、Git 历史、分支与讨论",
                "project:write" => "写入项目文件、创建分支与管理讨论",
                "pr:read" => "读取拉取请求（PR）",
                "pr:write" => "创建/评论/合并/关闭拉取请求（PR）",
                _ => return None,
            };
            Some((scope, description))
        })
        .collect()
}

fn random_token(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    OsRng.fill_bytes(&mut raw);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw)
}

fn oauth_ip(state: &AppState, headers: &HeaderMap, peer: SocketAddr) -> String {
    if state.trust_proxy_headers {
        if let Some(value) = headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
        {
            if let Some(first) = value.split(',').next().map(str::trim) {
                if !first.is_empty() {
                    return first.to_ascii_lowercase();
                }
            }
        }
    }
    peer.ip().to_string()
}

fn too_many(retry_after: std::time::Duration) -> Response {
    (
        StatusCode::TOO_MANY_REQUESTS,
        [(
            header::RETRY_AFTER,
            retry_after.as_secs().max(1).to_string(),
        )],
        "请求过于频繁，请稍后再试",
    )
        .into_response()
}

fn hash_token(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

fn pkce_challenge(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// OAuth 页面统一走 askama 模板（自动转义），不再手拼 HTML。
/// 模板继承自 `templates/oauth/base.html`，样式与原实现保持一致。

#[derive(askama::Template)]
#[template(path = "oauth/login.html")]
struct LoginView<'a> {
    fields: &'a OAuthFields,
    error: Option<&'a str>,
    next: String,
    /// 管理端可点击地址（含 /管理/ 子路径），用于「先去管理端登录」这一条。
    admin_url: &'a str,
}

#[derive(askama::Template)]
#[template(path = "oauth/consent.html")]
struct ConsentView<'a> {
    fields: &'a OAuthFields,
    username: &'a str,
    csrf: &'a str,
    scopes: Vec<(&'a str, &'static str)>,
}

#[derive(askama::Template)]
#[template(path = "oauth/message.html")]
struct MessageView<'a> {
    title: &'a str,
    message: &'a str,
}

fn authorize_query(f: &OAuthFields) -> String {
    let mut q = url::form_urlencoded::Serializer::new(String::new());
    q.append_pair("response_type", "code")
        .append_pair("client_id", &f.client_id)
        .append_pair("redirect_uri", &f.redirect_uri)
        .append_pair("state", &f.state)
        .append_pair("scope", &f.scope)
        .append_pair("code_challenge", &f.code_challenge)
        .append_pair("code_challenge_method", &f.code_challenge_method)
        .append_pair("resource", &f.resource);
    format!("/oauth/authorize?{}", q.finish())
}

fn login_page(f: &OAuthFields, error: Option<&str>, admin_url: &str) -> Html<String> {
    let next = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("next", &authorize_query(f))
        .finish();
    Html(
        LoginView {
            fields: f,
            error,
            next,
            admin_url,
        }
        .render()
        .unwrap_or_else(|_| "登录页渲染失败".to_string()),
    )
}

fn consent_page(f: &OAuthFields, csrf: &str, username: &str, scope: &str) -> Html<String> {
    Html(
        ConsentView {
            fields: f,
            username,
            csrf,
            scopes: scope_descriptions(scope),
        }
        .render()
        .unwrap_or_else(|_| "授权页渲染失败".to_string()),
    )
}

fn login_error_page(f: &OAuthFields, message: &str, admin_url: &str) -> Html<String> {
    login_page(f, Some(message), admin_url)
}

#[derive(Debug, Clone, Deserialize)]
pub struct AuthorizeQuery {
    response_type: String,
    client_id: String,
    redirect_uri: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    scope: String,
    code_challenge: String,
    code_challenge_method: String,
    #[serde(default)]
    resource: String,
}

impl AuthorizeQuery {
    fn fields(&self) -> OAuthFields {
        OAuthFields {
            client_id: self.client_id.clone(),
            redirect_uri: self.redirect_uri.clone(),
            state: self.state.clone(),
            scope: self.scope.clone(),
            code_challenge: self.code_challenge.clone(),
            code_challenge_method: self.code_challenge_method.clone(),
            resource: self.resource.clone(),
        }
    }
}

#[derive(Debug, Clone)]
struct OAuthFields {
    client_id: String,
    redirect_uri: String,
    state: String,
    scope: String,
    code_challenge: String,
    code_challenge_method: String,
    resource: String,
}

#[derive(Debug, Deserialize)]
pub struct LoginForm {
    username: String,
    code: String,
    client_id: String,
    redirect_uri: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    scope: String,
    code_challenge: String,
    code_challenge_method: String,
    #[serde(default)]
    resource: String,
}

impl LoginForm {
    fn fields(&self) -> OAuthFields {
        OAuthFields {
            client_id: self.client_id.clone(),
            redirect_uri: self.redirect_uri.clone(),
            state: self.state.clone(),
            scope: self.scope.clone(),
            code_challenge: self.code_challenge.clone(),
            code_challenge_method: self.code_challenge_method.clone(),
            resource: self.resource.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct ApproveForm {
    csrf: String,
    client_id: String,
    redirect_uri: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    scope: String,
    code_challenge: String,
    code_challenge_method: String,
    #[serde(default)]
    resource: String,
}

impl ApproveForm {
    fn fields(&self) -> OAuthFields {
        OAuthFields {
            client_id: self.client_id.clone(),
            redirect_uri: self.redirect_uri.clone(),
            state: self.state.clone(),
            scope: self.scope.clone(),
            code_challenge: self.code_challenge.clone(),
            code_challenge_method: self.code_challenge_method.clone(),
            resource: self.resource.clone(),
        }
    }
}

async fn session_user(state: &AppState, session: &Session) -> Option<crate::models::User> {
    let user_id: Option<Uuid> = session.get("user_id").await.ok().flatten();
    let user_id = user_id?;
    service::find_user_by_id(&state.pool, user_id)
        .await
        .ok()
        .flatten()
        .filter(|user| !user.disabled)
}

async fn validate_authorize(state: &AppState, f: &OAuthFields) -> Result<(), String> {
    if f.redirect_uri.is_empty() || f.client_id.is_empty() {
        return Err("缺少 OAuth 参数".into());
    }
    if f.code_challenge_method != "S256" || f.code_challenge.len() < 43 {
        return Err("必须使用 PKCE S256".into());
    }
    normalize_scope(&f.scope)?;
    let row: Option<(String,)> =
        sqlx::query_as("SELECT redirect_uris::text FROM oauth_clients WHERE client_id = $1")
            .bind(&f.client_id)
            .fetch_optional(&state.pool)
            .await
            .map_err(|e| format!("读取客户端失败: {e}"))?;
    let Some((redirects,)) = row else {
        return Err("未知客户端".into());
    };
    let uris: Vec<String> = serde_json::from_str(&redirects).unwrap_or_default();
    if !uris.iter().any(|uri| uri == &f.redirect_uri) {
        return Err("redirect_uri 未注册".into());
    }
    if !f.resource.is_empty() && f.resource != MCP_RESOURCE {
        return Err("resource 不是本站 MCP 地址".into());
    }
    Ok(())
}

pub async fn authorize(
    State(state): State<AppState>,
    session: Session,
    Query(query): Query<AuthorizeQuery>,
) -> Response {
    if query.response_type != "code" {
        return (StatusCode::BAD_REQUEST, "response_type 必须是 code").into_response();
    }
    let fields = query.fields();
    if let Err(error) = validate_authorize(&state, &fields).await {
        return (
            StatusCode::BAD_REQUEST,
            Html(
                MessageView {
                    title: "请求无法处理",
                    message: &error,
                }
                .render()
                .unwrap_or_else(|_| "请求无法处理".to_string()),
            ),
        )
            .into_response();
    }
    match session_user(&state, &session).await {
        None => login_page(&fields, None, &state.admin_url).into_response(),
        Some(user) => {
            let csrf = random_token(24);
            if session.insert("oauth_csrf", csrf.clone()).await.is_err() {
                return (StatusCode::INTERNAL_SERVER_ERROR, "会话写入失败").into_response();
            }
            let scope = normalize_scope(&fields.scope).expect("validate_authorize 已校验 scope");
            consent_page(&fields, &csrf, &user.username, &scope).into_response()
        }
    }
}

pub async fn login(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    session: Session,
    Form(form): Form<LoginForm>,
) -> Response {
    let ip = oauth_ip(&state, &headers, peer);
    if let Some(retry_after) = state.limits.check(
        &format!("oauth:login:ip:{ip}"),
        OAUTH_LOGIN_PER_IP.0,
        std::time::Duration::from_secs(OAUTH_LOGIN_PER_IP.1),
    ) {
        return too_many(retry_after);
    }
    let user_key = form.username.trim().to_lowercase();
    if let Some(retry_after) = state.limits.check(
        &format!("oauth:login:user:{user_key}"),
        OAUTH_LOGIN_PER_USER.0,
        std::time::Duration::from_secs(OAUTH_LOGIN_PER_USER.1),
    ) {
        return too_many(retry_after);
    }
    let fields = form.fields();
    if let Err(error) = validate_authorize(&state, &fields).await {
        return (
            StatusCode::BAD_REQUEST,
            Html(
                MessageView {
                    title: "请求无法处理",
                    message: &error,
                }
                .render()
                .unwrap_or_else(|_| "请求无法处理".to_string()),
            ),
        )
            .into_response();
    }
    let Some(user) = service::find_user_by_username(&state.pool, form.username.trim())
        .await
        .ok()
        .flatten()
    else {
        return login_error_page(&fields, "用户名或验证码错误", &state.admin_url).into_response();
    };
    if user.disabled {
        return login_error_page(&fields, "账号已禁用", &state.admin_url).into_response();
    }
    match auth::totp_verify(&state.pool, &user, form.code.trim()).await {
        Ok(true) => {}
        _ => {
            return login_error_page(&fields, "用户名或验证码错误", &state.admin_url)
                .into_response()
        }
    }
    if let Err(error) = establish_session(&session, user.id).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("建立会话失败: {error}"),
        )
            .into_response();
    }
    Redirect::to(&authorize_query(&fields)).into_response()
}

async fn establish_session(session: &Session, user_id: Uuid) -> anyhow::Result<()> {
    session.cycle_id().await?;
    session.insert("user_id", user_id).await?;
    session.insert("auth_at", Utc::now()).await?;
    Ok(())
}

pub async fn approve(
    State(state): State<AppState>,
    session: Session,
    Form(form): Form<ApproveForm>,
) -> Response {
    let fields = form.fields();
    if let Err(error) = validate_authorize(&state, &fields).await {
        return (
            StatusCode::BAD_REQUEST,
            Html(
                MessageView {
                    title: "请求无法处理",
                    message: &error,
                }
                .render()
                .unwrap_or_else(|_| "请求无法处理".to_string()),
            ),
        )
            .into_response();
    }
    let Some(user) = session_user(&state, &session).await else {
        return Redirect::to(&authorize_query(&fields)).into_response();
    };
    let expected: Option<String> = session.get("oauth_csrf").await.ok().flatten();
    if expected.as_deref() != Some(form.csrf.as_str()) {
        return (StatusCode::FORBIDDEN, "CSRF 校验失败").into_response();
    }
    let code = random_token(32);
    let scope = normalize_scope(&fields.scope).expect("validate_authorize 已校验 scope");
    let result = sqlx::query(
        "INSERT INTO oauth_codes
         (code_hash, client_id, user_id, redirect_uri, scope, resource, code_challenge, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(hash_token(&code))
    .bind(&fields.client_id)
    .bind(user.id)
    .bind(&fields.redirect_uri)
    .bind(&scope)
    .bind(MCP_RESOURCE)
    .bind(&fields.code_challenge)
    .bind(Utc::now() + Duration::minutes(10))
    .execute(&state.pool)
    .await;
    if let Err(error) = result {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("创建授权码失败: {error}"),
        )
            .into_response();
    }
    let _ = session.remove::<String>("oauth_csrf").await;
    let mut target = Url::parse(&fields.redirect_uri).expect("已校验的 redirect_uri");
    target.query_pairs_mut().append_pair("code", &code);
    if !fields.state.is_empty() {
        target.query_pairs_mut().append_pair("state", &fields.state);
    }
    Redirect::to(target.as_str()).into_response()
}

#[derive(Debug, Deserialize)]
pub struct RegisterRequest {
    #[serde(default)]
    client_name: String,
    redirect_uris: Vec<String>,
    #[serde(default)]
    #[allow(dead_code)]
    token_endpoint_auth_method: Option<String>,
}

fn valid_redirect_uri(raw: &str) -> bool {
    if raw.len() > 2048 {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if url.fragment().is_some() || url.username() != "" || url.password().is_some() {
        return false;
    }
    match url.scheme() {
        "http" => matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "::1")),
        "https" => url.host_str().is_some(),
        _ => false,
    }
}

pub async fn register(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<RegisterRequest>,
) -> Response {
    let ip = oauth_ip(&state, &headers, peer);
    if let Some(retry_after) = state.limits.check(
        &format!("oauth:register:ip:{ip}"),
        OAUTH_REGISTER_PER_IP.0,
        std::time::Duration::from_secs(OAUTH_REGISTER_PER_IP.1),
    ) {
        return too_many(retry_after);
    }
    if req.redirect_uris.is_empty() || req.redirect_uris.len() > 5 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"invalid_redirect_uri"})),
        )
            .into_response();
    }
    if !req.redirect_uris.iter().all(|uri| valid_redirect_uri(uri)) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"invalid_redirect_uri"})),
        )
            .into_response();
    }
    let client_id = format!("mcp_{}", random_token(24));
    let name = if req.client_name.trim().is_empty() {
        "MCP client".to_string()
    } else {
        req.client_name.chars().take(120).collect()
    };
    let redirects = serde_json::to_string(&req.redirect_uris).unwrap_or_else(|_| "[]".into());
    if let Err(error) = sqlx::query(
        "INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, $2, $3::jsonb)",
    )
    .bind(&client_id)
    .bind(&name)
    .bind(&redirects)
    .execute(&state.pool)
    .await
    {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":"server_error","detail":error.to_string()}))).into_response();
    }
    (
        StatusCode::CREATED,
        Json(json!({
            "client_id": client_id,
            "client_name": name,
            "redirect_uris": req.redirect_uris,
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"]
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct TokenForm {
    grant_type: String,
    #[serde(default)]
    code: String,
    #[serde(default)]
    redirect_uri: String,
    client_id: String,
    #[serde(default)]
    code_verifier: String,
    #[serde(default)]
    refresh_token: String,
}

#[derive(Debug, sqlx::FromRow)]
struct CodeRow {
    client_id: String,
    user_id: Uuid,
    redirect_uri: String,
    scope: String,
    resource: String,
    code_challenge: String,
    expires_at: chrono::DateTime<Utc>,
    used_at: Option<chrono::DateTime<Utc>>,
}

async fn issue_tokens(
    pool: &PgPool,
    user_id: Uuid,
    client_id: &str,
    scope: &str,
    resource: &str,
) -> anyhow::Result<Value> {
    let access = random_token(32);
    let refresh = random_token(32);
    sqlx::query(
        "INSERT INTO oauth_tokens
         (id, access_hash, refresh_hash, user_id, client_id, scope, resource,
          access_expires_at, refresh_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(Uuid::new_v4())
    .bind(hash_token(&access))
    .bind(hash_token(&refresh))
    .bind(user_id)
    .bind(client_id)
    .bind(scope)
    .bind(resource)
    .bind(Utc::now() + Duration::seconds(ACCESS_TTL_SECS))
    .bind(Utc::now() + Duration::seconds(REFRESH_TTL_SECS))
    .execute(pool)
    .await?;
    Ok(json!({
        "access_token": access,
        "token_type": "Bearer",
        "expires_in": ACCESS_TTL_SECS,
        "refresh_token": refresh,
        "scope": scope
    }))
}

pub async fn token(State(state): State<AppState>, Form(form): Form<TokenForm>) -> Response {
    match form.grant_type.as_str() {
        "authorization_code" => {
            if form.code.is_empty() || form.code_verifier.is_empty() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_request"})),
                )
                    .into_response();
            }
            let row: Option<CodeRow> = sqlx::query_as(
                "SELECT client_id, user_id, redirect_uri, scope, resource, code_challenge, expires_at, used_at
                 FROM oauth_codes WHERE code_hash = $1",
            )
            .bind(hash_token(&form.code))
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten();
            let Some(row) = row else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                )
                    .into_response();
            };
            if row.client_id != form.client_id
                || row.redirect_uri != form.redirect_uri
                || row.used_at.is_some()
                || row.expires_at < Utc::now()
                || row.resource != MCP_RESOURCE
            {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                )
                    .into_response();
            }
            if pkce_challenge(&form.code_verifier) != row.code_challenge {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                )
                    .into_response();
            }
            let updated = sqlx::query(
                "UPDATE oauth_codes SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL",
            )
            .bind(hash_token(&form.code))
            .execute(&state.pool)
            .await;
            let Ok(updated) = updated else {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error":"server_error"})),
                )
                    .into_response();
            };
            if updated.rows_affected() != 1 {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                )
                    .into_response();
            }
            match issue_tokens(
                &state.pool,
                row.user_id,
                &row.client_id,
                &row.scope,
                &row.resource,
            )
            .await
            {
                Ok(value) => ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response(),
                Err(error) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error":"server_error","detail":error.to_string()})),
                )
                    .into_response(),
            }
        }
        "refresh_token" => {
            if form.refresh_token.is_empty() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_request"})),
                )
                    .into_response();
            }
            let row: Option<(Uuid, String, String, String, Option<chrono::DateTime<Utc>>)> = sqlx::query_as(
                "SELECT user_id, client_id, scope, resource, refresh_expires_at
                 FROM oauth_tokens WHERE refresh_hash = $1 AND revoked_at IS NULL",
            )
            .bind(hash_token(&form.refresh_token))
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten();
            let Some((user_id, client_id, scope, resource, expires)) = row else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                )
                    .into_response();
            };
            if client_id != form.client_id
                || expires.is_none_or(|expiry| expiry < Utc::now())
                || resource != MCP_RESOURCE
            {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                )
                    .into_response();
            }
            // WHY: 禁用账号不应还能靠 refresh 持续换新 token（与 /mcp 鉴权层的检查一致）。
            let active: Option<(Uuid,)> =
                sqlx::query_as("SELECT id FROM users WHERE id = $1 AND NOT disabled")
                    .bind(user_id)
                    .fetch_optional(&state.pool)
                    .await
                    .ok()
                    .flatten();
            if active.is_none() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                )
                    .into_response();
            }
            // WHY: 旧实现吞错且无条件 UPDATE，并发刷新可重复换取多套 token；
            // 条件 UPDATE + rows_affected 检查与授权码分支的防重放写法一致。
            let revoked = sqlx::query(
                "UPDATE oauth_tokens SET revoked_at = now() WHERE refresh_hash = $1 AND revoked_at IS NULL",
            )
            .bind(hash_token(&form.refresh_token))
            .execute(&state.pool)
            .await;
            let Ok(revoked) = revoked else {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error":"server_error"})),
                )
                    .into_response();
            };
            if revoked.rows_affected() != 1 {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({"error":"invalid_grant"})),
                )
                    .into_response();
            }
            match issue_tokens(&state.pool, user_id, &client_id, &scope, &resource).await {
                Ok(value) => ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response(),
                Err(error) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error":"server_error","detail":error.to_string()})),
                )
                    .into_response(),
            }
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"unsupported_grant_type"})),
        )
            .into_response(),
    }
}

pub async fn protected_resource() -> Json<Value> {
    Json(json!({
        "resource": MCP_RESOURCE,
        "authorization_servers": [OAUTH_ORIGIN],
        "scopes_supported": SCOPES.split(' ').collect::<Vec<_>>(),
        "bearer_methods_supported": ["header"]
    }))
}

pub async fn authorization_server() -> Json<Value> {
    Json(json!({
        "issuer": OAUTH_ORIGIN,
        "authorization_endpoint": format!("{OAUTH_ORIGIN}/oauth/authorize"),
        "token_endpoint": format!("{OAUTH_ORIGIN}/oauth/token"),
        "registration_endpoint": format!("{OAUTH_ORIGIN}/oauth/register"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "scopes_supported": SCOPES.split(' ').collect::<Vec<_>>()
    }))
}

/// 清理过期授权码、失效 token 和长期未使用的客户端；启动时执行一次即可。
pub async fn gc(pool: &PgPool) -> anyhow::Result<()> {
    sqlx::query(
        "DELETE FROM oauth_codes
         WHERE expires_at < now() - interval '1 day'
            OR (used_at IS NOT NULL AND used_at < now() - interval '1 day')",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "DELETE FROM oauth_tokens
         WHERE (access_expires_at < now()
                AND (refresh_expires_at IS NULL OR refresh_expires_at < now()))
            OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '30 days')",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "DELETE FROM oauth_clients c
         WHERE c.created_at < now() - interval '90 days'
           AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)
           AND NOT EXISTS (SELECT 1 FROM oauth_codes k WHERE k.client_id = c.client_id)",
    )
    .execute(pool)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use askama::Template;

    use super::{
        normalize_scope, pkce_challenge, scope_descriptions, valid_redirect_uri, ConsentView,
        OAuthFields, SCOPES,
    };

    #[test]
    fn pkce_matches_rfc7636_vector() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn redirect_uri_validation() {
        assert!(valid_redirect_uri("http://127.0.0.1:8765/callback"));
        assert!(valid_redirect_uri("http://localhost:3000/cb"));
        assert!(valid_redirect_uri("https://claude.ai/api/mcp/auth_callback"));
        assert!(!valid_redirect_uri("http://evil.com/cb"));
        assert!(!valid_redirect_uri("https://evil.com/cb#fragment"));
        assert!(!valid_redirect_uri("javascript:alert(1)"));
    }

    #[test]
    fn empty_scope_defaults_to_all_supported_scopes() {
        assert_eq!(normalize_scope("").unwrap(), SCOPES);
        assert_eq!(normalize_scope(" \t\n ").unwrap(), SCOPES);
    }

    #[test]
    fn scope_deduplicates_and_preserves_request_order() {
        assert_eq!(
            normalize_scope(" pr:read\tcontent:read  pr:read\nproject:write ").unwrap(),
            "pr:read content:read project:write"
        );
    }

    #[test]
    fn unknown_scope_is_rejected() {
        let error = normalize_scope("content:read admin:all").unwrap_err();
        assert!(error.contains("admin:all"));
        assert!(error.contains("不支持"));
    }

    #[test]
    fn consent_lists_only_requested_scopes_with_descriptions() {
        let scope = normalize_scope("project:write pr:read project:write").unwrap();
        let scopes = scope_descriptions(&scope);
        assert_eq!(
            scopes,
            vec![
                ("project:write", "写入项目文件、创建分支与管理讨论"),
                ("pr:read", "读取拉取请求（PR）"),
            ]
        );

        let fields = OAuthFields {
            client_id: "client".into(),
            redirect_uri: "https://example.com/callback".into(),
            state: String::new(),
            scope: scope.clone(),
            code_challenge: "challenge".into(),
            code_challenge_method: "S256".into(),
            resource: String::new(),
        };
        let html = ConsentView {
            fields: &fields,
            username: "user",
            csrf: "csrf",
            scopes,
        }
        .render()
        .unwrap();
        assert_eq!(html.matches("<li>").count(), 2);
        assert!(html.contains("project:write"));
        assert!(html.contains("写入项目文件、创建分支与管理讨论"));
        assert!(html.contains("pr:read"));
        assert!(html.contains("读取拉取请求（PR）"));
        assert!(!html.contains("content:read"));
        assert!(!html.contains("content:write"));
        assert!(!html.contains("project:read"));
        assert!(!html.contains("pr:write"));
    }
}
