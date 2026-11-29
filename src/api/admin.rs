//! 从 `api.rs` 拆出的子模块。路由注册与公共类型见 `super`（`api/mod.rs`）。
use super::*;

pub(crate) async fn invites(
    State(state): State<AppState>,
    session: Session,
) -> ApiResult<Json<serde_json::Value>> {
    current_admin(&state, &session).await?;
    let items = service::list_invites(&state.pool).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub(crate) struct CreateInviteRequest {
    #[serde(default = "default_uses")]
    max_uses: i32,
    #[serde(default = "default_expiry")]
    expires_in_days: i64,
}

pub(crate) fn default_uses() -> i32 {
    1
}

pub(crate) fn default_expiry() -> i64 {
    7
}

pub(crate) async fn create_invite(
    State(state): State<AppState>,
    session: Session,
    Json(req): Json<CreateInviteRequest>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_admin(&state, &session).await?;
    if req.max_uses < 1 || req.max_uses > 100 {
        api_bail!("使用次数需在 1-100 之间");
    }
    // 只卡上界：不卡的话 `Utc::now() + Duration::days(i64)` 会因超出 DateTime 范围直接 panic。
    // 下界保留原来的语义，0 或负数表示不过期。
    if req.expires_in_days > 3650 {
        api_bail!("有效期最多 3650 天（0 或负数表示不过期）");
    }
    let expires_at = if req.expires_in_days <= 0 {
        None
    } else {
        Some(Utc::now() + chrono::Duration::days(req.expires_in_days))
    };
    let created =
        service::create_invite(&state.pool, Some(user.id), req.max_uses, expires_at).await?;
    // 明文只在这一次响应里出现；列表接口不会返回它。
    Ok(Json(
        json!({ "item": created.invite, "code": created.code }),
    ))
}

pub(crate) async fn revoke_invite(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    current_admin(&state, &session).await?;
    service::revoke_invite_by_id(&state.pool, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn users(
    State(state): State<AppState>,
    session: Session,
) -> ApiResult<Json<serde_json::Value>> {
    current_admin(&state, &session).await?;
    let items = service::list_users(&state.pool).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub(crate) struct PatchUserRequest {
    disabled: bool,
}

pub(crate) async fn patch_user(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(req): Json<PatchUserRequest>,
) -> ApiResult<StatusCode> {
    let admin = current_admin(&state, &session).await?;
    service::set_user_disabled_guarded(&state.pool, admin.id, id, req.disabled).await?;
    Ok(StatusCode::NO_CONTENT)
}

fn normalize_source_url(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return Some(String::new());
    }
    if value.chars().count() > 512 || value.chars().any(char::is_control) {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url.to_string())
}

pub(crate) async fn get_settings(
    State(state): State<AppState>,
) -> ApiResult<Json<serde_json::Value>> {
    let site = service::get_settings(&state.pool).await?;
    Ok(Json(json!({ "site": site, "site_url": state.site_url })))
}

pub(crate) async fn put_settings(
    State(state): State<AppState>,
    session: Session,
    Json(mut site): Json<SiteSettings>,
) -> ApiResult<Json<serde_json::Value>> {
    current_admin(&state, &session).await?;
    if site.site_name.trim().is_empty() || site.site_name.chars().count() > 64 {
        api_bail!("站点名称需为 1-64 个字符");
    }
    if site.description.chars().count() > 300 {
        api_bail!("站点描述最多 300 个字符");
    }
    if site.nav.len() > 12 {
        api_bail!("导航链接最多 12 条");
    }
    if site
        .nav
        .iter()
        .any(|link| link.label.trim().is_empty() || link.href.trim().is_empty())
    {
        api_bail!("导航链接的标签与地址不能为空");
    }
    if !safe_url(&site.logo_url) || site.nav.iter().any(|link| !safe_url(&link.href)) {
        api_bail!("站点图标与导航链接不能是脚本或数据协议");
    }
    let Some(source_url) = normalize_source_url(&site.source_url) else {
        api_bail!("源代码仓库地址须为不含账号密码的 http(s) 绝对地址，最多 512 个字符");
    };
    site.source_url = source_url;
    if site.icp_beian.chars().count() > 64 || site.police_beian.chars().count() > 64 {
        api_bail!("备案号最多 64 个字符");
    }
    if site.police_beian_code.chars().count() > 32
        || !site.police_beian_code.chars().all(|c| c.is_ascii_digit())
    {
        api_bail!("公安备案编号只能填写数字");
    }
    site.source_repo = site.source_repo.trim().to_string();
    site.source_branch = site.source_branch.trim().to_string();
    if !site.source_repo.is_empty() && !crate::project::valid_project_slug(&site.source_repo) {
        api_bail!("源代码仓库必须是有效的站内项目名");
    }
    if !site.source_branch.is_empty() && !crate::project::valid_branch(&site.source_branch) {
        api_bail!("源代码分支格式不正确");
    }
    if !site.source_repo.is_empty() {
        let project = crate::project::find_project_by_slug(&state.pool, &site.source_repo)
            .await?
            .ok_or_else(|| ApiError::with_status(StatusCode::NOT_FOUND, "源代码仓库不存在"))?;
        if project.archived_at.is_some() {
            api_bail!("源代码仓库已归档");
        }
    }
    service::save_settings(&state.pool, &site).await?;
    Ok(Json(json!({ "site": site })))
}

#[derive(serde::Deserialize)]
pub(crate) struct AvatarUrlRequest {
    url: String,
}

/// 设置头像链接。留空表示清除，回退到历史 SVG 或默认首字母头像。
pub(crate) async fn set_avatar_url(
    State(state): State<AppState>,
    session: Session,
    Json(req): Json<AvatarUrlRequest>,
) -> ApiResult<Json<User>> {
    let user = current_user(&state, &session).await?;
    let url = req.url.trim();
    if url.chars().count() > 512 {
        api_bail!("头像链接最多 512 个字符");
    }
    if !url.is_empty() {
        let lowered = url.to_ascii_lowercase();
        let allowed = lowered.starts_with("https://")
            || lowered.starts_with("http://")
            || url.starts_with('/');
        if !allowed {
            api_bail!("头像链接必须是 http(s) 地址，或以 / 开头的站内路径");
        }
    }

    let user = service::update_avatar_url(&state.pool, user.id, url).await?;
    Ok(Json(user))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_url_normalizes_absolute_http_urls() {
        assert_eq!(normalize_source_url("").as_deref(), Some(""));
        assert_eq!(normalize_source_url("  \t ").as_deref(), Some(""));
        assert_eq!(
            normalize_source_url("  https://github.com/kych-net/跨越晨昏  ").as_deref(),
            Some("https://github.com/kych-net/%E8%B7%A8%E8%B6%8A%E6%99%A8%E6%98%8F")
        );
        assert_eq!(
            normalize_source_url("http://git.example.com/repo.git?tab=readme#readme").as_deref(),
            Some("http://git.example.com/repo.git?tab=readme#readme")
        );
    }

    #[test]
    fn source_url_rejects_relative_and_non_http_urls() {
        for value in [
            "github.com/example/repo",
            "/git/example.git",
            "//git.example.com/repo.git",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "ftp://example.com/repo.git",
            "https://",
        ] {
            assert!(normalize_source_url(value).is_none(), "不应接受 {value}");
        }
    }

    #[test]
    fn source_url_rejects_credentials_control_characters_and_oversized_values() {
        for value in [
            "https://user:token@example.com/repo.git",
            "https://user@example.com/repo.git",
            "https://example.com/rea\tdir",
            "https://example.com/rea\ndir",
        ] {
            assert!(normalize_source_url(value).is_none(), "不应接受 {value}");
        }
        assert!(
            normalize_source_url(&format!("https://example.com/{}", "a".repeat(512))).is_none()
        );
    }
}
