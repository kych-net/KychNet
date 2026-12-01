//! 从 `api.rs` 拆出的子模块。路由注册与公共类型见 `super`（`api/mod.rs`）。
use super::*;

#[derive(Deserialize)]
pub(crate) struct ProjectCreateBody {
    slug: String,
    #[serde(default)]
    description: String,
    /// 可选：站内模板项目 slug。给了就浅克隆模板默认分支的最新快照。
    #[serde(default)]
    template: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ProjectImportBody {
    slug: String,
    #[serde(default)]
    description: String,
    url: String,
    /// 可选：只导入指定分支；缺省导入远端全部分支。
    #[serde(default)]
    branch: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ProjectUpdateBody {
    description: Option<String>,
    archived: Option<bool>,
    /// 隐藏项目：只从内容端剔除，Git / MCP / 管理端 / 编辑器等照旧。
    hidden: Option<bool>,
}

#[derive(Deserialize)]
pub(crate) struct ProjectListQuery {
    #[serde(default)]
    include_archived: bool,
}

#[derive(Deserialize)]
pub(crate) struct ProjectTreeQuery {
    #[serde(rename = "ref", default = "main_branch")]
    branch: String,
    #[serde(default)]
    path: String,
}

#[derive(Deserialize)]
pub(crate) struct ProjectFileQuery {
    #[serde(rename = "ref", default = "main_branch")]
    branch: String,
    path: String,
}

#[derive(Deserialize)]
pub(crate) struct ProjectWriteBody {
    #[serde(rename = "ref", default = "main_branch")]
    branch: String,
    path: String,
    content: String,
    message: Option<String>,
    base_oid: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ProjectCommitChange {
    path: String,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    delete: bool,
}

#[derive(Deserialize)]
pub(crate) struct ProjectCommitBody {
    #[serde(rename = "ref", default = "main_branch")]
    branch: String,
    message: Option<String>,
    changes: Vec<ProjectCommitChange>,
}

#[derive(Deserialize)]
pub(crate) struct ProjectMoveBody {
    #[serde(rename = "ref", default = "main_branch")]
    branch: String,
    from: String,
    to: String,
    message: Option<String>,
}

pub(crate) fn main_branch() -> String {
    "main".to_string()
}

pub(crate) async fn project_list(
    State(state): State<AppState>,
    session: Session,
    Query(query): Query<ProjectListQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    Ok(Json(json!({
        "items": crate::project::list_projects(&state.pool, query.include_archived).await?
    })))
}

pub(crate) async fn project_create(
    State(state): State<AppState>,
    session: Session,
    Json(body): Json<ProjectCreateBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let template = body
        .template
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let project = crate::project::create_project(
        &state.pool,
        &state.lfs_root,
        &user,
        &body.slug,
        &body.description,
        template,
    )
    .await?;
    if let Err(error) = state.build_ctl.build_all().await {
        return Err(ApiError::with_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("项目已创建，但自动编译失败：{error}"),
        ));
    }
    Ok(Json(json!({ "item": project, "template": template })))
}

/// 导入是「服务端替你访问外部网络 + 写库」的重操作：按用户和 IP 双向限量，
/// 避免有人拿它当免费克隆代理刷外部站点或把数据库塞满。
const IMPORT_PER_USER: (u32, u64) = (5, 600);
const IMPORT_PER_IP: (u32, u64) = (5, 600);

/// 从外部公开 Git 仓库克隆出一个项目（导入全部对象与分支历史）。
pub(crate) async fn project_import(
    State(state): State<AppState>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    session: Session,
    Json(body): Json<ProjectImportBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let ip = client_ip(&state, &headers, peer);
    limited(&state, &format!("import:user:{}", user.id), IMPORT_PER_USER)?;
    limited(&state, &format!("import:ip:{ip}"), IMPORT_PER_IP)?;

    let outcome = crate::project::import_project(
        &state.pool,
        &user,
        &body.slug,
        &body.description,
        &body.url,
        body.branch.as_deref(),
    )
    .await?;
    if let Err(error) = state.build_ctl.build_all().await {
        return Err(ApiError::with_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("项目已导入，但自动编译失败：{error}"),
        ));
    }
    Ok(Json(json!({
        "item": outcome.project,
        "branches": outcome.branches,
        "objects": outcome.objects,
        "commits": outcome.commits,
    })))
}

pub(crate) async fn project_detail(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    let branches = crate::project::list_branches(&state.pool, id).await?;
    let tags = crate::project::list_tags(&state.pool, id).await?;
    Ok(Json(
        json!({ "item": project, "branches": branches, "tags": tags }),
    ))
}

/// 一次性拿到分支 / 标签 / 默认分支 / 当前 ref 顶点，供编辑器初始化工作区。
pub(crate) async fn project_refs(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(query): Query<CommitListQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let project = require_project(&state, id).await?;
    let branches = crate::project::list_branches(&state.pool, id).await?;
    let tags = crate::project::list_tags(&state.pool, id).await?;
    let reference = query
        .reference
        .as_deref()
        .unwrap_or(&project.default_branch);
    let mut conn = state.pool.acquire().await?;
    let head = crate::project::resolve_read_ref(&mut conn, id, reference).await?;
    Ok(Json(json!({
        "branches": branches,
        "tags": tags,
        "default_branch": project.default_branch,
        "ref": reference,
        "head": head.map(|oid| oid.to_hex()),
    })))
}

#[derive(Deserialize)]
pub(crate) struct TagCreateBody {
    name: String,
    /// 标签指向的 ref（分支 / 标签 / commit OID），缺省为默认分支。
    #[serde(rename = "ref")]
    reference: Option<String>,
    /// 给了说明就创建附注标签，否则是轻量标签。
    #[serde(default)]
    message: Option<String>,
}

pub(crate) async fn project_tag_create(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<TagCreateBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    require_project(&state, id).await?;
    let item = crate::project::create_tag(
        &state.pool,
        &user,
        id,
        &body.name,
        body.reference.as_deref(),
        body.message.as_deref(),
    )
    .await?;
    Ok(Json(json!({ "item": item })))
}

pub(crate) async fn project_tag_list(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    require_project(&state, id).await?;
    let items = crate::project::list_tags(&state.pool, id).await?;
    Ok(Json(json!({ "items": items })))
}

pub(crate) async fn project_tag_delete(
    State(state): State<AppState>,
    session: Session,
    Path((id, name)): Path<(Uuid, String)>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    require_project(&state, id).await?;
    crate::project::delete_tag(&state.pool, id, &name).await?;
    let items = crate::project::list_tags(&state.pool, id).await?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
pub(crate) struct MergeBody {
    source: String,
    /// 缺省为项目默认分支。
    #[serde(default)]
    target: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

pub(crate) async fn project_merge(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<MergeBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let project = require_project(&state, id).await?;
    let target = body.target.as_deref().unwrap_or(&project.default_branch);
    let item = crate::collab::merge_branches(
        &state.pool,
        &user,
        id,
        &body.source,
        target,
        body.message.as_deref(),
    )
    .await?;
    if target == project.default_branch && !item.already_up_to_date {
        if let Err(error) = state.build_ctl.build_all().await {
            return Err(ApiError::with_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("分支已合并，但自动编译失败：{error}"),
            ));
        }
    }
    Ok(Json(json!({ "item": item })))
}

#[derive(Deserialize)]
pub(crate) struct ResetBody {
    #[serde(rename = "ref", default = "main_branch")]
    branch: String,
    commit: String,
    /// 允许把分支重置到当前历史之外的提交。
    #[serde(default)]
    force: bool,
}

pub(crate) async fn project_reset(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<ResetBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let project = require_project(&state, id).await?;
    let item = crate::project::reset_branch(
        &state.pool,
        &user,
        id,
        &body.branch,
        &body.commit,
        body.force,
    )
    .await?;
    if body.branch == project.default_branch && item.commit != item.previous {
        if let Err(error) = state.build_ctl.build_all().await {
            return Err(ApiError::with_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("分支已重置，但自动编译失败：{error}"),
            ));
        }
    }
    Ok(Json(json!({ "item": item })))
}

#[derive(Deserialize)]
pub(crate) struct PathQuery {
    #[serde(rename = "ref")]
    reference: Option<String>,
    path: String,
    #[serde(default)]
    limit: Option<i64>,
}

pub(crate) async fn project_file_history(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(query): Query<PathQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let project = require_project(&state, id).await?;
    let reference = query
        .reference
        .as_deref()
        .unwrap_or(&project.default_branch);
    let items = crate::project::file_history(
        &state.pool,
        id,
        reference,
        &query.path,
        query.limit.unwrap_or(50),
    )
    .await?;
    Ok(Json(json!({ "items": items })))
}

pub(crate) async fn project_blame(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(query): Query<PathQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let project = require_project(&state, id).await?;
    let reference = query
        .reference
        .as_deref()
        .unwrap_or(&project.default_branch);
    let item = crate::project::blame(&state.pool, id, reference, &query.path).await?;
    Ok(Json(json!({ "item": item })))
}

pub(crate) async fn project_update(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<ProjectUpdateBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let Some(existing) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    if body.archived.is_some() {
        // 归档会让 git 端点直接 404(冻结仓库)，属低频高影响操作：
        // 仅管理员或项目创建者可执行，避免任何登录用户冻结他人项目。
        if !user.is_admin && existing.created_by != Some(user.id) {
            api_reject!(
                StatusCode::FORBIDDEN,
                "仅管理员或项目创建者可以归档/取消归档"
            );
        }
        if body.archived == Some(true) {
            crate::project::archive_project(&state.pool, id).await?;
        } else if body.archived == Some(false) {
            crate::project::unarchive_project(&state.pool, id).await?;
        }
    }
    if let Some(hidden) = body.hidden {
        // 隐藏决定项目是否出现在公开站点，与归档同级：仅管理员或创建者可改，
        // 避免任何登录用户擅自让他人项目从内容端消失。
        if !user.is_admin && existing.created_by != Some(user.id) {
            api_reject!(
                StatusCode::FORBIDDEN,
                "仅管理员或项目创建者可以隐藏/取消隐藏"
            );
        }
        crate::project::set_project_hidden(&state.pool, id, hidden).await?;
    }
    let project = crate::project::update_project(
        &state.pool,
        id,
        body.description.as_deref().unwrap_or(&existing.description),
    )
    .await?;
    if let Err(error) = state.build_ctl.build_all().await {
        return Err(ApiError::with_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("项目已更新，但自动编译失败：{error}"),
        ));
    }
    Ok(Json(json!({ "item": project })))
}

/// 永久删除已归档项目。要求管理员;删除前必须先归档,避免误删活跃仓库。
/// 数据库侧由 ON DELETE CASCADE 清空,磁盘侧移除 <LFS_ROOT>/<id>/ 整个目录。
pub(crate) async fn project_delete(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    current_admin(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    if project.archived_at.is_none() {
        api_reject!(StatusCode::BAD_REQUEST, "请先归档项目再删除");
    }
    crate::project::delete_project(&state.pool, id).await?;
    // LFS 磁盘对象按项目 id 分目录存放;删除失败不影响数据库已删除的事实,
    // 残留文件留待下次 GC 清理,故只记日志不回滚。
    let lfs_dir = state.lfs_root.join(id.to_string());
    match tokio::fs::remove_dir_all(&lfs_dir).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => tracing::warn!(%error, "删除项目 LFS 目录失败: {}", lfs_dir.display()),
    }
    if let Err(error) = state.build_ctl.build_all().await {
        return Err(ApiError::with_status(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("项目已删除，但自动编译失败：{error}"),
        ));
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn project_tree(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(query): Query<ProjectTreeQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    let items = crate::project::list_dir(&state.pool, id, &query.branch, &query.path).await?;
    let branches = crate::project::list_branches(&state.pool, id).await?;
    Ok(Json(json!({
        "items": items,
        "branches": branches,
        "default_branch": project.default_branch
    })))
}

pub(crate) async fn project_file(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(query): Query<ProjectFileQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let item = crate::project::read_file(&state.pool, id, &query.branch, &query.path).await?;
    Ok(Json(json!({ "item": item })))
}

pub(crate) async fn project_write_file(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<ProjectWriteBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    let result = crate::project::write_file(
        &state.pool,
        &user,
        id,
        &body.branch,
        &body.path,
        &body.content,
        body.message.as_deref(),
        body.base_oid.as_deref(),
    )
    .await?;
    // 只有默认分支会被静态构建，PR 分支等合并后再发布。
    if body.branch == project.default_branch {
        if let Err(error) = state.build_ctl.build_all().await {
            return Err(ApiError::with_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("文件已保存，但自动编译失败：{error}"),
            ));
        }
    }
    Ok(Json(json!({ "item": result })))
}

pub(crate) async fn project_commit_changes(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<ProjectCommitBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    let changes: Vec<crate::project::FileChange> = body
        .changes
        .into_iter()
        .map(|change| crate::project::FileChange {
            path: change.path,
            content: change.content,
            delete: change.delete,
        })
        .collect();
    let result = crate::project::commit_changes(
        &state.pool,
        &user,
        id,
        &body.branch,
        body.message.as_deref(),
        &changes,
    )
    .await?;
    if body.branch == project.default_branch {
        if let Err(error) = state.build_ctl.build_all().await {
            return Err(ApiError::with_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("更改已提交，但自动编译失败：{error}"),
            ));
        }
    }
    Ok(Json(json!({ "item": result })))
}

pub(crate) async fn project_delete_file(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(query): Query<ProjectFileQuery>,
) -> ApiResult<StatusCode> {
    let user = current_user(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    crate::project::delete_file(&state.pool, &user, id, &query.branch, &query.path, None).await?;
    if query.branch == project.default_branch {
        if let Err(error) = state.build_ctl.build_all().await {
            return Err(ApiError::with_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("文件已删除，但自动编译失败：{error}"),
            ));
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn project_move_file(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<ProjectMoveBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    let result = crate::project::move_file(
        &state.pool,
        &user,
        id,
        &body.branch,
        &body.from,
        &body.to,
        body.message.as_deref(),
    )
    .await?;
    if body.branch == project.default_branch {
        if let Err(error) = state.build_ctl.build_all().await {
            return Err(ApiError::with_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("文件已移动，但自动编译失败：{error}"),
            ));
        }
    }
    Ok(Json(json!({ "item": result })))
}

#[derive(Deserialize)]
pub(crate) struct CommitListQuery {
    #[serde(rename = "ref")]
    reference: Option<String>,
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    offset: Option<i64>,
}

#[derive(Deserialize)]
pub(crate) struct CompareQuery {
    source: String,
    target: String,
}

#[derive(Deserialize)]
pub(crate) struct RevertBody {
    #[serde(rename = "ref", default = "main_branch")]
    branch: String,
    commit: String,
    message: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct BranchCreateBody {
    name: String,
    #[serde(default)]
    from: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct WorkflowToggleBody {
    path: String,
    enabled: bool,
}

#[derive(Deserialize)]
pub(crate) struct WorkflowDispatchBody {
    #[serde(default)]
    inputs: Option<serde_json::Value>,
}

#[derive(Deserialize)]
pub(crate) struct RunnerCreateBody {
    name: String,
    #[serde(default)]
    labels: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct RunnerUpdateBody {
    enabled: bool,
}

pub(crate) async fn project_workflows(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<serde_json::Value>> {
    current_admin(&state, &session).await?;
    let (workflow_dir, default_branch, items) =
        crate::workflow::management::list_for_project(&state.pool, id).await?;
    Ok(Json(json!({
        "workflow_dir": workflow_dir,
        "default_branch": default_branch,
        "items": items,
    })))
}

pub(crate) async fn project_workflows_update(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<WorkflowToggleBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let admin = current_admin(&state, &session).await?;
    crate::workflow::management::set_enabled(&state.pool, id, &body.path, body.enabled, admin.id)
        .await?;
    Ok(Json(json!({ "path": body.path, "enabled": body.enabled })))
}

pub(crate) async fn project_workflow_dispatch(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<WorkflowDispatchBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let admin = current_admin(&state, &session).await?;
    crate::workflow::management::dispatch(
        &state.pool,
        id,
        admin.id,
        &admin.username,
        body.inputs.unwrap_or_else(|| json!({})),
    )
    .await?;
    Ok(Json(json!({ "queued": true })))
}

pub(crate) async fn project_runs(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<serde_json::Value>> {
    current_admin(&state, &session).await?;
    let items = crate::workflow::management::runs(&state.pool, id).await?;
    Ok(Json(json!({ "items": items })))
}

pub(crate) async fn runner_list(
    State(state): State<AppState>,
    session: Session,
) -> ApiResult<Json<serde_json::Value>> {
    current_admin(&state, &session).await?;
    let items = crate::workflow::management::runners(&state.pool).await?;
    Ok(Json(json!({ "items": items })))
}

pub(crate) async fn runner_create(
    State(state): State<AppState>,
    session: Session,
    Json(body): Json<RunnerCreateBody>,
) -> ApiResult<Json<serde_json::Value>> {
    current_admin(&state, &session).await?;
    let (id, code) =
        crate::workflow::management::create_registration_code(&state.pool, &body.name, body.labels)
            .await?;
    Ok(Json(json!({ "runner_id": id, "registration_code": code })))
}

pub(crate) async fn runner_update(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<RunnerUpdateBody>,
) -> ApiResult<Json<serde_json::Value>> {
    current_admin(&state, &session).await?;
    crate::workflow::management::set_runner_enabled(&state.pool, id, body.enabled).await?;
    Ok(Json(json!({ "id": id, "enabled": body.enabled })))
}

pub(crate) async fn project_commits(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(query): Query<CommitListQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    require_project(&state, id).await?;
    let items = crate::project::list_commits(
        &state.pool,
        id,
        query.reference.as_deref(),
        query.limit.unwrap_or(50),
        query.offset.unwrap_or(0),
    )
    .await?;
    Ok(Json(json!({ "items": items })))
}

pub(crate) async fn project_commit_detail(
    State(state): State<AppState>,
    session: Session,
    Path((id, oid)): Path<(Uuid, String)>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    require_project(&state, id).await?;
    let Some(item) = crate::project::commit_detail(&state.pool, id, &oid).await? else {
        api_reject!(StatusCode::NOT_FOUND, "提交不存在");
    };
    Ok(Json(json!({ "item": item })))
}

pub(crate) async fn project_compare(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Query(query): Query<CompareQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    require_project(&state, id).await?;
    let item =
        crate::project::compare_branches(&state.pool, id, &query.source, &query.target).await?;
    Ok(Json(json!({ "item": item })))
}

pub(crate) async fn project_revert(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<RevertBody>,
) -> ApiResult<Json<serde_json::Value>> {
    let user = current_user(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    let result = crate::project::revert_commit(
        &state.pool,
        &user,
        id,
        &body.branch,
        &body.commit,
        body.message.as_deref(),
    )
    .await?;
    if body.branch == project.default_branch {
        if let Err(error) = state.build_ctl.build_all().await {
            return Err(ApiError::with_status(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("已还原提交，但自动编译失败：{error}"),
            ));
        }
    }
    Ok(Json(json!({ "item": result })))
}

pub(crate) async fn project_branch_create(
    State(state): State<AppState>,
    session: Session,
    Path(id): Path<Uuid>,
    Json(body): Json<BranchCreateBody>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    let Some(project) = crate::project::get_project(&state.pool, id).await? else {
        api_reject!(StatusCode::NOT_FOUND, "项目不存在");
    };
    let from = body.from.as_deref().unwrap_or(&project.default_branch);
    crate::project::create_branch(&state.pool, id, &body.name, from).await?;
    let branches = crate::project::list_branches(&state.pool, id).await?;
    Ok(Json(json!({ "branches": branches })))
}

pub(crate) async fn project_branch_delete(
    State(state): State<AppState>,
    session: Session,
    Path((id, name)): Path<(Uuid, String)>,
) -> ApiResult<Json<serde_json::Value>> {
    current_user(&state, &session).await?;
    require_project(&state, id).await?;
    crate::project::delete_branch(&state.pool, id, &name).await?;
    let branches = crate::project::list_branches(&state.pool, id).await?;
    Ok(Json(json!({ "branches": branches })))
}
