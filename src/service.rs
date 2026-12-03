use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use chrono::{DateTime, Duration, Utc};
use rand::RngCore;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use crate::models::{Content, ContentFormat, CreatedInvite, Invite, SiteSettings, User};

/// 使用 CSPRNG 生成 16 字节、Base32(Crockford) 编码的邀请码(约 80 bit 熵)。
pub fn generate_invite_code() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    base32::encode(base32::Alphabet::Crockford, &bytes)
}

/// 普通内容页的 8 位短 UUID。字符集是 base64url(A-Z a-z 0-9 - _，共 64 种)，
/// 6 字节 CSPRNG 经无填充 base64 编码后正好 8 位，搜索空间 2^48。
pub fn generate_short_uuid() -> String {
    let mut bytes = [0u8; 6];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// 邀请码只以 SHA-256 摘要入库，与迁移 SQL 的 `encode(digest(...), 'hex')` 一致。
pub fn hash_invite_code(code: &str) -> String {
    hex::encode(Sha256::digest(code.as_bytes()))
}

pub fn parse_expiry(spec: &str) -> Result<Option<DateTime<Utc>>> {
    if spec == "never" || spec.is_empty() {
        return Ok(None);
    }
    // 按 char 取末位而不是按字节 split_at：多字节字符（如 `7天`）结尾时
    // 字节切分会因不在 char 边界直接 panic。
    let mut chars = spec.chars();
    let unit = chars.next_back().context("有效期不能为空")?;
    let value: i64 = chars
        .as_str()
        .trim()
        .parse()
        .context("有效期格式应为 7d / 24h")?;
    let duration = match unit {
        'd' => Duration::days(value),
        'h' => Duration::hours(value),
        _ => bail!("有效期单位只支持 d 或 h"),
    };
    Ok(Some(Utc::now() + duration))
}

/// 网站主页在数据库里的固定路径。它可编辑，但不可删除。
pub const HOME_SLUG: &str = "index.html";

/// 短链接产物独占的顶层命名空间。
pub const UUID_NAMESPACE: &str = "uuid";

const MAX_PATH_BYTES: usize = 512;
const MAX_SEGMENT_BYTES: usize = 200;

/// 路径段只允许 Unicode 字母/数字、`-` 和 `_`。
fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= MAX_SEGMENT_BYTES
        && segment
            .chars()
            .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
}

/// 校验数据库里已经归一化的输出路径，例如 `index.html`、`xef/index.html`。
pub fn valid_content_slug(slug: &str) -> bool {
    let Some(stem) = slug.strip_suffix(".html") else {
        return false;
    };
    if slug.len() > MAX_PATH_BYTES {
        return false;
    }
    let segments: Vec<&str> = stem.split('/').collect();
    if segments.is_empty() || segments.iter().any(|s| !valid_segment(s)) {
        return false;
    }
    // `/api`、`/css`、`/管理` 与 `/uuid` 是保留命名空间：前两者是后端接口与样式，
    // `/管理` 被 nginx 优先匹配到管理端 SPA，`/uuid` 由短链构建独占。
    !segments[0].eq_ignore_ascii_case("api")
        && !segments[0].eq_ignore_ascii_case("css")
        && segments[0] != "管理"
        && !(segments.len() > 1 && segments[0].eq_ignore_ascii_case(UUID_NAMESPACE))
}

/// 校验原始 SVG 路径（数据库里的输出路径，例如 `media/logo.svg`）。
pub fn valid_svg_slug(slug: &str) -> bool {
    let Some(stem) = slug.strip_suffix(".svg") else {
        return false;
    };
    if slug.len() > MAX_PATH_BYTES {
        return false;
    }
    let segments: Vec<&str> = stem.split('/').collect();
    !segments.is_empty()
        && segments.iter().all(|segment| valid_segment(segment))
        && !segments[0].eq_ignore_ascii_case("api")
        && !segments[0].eq_ignore_ascii_case("css")
        && !(segments.len() > 1 && segments[0].eq_ignore_ascii_case(UUID_NAMESPACE))
}

/// 校验 `/css/...css` 路径（数据库里的输出路径，例如 `css/theme.css`）。
pub fn valid_style_slug(slug: &str) -> bool {
    let Some(stem) = slug.strip_suffix(".css") else {
        return false;
    };
    if slug.len() > MAX_PATH_BYTES {
        return false;
    }
    let segments: Vec<&str> = stem.split('/').collect();
    segments.len() >= 2
        && segments[0] == "css"
        && segments.iter().all(|segment| valid_segment(segment))
}

/// 网站根目录（`slug` 不含 `/`）只允许 `index.html` 一个主页文件。
///
/// 页面类路径归一化后都会变成 `index.html`，但 SVG 这类原始资源可以带着自己
/// 的扩展名落到根目录（例如 `index.svg`），从而把别的 index 带进网站根目录。
/// 其它目录（`xef/index.md`、`media/index.svg` …）一律不限制。
pub fn is_foreign_root_index(slug: &str) -> bool {
    if slug.contains('/') || slug == HOME_SLUG {
        return false;
    }
    let lower = slug.to_ascii_lowercase();
    lower == "index" || lower.starts_with("index.")
}

fn ensure_root_index_html_only(slug: &str) -> Result<()> {
    if is_foreign_root_index(slug) {
        bail!("网站根目录只能有 index.html，不能创建 {slug}；请放到子目录下");
    }
    Ok(())
}

/// 升级时的一次性清理：删掉网站根目录里非 `index.html` 的 index 内容记录。
///
/// 早期版本允许把 `index.md` / `index.typ` / `index.svg` 直接存成独立内容，
/// 它们会和网站主页争夺根目录。归一化规则上线后不会再产生这类记录，但存量
/// 数据需要清掉。`content_revisions` 有 `ON DELETE CASCADE`，版本历史会一并
/// 删除。幂等：没有匹配记录时不产生任何写入，返回空列表；子目录不受影响。
pub async fn cleanup_legacy_root_indexes(pool: &PgPool) -> Result<Vec<String>> {
    let candidates: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT id, slug FROM contents WHERE slug NOT LIKE '%/%'")
            .fetch_all(pool)
            .await?;
    let mut removed = Vec::new();
    for (id, slug) in candidates {
        if !is_foreign_root_index(&slug) {
            continue;
        }
        sqlx::query("DELETE FROM contents WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await?;
        removed.push(slug);
    }
    Ok(removed)
}

/// 把用户输入的路径归一化成数据库里的输出路径，并从扩展名推断格式。
///
/// 规则：
/// - 目录主页必须显式写文件名，例如 `/xef/index`；
/// - 允许 `/reff/93df/l.html`（页面）；
/// - 允许 `/eoe/index.md`、`/eoe/index.typ`，但最终都存成 `.html`；
/// - 同一路径只能存在一条记录，因此 `.html/.md/.typ` 天然互斥；
/// - 扩展名和请求格式不一致时直接报错，避免静默改格式；
/// - 网站根目录只允许 `index.html`，其它格式的 index 一律拒绝；其它目录不限制；
/// - `/api`、`/css`、`/管理` 与 `/uuid` 命名空间保留，拒绝写入。
pub fn normalize_content_path(
    input: &str,
    requested: ContentFormat,
) -> Result<(String, ContentFormat)> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        bail!("路径不能为空");
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("路径不能包含空白或控制字符");
    }

    if trimmed.ends_with('/') {
        bail!("目录路径请显式写出文件名，例如 /xef/index");
    }

    // /项目/ 是项目仓库的命名空间，普通内容不能写进去，避免同一路径有两个来源。
    let first_segment = trimmed
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or_default();
    if first_segment == crate::project::PROJECT_NAMESPACE {
        bail!("/项目/ 下的内容由项目仓库管理，请从「项目」入口编辑");
    }

    if requested == ContentFormat::Svg {
        let raw = trimmed.trim_start_matches('/');
        let mut parts: Vec<String> = raw.split('/').map(str::to_string).collect();
        if parts.iter().any(|s| s.is_empty() || s == "." || s == "..") {
            bail!("路径不能包含空段、`.` 或 `..`");
        }
        let last = parts.last_mut().expect("parts 至少有一个元素");
        let lower = last.to_ascii_lowercase();
        let Some((stem, ext)) = lower.rsplit_once('.') else {
            bail!("SVG 文件必须使用 .svg 扩展名");
        };
        if ext != "svg" {
            bail!("SVG 文件必须使用 .svg 扩展名");
        }
        if stem.is_empty() {
            bail!("路径缺少文件名");
        }
        *last = stem.to_string();
        let slug = format!("{}.svg", parts.join("/"));
        if !valid_svg_slug(&slug) {
            bail!("SVG 路径只能包含 Unicode 字母/数字、-、_ 和 /，且不能使用保留路径");
        }
        ensure_root_index_html_only(&slug)?;
        return Ok((slug, ContentFormat::Svg));
    }

    if requested == ContentFormat::Css {
        let raw = trimmed.trim_start_matches('/');
        let mut parts: Vec<String> = raw.split('/').map(str::to_string).collect();
        if parts.len() < 2 || !parts[0].eq_ignore_ascii_case("css") {
            bail!("CSS 路径必须放在 /css/ 下，例如 /css/theme");
        }
        parts[0] = "css".to_string();
        let last = parts.last_mut().expect("parts 至少有两个元素");
        if let Some((stem, ext)) = last.rsplit_once('.') {
            if !ext.eq_ignore_ascii_case("css") {
                bail!("CSS 文件必须使用 .css 扩展名");
            }
            *last = stem.to_string();
        }
        let slug = format!("{}.css", parts.join("/"));
        if !valid_style_slug(&slug) {
            bail!("CSS 路径只能包含 Unicode 字母/数字、-、_ 和 /");
        }
        ensure_root_index_html_only(&slug)?;
        return Ok((slug, ContentFormat::Css));
    }

    let raw = trimmed.trim_start_matches('/').to_string();

    let mut parts: Vec<String> = raw.split('/').map(str::to_string).collect();
    if parts.iter().any(|s| s.is_empty() || s == "." || s == "..") {
        bail!("路径不能包含空段、`.` 或 `..`");
    }

    let last = parts.last_mut().expect("parts 至少有一个元素");
    let lower = last.to_ascii_lowercase();
    let (base, inferred) = match lower.rsplit_once('.') {
        Some((base, ext)) => match ContentFormat::from_extension(ext) {
            Some(format) => (base.to_string(), Some(format)),
            // 未知扩展名保留下来，交给 valid_segment 拒绝。
            None => (last.clone(), None),
        },
        None => (last.clone(), None),
    };

    if base.is_empty() {
        bail!("路径缺少文件名");
    }
    if inferred == Some(ContentFormat::Svg) {
        if requested != ContentFormat::Svg {
            bail!("扩展名与格式不一致：{} 应对应 svg", last);
        }
        let mut svg_parts = parts.clone();
        if let Some(last) = svg_parts.last_mut() {
            *last = base.clone();
        }
        let slug = format!("{}.svg", svg_parts.join("/"));
        if !valid_svg_slug(&slug) {
            bail!("SVG 路径只能包含 Unicode 字母/数字、-、_ 和 /，且不能使用保留路径");
        }
        ensure_root_index_html_only(&slug)?;
        return Ok((slug, ContentFormat::Svg));
    }
    let last_display = last.clone();
    *last = base;

    let slug = format!("{}.html", parts.join("/"));
    // 主页固定叫 index.html，但允许用 Markdown/Typst 编辑它；
    // 其他路径的 .html 扩展名仍然强制对应 HTML 格式。
    if let Some(inferred) = inferred {
        if inferred != requested && slug != HOME_SLUG {
            bail!(
                "扩展名与格式不一致：{} 应对应 {}",
                last_display,
                inferred.as_str()
            );
        }
    }
    if slug.len() > MAX_PATH_BYTES {
        bail!("路径不能超过 {MAX_PATH_BYTES} 字节");
    }
    if !valid_content_slug(&slug) {
        bail!("路径只能包含 Unicode 字母/数字、-、_ 和 /，且不能使用 /api、/css、/管理 或 /uuid 保留路径");
    }
    let format = if slug == HOME_SLUG {
        requested
    } else {
        inferred.unwrap_or(requested)
    };
    ensure_root_index_html_only(&slug)?;
    Ok((slug, format))
}

/// 输出路径对应的源文件路径，用于编辑器和目录树展示。
pub fn source_path(slug: &str, format: ContentFormat) -> String {
    if format == ContentFormat::Css {
        return slug.to_string();
    }
    match slug.strip_suffix(".html") {
        Some(stem) => format!("{stem}{}", format.extension()),
        None => slug.to_string(),
    }
}

/// 邀请码可用性校验，抽成纯函数供独立调用与注册事务共用。
fn check_invite(invite: &Invite) -> Result<()> {
    if invite.revoked_at.is_some() {
        bail!("邀请码已作废");
    }
    if let Some(expires_at) = invite.expires_at {
        if expires_at < Utc::now() {
            bail!("邀请码已过期");
        }
    }
    if invite.used_count >= invite.max_uses {
        bail!("邀请码已用尽");
    }
    Ok(())
}

pub async fn create_invite(
    pool: &PgPool,
    created_by: Option<Uuid>,
    max_uses: i32,
    expires_at: Option<DateTime<Utc>>,
) -> Result<CreatedInvite> {
    let code = generate_invite_code();
    let code_hash = hash_invite_code(&code);
    let code_prefix: String = code.chars().take(6).collect();
    let invite = sqlx::query_as::<_, Invite>(
        "INSERT INTO invites (code_hash, code_prefix, created_by, max_uses, expires_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING *",
    )
    .bind(&code_hash)
    .bind(&code_prefix)
    .bind(created_by)
    .bind(max_uses)
    .bind(expires_at)
    .fetch_one(pool)
    .await?;
    Ok(CreatedInvite { invite, code })
}

pub async fn list_invites(pool: &PgPool) -> Result<Vec<Invite>> {
    Ok(
        sqlx::query_as::<_, Invite>("SELECT * FROM invites ORDER BY created_at DESC")
            .fetch_all(pool)
            .await?,
    )
}

/// 管理端按 ID 作废：列表里只有前缀，无法还原完整码。
pub async fn revoke_invite_by_id(pool: &PgPool, id: Uuid) -> Result<()> {
    let result = sqlx::query("UPDATE invites SET revoked_at = now() WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        bail!("邀请码不存在");
    }
    Ok(())
}

/// 命令行按明文码作废：先算摘要再匹配，调用方仍需持有完整码。
pub async fn revoke_invite_by_code(pool: &PgPool, code: &str) -> Result<()> {
    let result = sqlx::query("UPDATE invites SET revoked_at = now() WHERE code_hash = $1")
        .bind(hash_invite_code(code))
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        bail!("邀请码不存在");
    }
    Ok(())
}

/// 只读校验邀请码：让注册在开始前就能报出准确原因，同时不占用名额。
pub async fn peek_invite(pool: &PgPool, code: &str) -> Result<Invite> {
    let invite = sqlx::query_as::<_, Invite>("SELECT * FROM invites WHERE code_hash = $1")
        .bind(hash_invite_code(code))
        .fetch_optional(pool)
        .await?
        .context("邀请码无效")?;
    check_invite(&invite)?;
    Ok(invite)
}

/// 注册的最后一步：在一个事务里占用邀请码、创建用户、保存通行密钥。
///
/// 等到凭证校验通过才动手，是因为 WebAuthn 仪式随时可能被用户取消：先扣码
/// 再建号的话，一次取消就永久烧掉一个邀请名额，还会留下没有凭证、谁也登不
/// 进去的孤立用户。用户名唯一性交给数据库兜底，撞名时整体回滚并给出提示。
/// `user_id` 由调用方提前生成，必须与 WebAuthn 挑战里的 user handle 完全一致。
/// `code_hash` 是邀请码摘要，由注册流程在暂存阶段就算好，避免明文落进 auth_flows。
pub async fn complete_registration(
    pool: &PgPool,
    user_id: Uuid,
    code_hash: &str,
    username: &str,
    credential_id: &str,
    passkey: &serde_json::Value,
) -> Result<User> {
    let mut tx = pool.begin().await?;

    let invite =
        sqlx::query_as::<_, Invite>("SELECT * FROM invites WHERE code_hash = $1 FOR UPDATE")
            .bind(code_hash)
            .fetch_optional(&mut *tx)
            .await?
            .context("邀请码无效")?;
    check_invite(&invite)?;

    let user = match sqlx::query_as::<_, User>(
        "INSERT INTO users (id, username, is_admin)
         VALUES ($1, $2, FALSE) RETURNING *",
    )
    .bind(user_id)
    .bind(username)
    .fetch_one(&mut *tx)
    .await
    {
        Ok(user) => user,
        // 23505 = unique_violation：两个并行注册抢同一个用户名，后到的失败。
        Err(sqlx::Error::Database(db)) if db.code().as_deref() == Some("23505") => {
            bail!("用户名已被占用");
        }
        Err(e) => return Err(e.into()),
    };

    sqlx::query("UPDATE invites SET used_count = used_count + 1 WHERE id = $1")
        .bind(invite.id)
        .execute(&mut *tx)
        .await?;

    sqlx::query(
        "INSERT INTO passkey_credentials (id, user_id, credential_id, passkey)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(Uuid::new_v4())
    .bind(user.id)
    .bind(credential_id)
    .bind(passkey)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;
    Ok(user)
}

pub async fn create_user(pool: &PgPool, username: &str, is_admin: bool) -> Result<User> {
    let user = sqlx::query_as::<_, User>(
        "INSERT INTO users (id, username, is_admin)
         VALUES ($1, $2, $3) RETURNING *",
    )
    .bind(Uuid::new_v4())
    .bind(username)
    .bind(is_admin)
    .fetch_one(pool)
    .await?;
    Ok(user)
}

/// 设置或清空头像链接（外部 URL 或站内路径）。
pub async fn update_avatar_url(pool: &PgPool, id: Uuid, url: &str) -> Result<User> {
    let user =
        sqlx::query_as::<_, User>("UPDATE users SET avatar_url = $2 WHERE id = $1 RETURNING *")
            .bind(id)
            .bind(url)
            .fetch_one(pool)
            .await?;
    Ok(user)
}

pub async fn get_settings(pool: &PgPool) -> Result<SiteSettings> {
    let row = sqlx::query_as::<_, (serde_json::Value,)>(
        "SELECT value FROM site_settings WHERE key = 'site'",
    )
    .fetch_optional(pool)
    .await?;
    Ok(row
        .and_then(|(value,)| serde_json::from_value(value).ok())
        .unwrap_or_default())
}

pub async fn save_settings(pool: &PgPool, settings: &SiteSettings) -> Result<()> {
    let value = serde_json::to_value(settings)?;
    sqlx::query(
        "INSERT INTO site_settings (key, value) VALUES ('site', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    )
    .bind(value)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn find_user_by_username(pool: &PgPool, username: &str) -> Result<Option<User>> {
    Ok(
        sqlx::query_as::<_, User>("SELECT * FROM users WHERE username = $1")
            .bind(username)
            .fetch_optional(pool)
            .await?,
    )
}

pub async fn find_user_by_id(pool: &PgPool, id: Uuid) -> Result<Option<User>> {
    Ok(
        sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await?,
    )
}

pub async fn list_users(pool: &PgPool) -> Result<Vec<User>> {
    Ok(
        sqlx::query_as::<_, User>("SELECT * FROM users ORDER BY created_at DESC")
            .fetch_all(pool)
            .await?,
    )
}

pub async fn set_user_disabled(pool: &PgPool, id: Uuid, disabled: bool) -> Result<()> {
    let result = sqlx::query("UPDATE users SET disabled = $2 WHERE id = $1")
        .bind(id)
        .bind(disabled)
        .execute(pool)
        .await?;
    if result.rows_affected() == 0 {
        bail!("用户不存在");
    }
    Ok(())
}

/// 所有管理员禁用操作都按 UUID 升序锁行，避免 A→B 与 B→A 的反向锁序。
fn ordered_admin_lock_ids(actor_id: Uuid, target_id: Uuid) -> [Uuid; 2] {
    if actor_id <= target_id {
        [actor_id, target_id]
    } else {
        [target_id, actor_id]
    }
}

/// 后台「禁用/启用账号」的安全版本。
///
/// 裸的 `set_user_disabled` 会让管理员把自己关在门外，也会让最后一个管理员
/// 被禁用后全站再也进不去（只有 CLI 能救）。两种情况在同一事务里锁住相关行
/// 再判断，避免两个管理员同时点「禁用」把彼此关掉。
pub async fn set_user_disabled_guarded(
    pool: &PgPool,
    actor_id: Uuid,
    target_id: Uuid,
    disabled: bool,
) -> Result<()> {
    let mut tx = pool.begin().await?;
    let [first, second] = ordered_admin_lock_ids(actor_id, target_id);

    // 所有相关行必须一次按 id 升序锁定。若先锁 actor/target 再锁全部管理员，
    // 两个不相交的管理员组合仍可能在第二阶段形成交叉等待。
    let locked = sqlx::query_as::<_, (Uuid, bool, bool)>(
        "SELECT id, is_admin, disabled FROM users
         WHERE id = ANY($1) OR (is_admin AND NOT disabled)
         ORDER BY id FOR UPDATE",
    )
    .bind([first, second])
    .fetch_all(&mut *tx)
    .await?;
    let target_is_admin = locked
        .iter()
        .find(|(id, _, _)| *id == target_id)
        .map(|(_, is_admin, _)| *is_admin)
        .context("用户不存在")?;

    if disabled {
        if target_id == actor_id {
            bail!("不能禁用自己的账号");
        }
        if target_is_admin {
            // 所有可用管理员已在同一锁序中锁定；后提交的事务会看到前一个
            // 管理员已 disabled，从而在计数 <= 1 时拒绝操作。
            let active = locked
                .iter()
                .filter(|(_, is_admin, disabled)| *is_admin && !disabled)
                .count();
            if active <= 1 {
                bail!("这是最后一个可用管理员，禁用后无人能进后台");
            }
        }
    }

    sqlx::query("UPDATE users SET disabled = $2 WHERE id = $1")
        .bind(target_id)
        .bind(disabled)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn delete_passkeys(pool: &PgPool, user_id: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM passkey_credentials WHERE user_id = $1")
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// 清理过期的认证流程，返回删除的行数。
///
/// `auth_flows` 过去只在流程被正常走完时删除，而 `login_start` 是匿名可调的：
/// 每次调用都会插入一行，放弃登录的人越多、试探登录的脚本越欢，表就单调增长。
/// 现在由 `serve` 里的后台任务定期调用。
pub async fn prune_auth_flows(pool: &PgPool) -> Result<u64> {
    let result = sqlx::query("DELETE FROM auth_flows WHERE expires_at < now()")
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

pub async fn list_contents(pool: &PgPool) -> Result<Vec<Content>> {
    Ok(
        sqlx::query_as::<_, Content>("SELECT * FROM contents ORDER BY updated_at DESC")
            .fetch_all(pool)
            .await?,
    )
}

/// 与编辑器一致，按源文件路径过滤摘要和总数。
const CONTENT_PATH_FILTER: &str = "$1 = '' OR strpos(lower('/' || CASE
    WHEN format = 'css' THEN slug
    WHEN right(slug, 5) = '.html' THEN left(slug, -5) || CASE format
        WHEN 'markdown' THEN '.md' WHEN 'typst' THEN '.typ'
        WHEN 'wikidot' THEN '.wj' ELSE '.html' END
    ELSE slug END), lower($1)) > 0";

pub async fn list_content_summaries(
    pool: &PgPool,
    limit: i64,
    offset: i64,
    query: &str,
) -> Result<Vec<crate::models::ContentSummary>> {
    let sql = format!(
        "SELECT id, slug, short_uuid, format, published, created_at, updated_at, rev_seq,
                octet_length(body)::bigint AS size
         FROM contents WHERE {CONTENT_PATH_FILTER}
         ORDER BY updated_at DESC, id LIMIT $2 OFFSET $3"
    );
    Ok(sqlx::query_as::<_, crate::models::ContentSummary>(&sql)
        .bind(query)
        .bind(limit.clamp(1, 500))
        .bind(offset.max(0))
        .fetch_all(pool)
        .await?)
}

pub async fn count_contents(pool: &PgPool, query: &str) -> Result<i64> {
    let sql = format!("SELECT count(*) FROM contents WHERE {CONTENT_PATH_FILTER}");
    Ok(sqlx::query_scalar(&sql).bind(query).fetch_one(pool).await?)
}

pub async fn list_published(pool: &PgPool) -> Result<Vec<Content>> {
    Ok(sqlx::query_as::<_, Content>(
        "SELECT * FROM contents WHERE published = TRUE ORDER BY created_at DESC",
    )
    .fetch_all(pool)
    .await?)
}

pub async fn find_content_by_id(pool: &PgPool, id: Uuid) -> Result<Option<Content>> {
    Ok(
        sqlx::query_as::<_, Content>("SELECT * FROM contents WHERE id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await?,
    )
}

pub async fn find_content_by_slug(pool: &PgPool, slug: &str) -> Result<Option<Content>> {
    Ok(
        sqlx::query_as::<_, Content>("SELECT * FROM contents WHERE slug = $1")
            .bind(slug)
            .fetch_optional(pool)
            .await?,
    )
}

/// 持有跨实例的内容写锁直到构建与补偿结束；Future 取消会随事务自动释放。
pub async fn lock_content_write(
    pool: &PgPool,
    content_id: Option<Uuid>,
    slugs: &[&str],
) -> Result<sqlx::Transaction<'static, sqlx::Postgres>> {
    let mut tx = pool.begin().await?;
    let mut keys = std::collections::BTreeSet::new();
    if let Some(id) = content_id {
        keys.insert(format!("kychnet:content:id:{id}"));
    }
    keys.extend(
        slugs
            .iter()
            .map(|slug| format!("kychnet:content:slug:{slug}")),
    );
    for key in keys {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(key)
            .execute(&mut *tx)
            .await?;
    }
    Ok(tx)
}

/// 一次内容写操作的补偿信息。构建子进程必须看到已提交的数据库状态，因此
/// 无法把 DB 写入与外部构建放进同一事务；失败时用这份快照恢复，并重排构建。
#[derive(Debug, Clone)]
pub enum ContentRollback {
    /// 新建失败：删除本次新建的行（版本行级联删除）。
    New(Content),
    /// 更新失败：恢复原行，并删除本次明确新增的版本（不能按 rev_seq 阈值删，
    /// 因为回滚指针后仍可能保留比当前指针更大的历史版本）。
    Updated {
        before: Content,
        after: Content,
        new_revision: Option<i32>,
    },
    /// 删除失败：恢复原行及完整版本链。
    Deleted(ContentSnapshot),
}

#[derive(Debug, Clone)]
pub struct ContentSnapshot {
    pub content: Content,
    revisions: Vec<RevisionSnapshot>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct RevisionSnapshot {
    id: Uuid,
    content_id: Uuid,
    seq: i32,
    parent_seq: Option<i32>,
    kind: String,
    slug: String,
    format: String,
    data: String,
    added: i32,
    removed: i32,
    author_id: Option<Uuid>,
    message: String,
    byte_size: i32,
    created_at: DateTime<Utc>,
}

/// 补偿前确认数据库仍是本次操作留下的状态。后续保存/删除/回滚若已发生，
/// 绝不覆盖它，交给调用方把最新数据库状态重新排队构建。
fn same_content_state(left: &Content, right: &Content) -> bool {
    left.id == right.id
        && left.slug == right.slug
        && left.short_uuid == right.short_uuid
        && left.format == right.format
        && left.body == right.body
        && left.published == right.published
        && left.head == right.head
        && left.created_at == right.created_at
        && left.updated_at == right.updated_at
        && left.rev_seq == right.rev_seq
}

pub struct ContentRevert {
    pub content: Content,
    pub before: Content,
    pub old_slug: String,
}

/// 回滚版本并原子保留写前快照，供外部构建失败时补偿。
///
/// 不能在事务外先读快照再调用 `history::revert`：两次操作之间的并发保存会被
/// 旧快照误删。目标版本是 append-only，可先读取；随后锁住内容行、在同一事务里
/// 捕获真正的最新写前状态并移动指针。
pub async fn revert_content_with_previous(
    pool: &PgPool,
    content_id: Uuid,
    seq: i32,
) -> Result<ContentRevert> {
    // 先释放读取连接再开事务，避免连接池很小或并发回滚时持有行锁等待第二个连接。
    let (format, body) = crate::history::read_revision(pool, content_id, seq).await?;
    let slug: String =
        sqlx::query_scalar("SELECT slug FROM content_revisions WHERE content_id = $1 AND seq = $2")
            .bind(content_id)
            .bind(seq)
            .fetch_one(pool)
            .await?;
    let mut tx = pool.begin().await?;
    let before = sqlx::query_as::<_, Content>("SELECT * FROM contents WHERE id = $1 FOR UPDATE")
        .bind(content_id)
        .fetch_optional(&mut *tx)
        .await?
        .context("内容不存在")?;
    let old_slug = before.slug.clone();
    if old_slug == HOME_SLUG && slug != HOME_SLUG {
        bail!("主页路径不能通过回滚改变");
    }
    let content = sqlx::query_as::<_, Content>(
        "UPDATE contents
         SET slug = $2, format = $3, body = $4, rev_seq = $5, updated_at = now()
         WHERE id = $1
           AND EXISTS (SELECT 1 FROM content_revisions WHERE content_id = $1 AND seq = $5)
         RETURNING *",
    )
    .bind(content_id)
    .bind(&slug)
    .bind(&format)
    .bind(&body)
    .bind(seq)
    .fetch_one(&mut *tx)
    .await
    .map_err(|error| match &error {
        sqlx::Error::Database(db) if db.code().as_deref() == Some("23505") => {
            anyhow::anyhow!("回滚失败：该版本的路径已被其它内容占用")
        }
        sqlx::Error::RowNotFound => anyhow!("回滚失败：目标版本已不存在"),
        _ => error.into(),
    })?;
    tx.commit().await?;
    Ok(ContentRevert {
        content,
        before,
        old_slug,
    })
}

/// 按 id 更新内容，允许修改路径。路径唯一冲突时返回可读错误。
///
/// 正文或格式实际变化时在同一事务里落一条版本行（精简版历史），
/// 只改路径 / 发布状态不产生新版本。
#[allow(clippy::too_many_arguments)]
pub async fn update_content(
    pool: &PgPool,
    id: Uuid,
    slug: &str,
    format: &str,
    body: &str,
    // None 表示调用方没提供这个字段 → 保留库里的旧值，不清空。
    head: Option<&str>,
    published: bool,
    author_id: Uuid,
    message: &str,
) -> Result<Content> {
    update_content_with_previous(
        pool, id, slug, format, body, head, published, author_id, message,
    )
    .await
    .map(|(content, _, _)| content)
}

/// 与 `update_content` 相同，同时返回构建失败时可用的写前快照和新增版本号。
#[allow(clippy::too_many_arguments)]
pub async fn update_content_with_previous(
    pool: &PgPool,
    id: Uuid,
    slug: &str,
    format: &str,
    body: &str,
    head: Option<&str>,
    published: bool,
    author_id: Uuid,
    message: &str,
) -> Result<(Content, Option<Content>, Option<i32>)> {
    let mut tx = pool.begin().await?;
    // 与回滚共用一把行锁：锁住后再读旧正文、算增量、落版本，
    // 并发保存与回滚在行级串行，版本链不会交叉。
    let previous: Option<Content> =
        sqlx::query_as("SELECT * FROM contents WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(previous) = previous else {
        bail!("内容不存在");
    };
    let old_body = previous.body.as_str();
    let old_format = previous.format.as_str();
    let content_changed = old_body != body || old_format != format;
    let new_rev_seq = if content_changed {
        Some(
            crate::history::record_revision(
                &mut tx, id, slug, format, &old_body, body, author_id, message,
            )
            .await?,
        )
    } else {
        None
    };
    let result = if let Some(rev_seq) = new_rev_seq {
        sqlx::query_as::<_, Content>(
            "UPDATE contents
             SET slug = $2, format = $3, body = $4,
                 head = COALESCE($5, head), published = $6,
                 rev_seq = $7, updated_at = now()
             WHERE id = $1
             RETURNING *",
        )
        .bind(id)
        .bind(slug)
        .bind(format)
        .bind(body)
        .bind(head)
        .bind(published)
        .bind(rev_seq)
        .fetch_one(&mut *tx)
        .await
    } else {
        sqlx::query_as::<_, Content>(
            "UPDATE contents
             SET slug = $2, format = $3, body = $4,
                 head = COALESCE($5, head), published = $6,
                 updated_at = now()
             WHERE id = $1
             RETURNING *",
        )
        .bind(id)
        .bind(slug)
        .bind(format)
        .bind(body)
        .bind(head)
        .bind(published)
        .fetch_one(&mut *tx)
        .await
    };
    let content = match result {
        Ok(content) => content,
        Err(sqlx::Error::Database(db)) if db.code().as_deref() == Some("23505") => {
            bail!("路径已被占用")
        }
        Err(sqlx::Error::RowNotFound) => bail!("内容不存在"),
        Err(error) => return Err(error.into()),
    };
    tx.commit().await?;
    Ok((content, Some(previous), new_rev_seq))
}

/// 按 slug 新建或更新内容。已存在同名记录时行为同 `update_content`
/// （含落版本），否则插入并落第一条全文基线版本。
#[allow(clippy::too_many_arguments)]
pub async fn upsert_content(
    pool: &PgPool,
    slug: &str,
    format: &str,
    body: &str,
    // None 表示保留旧值（新建时为空）。
    head: Option<&str>,
    published: bool,
    author_id: Uuid,
    message: &str,
) -> Result<Content> {
    upsert_content_with_previous(
        pool, slug, format, body, head, published, author_id, message,
    )
    .await
    .map(|(content, _, _)| content)
}

/// 与 `upsert_content` 相同，同时返回更新前的快照和新增版本号；新建时快照为 None。
#[allow(clippy::too_many_arguments)]
pub async fn upsert_content_with_previous(
    pool: &PgPool,
    slug: &str,
    format: &str,
    body: &str,
    head: Option<&str>,
    published: bool,
    author_id: Uuid,
    message: &str,
) -> Result<(Content, Option<Content>, Option<i32>)> {
    let mut tx = pool.begin().await?;
    let previous: Option<Content> =
        sqlx::query_as("SELECT * FROM contents WHERE slug = $1 FOR UPDATE")
            .bind(slug)
            .fetch_optional(&mut *tx)
            .await?;
    let mut new_rev_seq = None;
    let content = if let Some(previous) = previous.as_ref() {
        let id = previous.id;
        let old_body = previous.body.as_str();
        let old_format = previous.format.as_str();
        let content_changed = old_body != body || old_format != format;
        new_rev_seq = if content_changed {
            Some(
                crate::history::record_revision(
                    &mut tx, id, slug, format, &old_body, body, author_id, message,
                )
                .await?,
            )
        } else {
            None
        };
        if let Some(rev_seq) = new_rev_seq {
            sqlx::query_as::<_, Content>(
                "UPDATE contents
                 SET format = $2, body = $3,
                     head = COALESCE($4, head), published = $5,
                     rev_seq = $6, updated_at = now()
                 WHERE id = $1
                 RETURNING *",
            )
            .bind(id)
            .bind(format)
            .bind(body)
            .bind(head)
            .bind(published)
            .bind(rev_seq)
            .fetch_one(&mut *tx)
            .await?
        } else {
            sqlx::query_as::<_, Content>(
                "UPDATE contents
                 SET format = $2, body = $3,
                     head = COALESCE($4, head), published = $5,
                     updated_at = now()
                 WHERE id = $1
                 RETURNING *",
            )
            .bind(id)
            .bind(format)
            .bind(body)
            .bind(head)
            .bind(published)
            .fetch_one(&mut *tx)
            .await?
        }
    } else {
        let id = Uuid::new_v4();
        let mut content = None;
        for _ in 0..8 {
            content = sqlx::query_as::<_, Content>(
                "INSERT INTO contents (id, slug, short_uuid, format, body, head, published, rev_seq)
                 VALUES ($1, $2, $3, $4, $5, COALESCE($6, ''), $7, 1)
                 ON CONFLICT (short_uuid) DO NOTHING
                 RETURNING *",
            )
            .bind(id)
            .bind(slug)
            .bind(generate_short_uuid())
            .bind(format)
            .bind(body)
            .bind(head)
            .bind(published)
            .fetch_optional(&mut *tx)
            .await?;
            if content.is_some() {
                break;
            }
        }
        let content = content.context("无法分配唯一短 UUID")?;
        // 新内容的第一版就是全文基线。
        crate::history::record_full_baseline(
            &mut tx, content.id, slug, format, body, author_id, message,
        )
        .await?;
        content
    };
    tx.commit().await?;
    Ok((content, previous, new_rev_seq))
}

/// 原子读取并删除内容，保留完整快照供构建失败时恢复；不存在时返回 None。
pub async fn delete_content_snapshot(pool: &PgPool, id: Uuid) -> Result<Option<ContentSnapshot>> {
    let mut tx = pool.begin().await?;
    let Some(content) =
        sqlx::query_as::<_, Content>("SELECT * FROM contents WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
    else {
        return Ok(None);
    };
    let revisions = sqlx::query_as::<_, RevisionSnapshot>(
        "SELECT id, content_id, seq, parent_seq, kind, slug, format, data,
                added, removed, author_id, message, byte_size, created_at
         FROM content_revisions WHERE content_id = $1 ORDER BY seq",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM contents WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Some(ContentSnapshot { content, revisions }))
}

/// 补偿一次失败的内容写入。返回 false 表示已有后续修改，不能覆盖。
pub async fn rollback_content(pool: &PgPool, rollback: &ContentRollback) -> Result<bool> {
    let mut tx = pool.begin().await?;
    let restored = match rollback {
        ContentRollback::New(after) => {
            let current: Option<Content> =
                sqlx::query_as("SELECT * FROM contents WHERE id = $1 FOR UPDATE")
                    .bind(after.id)
                    .fetch_optional(&mut *tx)
                    .await?;
            if current
                .as_ref()
                .is_some_and(|c| same_content_state(c, after))
            {
                sqlx::query("DELETE FROM contents WHERE id = $1")
                    .bind(after.id)
                    .execute(&mut *tx)
                    .await?;
                true
            } else {
                false
            }
        }
        ContentRollback::Updated {
            before,
            after,
            new_revision,
        } => {
            let current: Option<Content> =
                sqlx::query_as("SELECT * FROM contents WHERE id = $1 FOR UPDATE")
                    .bind(after.id)
                    .fetch_optional(&mut *tx)
                    .await?;
            if !current
                .as_ref()
                .is_some_and(|c| same_content_state(c, after))
            {
                false
            } else {
                // 只删本次新增的那条版本。历史回滚可能让当前指针小于最大 seq，
                // 按 before.rev_seq 阈值删除会误删指针之前已存在的未来版本。
                if let Some(seq) = new_revision {
                    sqlx::query("DELETE FROM content_revisions WHERE content_id = $1 AND seq = $2")
                        .bind(after.id)
                        .bind(seq)
                        .execute(&mut *tx)
                        .await?;
                }
                sqlx::query(
                    "UPDATE contents
                     SET slug = $2, short_uuid = $3, format = $4, body = $5,
                         published = $6, head = $7, created_at = $8, updated_at = $9,
                         rev_seq = $10
                     WHERE id = $1",
                )
                .bind(before.id)
                .bind(&before.slug)
                .bind(&before.short_uuid)
                .bind(&before.format)
                .bind(&before.body)
                .bind(before.published)
                .bind(&before.head)
                .bind(before.created_at)
                .bind(before.updated_at)
                .bind(before.rev_seq)
                .execute(&mut *tx)
                .await?;
                true
            }
        }
        ContentRollback::Deleted(snapshot) => {
            let occupied: Option<(Uuid,)> =
                sqlx::query_as("SELECT id FROM contents WHERE id = $1 OR slug = $2 FOR UPDATE")
                    .bind(snapshot.content.id)
                    .bind(&snapshot.content.slug)
                    .fetch_optional(&mut *tx)
                    .await?;
            if occupied.is_some() {
                false
            } else {
                let old = &snapshot.content;
                let inserted = sqlx::query_as::<_, (Uuid,)>(
                    "INSERT INTO contents
                     (id, slug, short_uuid, format, body, published, head,
                      created_at, updated_at, rev_seq)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                     ON CONFLICT DO NOTHING RETURNING id",
                )
                .bind(old.id)
                .bind(&old.slug)
                .bind(&old.short_uuid)
                .bind(&old.format)
                .bind(&old.body)
                .bind(old.published)
                .bind(&old.head)
                .bind(old.created_at)
                .bind(old.updated_at)
                .bind(old.rev_seq)
                .fetch_optional(&mut *tx)
                .await?;
                if inserted.is_none() {
                    false
                } else {
                    for revision in &snapshot.revisions {
                        sqlx::query(
                            "INSERT INTO content_revisions
                             (id, content_id, seq, parent_seq, kind, slug, format, data,
                              added, removed, author_id, message, byte_size, created_at)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
                        )
                        .bind(revision.id)
                        .bind(revision.content_id)
                        .bind(revision.seq)
                        .bind(revision.parent_seq)
                        .bind(&revision.kind)
                        .bind(&revision.slug)
                        .bind(&revision.format)
                        .bind(&revision.data)
                        .bind(revision.added)
                        .bind(revision.removed)
                        .bind(revision.author_id)
                        .bind(&revision.message)
                        .bind(revision.byte_size)
                        .bind(revision.created_at)
                        .execute(&mut *tx)
                        .await?;
                    }
                    true
                }
            }
        }
    };
    if restored {
        tx.commit().await?;
    }
    Ok(restored)
}

#[cfg(test)]
mod tests {
    use super::{
        generate_short_uuid, normalize_content_path, ordered_admin_lock_ids, parse_expiry,
        same_content_state, source_path, valid_content_slug, valid_svg_slug, HOME_SLUG,
    };
    use crate::models::{Content, ContentFormat};
    use chrono::{Duration, Utc};
    use uuid::Uuid;

    #[test]
    fn reciprocal_admin_locks_use_the_same_order() {
        let a = Uuid::from_u128(1);
        let b = Uuid::from_u128(2);
        assert_eq!(ordered_admin_lock_ids(a, b), ordered_admin_lock_ids(b, a));
        assert_eq!(ordered_admin_lock_ids(a, a), [a, a]);
    }

    #[test]
    fn content_compensation_detects_every_later_state_change() {
        let now = Utc::now();
        let original = Content {
            id: Uuid::from_u128(1),
            slug: "index.html".into(),
            short_uuid: "abcdefgh".into(),
            format: "markdown".into(),
            body: "old".into(),
            published: true,
            head: String::new(),
            created_at: now,
            updated_at: now,
            rev_seq: 1,
        };
        assert!(same_content_state(&original, &original.clone()));
        let mut changed = original.clone();
        changed.body = "new".into();
        assert!(!same_content_state(&original, &changed));
        changed = original.clone();
        changed.published = false;
        assert!(!same_content_state(&original, &changed));
        changed = original.clone();
        changed.rev_seq = 2;
        assert!(!same_content_state(&original, &changed));
        changed = original.clone();
        changed.updated_at = now + Duration::seconds(1);
        assert!(!same_content_state(&original, &changed));
    }

    #[test]
    fn short_uuid_is_eight_base64url_chars() {
        const ALPHABET: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        for _ in 0..200 {
            let code = generate_short_uuid();
            assert_eq!(code.len(), 8, "短码必须是 8 字符: {code}");
            assert!(
                code.chars().all(|c| ALPHABET.contains(c)),
                "短码含非法字符: {code}"
            );
        }
    }

    #[test]
    fn parses_expiry_specs() {
        assert!(parse_expiry("7d").is_ok());
        assert!(parse_expiry("24h").is_ok());
        assert!(parse_expiry("never").unwrap().is_none());
        assert!(parse_expiry("").unwrap().is_none());
    }

    #[test]
    fn rejects_multibyte_unit_without_panicking() {
        // 旧实现按字节切，`7天` 会因不在 char 边界直接 panic。
        assert!(parse_expiry("7天").is_err());
        assert!(parse_expiry("天").is_err());
    }

    #[test]
    fn normalizes_directory_and_file_paths() {
        assert_eq!(
            normalize_content_path("/xef/index", ContentFormat::Markdown).unwrap(),
            ("xef/index.html".to_string(), ContentFormat::Markdown)
        );
        assert_eq!(
            normalize_content_path("/reff/93df/l.html", ContentFormat::Html).unwrap(),
            ("reff/93df/l.html".to_string(), ContentFormat::Html)
        );
        assert_eq!(
            normalize_content_path("/eoe/index.md", ContentFormat::Markdown).unwrap(),
            ("eoe/index.html".to_string(), ContentFormat::Markdown)
        );
        assert_eq!(
            normalize_content_path("/eoe/index", ContentFormat::Typst).unwrap(),
            ("eoe/index.html".to_string(), ContentFormat::Typst)
        );
        assert_eq!(
            normalize_content_path("你好/世界.html", ContentFormat::Html).unwrap(),
            ("你好/世界.html".to_string(), ContentFormat::Html)
        );
        assert!(normalize_content_path("/", ContentFormat::Markdown).is_err());
        assert!(normalize_content_path("/xef/", ContentFormat::Markdown).is_err());
        assert!(normalize_content_path("/eoe/index/", ContentFormat::Typst).is_err());
        assert_eq!(
            normalize_content_path("index.html", ContentFormat::Markdown).unwrap(),
            (HOME_SLUG.to_string(), ContentFormat::Markdown)
        );
        assert_eq!(
            normalize_content_path("index.md", ContentFormat::Markdown).unwrap(),
            (HOME_SLUG.to_string(), ContentFormat::Markdown)
        );
        assert_eq!(
            normalize_content_path("/wiki.wj", ContentFormat::Wikidot).unwrap(),
            ("wiki.html".to_string(), ContentFormat::Wikidot)
        );
        assert_eq!(
            normalize_content_path("/css/theme", ContentFormat::Css).unwrap(),
            ("css/theme.css".to_string(), ContentFormat::Css)
        );
        assert_eq!(
            normalize_content_path("/css/theme.css", ContentFormat::Css).unwrap(),
            ("css/theme.css".to_string(), ContentFormat::Css)
        );
        assert!(normalize_content_path("/css/", ContentFormat::Css).is_err());
        assert!(normalize_content_path("/css/theme.md", ContentFormat::Css).is_err());
        assert!(normalize_content_path("/other/theme.css", ContentFormat::Css).is_err());
    }

    #[test]
    fn rejects_extension_format_mismatch() {
        assert!(normalize_content_path("/eoe/index.md", ContentFormat::Html).is_err());
        assert!(normalize_content_path("/eoe/index.typ", ContentFormat::Markdown).is_err());
        assert!(normalize_content_path("/eoe/index.html", ContentFormat::Typst).is_err());
    }

    #[test]
    fn rejects_protected_and_unsafe_paths() {
        for (path, format) in [
            ("/api", ContentFormat::Html),
            ("/api/index.html", ContentFormat::Html),
            ("/API/foo", ContentFormat::Html),
            ("/uuid/index", ContentFormat::Html),
            ("/UUID/short", ContentFormat::Html),
            ("/uuid/logo.svg", ContentFormat::Svg),
            ("/a//b", ContentFormat::Html),
            ("/a/../b", ContentFormat::Html),
            ("/a/./b", ContentFormat::Html),
            ("/a b", ContentFormat::Html),
            ("/a.txt", ContentFormat::Html),
            ("/a\\b", ContentFormat::Html),
        ] {
            assert!(
                normalize_content_path(path, format).is_err(),
                "应当拒绝: {path:?}"
            );
        }
        // apiary 不是保留路径。
        assert!(normalize_content_path("/apiary/x", ContentFormat::Html).is_ok());
    }

    #[test]
    fn allows_unicode_letters_and_digits() {
        for slug in [
            "hello.html",
            "a-b_c123.html",
            "你好世界.html",
            "日本語_2026.html",
            "Русский.html",
            "café-notes.html",
            "２０２６.html",
            "xef/index.html",
            "reff/93df/l.html",
            "apiary.html",
            "uuidary/page.html",
        ] {
            assert!(valid_content_slug(slug), "应当允许: {slug:?}");
        }
        assert!(valid_svg_slug("uuid.svg"));
        assert!(!valid_svg_slug("uuid/logo.svg"));
    }

    #[test]
    fn rejects_invalid_stored_slugs() {
        for slug in [
            "",
            ".html",
            "index",
            "a/b",
            "a/b/",
            "a//b.html",
            "a/../b.html",
            "a.b.html",
            "a b.html",
            "a?b.html",
            "a#b.html",
            "api.html",
            "API/index.html",
            "css/index.html",
            "uuid/index.html",
            "UUID/page.html",
            "😀.html",
        ] {
            assert!(!valid_content_slug(slug), "应当拒绝: {slug:?}");
        }
    }

    #[test]
    fn enforces_segment_and_path_length() {
        assert!(valid_content_slug(&format!("{}.html", "a".repeat(200))));
        assert!(!valid_content_slug(&format!("{}.html", "a".repeat(201))));
        assert!(valid_content_slug(&format!(
            "{}/index.html",
            "a".repeat(200)
        )));
        assert!(!valid_content_slug(&format!(
            "{}/index.html",
            "a".repeat(400)
        )));
    }

    #[test]
    fn derives_source_path_for_editor() {
        assert_eq!(
            source_path("index.html", ContentFormat::Markdown),
            "index.md"
        );
        assert_eq!(
            source_path("eoe/index.html", ContentFormat::Typst),
            "eoe/index.typ"
        );
        assert_eq!(
            source_path("reff/93df/l.html", ContentFormat::Html),
            "reff/93df/l.html"
        );
        assert_eq!(source_path("wiki.html", ContentFormat::Wikidot), "wiki.wj");
        assert_eq!(
            source_path("css/theme.css", ContentFormat::Css),
            "css/theme.css"
        );
    }
    #[test]
    fn normalizes_svg_raw_files() {
        assert_eq!(
            normalize_content_path("/media/logo.svg", ContentFormat::Svg).unwrap(),
            ("media/logo.svg".to_string(), ContentFormat::Svg)
        );
        assert!(normalize_content_path("/media/logo", ContentFormat::Svg).is_err());
        assert!(normalize_content_path("/media/logo.svg", ContentFormat::Markdown).is_err());
        assert_eq!(
            source_path("media/logo.svg", ContentFormat::Svg),
            "media/logo.svg"
        );
        assert!(super::valid_svg_slug("media/logo.svg"));
        assert!(!super::valid_svg_slug("api/logo.svg"));
        assert!(!super::valid_svg_slug("uuid/logo.svg"));
        assert!(!super::valid_svg_slug("UUID/logo.svg"));
    }

    #[test]
    fn website_root_only_allows_index_html() {
        // 网站根目录：其它格式的 index 一律拒绝，包括大小写变体。
        for path in ["/index.svg", "index.svg", "/INDEX.SVG"] {
            assert!(
                normalize_content_path(path, ContentFormat::Svg).is_err(),
                "{path} 不应写入网站根目录"
            );
        }
        // 主页仍可用任意格式编辑：源文件显示 index.md，记录本身是 index.html。
        assert_eq!(
            normalize_content_path("/index.md", ContentFormat::Markdown).unwrap(),
            (HOME_SLUG.to_string(), ContentFormat::Markdown)
        );
        assert_eq!(
            normalize_content_path("/index.typ", ContentFormat::Typst).unwrap(),
            (HOME_SLUG.to_string(), ContentFormat::Typst)
        );
        assert_eq!(
            normalize_content_path("/index.html", ContentFormat::Html).unwrap(),
            (HOME_SLUG.to_string(), ContentFormat::Html)
        );
        // 其它目录一律不限制。
        for path in ["/media/index.svg", "/xef/index.md", "/docs/INDEX.SVG"] {
            let format = if path.to_ascii_lowercase().ends_with(".svg") {
                ContentFormat::Svg
            } else {
                ContentFormat::Markdown
            };
            assert!(
                normalize_content_path(path, format).is_ok(),
                "{path} 不应受根目录规则影响"
            );
        }
    }

    #[test]
    fn detects_legacy_root_index_slugs() {
        for slug in [
            "index.md",
            "index.typ",
            "index.wj",
            "index.svg",
            "index",
            "INDEX.MD",
            "Index.svg",
        ] {
            assert!(super::is_foreign_root_index(slug), "{slug} 应被自动清理");
        }
        assert!(!super::is_foreign_root_index("index.html"));
        // 其它目录、以及只是名字里带 index 的普通文件都不动。
        for slug in [
            "xef/index.md",
            "media/index.svg",
            "项目/xef/index.typ",
            "index2.md",
            "reindex.svg",
        ] {
            assert!(!super::is_foreign_root_index(slug), "{slug} 不应被自动清理");
        }
    }
}
