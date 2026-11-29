//! MCP（Model Context Protocol）服务器：把站点内容与项目文件暴露给 AI 客户端。
//!
//! 设计要点：
//! - **同进程挂载**：`rmcp` 的 Streamable HTTP 服务是一个 Tower service，
//!   直接 `nest_service` 到 axum 子路由后 merge 进主 Router，不新增部署单元；
//! - **读写**：内容与项目文件写入需要 MCP OAuth 登录；项目 Git 提交身份取当前 token 对应用户。
//!   写操作仍走 service/project 层的路径校验，并在写入后触发构建；
//! - **鉴权**：标准 MCP OAuth 2.1，`src/oauth.rs` 提供发现、动态注册、授权码 + PKCE；
//!   access token 存 SHA-256 哈希，短过期，refresh token 轮换；
//! - **限流**：按客户端 IP 计数，额度记录落在 Postgres（`mcp_rate_limits`），
//!   多实例部署时共享同一份计数，防止 AI 批量拉取打爆数据库连接池；
//! - **不复用主应用的层**：会话（Cookie）、CORS、Origin 白名单都是给浏览器
//!   和管理端设计的，MCP 客户端不是浏览器，merge 放在主应用 layer 之后；
//!   鉴权由 MCP 自己完成。

use std::time::Duration;

use axum::extract::{ConnectInfo, Request, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::Json;
use axum::Router;
use rmcp::handler::server::tool::Extension;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, ContentBlock};
use rmcp::schemars::JsonSchema;
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{tool, tool_handler, tool_router, ErrorData as McpError, ServerHandler};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use crate::models::{ContentFormat, SiteSettings, User};
use crate::project;
use crate::service;

/// MCP 请求按 IP 的限流额度：每分钟 120 次，窗口 60 秒。
///
/// MCP 客户端一次会话只发少量 JSON-RPC 请求，但 AI 循环里可能高频调工具；
/// 120/min 对单人使用足够宽松，又能在 token 泄露时兜住批量拉取。
const MCP_REQUESTS_PER_MINUTE: i32 = 120;
const MCP_WINDOW_SECS: f64 = 60.0;
/// 限流查询不能拖垮正常请求：超时或出错时放行，不让限流器本身变成单点。
const MCP_LIMIT_TIMEOUT: Duration = Duration::from_secs(2);

/// MCP 工具层。`Clone` 是必需的：Streamable HTTP 的 service 工厂
/// 会为每个会话克隆一份 handler。
#[derive(Clone)]
pub struct KychMcp {
    pool: PgPool,
    content_lock_pool: PgPool,
    site_url: String,
    build_ctl: std::sync::Arc<crate::api::build::BuildCtl>,
    build_queue: crate::workflow::queue::BuildQueue,
}

/// 由 MCP 鉴权层写入 HTTP request extensions，再通过 rmcp 的
/// `Extension<Parts>` 传给工具；项目提交使用当前登录用户。
#[derive(Clone)]
pub struct McpUser {
    pub user: User,
    pub scope: String,
}

/// 单条搜索结果（SQL 查询 + 摘要截取共用）。
#[derive(Debug, sqlx::FromRow)]
struct SearchRow {
    slug: String,
    format: String,
    body: String,
}

#[tool_router]
impl KychMcp {
    pub fn new(
        pool: PgPool,
        content_lock_pool: PgPool,
        site_url: String,
        build_ctl: std::sync::Arc<crate::api::build::BuildCtl>,
        build_queue: crate::workflow::queue::BuildQueue,
    ) -> Self {
        Self {
            pool,
            content_lock_pool,
            site_url,
            build_ctl,
            build_queue,
        }
    }

    /// MCP 内容写入同样不能在构建失败后留下“已写入但未发布”的假象。
    async fn compensate_content_build(
        &self,
        rollback: &service::ContentRollback,
        error: &anyhow::Error,
    ) -> McpError {
        tracing::error!(%error, "MCP 内容自动编译失败，开始补偿");
        let restored = service::rollback_content(&self.pool, rollback).await;
        // 无论是否恢复成功，都按最新数据库状态排队整站重建；不覆盖后续修改。
        self.build_queue.enqueue();
        match restored {
            Ok(true) => McpError::internal_error("构建失败，内容写入已撤销并排队重建", None),
            Ok(false) => McpError::internal_error("构建失败，后续修改已保留并排队重建", None),
            Err(error) => {
                tracing::error!(%error, "MCP 内容写入补偿失败");
                McpError::internal_error(
                    "构建失败且内容补偿未完成，已排队重建，请检查构建状态",
                    None,
                )
            }
        }
    }

    async fn run_page_build(&self, slug: &str, remove: Option<&str>) -> Result<(), McpError> {
        self.build_ctl
            .build_page(slug, remove)
            .await
            .map_err(|error| McpError::internal_error(format!("编译失败: {error}"), None))
    }

    async fn find_project(&self, slug: &str) -> Result<project::Project, McpError> {
        let p = project::find_project_by_slug(&self.pool, slug)
            .await
            .map_err(tool_error)?
            .ok_or_else(|| McpError::invalid_params(format!("项目不存在: {slug}"), None))?;
        // Git/HTTP 通道的 `git_project` 已拦下归档项目，这里补齐 MCP 侧：
        // 否则即使 `list_projects` 不再列出，直接指定 slug 仍可读写。
        if p.archived_at.is_some() {
            return Err(McpError::invalid_params(
                format!("项目已归档，不能读写: {slug}"),
                None,
            ));
        }
        Ok(p)
    }

    /// 按实际内容类型把用户路径归一化成数据库输出路径。
    ///
    /// HTML 页面仍接受省略扩展名的写法；CSS 必须位于 `/css/`，SVG 保留
    /// `.svg`。删除/读取不能再把所有输入都补成 `.html`，否则静态资源永远匹配不到。
    fn normalize_content_slug(input: &str) -> Result<String, McpError> {
        let trimmed = input.trim().trim_start_matches('/');
        if trimmed.is_empty() {
            return Err(McpError::invalid_params("页面路径不能为空", None));
        }
        let first = trimmed.split('/').next().unwrap_or_default();
        let format = if trimmed.to_ascii_lowercase().ends_with(".svg") {
            ContentFormat::Svg
        } else if trimmed.to_ascii_lowercase().ends_with(".css")
            || first.eq_ignore_ascii_case("css")
        {
            ContentFormat::Css
        } else {
            ContentFormat::Html
        };
        service::normalize_content_path(trimmed, format)
            .map(|(slug, _)| slug)
            .map_err(|error| McpError::invalid_params(format!("路径非法: {error}"), None))
    }

    async fn find_content(
        &self,
        input: &str,
        published_only: bool,
    ) -> Result<crate::models::Content, McpError> {
        let slug = Self::normalize_content_slug(input)?;
        let content: Option<crate::models::Content> =
            sqlx::query_as("SELECT * FROM contents WHERE slug = $1")
                .bind(slug)
                .fetch_optional(&self.pool)
                .await
                .map_err(tool_error)?;
        match content {
            Some(content) if !published_only || content.published => Ok(content),
            _ => Err(McpError::invalid_params(
                format!("页面不存在或未发布: {input}"),
                None,
            )),
        }
    }

    #[tool(
        name = "列出站点页面",
        title = "列出站点页面",
        description = "列出站点所有已发布页面：输出路径、源文件名、格式与更新时间。返回 JSON 数组，「路径」可直接用于「读取站点页面」。",
        annotations(read_only_hint = true)
    )]
    async fn list_pages(
        &self,
        Extension(parts): Extension<Parts>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:read")?;
        let pages = service::list_published(&self.pool)
            .await
            .map_err(tool_error)?;
        let items: Vec<_> = pages
            .iter()
            .map(|page| {
                json!({
                    "slug": page.slug,
                    "filename": mcp_filename(&page.slug, &page.format),
                    "format": page.format,
                    "updated_at": page.updated_at.to_rfc3339(),
                })
            })
            .collect();
        Ok(text_result(json!({ "count": items.len(), "pages": items })))
    }

    #[tool(
        name = "读取站点页面",
        title = "读取站点页面",
        description = "按路径读取已发布内容。页面路径接受 xef/index、/xef/index 或 xef/index.html；CSS/SVG 使用完整路径并带扩展名。返回源文件名、格式与正文源码。",
        annotations(read_only_hint = true)
    )]
    async fn get_page(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(GetPageParams { slug }): Parameters<GetPageParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:read")?;
        let page = self.find_content(&slug, true).await?;

        Ok(text_result(json!({
            "slug": page.slug,
            "filename": mcp_filename(&page.slug, &page.format),
            "format": page.format,
            "updated_at": page.updated_at.to_rfc3339(),
            "body": page.body,
        })))
    }

    #[tool(
        name = "搜索站点内容",
        title = "搜索站点内容",
        description = "全文搜索已发布页面的正文（大小写不敏感的子串匹配）。返回每条结果的路径、源文件名、格式与命中位置附近的一段摘要。",
        annotations(read_only_hint = true)
    )]
    async fn search_content(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(SearchParams { query }): Parameters<SearchParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:read")?;
        let query = query.trim();
        if query.is_empty() {
            return Err(McpError::invalid_params("搜索词不能为空", None));
        }
        if query.len() > 200 {
            return Err(McpError::invalid_params(
                "搜索词过长（上限 200 字节）",
                None,
            ));
        }

        let pattern = format!("%{}%", query.replace('%', "\\%").replace('_', "\\_"));
        let rows = sqlx::query_as::<_, SearchRow>(
            "SELECT slug, format, body FROM contents
             WHERE published = TRUE AND body ILIKE $1
             ORDER BY updated_at DESC
             LIMIT 20",
        )
        .bind(&pattern)
        .fetch_all(&self.pool)
        .await
        .map_err(tool_error)?;

        let items: Vec<_> = rows
            .iter()
            .map(|row| {
                json!({
                    "slug": row.slug,
                    "filename": mcp_filename(&row.slug, &row.format),
                    "format": row.format,
                    "excerpt": excerpt(&row.body, query, 80),
                })
            })
            .collect();
        Ok(text_result(json!({ "count": items.len(), "hits": items })))
    }

    #[tool(
        name = "站点信息",
        title = "站点信息",
        description = "获取站点基本信息：站点名称、导航、logo、页面总数与 API 地址。调用其他工具前可先用它了解站点概况。",
        annotations(read_only_hint = true)
    )]
    async fn site_info(
        &self,
        Extension(parts): Extension<Parts>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:read")?;
        let settings: SiteSettings = service::get_settings(&self.pool)
            .await
            .map_err(tool_error)?;
        let (published, total) = sqlx::query_as::<_, (i64, i64)>(
            "SELECT COUNT(*) FILTER (WHERE published), COUNT(*) FROM contents",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(tool_error)?;

        Ok(text_result(json!({
            "site_name": settings.site_name,
            "logo_url": settings.logo_url,
            "source_url": settings.source_url,
            "nav": settings.nav,
            "site_url": self.site_url,
            "published_pages": published,
            "total_pages": total,
        })))
    }
    #[tool(
        name = "保存站点内容",
        title = "保存站点内容",
        description = "新增或更新一篇内容并自动编译该页。「格式」支持 markdown/html/typst/wikidot/css/svg；「页面路径」使用 /xef/index、/reff/93df/l.html、/css/theme 或 /media/logo.svg 形式。「修订说明」可选。"
    )]
    async fn save_content(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<SaveContentParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:write")?;
        let author_id = parts
            .extensions
            .get::<McpUser>()
            .map(|context| context.user.id)
            .ok_or_else(|| McpError::invalid_params("缺少认证上下文", None))?;
        let requested = ContentFormat::parse(params.format.trim().to_ascii_lowercase().as_str())
            .ok_or_else(|| {
                McpError::invalid_params(format!("未知格式: {}", params.format), None)
            })?;
        let (slug, format) = service::normalize_content_path(&params.slug, requested)
            .map_err(|e| McpError::invalid_params(format!("路径非法: {e}"), None))?;
        // 与 HTTP 写接口同一道 SVG 校验，MCP 不是绕过矢量检查的旁路。
        if format == ContentFormat::Svg {
            crate::svg::validate_svg(params.body.as_bytes())
                .map_err(|e| McpError::invalid_params(format!("SVG 非法: {e}"), None))?;
        }
        let existing = service::find_content_by_slug(&self.pool, &slug)
            .await
            .map_err(tool_error)?;
        let _write_lock = service::lock_content_write(
            &self.content_lock_pool,
            existing.as_ref().map(|content| content.id),
            &[&slug],
        )
        .await
        .map_err(tool_error)?;
        let (item, previous, new_revision) = service::upsert_content_with_previous(
            &self.pool,
            &slug,
            format.as_str(),
            &params.body,
            // MCP 写入不碰自定义 head：传 None 表示保留库里的值，
            // 避免 MCP 改一次正文就把管理端配的 meta/link/script 清空。
            None,
            params.published,
            author_id,
            params.message.trim(),
        )
        .await
        .map_err(tool_error)?;
        let rollback = match previous {
            Some(before) => service::ContentRollback::Updated {
                before,
                after: item.clone(),
                new_revision,
            },
            None => service::ContentRollback::New(item.clone()),
        };
        if let Err(error) = self.build_ctl.build_page(&slug, None).await {
            return Err(self.compensate_content_build(&rollback, &error).await);
        }
        Ok(text_result(json!({ "item": item, "built": true })))
    }

    #[tool(
        name = "删除站点内容",
        title = "删除站点内容",
        description = "删除一篇内容并清理静态产物；网站主页 index.html 不允许删除。CSS 或 SVG 需把「格式」设为 css 或 svg。"
    )]
    async fn delete_content(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<DeleteContentParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:write")?;
        let format = ContentFormat::parse(params.format.trim()).ok_or_else(|| {
            McpError::invalid_params(
                "格式只能是 markdown、html、typst、wikidot、css 或 svg",
                None,
            )
        })?;
        let (slug, _) = service::normalize_content_path(&params.slug, format)
            .map_err(|e| McpError::invalid_params(format!("路径非法: {e}"), None))?;
        if slug == service::HOME_SLUG {
            return Err(McpError::invalid_params("网站主页不能删除，只能编辑", None));
        }
        let existing = service::find_content_by_slug(&self.pool, &slug)
            .await
            .map_err(tool_error)?;
        let _write_lock = service::lock_content_write(
            &self.content_lock_pool,
            existing.as_ref().map(|content| content.id),
            &[&slug],
        )
        .await
        .map_err(tool_error)?;
        let id: Option<Uuid> = sqlx::query_scalar("SELECT id FROM contents WHERE slug = $1")
            .bind(&slug)
            .fetch_optional(&self.pool)
            .await
            .map_err(tool_error)?;
        let Some(id) = id else {
            return Err(McpError::invalid_params(
                format!("页面不存在: {}", params.slug),
                None,
            ));
        };
        let Some(snapshot) = service::delete_content_snapshot(&self.pool, id)
            .await
            .map_err(tool_error)?
        else {
            return Err(McpError::invalid_params(
                format!("页面不存在: {}", params.slug),
                None,
            ));
        };
        let deleted_slug = snapshot.content.slug.clone();
        let rollback = service::ContentRollback::Deleted(snapshot);
        if let Err(error) = self.build_ctl.build_page(&deleted_slug, None).await {
            return Err(self.compensate_content_build(&rollback, &error).await);
        }
        Ok(text_result(json!({ "deleted": slug })))
    }

    #[tool(
        name = "列出项目",
        title = "列出项目",
        description = "列出所有项目（项目标识、描述、默认分支、更新时间）。",
        annotations(read_only_hint = true)
    )]
    async fn list_projects(
        &self,
        Extension(parts): Extension<Parts>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let projects = project::list_projects(&self.pool, false)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({ "projects": projects })))
    }

    #[tool(
        name = "列出项目文件",
        title = "列出项目文件",
        description = "列出项目某个目录下的文件；「分支」省略时用默认分支，「路径」省略表示根目录。",
        annotations(read_only_hint = true)
    )]
    async fn list_project_files(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectListParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let branch = params.branch.unwrap_or_else(|| p.default_branch.clone());
        let path = params.path.unwrap_or_default();
        let items = project::list_dir(&self.pool, p.id, &branch, &path)
            .await
            .map_err(tool_error)?;
        Ok(text_result(
            json!({ "project": p.slug, "branch": branch, "path": path, "items": items }),
        ))
    }

    #[tool(
        name = "读取项目文件",
        title = "读取项目文件",
        description = "读取项目中的单个 UTF-8 文件内容。",
        annotations(read_only_hint = true)
    )]
    async fn read_project_file(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectReadParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let branch = params.branch.unwrap_or_else(|| p.default_branch.clone());
        let item = project::read_file(&self.pool, p.id, &branch, &params.path)
            .await
            .map_err(tool_error)?
            .ok_or_else(|| {
                McpError::invalid_params(format!("文件不存在: {}", params.path), None)
            })?;
        Ok(text_result(
            json!({ "project": p.slug, "branch": branch, "file": item }),
        ))
    }

    #[tool(
        name = "写入项目文件",
        title = "写入项目文件",
        description = "新增或更新项目文件并提交；默认分支的修改会自动排队整站构建。"
    )]
    async fn write_project_file(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectWriteParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:write")?;
        let p = self.find_project(&params.project).await?;
        let branch = params.branch.unwrap_or_else(|| p.default_branch.clone());
        let actor = mcp_actor(&parts)?;
        let result = project::write_file(
            &self.pool,
            actor,
            p.id,
            &branch,
            &params.path,
            &params.content,
            params.message.as_deref(),
            params.base_oid.as_deref(),
        )
        .await
        .map_err(tool_error)?;
        if branch == p.default_branch {
            self.build_queue.enqueue();
        }
        Ok(text_result(
            json!({ "project": p.slug, "branch": branch, "item": result }),
        ))
    }

    #[tool(
        name = "删除项目文件",
        title = "删除项目文件",
        description = "删除项目文件并提交；默认分支的修改会自动排队整站构建。"
    )]
    async fn delete_project_file(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectDeleteParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:write")?;
        let p = self.find_project(&params.project).await?;
        let branch = params.branch.unwrap_or_else(|| p.default_branch.clone());
        let actor = mcp_actor(&parts)?;
        let result = project::delete_file(
            &self.pool,
            actor,
            p.id,
            &branch,
            &params.path,
            params.message.as_deref(),
        )
        .await
        .map_err(tool_error)?;
        if branch == p.default_branch {
            self.build_queue.enqueue();
        }
        Ok(text_result(
            json!({ "project": p.slug, "branch": branch, "item": result }),
        ))
    }

    #[tool(
        name = "列出拉取请求",
        title = "列出拉取请求",
        description = "列出项目内的拉取请求（PR），按编号倒序返回。参数「项目」为项目 slug；「每页条数」默认 50，最大 500。",
        annotations(read_only_hint = true)
    )]
    async fn list_pull_requests(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<PrListParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "pr:read")?;
        let p = self.find_project(&params.project).await?;
        let items = crate::collab::list_prs(&self.pool, p.id, params.limit, params.offset)
            .await
            .map_err(tool_error)?;
        Ok(text_result(
            json!({ "project": p.slug, "count": items.len(), "items": items }),
        ))
    }

    #[tool(
        name = "查看拉取请求",
        title = "查看拉取请求",
        description = "查看一个拉取请求的详情，包含文件差异、可合并性、冲突、评论。「项目」为项目 slug，「编号」为 PR 编号。",
        annotations(read_only_hint = true)
    )]
    async fn get_pull_request(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<PrNumberParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "pr:read")?;
        let p = self.find_project(&params.project).await?;
        let item = crate::collab::pr_detail(&self.pool, p.id, params.number)
            .await
            .map_err(tool_error)?
            .ok_or_else(|| McpError::invalid_params("PR 不存在", None))?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "创建拉取请求",
        title = "创建拉取请求",
        description = "创建一个拉取请求。「项目」为项目 slug；「来源分支」为来源分支；「目标分支」为目标分支；「标题」为标题；「说明」为说明。提交身份取当前 MCP 登录用户。"
    )]
    async fn create_pull_request(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<PrCreateParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "pr:write")?;
        let actor = mcp_actor(&parts)?;
        let p = self.find_project(&params.project).await?;
        let item = crate::collab::create_pr(
            &self.pool,
            actor,
            p.id,
            &params.title,
            &params.body,
            &params.source_branch,
            &params.target_branch,
        )
        .await
        .map_err(tool_error)?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "评论拉取请求",
        title = "评论拉取请求",
        description = "给一个拉取请求添加评论。「项目」为项目 slug，「编号」为 PR 编号，「正文」为评论正文。"
    )]
    async fn comment_pull_request(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<PrCommentParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "pr:write")?;
        let actor = mcp_actor(&parts)?;
        let p = self.find_project(&params.project).await?;
        let item =
            crate::collab::add_pr_comment(&self.pool, actor, p.id, params.number, &params.body)
                .await
                .map_err(tool_error)?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "合并拉取请求",
        title = "合并拉取请求",
        description = "合并一个开放的拉取请求。「项目」为项目 slug，「编号」为 PR 编号。合并前会按站点工作流门禁检查。"
    )]
    async fn merge_pull_request(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<PrNumberParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "pr:write")?;
        let actor = mcp_actor(&parts)?;
        let p = self.find_project(&params.project).await?;
        let outcome = crate::collab::merge_pr(&self.pool, actor, p.id, params.number)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({
            "project": p.slug,
            "item": outcome.pr,
            "overwrote_target": outcome.overwrote_target
        })))
    }

    #[tool(
        name = "关闭拉取请求",
        title = "关闭拉取请求",
        description = "关闭一个开放的拉取请求，不删除分支或提交。「项目」为项目 slug，「编号」为 PR 编号。"
    )]
    async fn close_pull_request(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<PrNumberParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "pr:write")?;
        let p = self.find_project(&params.project).await?;
        let item = crate::collab::close_pr(&self.pool, p.id, params.number)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "列出项目分支",
        title = "列出项目分支",
        description = "列出项目全部分支名称，并标明默认分支。",
        annotations(read_only_hint = true)
    )]
    async fn list_project_branches(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectOnlyParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let branches = project::list_branches(&self.pool, p.id)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({
            "project": p.slug,
            "default_branch": p.default_branch,
            "branches": branches,
        })))
    }

    #[tool(
        name = "创建项目分支",
        title = "创建项目分支",
        description = "从分支、标签或提交 OID 创建新分支；「来源引用」省略时使用默认分支。"
    )]
    async fn create_project_branch(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectBranchCreateParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:write")?;
        let p = self.find_project(&params.project).await?;
        let from = params.from.as_deref().unwrap_or(&p.default_branch);
        project::create_branch(&self.pool, p.id, &params.branch, from)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({
            "project": p.slug,
            "branch": params.branch,
            "from": from,
        })))
    }

    #[tool(
        name = "列出项目提交",
        title = "列出项目提交",
        description = "按引用列出提交历史，支持分支、标签和提交 OID；「引用」省略时使用默认分支。「每页条数」默认 50，最大 200。",
        annotations(read_only_hint = true)
    )]
    async fn list_project_commits(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectCommitListParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let reference = params.reference.as_deref().unwrap_or(&p.default_branch);
        let items = project::list_commits(
            &self.pool,
            p.id,
            Some(reference),
            params.limit,
            params.offset,
        )
        .await
        .map_err(tool_error)?;
        Ok(text_result(json!({
            "project": p.slug,
            "reference": reference,
            "items": items,
        })))
    }

    #[tool(
        name = "查看项目提交",
        title = "查看项目提交",
        description = "查看提交详情，包括作者、提交说明、父提交和相对首个父提交的文件差异。「提交编号」为 40 位十六进制 OID。",
        annotations(read_only_hint = true)
    )]
    async fn get_project_commit(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectCommitParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let item = project::commit_detail(&self.pool, p.id, &params.oid)
            .await
            .map_err(tool_error)?
            .ok_or_else(|| McpError::invalid_params("提交不存在", None))?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "比较项目分支",
        title = "比较项目分支",
        description = "比较来源引用相对目标引用的领先提交和文件差异；两者均支持分支、标签和提交 OID。",
        annotations(read_only_hint = true)
    )]
    async fn compare_project_branches(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectCompareParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let item = project::compare_branches(&self.pool, p.id, &params.source, &params.target)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "查看项目文件历史",
        title = "查看项目文件历史",
        description = "按第一父链查看文件的新增、修改和删除记录；「引用」省略时使用默认分支，「每页条数」最大 200。",
        annotations(read_only_hint = true)
    )]
    async fn get_project_file_history(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectFileHistoryParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let reference = params.reference.as_deref().unwrap_or(&p.default_branch);
        let items = project::file_history(&self.pool, p.id, reference, &params.path, params.limit)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({
            "project": p.slug,
            "reference": reference,
            "path": params.path,
            "items": items,
        })))
    }

    #[tool(
        name = "列出项目讨论",
        title = "列出项目讨论",
        description = "列出项目讨论，按创建时间倒序；「每页条数」默认 50，最大 500。",
        annotations(read_only_hint = true)
    )]
    async fn list_project_discussions(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectPaginationParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let items = crate::collab::list_discussions(&self.pool, p.id, params.limit, params.offset)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({ "project": p.slug, "items": items })))
    }

    #[tool(
        name = "查看项目讨论",
        title = "查看项目讨论",
        description = "查看讨论详情与全部评论。",
        annotations(read_only_hint = true)
    )]
    async fn get_project_discussion(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectDiscussionParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:read")?;
        let p = self.find_project(&params.project).await?;
        let discussion_id = parse_discussion_id(&params.discussion_id)?;
        let item = crate::collab::discussion_detail(&self.pool, p.id, discussion_id)
            .await
            .map_err(tool_error)?
            .ok_or_else(|| McpError::invalid_params("讨论不存在", None))?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "创建项目讨论",
        title = "创建项目讨论",
        description = "创建项目讨论；提交身份取当前 MCP 登录用户。"
    )]
    async fn create_project_discussion(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectDiscussionCreateParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:write")?;
        let actor = mcp_actor(&parts)?;
        let p = self.find_project(&params.project).await?;
        let item =
            crate::collab::create_discussion(&self.pool, actor, p.id, &params.title, &params.body)
                .await
                .map_err(tool_error)?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "评论项目讨论",
        title = "评论项目讨论",
        description = "给开放的项目讨论添加评论。"
    )]
    async fn comment_project_discussion(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectDiscussionCommentParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:write")?;
        let actor = mcp_actor(&parts)?;
        let p = self.find_project(&params.project).await?;
        let discussion_id = parse_discussion_id(&params.discussion_id)?;
        let item = crate::collab::add_discussion_comment(
            &self.pool,
            actor,
            p.id,
            discussion_id,
            &params.body,
        )
        .await
        .map_err(tool_error)?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "关闭项目讨论",
        title = "关闭项目讨论",
        description = "关闭项目讨论；已关闭的讨论不能重复关闭或继续评论。"
    )]
    async fn close_project_discussion(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ProjectDiscussionParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "project:write")?;
        let p = self.find_project(&params.project).await?;
        let discussion_id = parse_discussion_id(&params.discussion_id)?;
        let item = crate::collab::close_discussion(&self.pool, p.id, discussion_id)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({ "project": p.slug, "item": item })))
    }

    #[tool(
        name = "列出内容修订",
        title = "列出内容修订",
        description = "按页面路径列出修订记录，包含修订序号、作者、说明、增删行数和当前指针；不返回大正文。仅可读取已发布内容。",
        annotations(read_only_hint = true)
    )]
    async fn list_content_revisions(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ContentRevisionListParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:read")?;
        let content = self.find_content(&params.slug, true).await?;
        let items =
            crate::history::list_revisions(&self.pool, content.id, params.limit, params.offset)
                .await
                .map_err(tool_error)?;
        Ok(text_result(json!({
            "slug": content.slug,
            "current_seq": content.rev_seq,
            "items": items,
        })))
    }

    #[tool(
        name = "读取内容修订",
        title = "读取内容修订",
        description = "读取页面某个修订的完整源正文和格式。「修订序号」来自「列出内容修订」。仅可读取已发布内容。",
        annotations(read_only_hint = true)
    )]
    async fn read_content_revision(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ContentRevisionParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:read")?;
        validate_revision_seq(params.seq)?;
        let content = self.find_content(&params.slug, true).await?;
        let (format, body) = crate::history::read_revision(&self.pool, content.id, params.seq)
            .await
            .map_err(tool_error)?;
        Ok(text_result(json!({
            "slug": content.slug,
            "seq": params.seq,
            "format": format,
            "body": body,
        })))
    }

    #[tool(
        name = "比较内容修订",
        title = "比较内容修订",
        description = "返回两个内容修订之间的 unified diff；「对比序号」省略时与当前指针版本比较。仅可读取已发布内容。",
        annotations(read_only_hint = true)
    )]
    async fn diff_content_revisions(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ContentRevisionDiffParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:read")?;
        validate_revision_seq(params.seq)?;
        if let Some(against) = params.against {
            validate_revision_seq(against)?;
        }
        let content = self.find_content(&params.slug, true).await?;
        let diff =
            crate::history::diff_revisions(&self.pool, content.id, params.seq, params.against)
                .await
                .map_err(tool_error)?;
        Ok(text_result(json!({
            "slug": content.slug,
            "seq": params.seq,
            "against": params.against.unwrap_or(content.rev_seq),
            "diff": diff,
        })))
    }

    #[tool(
        name = "回滚内容修订",
        title = "回滚内容修订",
        description = "把页面指针回滚到指定修订并重新构建；不会产生新修订，路径变化时清理旧产物。主页路径不能通过回滚改变。"
    )]
    async fn revert_content_revision(
        &self,
        Extension(parts): Extension<Parts>,
        Parameters(params): Parameters<ContentRevisionParams>,
    ) -> Result<CallToolResult, McpError> {
        require_scope(&parts, "content:write")?;
        validate_revision_seq(params.seq)?;
        let content = self.find_content(&params.slug, false).await?;
        let (content, old_slug) = crate::history::revert(&self.pool, content.id, params.seq)
            .await
            .map_err(tool_error)?;
        let remove = (old_slug != content.slug).then_some(old_slug.as_str());
        self.run_page_build(&content.slug, remove).await?;
        Ok(text_result(json!({ "item": content, "built": true })))
    }
}

#[tool_handler(
    name = "kych-net",
    version = "0.4.0",
    instructions = "KychNet 中文 MCP。所有工具名、说明以及输入/输出 JSON 字段均为中文；填参数请用中文字段名，如「项目」「标题」「来源引用」「正文」「页面路径」。查询内容用「列出站点页面」「读取站点页面」「搜索站点内容」「站点信息」；内容版本用「列出内容修订」「读取内容修订」「比较内容修订」「回滚内容修订」；写内容用「保存站点内容」「删除站点内容」。项目文件用「列出项目」「列出项目文件」「读取项目文件」「写入项目文件」「删除项目文件」；Git 审查用「列出项目分支」「列出项目提交」「查看项目提交」「比较项目分支」「查看项目文件历史」，写分支用「创建项目分支」。项目讨论用「列出项目讨论」「查看项目讨论」「创建项目讨论」「评论项目讨论」「关闭项目讨论」。PR 协作用「列出拉取请求」「查看拉取请求」「创建拉取请求」「评论拉取请求」「合并拉取请求」「关闭拉取请求」。写操作会使用当前授权账号身份；合并或回滚前先读取详情和差异。"
)]
impl ServerHandler for KychMcp {}

// 输入参数字段名同样中文化：schema 里显示中文键，同时用 alias 保留旧英文键，
// 这样已按英文调用过的客户端不会立刻失效。

#[derive(Debug, Deserialize, JsonSchema)]
struct GetPageParams {
    /// 页面路径，例如 xef/index、/xef/index 或 xef/index.html。
    #[serde(rename = "页面路径", alias = "slug")]
    slug: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct SearchParams {
    /// 搜索词（大小写不敏感的子串匹配）。
    #[serde(rename = "搜索词", alias = "query")]
    query: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct SaveContentParams {
    #[serde(rename = "页面路径", alias = "slug")]
    slug: String,
    #[serde(rename = "格式", alias = "format")]
    format: String,
    #[serde(rename = "正文", alias = "body")]
    body: String,
    #[serde(rename = "已发布", alias = "published", default = "default_true")]
    published: bool,
    #[serde(rename = "修订说明", alias = "message", default)]
    message: String,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize, JsonSchema)]
struct DeleteContentParams {
    #[serde(rename = "页面路径", alias = "slug")]
    slug: String,
    #[serde(rename = "格式", alias = "format", default = "default_html_format")]
    format: String,
}

fn default_html_format() -> String {
    "html".to_string()
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectListParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "分支", alias = "branch")]
    branch: Option<String>,
    #[serde(rename = "路径", alias = "path")]
    path: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectReadParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "路径", alias = "path")]
    path: String,
    #[serde(rename = "分支", alias = "branch")]
    branch: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectWriteParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "路径", alias = "path")]
    path: String,
    #[serde(rename = "内容", alias = "content")]
    content: String,
    #[serde(rename = "分支", alias = "branch")]
    branch: Option<String>,
    #[serde(rename = "提交信息", alias = "message")]
    message: Option<String>,
    #[serde(rename = "基准对象编号", alias = "base_oid")]
    base_oid: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectDeleteParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "路径", alias = "path")]
    path: String,
    #[serde(rename = "分支", alias = "branch")]
    branch: Option<String>,
    #[serde(rename = "提交信息", alias = "message")]
    message: Option<String>,
}

fn default_pr_limit() -> i64 {
    50
}

#[derive(Debug, Deserialize, JsonSchema)]
struct PrListParams {
    /// 项目 slug，例如 跨越晨昏。
    #[serde(rename = "项目", alias = "project")]
    project: String,
    /// 每页条数，默认 50，最大 500。
    #[serde(rename = "每页条数", alias = "limit", default = "default_pr_limit")]
    limit: i64,
    /// 偏移量，默认 0。
    #[serde(rename = "偏移量", alias = "offset", default)]
    offset: i64,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct PrNumberParams {
    /// 项目 slug，例如 跨越晨昏。
    #[serde(rename = "项目", alias = "project")]
    project: String,
    /// PR 编号。
    #[serde(rename = "编号", alias = "number")]
    number: i32,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct PrCreateParams {
    /// 项目 slug，例如 跨越晨昏。
    #[serde(rename = "项目", alias = "project")]
    project: String,
    /// PR 标题。
    #[serde(rename = "标题", alias = "title")]
    title: String,
    /// PR 说明，可留空。
    #[serde(rename = "说明", alias = "body", default)]
    body: String,
    /// 来源分支名。
    #[serde(rename = "来源分支", alias = "source_branch")]
    source_branch: String,
    /// 目标分支名。
    #[serde(rename = "目标分支", alias = "target_branch")]
    target_branch: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct PrCommentParams {
    /// 项目 slug，例如 跨越晨昏。
    #[serde(rename = "项目", alias = "project")]
    project: String,
    /// PR 编号。
    #[serde(rename = "编号", alias = "number")]
    number: i32,
    /// 评论正文。
    #[serde(rename = "正文", alias = "body")]
    body: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectOnlyParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
}

fn default_content_limit() -> i64 {
    50
}
fn default_commit_limit() -> i64 {
    50
}
fn default_file_history_limit() -> i64 {
    50
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ContentRevisionListParams {
    #[serde(rename = "页面路径", alias = "slug")]
    slug: String,
    #[serde(
        rename = "每页条数",
        alias = "limit",
        default = "default_content_limit"
    )]
    limit: i64,
    #[serde(rename = "偏移量", alias = "offset", default)]
    offset: i64,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ContentRevisionParams {
    #[serde(rename = "页面路径", alias = "slug")]
    slug: String,
    #[serde(rename = "修订序号", alias = "seq")]
    seq: i32,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ContentRevisionDiffParams {
    #[serde(rename = "页面路径", alias = "slug")]
    slug: String,
    #[serde(rename = "修订序号", alias = "seq")]
    seq: i32,
    #[serde(rename = "对比序号", alias = "against")]
    against: Option<i32>,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectBranchCreateParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "分支", alias = "branch")]
    branch: String,
    #[serde(rename = "来源引用", alias = "from")]
    from: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectCommitListParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "引用", alias = "reference")]
    reference: Option<String>,
    #[serde(rename = "每页条数", alias = "limit", default = "default_commit_limit")]
    limit: i64,
    #[serde(rename = "偏移量", alias = "offset", default)]
    offset: i64,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectCommitParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "提交编号", alias = "oid")]
    oid: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectCompareParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "来源引用", alias = "source")]
    source: String,
    #[serde(rename = "目标引用", alias = "target")]
    target: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectFileHistoryParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "路径", alias = "path")]
    path: String,
    #[serde(rename = "引用", alias = "reference")]
    reference: Option<String>,
    #[serde(
        rename = "每页条数",
        alias = "limit",
        default = "default_file_history_limit"
    )]
    limit: i64,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectPaginationParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "每页条数", alias = "limit", default = "default_pr_limit")]
    limit: i64,
    #[serde(rename = "偏移量", alias = "offset", default)]
    offset: i64,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectDiscussionParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "讨论编号", alias = "discussion_id")]
    discussion_id: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectDiscussionCreateParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "标题", alias = "title")]
    title: String,
    #[serde(rename = "正文", alias = "body")]
    body: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
struct ProjectDiscussionCommentParams {
    #[serde(rename = "项目", alias = "project")]
    project: String,
    #[serde(rename = "讨论编号", alias = "discussion_id")]
    discussion_id: String,
    #[serde(rename = "正文", alias = "body")]
    body: String,
}

fn parse_discussion_id(value: &str) -> Result<Uuid, McpError> {
    Uuid::parse_str(value).map_err(|_| McpError::invalid_params("讨论编号必须是有效 UUID", None))
}

fn validate_revision_seq(seq: i32) -> Result<(), McpError> {
    if seq > 0 {
        Ok(())
    } else {
        Err(McpError::invalid_params("修订序号必须为正整数", None))
    }
}

fn mcp_actor(parts: &Parts) -> Result<&User, McpError> {
    parts
        .extensions
        .get::<McpUser>()
        .map(|user| &user.user)
        .ok_or_else(|| McpError::internal_error("缺少 MCP 登录用户", None))
}

fn require_scope(parts: &Parts, needed: &str) -> Result<(), McpError> {
    let allowed = parts
        .extensions
        .get::<McpUser>()
        .map(|user| user.scope.split_whitespace().any(|scope| scope == needed))
        .unwrap_or(false);
    if allowed {
        Ok(())
    } else {
        Err(McpError::invalid_params(
            format!("当前授权缺少权限: {needed}"),
            None,
        ))
    }
}

fn mcp_filename(slug: &str, format: &str) -> String {
    let name = slug.rsplit('/').next().unwrap_or(slug);
    let ext = match format {
        "markdown" => ".md",
        "html" => ".html",
        "typst" => ".typ",
        "wikidot" => ".wj",
        "css" => ".css",
        "svg" => ".svg",
        _ => ".html",
    };
    match name.strip_suffix(".html") {
        Some(stem) => format!("{stem}{ext}"),
        None => name.to_string(),
    }
}

/// MCP 输出字段的中文映射表。
///
/// 只在 MCP 工具层做转换，普通 HTTP 管理端 API 的 JSON 结构不受影响。
/// 键名按「英文键 -> 中文键」列出，覆盖工具顶层与各嵌套结构
/// （Content / Project / FileContent / DirItem / PullRequest / PrDetail 等）。
const MCP_KEY_MAP: &[(&str, &str)] = &[
    // 通用容器
    ("count", "数量"),
    ("items", "列表项"),
    ("item", "详情"),
    ("pages", "页面列表"),
    ("hits", "命中列表"),
    ("projects", "项目列表"),
    ("project", "项目"),
    ("branch", "分支"),
    ("path", "路径"),
    ("file", "文件"),
    ("built", "已编译"),
    ("deleted", "已删除"),
    ("overwrote_target", "已覆盖目标"),
    // 页面 / 内容
    ("slug", "路径"),
    ("filename", "文件名"),
    ("format", "格式"),
    ("updated_at", "更新时间"),
    ("created_at", "创建时间"),
    ("body", "正文"),
    ("excerpt", "摘要"),
    ("id", "编号"),
    ("content_id", "内容编号"),
    ("published", "已发布"),
    ("head", "头部代码"),
    ("rev_seq", "修订序号"),
    ("seq", "修订序号"),
    ("against", "对比序号"),
    ("current_seq", "当前修订序号"),
    ("parent_seq", "父修订序号"),
    ("added", "新增行数"),
    ("removed", "删除行数"),
    ("author_id", "作者编号"),
    ("message", "提交信息"),
    ("byte_size", "正文字节数"),
    ("short_uuid", "短码"),
    ("diff", "差异"),
    ("source_url", "源代码仓库地址"),
    ("icon_url", "网站图标地址"),
    ("icp_beian", "ICP备案号"),
    ("police_beian", "公安备案号"),
    ("police_beian_code", "公安备案编号"),
    ("branches", "分支列表"),
    ("reference", "引用"),
    ("from", "来源引用"),
    ("commits", "提交列表"),
    ("discussion", "讨论"),
    ("discussion_id", "讨论编号"),
    ("parent_oid", "父提交编号"),
    ("second_parent_oid", "第二父提交编号"),
    ("tree_oid", "树对象编号"),
    ("committed_at", "提交时间"),
    ("change", "变更类型"),
    // 站点信息
    ("site_name", "站点名称"),
    ("logo_url", "图标地址"),
    ("nav", "导航"),
    ("site_url", "站点地址"),
    ("published_pages", "已发布页面数"),
    ("total_pages", "页面总数"),
    // 项目 / 文件
    ("description", "描述"),
    ("default_branch", "默认分支"),
    ("workflow_dir", "工作流目录"),
    ("created_by", "创建者"),
    ("archived_at", "归档时间"),
    ("hidden", "是否在内容端隐藏（隐藏项目仍可读写）"),
    ("oid", "对象编号"),
    ("content", "内容"),
    ("commit", "提交"),
    ("name", "名称"),
    ("is_dir", "是否目录"),
    ("size", "大小"),
    // 拉取请求
    ("number", "编号"),
    ("title", "标题"),
    ("status", "状态"),
    ("source_branch", "来源分支"),
    ("target_branch", "目标分支"),
    ("author_name", "作者"),
    ("project_id", "项目编号"),
    ("merged_at", "合并时间"),
    ("closed_at", "关闭时间"),
    ("files", "文件差异"),
    ("mergeable", "可合并"),
    ("is_fast_forward", "可快进"),
    ("overwrites_target", "覆盖目标"),
    ("conflicts", "冲突"),
    ("merge_base", "合并基点"),
    ("comments", "评论"),
    ("comment_count", "评论数"),
    ("kind", "类型"),
    ("old_line", "旧行号"),
    ("new_line", "新行号"),
    ("text", "文本"),
    ("header", "表头"),
    ("lines", "代码行"),
    ("old_oid", "旧对象编号"),
    ("new_oid", "新对象编号"),
    ("additions", "新增行数"),
    ("deletions", "删除行数"),
    ("truncated", "已截断"),
    ("hunks", "差异块"),
    ("pr", "拉取请求"),
];

/// 查中文键名，未收录的键保持原样（避免把业务数据里的自定义键误改）。
fn localize_key(key: &str) -> &str {
    MCP_KEY_MAP
        .iter()
        .find(|(en, _)| *en == key)
        .map(|(_, zh)| *zh)
        .unwrap_or(key)
}

/// 递归把 JSON 对象的键中文化；数组逐项下钻，标量原样返回。
fn localize_keys(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (key, val) in map {
                out.insert(localize_key(&key).to_string(), localize_keys(val));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.into_iter().map(localize_keys).collect())
        }
        other => other,
    }
}

/// 工具统一出口：先把 JSON 键中文化，再转成文本块。
fn text_result(payload: serde_json::Value) -> CallToolResult {
    let payload = localize_keys(payload);
    CallToolResult::success(vec![ContentBlock::text(payload.to_string())])
}

/// 把工具层的错误映射成 JSON-RPC 错误。
///
/// 口径与管理端 `ApiError::into_response` 一致：错误链里带 `sqlx::Error` /
/// `std::io::Error` 的是底层故障，只记日志并统一回「内部错误」，避免把约束名、
/// 绝对路径等内部细节回显给模型；其余是项目层的业务校验（非法路径、乐观锁
/// 冲突、分支不存在……），原文对调用方是可操作的提示，必须透传。
fn tool_error(error: impl Into<anyhow::Error>) -> McpError {
    let error = error.into();
    let internal = error
        .chain()
        .any(|cause| cause.is::<sqlx::Error>() || cause.is::<std::io::Error>());
    if internal {
        tracing::warn!(%error, "MCP 工具执行失败");
        McpError::internal_error("内部错误", None)
    } else {
        McpError::invalid_params(error.to_string(), None)
    }
}

/// 在正文里找第一个命中位置，返回前后各 `context` 个字符的摘要。
///
/// 大小写不敏感（用 Unicode 小写折叠比较），窗口按字符边界裁剪，
/// 换行压成空格，让结果适合直接给模型读。
fn excerpt(body: &str, needle: &str, context: usize) -> String {
    let lower_body = body.to_lowercase();
    let lower_needle = needle.to_lowercase();
    let Some(byte_pos) = lower_body.find(&lower_needle) else {
        // 没命中（比如命中来自 title）就返回开头一段当摘要。
        let head: String = body.chars().take(context * 2 + 2).collect();
        return head.replace(['\n', '\r'], " ");
    };

    // 字节位置换算成字符位置，再按字符数开窗，避免切进多字节字符。
    let char_pos = lower_body[..byte_pos].chars().count();
    let total_chars = body.chars().count();
    let start = char_pos.saturating_sub(context);
    let end = (char_pos + lower_needle.chars().count() + context).min(total_chars);
    // İ 等字符小写后扩展为多码点，char_pos 可能超过 total_chars，
    // end - start 会下溢； saturating_sub 退化为空摘要而不是 panic。
    let snippet: String = body
        .chars()
        .skip(start)
        .take(end.saturating_sub(start))
        .collect();
    snippet.replace(['\n', '\r'], " ")
}

/// Bearer token 的常量时间比较。
///
/// 先各自 SHA-256 折叠成等长摘要再逐字节异或累积，比较耗时与内容无关；
/// 顺手也把「长度不同提前返回」这条短路径藏进了哈希里。

/// `/mcp` 的鉴权 + 限流中间件状态。
#[derive(Clone)]
struct McpGuard {
    pool: PgPool,
    trust_proxy_headers: bool,
    trusted_proxy_cidrs: Vec<crate::rate::TrustedProxyCidr>,
}

/// 消耗一次限流额度，超额返回还需等待的时间。
///
/// 计数落在 Postgres 而不是进程内存：线上多实例部署时 `rate::RateLimiter`
/// 每台各自计数，会把 120/min 摊薄成 120×N/min，实测完全不触发。用一条
/// 原子 UPSERT 让所有实例共享同一份额度。
///
/// 查询失败或超时时放行（fail-open）：限流器本就是为保护数据库而存在，
/// 数据库异常时再拒绝请求只会让故障扩大。
async fn mcp_limit(pool: &PgPool, key: &str) -> Option<Duration> {
    let query = sqlx::query_as::<_, (i32, f64)>(
        "INSERT INTO mcp_rate_limits (client_key, hits, window_until)
         VALUES ($1, 1, now() + make_interval(secs => $2))
         ON CONFLICT (client_key) DO UPDATE SET
           hits = CASE WHEN mcp_rate_limits.window_until <= now()
                       THEN 1 ELSE mcp_rate_limits.hits + 1 END,
           window_until = CASE WHEN mcp_rate_limits.window_until <= now()
                               THEN now() + make_interval(secs => $2)
                               ELSE mcp_rate_limits.window_until END
         RETURNING hits,
           GREATEST(0.0::float8,
                    EXTRACT(EPOCH FROM (window_until - now()))::float8)",
    )
    .bind(key)
    .bind(MCP_WINDOW_SECS)
    .fetch_optional(pool);

    let row = match tokio::time::timeout(MCP_LIMIT_TIMEOUT, query).await {
        Ok(Ok(row)) => row,
        Ok(Err(error)) => {
            tracing::warn!(%error, "MCP 限流计数失败，放行本次请求");
            None
        }
        Err(_) => {
            tracing::warn!("MCP 限流计数超时，放行本次请求");
            None
        }
    }?;
    let (hits, retry_secs) = row;
    (hits > MCP_REQUESTS_PER_MINUTE).then(|| Duration::from_secs_f64(retry_secs))
}

fn guard_ip(
    trust_proxy_headers: bool,
    trusted_proxy_cidrs: &[crate::rate::TrustedProxyCidr],
    headers: &HeaderMap,
    peer: std::net::SocketAddr,
) -> String {
    crate::rate::resolve_client_ip(trust_proxy_headers, trusted_proxy_cidrs, headers, peer)
}

async fn mcp_guard(
    State(guard): State<McpGuard>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    let headers = req.headers().clone();
    let ip = guard_ip(
        guard.trust_proxy_headers,
        &guard.trusted_proxy_cidrs,
        &headers,
        peer,
    );

    if let Some(retry_after) = mcp_limit(&guard.pool, &format!("mcp:ip:{ip}")).await {
        tracing::warn!(%ip, retry_after = ?retry_after, "MCP 请求超限");
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(
                header::RETRY_AFTER,
                retry_after.as_secs().max(1).to_string(),
            )],
            Json(json!({ "error": "请求过于频繁" })),
        )
            .into_response();
    }

    let provided = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    let Some(token) = provided else {
        return unauthorized();
    };
    let hash = Sha256::digest(token.as_bytes()).to_vec();
    let row: Option<(Uuid, String, String)> = sqlx::query_as(
        "SELECT user_id, scope, resource FROM oauth_tokens
         WHERE access_hash = $1 AND revoked_at IS NULL AND access_expires_at > now()",
    )
    .bind(hash)
    .fetch_optional(&guard.pool)
    .await
    .ok()
    .flatten();
    let Some((user_id, scope, resource)) = row else {
        return unauthorized();
    };
    if resource != crate::oauth::MCP_RESOURCE {
        return unauthorized();
    }
    let user: Option<User> = sqlx::query_as("SELECT * FROM users WHERE id = $1 AND NOT disabled")
        .bind(user_id)
        .fetch_optional(&guard.pool)
        .await
        .ok()
        .flatten();
    let Some(user) = user else {
        return unauthorized();
    };
    let mut req = req;
    req.extensions_mut().insert(McpUser { user, scope });
    next.run(req).await
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(
            header::WWW_AUTHENTICATE,
            "Bearer resource_metadata=\"https://kych.net/.well-known/oauth-protected-resource\"",
        )],
        Json(json!({ "error": "未授权" })),
    )
        .into_response()
}

/// 构建挂在 `/mcp` 上的 MCP 子路由。
///
/// 返回的 Router 自带鉴权与限流层，应 merge 到主应用 layer 链之后，
/// 避免沾上会话、CORS、Origin 白名单这些浏览器侧的层。
pub fn router(
    state: KychMcp,
    pool: PgPool,
    trust_proxy_headers: bool,
    trusted_proxy_cidrs: Vec<crate::rate::TrustedProxyCidr>,
) -> Router {
    // Streamable HTTP 是**有状态会话**：`initialize` 返回 Mcp-Session-Id，
    // 后续请求必须带回，`DELETE /mcp` 会终止会话。LocalSessionManager 是
    // 进程内实现，多实例部署需要会话亲和；限流已改成跨实例共享。
    // rmcp 默认只允许 localhost 的 Host 头；线上经 nginx 反代后 Host 是
    // api.kych.net / kych.net，必须显式放行，否则会得到 "Host header is not allowed"。
    let config = StreamableHttpServerConfig::default().with_allowed_hosts([
        "api.kych.net",
        "kych.net",
        "localhost",
        "127.0.0.1",
        "::1",
    ]);
    let service = StreamableHttpService::new(
        move || Ok(state.clone()),
        LocalSessionManager::default().into(),
        config,
    );

    let guard = McpGuard {
        pool: pool.clone(),
        trust_proxy_headers,
        trusted_proxy_cidrs,
    };

    // 过期计数行定期清理，避免表随历史 IP 无限增长。
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let cleanup_pool = pool;
        handle.spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(600));
            ticker.tick().await; // 首轮立即触发，跳过以免启动瞬间扫表
            loop {
                ticker.tick().await;
                if let Err(error) = sqlx::query(
                    "DELETE FROM mcp_rate_limits WHERE window_until < now() - interval '1 hour'",
                )
                .execute(&cleanup_pool)
                .await
                {
                    tracing::warn!(%error, "清理 MCP 限流记录失败");
                }
            }
        });
    }

    Router::new()
        .nest_service("/mcp", service)
        // route_layer 只包已注册的 /mcp 路由;用 layer 会把 MCP 鉴权
        // 泄漏到全 app 的未匹配路径,404 会被错误报成 401 + OAuth 挑战。
        .route_layer(middleware::from_fn_with_state(guard, mcp_guard))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_page_slugs_by_actual_content_type() {
        assert_eq!(
            KychMcp::normalize_content_slug("xef/index").unwrap(),
            "xef/index.html"
        );
        assert_eq!(
            KychMcp::normalize_content_slug("/xef/index").unwrap(),
            "xef/index.html"
        );
        assert_eq!(
            KychMcp::normalize_content_slug("xef/index.html").unwrap(),
            "xef/index.html"
        );
        assert_eq!(
            KychMcp::normalize_content_slug(" index ").unwrap(),
            "index.html"
        );
        assert_eq!(
            KychMcp::normalize_content_slug("/css/theme").unwrap(),
            "css/theme.css"
        );
        assert_eq!(
            KychMcp::normalize_content_slug("/css/theme.css").unwrap(),
            "css/theme.css"
        );
        assert_eq!(
            KychMcp::normalize_content_slug("/media/logo.svg").unwrap(),
            "media/logo.svg"
        );
        assert!(KychMcp::normalize_content_slug("/other/theme.css").is_err());
        assert_eq!(
            KychMcp::normalize_content_slug("index.html").unwrap(),
            "index.html"
        );
        assert_eq!(
            KychMcp::normalize_content_slug("media/logo").unwrap(),
            "media/logo.html"
        );
    }

    #[test]
    fn registers_all_tools_with_chinese_schemas() {
        let router = KychMcp::tool_router();
        let tools = router.list_all();
        let expected = [
            "列出站点页面",
            "读取站点页面",
            "搜索站点内容",
            "站点信息",
            "保存站点内容",
            "删除站点内容",
            "列出项目",
            "列出项目文件",
            "读取项目文件",
            "写入项目文件",
            "删除项目文件",
            "列出拉取请求",
            "查看拉取请求",
            "创建拉取请求",
            "评论拉取请求",
            "合并拉取请求",
            "关闭拉取请求",
            "列出项目分支",
            "创建项目分支",
            "列出项目提交",
            "查看项目提交",
            "比较项目分支",
            "查看项目文件历史",
            "列出项目讨论",
            "查看项目讨论",
            "创建项目讨论",
            "评论项目讨论",
            "关闭项目讨论",
            "列出内容修订",
            "读取内容修订",
            "比较内容修订",
            "回滚内容修订",
        ];
        assert_eq!(tools.len(), expected.len());
        for name in expected {
            let tool = router
                .get(name)
                .unwrap_or_else(|| panic!("未注册工具: {name}"));
            assert_eq!(tool.title.as_deref(), Some(name));
            assert!(tool
                .description
                .as_deref()
                .is_some_and(|value| !value.is_empty()));
            assert_eq!(tool.input_schema.get("type"), Some(&json!("object")));
            let properties = tool.input_schema["properties"].as_object().unwrap();
            for key in properties.keys() {
                assert!(
                    key.chars().any(|ch| !ch.is_ascii()),
                    "参数名未中文化: {name}.{key}"
                );
            }
        }
        let delete = router.get("删除站点内容").unwrap();
        assert!(delete.input_schema["properties"].get("格式").is_some());
        assert!(!delete.input_schema["required"]
            .as_array()
            .unwrap()
            .contains(&json!("格式")));
        let save = router.get("保存站点内容").unwrap();
        assert!(save.input_schema["properties"].get("修订说明").is_some());
    }

    #[test]
    fn builds_excerpt_around_first_hit() {
        let body = "第一行\n第二行包含目标词\n第三行";
        let out = excerpt(body, "目标词", 10);
        assert!(out.contains("目标词"), "{out}");
        assert!(!out.contains('\n'), "{out}");
    }

    #[test]
    fn excerpt_is_case_insensitive_and_char_safe() {
        let body = "Hello 世界 World";
        assert!(excerpt(body, "世界", 3).contains("世界"));
        // 多字节字符不被切碎：摘要应当是无乱码的有效字符串。
        assert!(excerpt(body, "hello", 2).contains("Hello"));
    }

    #[test]
    fn excerpt_falls_back_to_head_when_no_hit() {
        let out = excerpt("abcdef\nghij", "zzz", 4);
        assert_eq!(out, "abcdef ghi");
    }

    #[test]
    fn excerpt_handles_multibyte_needle_positions() {
        // 命中位置在多字节字符之后时，字符窗口必须仍然落在边界上。
        let body = "一二三四五六七八九十目标词其后内容";
        let out = excerpt(body, "目标词", 5);
        assert!(out.contains("目标词"));
        assert!(out.contains("其后"));
    }

    #[test]
    fn formats_are_parsed_like_db_strings() {
        // get_page / list_pages 返回的 format 字符串要能映射回枚举，
        // 未识别的值按 HTML 兜底（与 models::Content::format 一致）。
        assert_eq!(
            ContentFormat::parse("markdown"),
            Some(ContentFormat::Markdown)
        );
        assert_eq!(ContentFormat::parse("nope"), None);
    }

    #[test]
    fn tool_error_keeps_business_messages() {
        // 乐观锁冲突、路径校验这些提示必须原样透给调用方，才能按提示重试。
        let err = tool_error(anyhow::anyhow!("文件已被其他人修改，请刷新后重试"));
        assert!(err.message.contains("文件已被其他人修改"));
        let err = tool_error(anyhow::anyhow!("非法文件路径"));
        assert!(err.message.contains("非法文件路径"));
    }

    #[test]
    fn tool_error_hides_low_level_details() {
        let err = tool_error(std::io::Error::other("/var/lib/db/secret"));
        assert_eq!(err.message, "内部错误");
        // 被 context 包裹的底层错误同样算内部错误，不能泄漏路径。
        let wrapped = anyhow::Error::new(std::io::Error::other("/etc/passwd")).context("写入失败");
        let err = tool_error(wrapped);
        assert_eq!(err.message, "内部错误");
    }

    #[test]
    fn tool_error_hides_sql_errors_even_when_wrapped() {
        let wrapped = anyhow::Error::new(sqlx::Error::RowNotFound).context("查询项目失败");
        assert_eq!(tool_error(wrapped).message, "内部错误");
    }

    #[test]
    fn guard_ip_only_trusts_forwarded_header_from_trusted_peers() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", "203.0.113.9, 10.0.0.1".parse().unwrap());
        let proxies = [crate::rate::TrustedProxyCidr::parse("127.0.0.0/8").unwrap()];
        let trusted_peer: std::net::SocketAddr = "127.0.0.1:1234".parse().unwrap();
        let direct_peer: std::net::SocketAddr = "192.0.2.1:1234".parse().unwrap();
        assert_eq!(guard_ip(true, &proxies, &headers, trusted_peer), "10.0.0.1");
        headers.insert("x-forwarded-for", "203.0.113.9, 127.0.0.1".parse().unwrap());
        assert_eq!(
            guard_ip(true, &proxies, &headers, trusted_peer),
            "203.0.113.9"
        );
        assert_eq!(
            guard_ip(false, &proxies, &headers, trusted_peer),
            "127.0.0.1"
        );
        assert_eq!(guard_ip(true, &proxies, &headers, direct_peer), "192.0.2.1");
    }

    #[test]
    fn output_json_keys_are_localized_recursively() {
        let raw = json!({
            "count": 1,
            "items": [{
                "slug": "跨越晨昏/index",
                "filename": "index.md",
                "format": "markdown",
                "body": "正文内容",
                "updated_at": "2026-01-01T00:00:00Z",
                "nested": { "title": "标题", "custom_keep": "保留原样" }
            }],
            "overwrote_target": false
        });
        let out = localize_keys(raw);
        assert!(out.get("数量").is_some(), "{out}");
        assert!(out.get("count").is_none(), "{out}");
        let items = out.get("列表项").and_then(|v| v.as_array()).unwrap();
        let first = &items[0];
        assert!(first.get("路径").is_some(), "{first}");
        assert!(first.get("文件名").is_some(), "{first}");
        assert!(first.get("正文").is_some(), "{first}");
        assert!(first.get("更新时间").is_some(), "{first}");
        assert!(first.get("slug").is_none(), "{first}");
        // 嵌套对象同样转换；未收录的键保持原样，避免误改业务数据。
        let nested = first.get("nested").unwrap();
        assert!(nested.get("标题").is_some(), "{nested}");
        assert!(nested.get("custom_keep").is_some(), "{nested}");
        assert!(out.get("已覆盖目标").is_some(), "{out}");
    }

    #[test]
    fn input_params_accept_chinese_keys() {
        let v: GetPageParams = serde_json::from_value(json!({ "页面路径": "xef/index" })).unwrap();
        assert_eq!(v.slug, "xef/index");

        let v: SearchParams = serde_json::from_value(json!({ "搜索词": "跨越" })).unwrap();
        assert_eq!(v.query, "跨越");

        let v: SaveContentParams = serde_json::from_value(json!({
            "页面路径": "/xef/index", "格式": "markdown", "正文": "内容"
        }))
        .unwrap();
        assert_eq!(v.slug, "/xef/index");
        assert_eq!(v.format, "markdown");
        assert!(v.published, "已发布 缺省应为 true");

        let v: PrCreateParams = serde_json::from_value(json!({
            "项目": "跨越晨昏", "标题": "标题", "说明": "说明",
            "来源分支": "feat/x", "目标分支": "main"
        }))
        .unwrap();
        assert_eq!(v.project, "跨越晨昏");
        assert_eq!(v.source_branch, "feat/x");

        let v: PrListParams = serde_json::from_value(json!({ "项目": "跨越晨昏" })).unwrap();
        assert_eq!(v.limit, 50);
        assert_eq!(v.offset, 0);

        let v: PrNumberParams =
            serde_json::from_value(json!({ "项目": "跨越晨昏", "编号": 7 })).unwrap();
        assert_eq!(v.number, 7);
    }

    #[test]
    fn input_params_still_accept_legacy_english_keys() {
        let v: PrCreateParams = serde_json::from_value(json!({
            "project": "跨越晨昏", "title": "t", "source_branch": "a", "target_branch": "b"
        }))
        .unwrap();
        assert_eq!(v.project, "跨越晨昏");
        assert_eq!(v.title, "t");
        assert_eq!(v.body, "");
    }

    #[test]
    fn content_revision_params_accept_aliases_and_defaults() {
        let v: ContentRevisionListParams = serde_json::from_value(json!({
            "页面路径": "index", "偏移量": 10
        }))
        .unwrap();
        assert_eq!(v.limit, 50);
        assert_eq!(v.offset, 10);

        let v: ContentRevisionDiffParams = serde_json::from_value(json!({
            "slug": "index", "seq": 2, "against": 1
        }))
        .unwrap();
        assert_eq!(v.seq, 2);
        assert_eq!(v.against, Some(1));

        let v: SaveContentParams = serde_json::from_value(json!({
            "slug": "index", "format": "markdown", "body": "正文", "message": "修订说明"
        }))
        .unwrap();
        assert_eq!(v.message, "修订说明");

        let v: DeleteContentParams =
            serde_json::from_value(json!({ "页面路径": "index" })).unwrap();
        assert_eq!(v.format, "html");
        let v: DeleteContentParams =
            serde_json::from_value(json!({ "slug": "media/logo.svg", "format": "svg" })).unwrap();
        assert_eq!(v.format, "svg");
    }

    #[test]
    fn project_history_and_discussion_params_accept_aliases() {
        let v: ProjectBranchCreateParams = serde_json::from_value(json!({
            "project": "repo", "branch": "feat/mcp", "from": "v1"
        }))
        .unwrap();
        assert_eq!(v.from.as_deref(), Some("v1"));

        let v: ProjectCommitListParams = serde_json::from_value(json!({ "项目": "repo" })).unwrap();
        assert_eq!(v.limit, 50);
        assert_eq!(v.offset, 0);
        assert!(v.reference.is_none());

        let v: ProjectCompareParams = serde_json::from_value(json!({
            "project": "repo", "source": "feat/mcp", "target": "main"
        }))
        .unwrap();
        assert_eq!(v.source, "feat/mcp");
        assert_eq!(v.target, "main");

        let v: ProjectFileHistoryParams = serde_json::from_value(json!({
            "project": "repo", "path": "README.md", "limit": 20
        }))
        .unwrap();
        assert_eq!(v.limit, 20);

        let id = Uuid::new_v4();
        let v: ProjectDiscussionParams = serde_json::from_value(json!({
            "project": "repo", "discussion_id": id.to_string()
        }))
        .unwrap();
        assert_eq!(parse_discussion_id(&v.discussion_id).unwrap(), id);
    }

    #[test]
    fn validates_revision_sequences_and_discussion_ids() {
        assert!(validate_revision_seq(1).is_ok());
        for seq in [0, -1, i32::MIN] {
            assert!(validate_revision_seq(seq).is_err());
        }
        for value in ["", "not-a-uuid", "00000000-0000-0000-0000"] {
            assert!(parse_discussion_id(value).is_err());
        }
    }

    #[test]
    fn maps_source_filenames_for_all_content_formats() {
        for (format, expected) in [
            ("markdown", "index.md"),
            ("html", "index.html"),
            ("typst", "index.typ"),
            ("wikidot", "index.wj"),
            ("css", "index.css"),
            ("svg", "index.svg"),
        ] {
            assert_eq!(mcp_filename("index.html", format), expected);
        }
        assert_eq!(mcp_filename("media/logo.svg", "svg"), "logo.svg");
        assert_eq!(mcp_filename("css/theme.css", "css"), "theme.css");
    }

    #[test]
    fn localizes_extended_tool_results() {
        let out = localize_keys(json!({
            "source_url": "https://example.com/repo",
            "current_seq": 3,
            "items": [{
                "seq": 2,
                "parent_seq": 1,
                "byte_size": 42,
                "short_uuid": "abc12345",
                "committed_at": "2026-01-01T00:00:00Z",
                "tree_oid": "tree",
                "discussion_id": "discussion",
                "closed_at": null,
                "diff": "@@ -1 +1 @@"
            }]
        }));
        assert_eq!(out["源代码仓库地址"], "https://example.com/repo");
        assert_eq!(out["当前修订序号"], 3);
        let item = &out["列表项"][0];
        for key in [
            "修订序号",
            "父修订序号",
            "正文字节数",
            "短码",
            "提交时间",
            "树对象编号",
            "讨论编号",
            "关闭时间",
            "差异",
        ] {
            assert!(item.get(key).is_some(), "缺少 {key}: {item}");
        }
    }

    #[test]
    fn scope_checks_require_exact_tool_permission() {
        let user = User {
            id: Uuid::new_v4(),
            username: "mcp-test".into(),
            disabled: false,
            is_admin: false,
            created_at: chrono::Utc::now(),
            avatar_url: String::new(),
        };
        let request = axum::http::Request::builder().uri("/mcp").body(()).unwrap();
        let (mut parts, ()) = request.into_parts();
        parts.extensions.insert(McpUser {
            user,
            scope: "content:read project:write".into(),
        });
        assert!(require_scope(&parts, "content:read").is_ok());
        assert!(require_scope(&parts, "project:write").is_ok());
        assert!(require_scope(&parts, "content:write").is_err());
        assert!(require_scope(&parts, "pr:write").is_err());
    }
}
