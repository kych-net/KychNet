//! 从 `api.rs` 拆出的子模块。路由注册与公共类型见 `super`（`api/mod.rs`）。
use super::*;

pub(crate) async fn contents(
    State(state): State<AppState>,
    session: Session,
    Query(query): Query<ContentsQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    if !query.wants_summary() {
        // 兼容旧调用：完整列表（含正文）。
        let items: Vec<serde_json::Value> = service::list_contents(&state.pool)
            .await?
            .into_iter()
            .map(|content| {
                let mut value = json!(content);
                if let Some(object) = value.as_object_mut() {
                    object.insert("filename".to_string(), json!(content.filename()));
                }
                value
            })
            .collect();
        return Ok(Json(json!({ "items": items })));
    }
    let limit = query.limit.unwrap_or(100);
    let offset = query.offset.unwrap_or(0);
    let search = query.q.as_deref().unwrap_or_default().trim();
    let items = service::list_content_summaries(&state.pool, limit, offset, search).await?;
    let total = service::count_contents(&state.pool, search).await?;
    Ok(Json(json!({ "items": items, "total": total })))
}

/// 通用列表分页参数：默认 100 条，上限 500。
#[derive(Deserialize)]
pub(crate) struct PageQuery {
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    offset: Option<i64>,
}

impl PageQuery {
    pub(crate) fn limit(&self) -> i64 {
        self.limit.unwrap_or(100)
    }

    pub(crate) fn offset(&self) -> i64 {
        self.offset.unwrap_or(0)
    }
}

#[derive(Deserialize)]
pub(crate) struct ContentsQuery {
    /// 只有摘要（不含正文与 head），并配合 limit/offset 分页。
    ///
    /// 用字符串而非 bool：`?summary=1` 是最常见的写法，而 serde 的 bool
    /// 只认 `true`/`false`，直接写 bool 会让 `summary=1` 整个请求 400。
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    offset: Option<i64>,
    q: Option<String>,
}

impl ContentsQuery {
    fn wants_summary(&self) -> bool {
        matches!(
            self.summary.as_deref(),
            Some("1") | Some("true") | Some("yes")
        )
    }
}

/// 单条内容全文：列表只给摘要，编辑时按需取正文。
pub(crate) async fn content_one(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let content = service::find_content_by_id(&state.pool, id)
        .await?
        .ok_or_else(|| ApiError::with_status(StatusCode::NOT_FOUND, "内容不存在"))?;
    Ok(Json(
        json!({ "item": content, "filename": content.filename() }),
    ))
}

#[derive(Deserialize)]
pub(crate) struct PreviewRequest {
    format: String,
    body: String,
}

#[derive(Deserialize)]
pub(crate) struct ContentRequest {
    /// 编辑已有内容时带 id，改名才会更新原记录而不是新建一条。
    #[serde(default)]
    id: Option<Uuid>,
    slug: String,
    format: String,
    body: String,
    /// 页面自定义 <head> 内容。仅对能渲染成 HTML 的格式生效，管理员可写。
    /// 缺省（`None`）表示「不修改」，保留库里的旧值——这样旧客户端
    /// 或只改正文的保存不会把已配置的 meta/link/script 清空。
    #[serde(default)]
    head: Option<String>,
    #[serde(default)]
    published: bool,
    /// 可选的版本说明，落入精简版历史；缺省为空。
    #[serde(default)]
    message: String,
}

pub(crate) async fn preview_content(
    State(state): State<AppState>,
    session: Session,
    Json(req): Json<PreviewRequest>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let format = ContentFormat::parse(&req.format)
        .ok_or_else(|| ApiError::with_status(StatusCode::BAD_REQUEST, "未知内容格式"))?;
    if format == ContentFormat::Svg {
        return Ok(Json(json!({ "html": req.body })));
    }
    if !matches!(
        format,
        ContentFormat::Markdown | ContentFormat::Html | ContentFormat::Wikidot
    ) {
        return Err(ApiError::with_status(
            StatusCode::BAD_REQUEST,
            "实时预览目前只支持 Markdown、HTML、Wikidot 和 SVG",
        ));
    }

    let (_, body) = crate::build::parse_page_styles(&req.body)?;
    let mut includes = HashMap::new();
    if format == ContentFormat::Wikidot {
        let published = service::list_published(&state.pool).await?;
        for content in published
            .into_iter()
            .filter(|content| content.format() == ContentFormat::Wikidot)
        {
            let stem = content.slug.strip_suffix(".html").unwrap_or(&content.slug);
            let page = stem.replace('/', ":");
            includes.insert(page.clone(), content.body.clone());
            let normalized = ftml::data::PageRef::page_only(&page).page;
            includes.insert(normalized, content.body.clone());
        }
    }
    let ctx = render::DocContext {
        page: "preview",
        title: "预览",
        includes: &includes,
    };
    let rendered = render::render_doc(format, &body, &state.content_root, &ctx)?;
    Ok(Json(json!({ "html": rendered.html })))
}

pub(crate) async fn save_content(
    State(state): State<AppState>,
    session: Session,
    Json(req): Json<ContentRequest>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let Some(format) = crate::models::ContentFormat::parse(&req.format) else {
        api_bail!("format 只能是 markdown、html、typst、wikidot、css 或 svg");
    };
    // 路径在这里归一化成输出路径：
    //   /xef/ -> xef/index.html
    //   /eoe/index.md -> eoe/index.html
    // 同一路径只有一条记录，因此 .html/.md/.typ 天然互斥。
    let (slug, format) = service::normalize_content_path(&req.slug, format)?;
    // 自定义 head 只对会产出 HTML 页面的格式有意义；css/svg 显式置空，
    // 免得内容作者以为写了会生效。未提供该字段时保持 None（不修改）。
    let head: Option<String> = match req.head.as_deref() {
        Some(raw) if format.renders_html() => Some(validate_page_head(raw)?),
        Some(_) => Some(String::new()),
        None => None,
    };
    if format == crate::models::ContentFormat::Svg {
        crate::svg::validate_svg(req.body.as_bytes())?;
    }
    let existing = if let Some(id) = req.id {
        service::find_content_by_id(&state.pool, id).await?
    } else {
        service::find_content_by_slug(&state.pool, &slug).await?
    };
    let content_id = req.id.or(existing.as_ref().map(|content| content.id));
    let mut lock_slugs = vec![slug.as_str()];
    if let Some(previous) = &existing {
        lock_slugs.push(previous.slug.as_str());
    }
    let _write_lock =
        service::lock_content_write(&state.content_lock_pool, content_id, &lock_slugs).await?;
    let existing = if let Some(id) = req.id {
        Some(
            service::find_content_by_id(&state.pool, id)
                .await?
                .context("内容不存在")?,
        )
    } else {
        service::find_content_by_slug(&state.pool, &slug).await?
    };
    if let Some(existing) = &existing {
        if existing.slug == service::HOME_SLUG && slug != service::HOME_SLUG {
            api_reject!(StatusCode::FORBIDDEN, "网站主页路径不能修改");
        }
    }
    let (content, previous, new_revision) = if let Some(id) = req.id {
        service::update_content_with_previous(
            &state.pool,
            id,
            &slug,
            format.as_str(),
            &req.body,
            head.as_deref(),
            req.published,
            user.id,
            req.message.trim(),
        )
        .await?
    } else {
        service::upsert_content_with_previous(
            &state.pool,
            &slug,
            format.as_str(),
            &req.body,
            head.as_deref(),
            req.published,
            user.id,
            req.message.trim(),
        )
        .await?
    };
    let rollback = save_rollback(previous, &content, new_revision);

    // 构建子进程必须读到已提交的正文；失败时恢复写前快照并重排构建，
    // 不能留下「API 报错但数据库/线上产物一半已更新」的状态。
    let old_slug = match &rollback {
        service::ContentRollback::Updated { before, .. } => Some(before.slug.as_str()),
        _ => None,
    };
    if let Err(error) = state.build_ctl.build_page(&content.slug, old_slug).await {
        return Err(compensate_build_failure(&state, &rollback, &error).await);
    }
    Ok(Json(json!({ "item": content })))
}

fn save_rollback(
    previous: Option<crate::models::Content>,
    after: &crate::models::Content,
    new_revision: Option<i32>,
) -> service::ContentRollback {
    match previous {
        Some(before) => service::ContentRollback::Updated {
            before,
            after: after.clone(),
            new_revision,
        },
        None => service::ContentRollback::New(after.clone()),
    }
}

/// 构建失败后的补偿：恢复数据库，并把最新数据库状态交给整站队列重建。
async fn compensate_build_failure(
    state: &AppState,
    rollback: &service::ContentRollback,
    error: &anyhow::Error,
) -> ApiError {
    tracing::error!(%error, "内容自动编译失败，开始补偿");
    let busy = crate::workflow::queue::is_build_busy(error);
    let status = if busy {
        StatusCode::CONFLICT
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    };
    match service::rollback_content(&state.pool, rollback).await {
        Ok(true) => {
            state.build_queue.enqueue();
            ApiError::with_status(
                status,
                if busy {
                    "构建繁忙，保存失败；原内容已恢复并重新排队构建"
                } else {
                    "自动编译失败，保存失败；原内容已恢复并重新排队构建"
                },
            )
        }
        Ok(false) => {
            // 后续修改优先保留，绝不能为了补偿本次失败而覆盖它。
            state.build_queue.enqueue();
            ApiError::with_status(
                StatusCode::CONFLICT,
                "保存失败；内容已有后续修改，已保留并重新排队构建",
            )
        }
        Err(rollback_error) => {
            tracing::error!(%rollback_error, "内容写入补偿失败");
            state.build_queue.enqueue();
            ApiError::with_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                "保存失败且补偿未完成，已排队重建，请检查构建状态",
            )
        }
    }
}

pub(crate) async fn delete_content(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    current_user(&state, &session).await?;
    let Some(existing) = service::find_content_by_id(&state.pool, id).await? else {
        // 保持原接口的幂等删除语义：不存在的 id 同样返回 204。
        return Ok(StatusCode::NO_CONTENT);
    };
    let _write_lock =
        service::lock_content_write(&state.content_lock_pool, Some(id), &[&existing.slug]).await?;
    let Some(existing) = service::find_content_by_id(&state.pool, id).await? else {
        return Ok(StatusCode::NO_CONTENT);
    };
    if existing.slug == service::HOME_SLUG {
        api_reject!(StatusCode::FORBIDDEN, "网站主页不能删除，只能编辑");
    }
    let Some(snapshot) = service::delete_content_snapshot(&state.pool, id).await? else {
        // 并发删除也保持幂等语义。
        return Ok(StatusCode::NO_CONTENT);
    };
    let deleted_slug = snapshot.content.slug.clone();
    let rollback = service::ContentRollback::Deleted(snapshot);
    if let Err(error) = state.build_ctl.build_page(&deleted_slug, None).await {
        return Err(compensate_build_failure(&state, &rollback, &error).await);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// 精简版历史：版本列表。data 不下发，避免把大正文拖出来。
pub(crate) async fn content_revisions(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(page): Query<PageQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let rev_seq: i32 = sqlx::query_scalar("SELECT rev_seq FROM contents WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::with_status(StatusCode::NOT_FOUND, "内容不存在"))?;
    let items: Vec<serde_json::Value> =
        crate::history::list_revisions(&state.pool, id, page.limit(), page.offset())
            .await?
            .into_iter()
            .map(|revision| {
                let mut value = json!(revision);
                if let Some(object) = value.as_object_mut() {
                    object.insert("is_current".to_string(), json!(revision.seq == rev_seq));
                }
                value
            })
            .collect();
    Ok(Json(json!({ "items": items, "current_seq": rev_seq })))
}

/// 单个版本的完整正文（重建增量后返回），用于版本预览与回滚确认。
pub(crate) async fn content_revision_body(
    State(state): State<AppState>,
    session: Session,
    Path((id, seq)): Path<(Uuid, i32)>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let (format, body) = crate::history::read_revision(&state.pool, id, seq)
        .await
        .map_err(|error| ApiError::with_status(StatusCode::NOT_FOUND, format!("{error}")))?;
    Ok(Json(json!({ "seq": seq, "format": format, "body": body })))
}

#[derive(Deserialize)]
pub(crate) struct RevisionDiffQuery {
    /// 缺省与当前指针版本比较。
    #[serde(default)]
    against: Option<i32>,
}

/// 两个版本间的 unified diff（源文本行级比较）。
pub(crate) async fn content_revision_diff(
    State(state): State<AppState>,
    session: Session,
    Path((id, seq)): Path<(Uuid, i32)>,
    Query(query): Query<RevisionDiffQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let diff = crate::history::diff_revisions(&state.pool, id, seq, query.against)
        .await
        .map_err(|error| ApiError::with_status(StatusCode::NOT_FOUND, format!("{error}")))?;
    Ok(Json(json!({ "diff": diff })))
}

/// 回滚：直接移动指针到目标版本（不产生新版本），并重建该页静态产物。
pub(crate) async fn content_revision_revert(
    State(state): State<AppState>,
    session: Session,
    Path((id, seq)): Path<(Uuid, i32)>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let current = service::find_content_by_id(&state.pool, id)
        .await?
        .context("内容不存在")?;
    let target_slug: String =
        sqlx::query_scalar("SELECT slug FROM content_revisions WHERE content_id = $1 AND seq = $2")
            .bind(id)
            .bind(seq)
            .fetch_one(&state.pool)
            .await
            .map_err(|error| ApiError::with_status(StatusCode::NOT_FOUND, format!("{error}")))?;
    let _write_lock = service::lock_content_write(
        &state.content_lock_pool,
        Some(id),
        &[&current.slug, &target_slug],
    )
    .await?;
    let reverted = service::revert_content_with_previous(&state.pool, id, seq)
        .await
        .map_err(|error| ApiError::with_status(StatusCode::NOT_FOUND, format!("{error}")))?;
    let rollback = service::ContentRollback::Updated {
        before: reverted.before,
        after: reverted.content.clone(),
        new_revision: None,
    };
    // 回滚恢复了旧路径时，旧路径的产物要一并删除。
    let remove = (reverted.old_slug != reverted.content.slug).then_some(reverted.old_slug.as_str());
    if let Err(error) = state
        .build_ctl
        .build_page(&reverted.content.slug, remove)
        .await
    {
        return Err(compensate_build_failure(&state, &rollback, &error).await);
    }
    Ok(Json(json!({ "item": reverted.content })))
}

/// 校验并规整页面自定义 <head> 内容。
///
/// 这段内容是管理员手写的原始 HTML，原样注入模板，因此只需挡住会破坏
/// 文档结构的情况：出现 `</head>` 闭合标签、或整体长度失控。
fn validate_page_head(raw: &str) -> anyhow::Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.to_ascii_lowercase().contains("</head") {
        anyhow::bail!("自定义 head 里不能出现 </head> 闭合标签");
    }
    // 32 KiB 足够放 meta / link / script，再大基本是误操作。
    const MAX_HEAD_BYTES: usize = 32 * 1024;
    if trimmed.len() > MAX_HEAD_BYTES {
        anyhow::bail!("自定义 head 超过 {} KiB 上限", MAX_HEAD_BYTES / 1024);
    }
    Ok(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn content(id: u128, slug: &str, body: &str) -> crate::models::Content {
        crate::models::Content {
            id: uuid::Uuid::from_u128(id),
            slug: slug.into(),
            short_uuid: "abcdefgh".into(),
            format: "markdown".into(),
            body: body.into(),
            published: true,
            head: String::new(),
            created_at: Utc::now(),
            updated_at: Utc::now(),
            rev_seq: 1,
        }
    }

    #[test]
    fn save_rollback_distinguishes_insert_and_update() {
        let after = content(1, "new.html", "new");
        assert!(matches!(
            save_rollback(None, &after, None),
            service::ContentRollback::New(_)
        ));
        let before = content(1, "old.html", "old");
        assert!(matches!(
            save_rollback(Some(before), &after, Some(2)),
            service::ContentRollback::Updated {
                new_revision: Some(2),
                ..
            }
        ));
    }

    #[test]
    fn page_head_validation_keeps_existing_contract() {
        assert_eq!(
            validate_page_head("  <meta name='x'>  ").unwrap(),
            "<meta name='x'>"
        );
        assert!(validate_page_head("</head><script>").is_err());
        assert!(validate_page_head(&"x".repeat(32 * 1024 + 1)).is_err());
    }
}
