use anyhow::{bail, Context, Result};
use askama::Template;
use sqlx::PgPool;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use uuid::Uuid;

use ftml::data::PageRef;

use crate::models::{Content, ContentFormat, SiteSettings};
use crate::service::UUID_NAMESPACE;
use crate::{config::Config, render, service};

#[derive(Template)]
#[template(path = "index.html")]
struct IndexTemplate {
    site: SiteSettings,
    admin_url: String,
    canonical: String,
    posts: Vec<PostLink>,
    tree: String,
    styles: Vec<String>,
    /// 项目页专属图标；为空时 layout 回退站点默认图标。
    icon: String,
    /// 内容页自定义 <head>，原样注入；自动生成的页面为空。
    head: String,
    /// 外置主题样式文件名（内容哈希），长缓存友好。
    theme_css: String,
}

struct PostLink {
    title: String,
    href: String,
    date: String,
}

#[derive(Template)]
#[template(path = "page.html")]
struct PageTemplate {
    site: SiteSettings,
    admin_url: String,
    canonical: String,
    /// 标签页标题：首页用站点名，其余用去扩展名的文件名。
    page_title: String,
    content: String,
    pdf_url: String,
    tree: String,
    styles: Vec<String>,
    /// 项目页专属图标；为空时 layout 回退站点默认图标。
    icon: String,
    /// 内容页自定义 <head>，原样注入；自动生成的页面为空。
    head: String,
    /// 外置主题样式文件名（内容哈希），长缓存友好。
    theme_css: String,
}

/// 一篇已经渲染完成的页面，先留在内存里，等全部成功后再统一落盘。
struct BuiltPage {
    slug: String,
    title: String,
    date: String,
    html: String,
    pdf: Option<Vec<u8>>,
}

/// 从内容输出路径推导项目在站点里的 URL 基址。
///
/// 项目页的输出路径形如 `项目/地狱之下/地理/主行星.html`，对应的图片
/// 资源前缀是 `/项目/地狱之下`；非项目页返回空串。
fn project_asset_base(slug: &str) -> String {
    let mut parts = slug.split('/');
    let Some(namespace) = parts.next() else {
        return String::new();
    };
    if namespace != crate::project::PROJECT_NAMESPACE {
        return String::new();
    }
    let Some(name) = parts.next() else {
        return String::new();
    };
    format!("/{namespace}/{name}")
}

/// 目录树节点。目录和文件分开存：目录名没有扩展名，文件名保留源格式扩展名。
#[derive(Default)]
struct TreeNode {
    dirs: BTreeMap<String, TreeNode>,
    files: Vec<TreeFile>,
}

struct TreeFile {
    name: String,
    url: String,
}

impl TreeNode {
    fn insert(&mut self, slug: &str, content: &Content) {
        let parts: Vec<&str> = slug.split('/').collect();
        let mut node = self;
        for (index, part) in parts.iter().enumerate() {
            if index + 1 == parts.len() {
                node.files.push(TreeFile {
                    name: source_filename(slug, content.format()),
                    url: content_url(slug),
                });
            } else {
                node = node.dirs.entry((*part).to_string()).or_default();
            }
        }
    }

    fn sort(&mut self) {
        self.files.sort_by(|a, b| a.name.cmp(&b.name));
        for dir in self.dirs.values_mut() {
            dir.sort();
        }
    }

    fn render(&self) -> String {
        let mut out = String::from("<ul class=\"dir-tree\">");
        self.render_into(&mut out);
        out.push_str("</ul>");
        out
    }

    fn render_into(&self, out: &mut String) {
        for (name, dir) in &self.dirs {
            out.push_str("<li class=\"dir\"><button class=\"dir-toggle\" type=\"button\" aria-expanded=\"false\">");
            out.push_str(&escape_html(name));
            out.push_str("</button><ul class=\"dir-children\" hidden>");
            dir.render_into(out);
            out.push_str("</ul></li>");
        }
        for file in &self.files {
            out.push_str("<li class=\"file\"><a href=\"");
            out.push_str(&escape_html(&file.url));
            out.push_str("\">");
            out.push_str(&escape_html(&file.name));
            out.push_str("</a></li>");
        }
    }
}

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// 把单个路径段编码成 URL 片段：非 ASCII 字节转成 `%XX`，ASCII 字母数字与 `-` `_` 原样保留。
fn encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for &byte in segment.as_bytes() {
        if byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' || byte == b'.' {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn encode_path(path: &str) -> String {
    path.split('/')
        .map(encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

/// 输出路径对应的公开 URL。目录主页会得到 `/xef/`，主页得到 `/`。
fn content_url(slug: &str) -> String {
    if slug == service::HOME_SLUG {
        return "/".to_string();
    }
    if let Some(dir) = slug.strip_suffix("/index.html") {
        return format!("/{}/", encode_path(dir));
    }
    format!("/{}", encode_path(slug))
}

fn pdf_path(slug: &str) -> String {
    match slug.strip_suffix(".html") {
        Some(stem) => format!("{stem}.pdf"),
        None => format!("{slug}.pdf"),
    }
}

fn source_filename(slug: &str, format: ContentFormat) -> String {
    service::source_path(slug, format)
        .rsplit('/')
        .next()
        .unwrap_or(slug)
        .to_string()
}

/// 标签页标题：首页只用站点名；其余去掉源文件扩展名，
/// 避免「长征.html · 站点名」这种把文件名泄漏进标题的观感。
fn display_page_title(slug: &str, filename: &str, site_name: &str) -> String {
    if slug == service::HOME_SLUG {
        return site_name.to_string();
    }
    let stem = filename
        .rsplit_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(filename);
    format!("{stem} · {site_name}")
}

/// 主题样式随构建外置成独立文件，文件名带内容哈希：nginx 对 .css 给 7 天
/// 缓存，哈希保证改版即换 URL，不会吃到旧缓存。
const THEME_CSS: &str = include_str!("../templates/theme.css");

fn theme_css_name() -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(THEME_CSS.as_bytes());
    let hex: String = digest
        .iter()
        .take(6)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("theme.{hex}.css")
}

/// 写入当前哈希版本并清掉旧版本，避免产物目录堆积历史主题文件。
fn write_theme_css(root: &Path) -> Result<()> {
    let name = theme_css_name();
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if file_name.starts_with("theme.") && file_name.ends_with(".css") && file_name != name {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    let target = root.join(&name);
    write_atomic(&target, THEME_CSS.as_bytes())?;
    make_public(&target, false)?;
    Ok(())
}

/// 把输出 slug 安全地拼到 dist 根下。
///
/// slug 来自数据库/项目 tree，构建阶段不能信任它；先拒绝空段、`.`、`..`、
/// 反斜杠和 NUL，再做词法路径断言。这里不做 canonicalize，因为目标文件
/// 可能还不存在，词法归一化足以阻止 `../` 越界。
fn safe_output_path(out: &Path, relative: &str) -> Result<PathBuf> {
    if relative.is_empty() || relative.starts_with('/') {
        bail!("非法输出路径: {relative:?}");
    }
    let mut target = out.to_path_buf();
    for part in relative.split('/') {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.contains('\\')
            || part.contains('\0')
        {
            bail!("非法输出路径: {relative:?}");
        }
        target.push(part);
    }
    if !target.starts_with(out) {
        bail!("输出路径越界: {relative:?}");
    }
    Ok(target)
}

/// 管理端触发的重建运行在 UMask=0077 的服务进程里，新文件默认 600/700，
/// nginx 会直接 403。这里在写完后显式修正为 755/644。
#[cfg(unix)]
fn make_public(path: &Path, directory: bool) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = std::fs::metadata(path)?.permissions();
    permissions.set_mode(if directory { 0o755 } else { 0o644 });
    std::fs::set_permissions(path, permissions)?;
    Ok(())
}

#[cfg(not(unix))]
fn make_public(_path: &Path, _directory: bool) -> Result<()> {
    Ok(())
}

fn make_parent_dirs_public(out: &Path, parent: &Path) -> Result<()> {
    let mut current = Some(parent);
    while let Some(dir) = current {
        if dir == out {
            make_public(dir, true)?;
            break;
        }
        if !dir.starts_with(out) {
            break;
        }
        make_public(dir, true)?;
        current = dir.parent();
    }
    Ok(())
}

/// 页面顶部显式声明要加载的 CSS：
///
/// ```text
/// ---
/// css: /css/theme.css, /css/wikidot.css
/// ---
/// ```
///
/// 返回 (链接列表, 去掉声明头后的正文)。格式未知或没有声明时原样返回。
pub(crate) fn parse_page_styles(body: &str) -> Result<(Vec<String>, String)> {
    parse_page_styles_with_base(body, None)
}

/// `base` 为 Some 时用于项目文件：相对 CSS 路径按 `/项目/<项目>/` 解析。
fn parse_page_styles_with_base(body: &str, base: Option<&str>) -> Result<(Vec<String>, String)> {
    let lines: Vec<&str> = body.lines().collect();
    if lines.first().map(|line| line.trim()) != Some("---") {
        return Ok((Vec::new(), body.to_string()));
    }
    let Some(end) = lines
        .iter()
        .enumerate()
        .skip(1)
        .take(60)
        .find(|(_, line)| line.trim() == "---")
        .map(|(index, _)| index)
    else {
        return Ok((Vec::new(), body.to_string()));
    };

    let mut styles = Vec::new();
    for line in &lines[1..end] {
        let Some(value) = line
            .trim()
            .strip_prefix("css:")
            .or_else(|| line.trim().strip_prefix("styles:"))
        else {
            continue;
        };
        for token in value.split([',', ';', ' ', '\t']) {
            let token = token.trim();
            if token.is_empty() {
                continue;
            }
            let href = match base {
                Some(base) => project_style_href(base, token)
                    .with_context(|| format!("项目 CSS 声明非法: {token}"))?,
                None => {
                    let (slug, _) = service::normalize_content_path(token, ContentFormat::Css)
                        .with_context(|| format!("页面 CSS 声明非法: {token}"))?;
                    format!("/{slug}")
                }
            };
            if !styles.contains(&href) {
                styles.push(href);
            }
        }
    }

    let stripped = lines[end + 1..].join("\n");
    let stripped = if body.ends_with('\n') && !stripped.is_empty() {
        format!("{stripped}\n")
    } else {
        stripped
    };
    Ok((styles, stripped))
}

/// 项目页面的 CSS 可以写相对路径，例如 `css: theme.css`；
/// 以 `/` 开头时仍按全站绝对路径解析。
fn project_style_href(base: &str, token: &str) -> Result<String> {
    let raw = if token.starts_with('/') {
        token.trim_start_matches('/').to_string()
    } else {
        format!(
            "{}/{}",
            base.trim_end_matches('/'),
            token.trim_start_matches('/')
        )
    };
    let mut parts = Vec::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            bail!("CSS 路径不能包含空段、. 或 ..");
        }
        if segment
            .chars()
            .any(|ch| ch.is_control() || ch == '\\' || ch == '\0')
        {
            bail!("CSS 路径包含非法字符");
        }
        parts.push(segment);
    }
    let joined = parts.join("/");
    if !joined.to_ascii_lowercase().ends_with(".css") {
        bail!("CSS 路径必须以 .css 结尾");
    }
    Ok(format!("/{joined}"))
}

/// 项目页面在内容站的输出路径。
fn project_page_slug(project_slug: &str, path: &str) -> String {
    let stem = match path.rsplit_once('.') {
        Some((stem, _)) => stem,
        None => path,
    };
    format!(
        "{}/{}/{}.html",
        crate::project::PROJECT_NAMESPACE,
        project_slug,
        stem
    )
}

fn project_asset_slug(project_slug: &str, path: &str) -> String {
    format!(
        "{}/{}/{}",
        crate::project::PROJECT_NAMESPACE,
        project_slug,
        path
    )
}

fn project_home_slug(project_slug: &str, files: &BTreeMap<String, Vec<u8>>) -> Option<String> {
    for name in ["index.md", "index.html", "index.typ", "index.wj"] {
        if files.contains_key(name) {
            return Some(project_page_slug(project_slug, name));
        }
    }
    files
        .keys()
        .find(|path| {
            path.rsplit_once('.')
                .and_then(|(_, ext)| ContentFormat::from_extension(ext))
                // SVG 是静态资源不是页面，选作主页链接会 404。
                .is_some_and(|format| format != ContentFormat::Css && format != ContentFormat::Svg)
        })
        .map(|path| project_page_slug(project_slug, path))
}

fn project_style_base(slug: &str) -> Option<&str> {
    let mut parts = slug.splitn(3, '/');
    let namespace = parts.next()?;
    let project = parts.next()?;
    if namespace != crate::project::PROJECT_NAMESPACE || project.is_empty() {
        return None;
    }
    Some(slug.rsplit_once('/').map(|(base, _)| base).unwrap_or(slug))
}

/// 项目页面使用所属项目的图标；普通内容页返回空串，由 layout 回退站点图标。
/// 每个项目在构建时都会生成一个图标（自定义文件或按项目名生成的字母图标），
/// 因此项目页不会再显示为站点默认蓝块。
fn project_icon_href(slug: &str, icons: &HashMap<String, String>) -> String {
    let mut parts = slug.splitn(3, '/');
    let namespace = parts.next().unwrap_or_default();
    let project = parts.next().unwrap_or_default();
    if namespace != crate::project::PROJECT_NAMESPACE || project.is_empty() {
        return String::new();
    }
    icons.get(project).cloned().unwrap_or_default()
}

const STATIC_FILES: &[(&str, &[u8])] = &[
    ("robots.txt", include_bytes!("../static/robots.txt")),
    ("404.html", include_bytes!("../static/404.html")),
    ("favicon.ico", include_bytes!("../static/favicon.ico")),
    ("favicon.svg", include_bytes!("../static/favicon.svg")),
    ("wuyu-bg.svg", include_bytes!("../static/wuyu-bg.svg")),
    ("caihong-bg.svg", include_bytes!("../static/caihong-bg.svg")),
    (
        "files--static/media/ui.svg",
        include_bytes!("../static/files--static/media/ui.svg"),
    ),
];

fn install_static(out: &Path) -> Result<()> {
    for (slug, data) in STATIC_FILES {
        write_raw(out, slug, data)?;
    }
    Ok(())
}

fn write_sitemap(out: &Path, cfg: &Config, pages: &[BuiltPage]) -> Result<()> {
    let base = cfg.site_url.trim_end_matches('/');
    let mut xml = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n",
    );
    let mut seen = std::collections::HashSet::new();
    for page in pages {
        let loc = format!("{base}{}", content_url(&page.slug));
        if !seen.insert(loc.clone()) {
            continue;
        }
        let lastmod = if page.date.is_empty() {
            chrono::Utc::now().format("%Y-%m-%d").to_string()
        } else {
            page.date.clone()
        };
        xml.push_str(&format!(
            "  <url><loc>{}</loc><lastmod>{}</lastmod></url>\n",
            escape_html(&loc),
            lastmod
        ));
    }
    xml.push_str("</urlset>\n");
    write_raw(out, "sitemap.xml", xml.as_bytes())
}

/// 短链页与内容站共用同一套「晨昏」主题。这里内联的样式与主题脚本刻意跟
/// `templates/layout.html` 保持一致：短链产物是纯静态文件，不依赖后端模板渲染，
/// 但配色、顶栏渐变线和深浅切换必须像内容站的一部分。
/// 主题键沿用内容站的 `kych-net-theme`，在一处切换后各页面观感统一。
const UUID_THEME_CSS: &str = r#"
:root {
  --bg: #faf8f5;
  --panel: #ffffff;
  --panel-soft: #f6f3ee;
  --text: #26221e;
  --muted: #7c756c;
  --border: #e9e3da;
  --border-strong: #dcd4c8;
  --accent: #b45309;
  --accent-hover: #92400e;
  --accent-soft: #fbf1e3;
  --accent-2: #6d5ce7;
  --dawn: #f59e0b;
  --dusk: #6366f1;
  --glow: rgba(245, 158, 11, 0.10);
  --code-bg: #f7f5f1;
  --shadow-sm: 0 1px 2px rgba(40, 30, 20, 0.05);
  --shadow-md: 0 12px 30px rgba(40, 30, 20, 0.10);
  --radius: 12px;
  --serif: "LXGW WenKai Screen", "LXGW WenKai", "Kaiti SC", "STKaiti", serif;
  --sans: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  color-scheme: light;
}
[data-theme="dark"] {
  --bg: #10131c;
  --panel: #171c27;
  --panel-soft: #1c2230;
  --text: #e9e7e2;
  --muted: #9a9aa6;
  --border: #2a3140;
  --border-strong: #384156;
  --accent: #f0b057;
  --accent-hover: #f7c982;
  --accent-soft: #2a2216;
  --accent-2: #a78bfa;
  --dawn: #fbbf24;
  --dusk: #818cf8;
  --glow: rgba(99, 102, 241, 0.14);
  --code-bg: #1b2130;
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.3);
  --shadow-md: 0 12px 30px rgba(0, 0, 0, 0.38);
  color-scheme: dark;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  min-height: 100vh;
  background:
    radial-gradient(1100px 460px at 50% -140px, var(--glow), transparent 72%),
    var(--bg);
  color: var(--text);
  font-family: var(--sans);
  line-height: 1.8;
  -webkit-font-smoothing: antialiased;
  transition: background-color 0.25s ease, color 0.25s ease;
}
.topbar {
  position: sticky;
  top: 0;
  display: flex;
  align-items: center;
  gap: 1.5rem;
  min-height: 3.9rem;
  padding: 0.6rem clamp(1rem, 3vw, 2rem);
  background: var(--panel);
  background: color-mix(in srgb, var(--panel) 86%, transparent);
  backdrop-filter: blur(8px) saturate(1.3);
  -webkit-backdrop-filter: blur(8px) saturate(1.3);
  border-bottom: 1px solid var(--border);
  border-bottom-color: color-mix(in srgb, var(--border) 76%, transparent);
  box-shadow: var(--shadow-sm);
  z-index: 30;
}
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .topbar { background: var(--panel); }
}
.topbar::after {
  content: "";
  position: absolute;
  left: 0; right: 0; bottom: -1px;
  height: 2px;
  background: linear-gradient(90deg, var(--dusk), var(--accent-2) 48%, var(--dawn));
  opacity: 0.66;
  pointer-events: none;
}
.brand { display: flex; align-items: center; gap: 0.55rem; color: var(--text); text-decoration: none; font-weight: 600; }
.brand-mark {
  width: 2.25rem; height: 2.25rem; border-radius: 10px;
  display: grid; place-items: center;
  background: linear-gradient(135deg, var(--dusk), var(--accent-2) 55%, var(--dawn));
  color: #fff;
  font-weight: 800; font-size: 0.9rem;
  box-shadow: var(--shadow-sm);
}
.actions { display: flex; align-items: center; gap: 0.55rem; margin-left: auto; }
.actions button, .actions .btn {
  border: 1px solid var(--border-strong);
  background: var(--panel);
  color: var(--text);
  border-radius: 999px;
  padding: 0.4rem 0.85rem;
  font: inherit;
  font-size: 0.86rem;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
  transition: border-color 0.16s ease, background 0.16s ease, color 0.16s ease, transform 0.16s ease;
}
.actions button:hover, .actions .btn:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-soft);
}
.actions button:active, .actions .btn:active { transform: translateY(1px); }
#theme-toggle::before {
  content: "";
  display: inline-block;
  width: 0.8rem; height: 0.8rem;
  margin-right: 0.4rem;
  vertical-align: -0.02rem;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: inset -0.32rem 0 0 0 var(--panel);
}
[data-theme="light"] #theme-toggle::before {
  background: transparent;
  box-shadow: inset 0 0 0 2px var(--accent);
}
.actions .btn {
  background: linear-gradient(135deg, var(--accent), var(--accent-hover));
  border-color: transparent;
  color: #fff;
}
[data-theme="dark"] .actions .btn { color: #1a1204; }
.actions .btn:hover { filter: brightness(1.06); }
main {
  max-width: 47rem;
  margin: 0 auto;
  padding: 3rem 1.5rem 5rem;
  font-family: var(--serif);
}
.page-title {
  position: relative;
  font-size: clamp(1.8rem, 4vw, 2.35rem);
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.25;
  margin: 0 0 2rem;
}
.page-title::after {
  content: "";
  display: block;
  width: 3.4rem; height: 3px;
  margin-top: 1rem;
  border-radius: 3px;
  background: linear-gradient(90deg, var(--dusk), var(--accent-2) 52%, var(--dawn));
}
.intro { color: var(--muted); font-size: 0.94rem; margin: 0 0 2rem; }
.intro code, .post-list code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.86em;
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 0.1rem 0.35rem;
}
.post-list { list-style: none; padding: 0; margin: 0; }
.post-list li {
  display: flex;
  align-items: center;
  gap: 1rem;
  padding: 1rem 1.2rem;
  margin-bottom: 0.7rem;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
  transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
}
.post-list li:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-md);
  border-color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 38%, var(--border));
}
.post-list a { flex: 1; min-width: 0; overflow-wrap: anywhere; color: var(--text); text-decoration: none; font-weight: 600; }
.post-list a:hover { color: var(--accent); }
.copy-link {
  flex: 0 0 auto;
  padding: 0.2rem 0.6rem;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background: var(--panel);
  color: var(--muted);
  font: inherit;
  font-family: var(--sans);
  font-size: 0.74rem;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}
.copy-link:hover { color: var(--accent); border-color: var(--accent); }
.copy-link.copied { color: #16a34a; border-color: #16a34a; }
.copy-link[aria-disabled="true"] { cursor: wait; opacity: 0.7; }
.copy-status { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.redirect-wrap { min-height: 100vh; display: grid; place-items: center; padding: 2rem 1rem; }
.redirect-card {
  width: min(32rem, 100%);
  padding: 2rem;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-md);
  text-align: center;
  font-family: var(--serif);
}
.redirect-card h1 { font-size: 1.3rem; margin: 0 0 1rem; }
.redirect-card a { color: var(--accent); text-decoration-thickness: 1px; text-underline-offset: 0.18em; }
.small { color: var(--muted); font-size: 0.82rem; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.001ms !important; transition-duration: 0.001ms !important; scroll-behavior: auto !important; }
}
@media (max-width: 640px) {
  .topbar { flex-wrap: wrap; gap: 0.5rem 0.7rem; padding: 0.55rem 0.85rem; min-height: auto;
    backdrop-filter: none; -webkit-backdrop-filter: none;
    background: var(--panel);
    background: color-mix(in srgb, var(--panel) 92%, transparent); }
  .brand-mark { width: 1.95rem; height: 1.95rem; }
  main { padding: 2rem 1rem 3.5rem; }
  .post-list li { gap: 0.6rem; padding: 0.85rem 0.95rem; }
}
"#;

/// 主题必须在首屏绘制前落到 <html> 上，否则深色模式用户会先看到一帧白底。
const UUID_THEME_BOOTSTRAP: &str = r#"<script>
(function () {
  var root = document.documentElement;
  try {
    var saved = localStorage.getItem("kych-net-theme");
    var dark = saved === "light" || saved === "dark"
      ? saved === "dark"
      : window.matchMedia("(prefers-color-scheme: dark)").matches;
    root.setAttribute("data-theme", dark ? "dark" : "light");
  } catch (e) {
    root.setAttribute("data-theme", "light");
  }
})();
</script>
"#;

const UUID_THEME_TOGGLE: &str = r#"<script>
(function () {
  var root = document.documentElement;
  var toggle = document.getElementById("theme-toggle");
  if (!toggle) return;
  function sync() {
    var dark = root.getAttribute("data-theme") === "dark";
    toggle.setAttribute("aria-pressed", String(dark));
    toggle.title = dark ? "切换到浅色主题" : "切换到深色主题";
  }
  sync();
  toggle.addEventListener("click", function () {
    var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
    try { localStorage.setItem("kych-net-theme", next); } catch (e) {}
    sync();
  });
})();
</script>
"#;

/// 索引页每条短链的「复制链接」按钮：复制完整的 `/uuid/{短码}/` 地址，
/// 用 data-code 读出短码，避免把 URL 拼进内联事件（转义与 CSP 都更稳）。
const UUID_COPY_SCRIPT: &str = r#"<script>
(function () {
  var buttons = document.querySelectorAll(".copy-link[data-code]");
  var status = document.getElementById("copy-status");
  Array.prototype.forEach.call(buttons, function (button) {
    button.addEventListener("click", function () {
      if (button.dataset.copying === "1") return;
      button.dataset.copying = "1";
      button.setAttribute("aria-disabled", "true");
      var code = button.getAttribute("data-code") || "";
      var url = location.origin + "/uuid/" + encodeURIComponent(code) + "/";
      var finished = false;
      var timer;
      function reset(message) {
        button.textContent = message === "链接已复制" ? "已复制" : "复制失败";
        button.classList.toggle("copied", message === "链接已复制");
        if (status) status.textContent = message;
        setTimeout(function () {
          button.textContent = "复制链接";
          button.classList.remove("copied");
          button.removeAttribute("aria-disabled");
          delete button.dataset.copying;
          if (status) status.textContent = "";
        }, 1400);
      }
      function done() {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reset("链接已复制");
      }
      function fail() {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reset("复制失败，请手动复制地址栏链接");
      }
      function fallback() {
        if (finished) return;
        var area = document.createElement("textarea");
        area.value = url;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.top = "-1000px";
        document.body.appendChild(area);
        area.select();
        var ok = false;
        try { ok = document.execCommand("copy"); } catch (e) {}
        document.body.removeChild(area);
        if (ok) done();
        else fail();
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        timer = setTimeout(fallback, 1200);
        try {
          navigator.clipboard.writeText(url).then(done, function () {
            clearTimeout(timer);
            fallback();
          });
        } catch (e) {
          clearTimeout(timer);
          fallback();
        }
      } else {
        fallback();
      }
    });
  });
})();
</script>
"#;

/// 拼装短链页文档骨架：内容站同款主题、字体与主题切换，页面内容由调用方给出。
/// `extra_scripts` 放页面独有的脚本（目前只有索引页的复制链接按钮）。
fn uuid_document(title: &str, extra_head: &str, body: &str, extra_scripts: &str) -> String {
    format!(
        "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         {bootstrap}\
         <title>{title}</title>\n\
         <link rel=\"stylesheet\" href=\"/fonts/lxgw-wenkai-screen/lxgwwenkaiscreen.css\">\n\
         <style>{css}</style>\n\
         {extra_head}\
         </head>\n<body>\n{body}\n{toggle}\n{extra_scripts}\
         </body>\n</html>\n",
        bootstrap = UUID_THEME_BOOTSTRAP,
        title = escape_html(title),
        css = UUID_THEME_CSS,
        extra_head = extra_head,
        body = body,
        toggle = UUID_THEME_TOGGLE,
        extra_scripts = extra_scripts,
    )
}

/// 为已发布的普通页面、CSS 和 SVG 生成 `/uuid/{短码}/` 跳转页与 `/uuid/` 索引页。
/// `rendered` 是实际渲染成功的路径集合，避免给渲染失败的页留下死链。
fn uuid_pages(
    contents: &[Content],
    styles: &[Content],
    raw_assets: &[Content],
    rendered: &HashSet<String>,
    icon_url: &str,
) -> Vec<(String, String)> {
    let mut links: Vec<(String, String, String)> = contents
        .iter()
        .chain(styles)
        .chain(raw_assets)
        .filter(|c| !c.short_uuid.is_empty() && rendered.contains(&c.slug))
        .map(|c| {
            (
                c.short_uuid.clone(),
                content_url(&c.slug),
                source_filename(&c.slug, c.format()),
            )
        })
        .collect();
    // 按短码排序，索引页顺序稳定；短码本身即唯一键。
    links.sort_by(|a, b| a.0.cmp(&b.0));

    let favicon_head = if icon_url.is_empty() {
        "<link rel=\"icon\" href=\"/favicon.svg\" type=\"image/svg+xml\">\n<link rel=\"alternate icon\" href=\"/favicon.ico\">\n".to_string()
    } else {
        format!("<link rel=\"icon\" href=\"{}\">\n", escape_html(icon_url))
    };

    let topbar = "<header class=\"topbar\">\n\
                  <a class=\"brand\" href=\"/\"><span class=\"brand-mark\">链</span><span>短链接</span></a>\n\
                  <div class=\"actions\">\n\
                    <button id=\"theme-toggle\" type=\"button\" aria-label=\"切换主题\" aria-pressed=\"false\" title=\"切换深色/浅色主题\">主题</button>\n\
                    <a class=\"btn\" href=\"/\">返回内容站</a>\n\
                  </div>\n\
                  </header>";

    let mut pages = Vec::with_capacity(links.len() + 1);
    for (code, target, title) in &links {
        let target = escape_html(target);
        let title = escape_html(title);
        // 用 DOM 里的链接做跳转，避免把 URL 再转义一次写进 <script> 字符串。
        let head = format!(
            "{favicon_head}<meta http-equiv=\"refresh\" content=\"0;url={target}\">\n",
            target = target
        );
        let body = format!(
            "<div class=\"redirect-wrap\">\n  <div class=\"redirect-card\">\n\
             <h1>正在跳转…</h1>\n\
             <p>即将前往 <a id=\"target\" href=\"{target}\">{title}</a></p>\n\
             <p class=\"small\">若未自动跳转，请点击上方链接。</p>\n\
             </div>\n</div>\n\
             <script>location.replace(document.getElementById('target').href)</script>\n",
            target = target,
            title = title
        );
        let html = uuid_document("正在跳转…", &head, &body, "");
        pages.push((format!("{UUID_NAMESPACE}/{code}/index.html"), html));
    }

    let mut rows = String::new();
    for (code, target, title) in &links {
        let safe_code = escape_html(code);
        rows.push_str(&format!(
            "      <li><code>{safe_code}</code> → <a href=\"{}\">{}</a>\n\
             <button class=\"copy-link\" type=\"button\" data-code=\"{safe_code}\" aria-label=\"复制短码 {safe_code} 的链接\">复制链接</button></li>\n",
            escape_html(target),
            escape_html(title),
            safe_code = safe_code
        ));
    }
    let body = format!(
        "{topbar}\n<main id=\"main\">\n\
         <h1 class=\"page-title\">短链接</h1>\n\
         <p class=\"intro\">每个已发布页面和 CSS/SVG 静态资源对应一个 8 位短码，访问 <code>/uuid/短码/</code> 即可跳转；点「复制链接」可复制完整短链。</p>\n\
         <ul class=\"post-list\">\n{rows}      </ul>\n<span id=\"copy-status\" class=\"copy-status\" role=\"status\" aria-live=\"polite\"></span>\n</main>\n",
        topbar = topbar,
        rows = rows
    );
    let index = uuid_document("短链接", &favicon_head, &body, UUID_COPY_SCRIPT);
    pages.push((format!("{UUID_NAMESPACE}/index.html"), index));
    pages
}

fn is_short_uuid_code(code: &str) -> bool {
    code.len() == 8
        && code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// 单页构建后同步短链产物：覆盖仍有效的跳转页，删除已失效的旧产物。
fn sync_uuid_pages(
    out: &Path,
    contents: &[Content],
    styles: &[Content],
    raw_assets: &[Content],
    icon_url: &str,
) -> Result<()> {
    let rendered: HashSet<String> = contents
        .iter()
        .chain(styles)
        .chain(raw_assets)
        .filter(|content| {
            safe_output_path(out, &content.slug)
                .map(|path| path.is_file())
                .unwrap_or(false)
        })
        .map(|content| content.slug.clone())
        .collect();
    let pages = uuid_pages(contents, styles, raw_assets, &rendered, icon_url);
    let mut keep: HashSet<String> = pages.iter().map(|(slug, _)| slug.clone()).collect();

    for (slug, html) in &pages {
        write_raw(out, slug, html.as_bytes())?;
    }

    let dir = out.join(UUID_NAMESPACE);
    if !dir.exists() {
        return Ok(());
    }
    for entry in std::fs::read_dir(&dir)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() && is_short_uuid_code(&name) {
            let index = path.join("index.html");
            if !index.exists() {
                continue;
            }
            let slug = format!("{UUID_NAMESPACE}/{name}/index.html");
            if !keep.remove(&slug) {
                std::fs::remove_file(&index)?;
                let _ = std::fs::remove_dir(&path);
            }
        }
    }
    Ok(())
}

/// 清理 macOS 在资源文件旁生成的 AppleDouble (`._*`)。
fn remove_appledouble(out: &Path) -> Result<()> {
    fn walk(dir: &Path) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let file_type = entry.file_type()?;
            if file_type.is_dir() {
                walk(&path)?;
            } else if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("._"))
            {
                std::fs::remove_file(&path)?;
            }
        }
        Ok(())
    }
    walk(out)?;
    Ok(())
}

/// 同目录临时文件写盘并 rename，单个产物不会以半截内容暴露给 nginx。
fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path.parent().context("输出文件缺少父目录")?;
    std::fs::create_dir_all(parent)?;
    let temp = parent.join(format!(
        ".{}.tmp-{}-{}",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id(),
        Uuid::new_v4()
    ));
    let result = (|| -> Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o644);
        }
        let mut file = options
            .open(&temp)
            .with_context(|| format!("创建临时产物失败: {}", temp.display()))?;
        file.write_all(data)
            .with_context(|| format!("写入临时产物失败: {}", temp.display()))?;
        file.sync_all()
            .with_context(|| format!("同步临时产物失败: {}", temp.display()))?;
        drop(file);
        match std::fs::rename(&temp, path) {
            Ok(()) => Ok(()),
            Err(error) => {
                #[cfg(not(unix))]
                if path.exists() {
                    std::fs::remove_file(path)?;
                    if std::fs::rename(&temp, path).is_ok() {
                        return Ok(());
                    }
                }
                Err(error).with_context(|| format!("发布产物失败: {}", path.display()))
            }
        }
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

fn copy_dir_contents(source: &Path, target: &Path) -> Result<()> {
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let from = entry.path();
        let to = target.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_dir_contents(&from, &to)?;
        } else if file_type.is_symlink() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::symlink;
                symlink(std::fs::read_link(&from)?, &to)?;
            }
            #[cfg(not(unix))]
            return Err(anyhow::anyhow!(
                "暂不支持复制符号链接产物: {}",
                from.display()
            ));
        } else {
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// Unix 上交换两个目录：成功后 staging 路径指向旧产物，out 一步切换到新产物。
#[cfg(target_os = "linux")]
fn exchange_directories(left: &Path, right: &Path) -> Result<()> {
    use std::ffi::CString;

    let left = CString::new(left.as_os_str().as_bytes()).context("站点路径包含 NUL 字节")?;
    let right = CString::new(right.as_os_str().as_bytes()).context("站点路径包含 NUL 字节")?;
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            left.as_ptr(),
            libc::AT_FDCWD,
            right.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error()).context("原子切换站点目录失败")
    }
}

#[cfg(target_os = "macos")]
fn exchange_directories(left: &Path, right: &Path) -> Result<()> {
    use std::ffi::CString;

    let left = CString::new(left.as_os_str().as_bytes()).context("站点路径包含 NUL 字节")?;
    let right = CString::new(right.as_os_str().as_bytes()).context("站点路径包含 NUL 字节")?;
    let result = unsafe { libc::renamex_np(left.as_ptr(), right.as_ptr(), libc::RENAME_SWAP) };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error()).context("原子切换站点目录失败")
    }
}

#[cfg(all(unix, not(target_os = "linux"), not(target_os = "macos")))]
fn exchange_directories(_left: &Path, _right: &Path) -> Result<()> {
    bail!("当前 Unix 平台不支持原子交换站点目录")
}

/// 整站构建暂存区。构造失败或 Drop 都会清理，只有 publish 成功后才触碰旧目录。
struct BuildStage {
    out: PathBuf,
    staging: PathBuf,
    active: bool,
}

impl BuildStage {
    fn new(out: &Path) -> Result<Self> {
        let name = out
            .file_name()
            .context("站点输出路径缺少目录名")?
            .to_string_lossy();
        let parent = out
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        std::fs::create_dir_all(parent)?;
        let staging = parent.join(format!(
            ".{name}.build-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        match std::fs::symlink_metadata(out) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => bail!("站点输出路径不是目录: {}", out.display()),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("检查站点输出目录失败"),
        }
        let stage = Self {
            out: out.to_path_buf(),
            staging,
            active: true,
        };
        if out.exists() {
            copy_dir_contents(out, &stage.staging)?;
        } else {
            std::fs::create_dir_all(&stage.staging)?;
        }
        make_public(&stage.staging, true)?;
        Ok(stage)
    }

    fn publish(mut self) -> Result<()> {
        make_public(&self.staging, true)?;
        let had_out = self.out.exists();
        #[cfg(unix)]
        {
            if had_out {
                exchange_directories(&self.staging, &self.out)?;
            } else {
                std::fs::rename(&self.staging, &self.out).context("发布站点目录失败")?;
            }
        }
        #[cfg(not(unix))]
        {
            let backup = self.out.with_extension(format!("old-{}", Uuid::new_v4()));
            if had_out {
                std::fs::rename(&self.out, &backup)?;
            }
            if let Err(error) = std::fs::rename(&self.staging, &self.out) {
                if had_out {
                    std::fs::rename(&backup, &self.out).context("恢复旧站点目录失败")?;
                }
                return Err(error).context("发布站点目录失败");
            }
            if had_out {
                std::fs::remove_dir_all(&backup)?;
            }
        }
        self.active = false;
        if had_out {
            // exchange 后 staging 就是旧目录；显式清理，失败只留下隐藏目录。
            if let Err(error) = std::fs::remove_dir_all(&self.staging) {
                tracing::warn!(path = %self.staging.display(), %error, "清理旧站点暂存目录失败");
            }
        }
        Ok(())
    }
}

impl Drop for BuildStage {
    fn drop(&mut self) {
        if self.active {
            if let Err(error) = std::fs::remove_dir_all(&self.staging) {
                tracing::warn!(path = %self.staging.display(), %error, "清理未发布站点暂存目录失败");
            }
        }
    }
}

fn write_raw(out: &Path, slug: &str, data: &[u8]) -> Result<()> {
    let target = safe_output_path(out, slug)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
        make_parent_dirs_public(out, parent)?;
    }
    write_atomic(&target, data)?;
    make_public(&target, false)?;
    Ok(())
}

fn write_style(out: &Path, content: &Content) -> Result<()> {
    if !service::valid_style_slug(&content.slug) {
        bail!("非法 CSS 路径: {}", content.slug);
    }
    let target = safe_output_path(out, &content.slug)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
        make_parent_dirs_public(out, parent)?;
    }
    write_atomic(&target, content.body.as_bytes())?;
    make_public(&target, false)?;
    Ok(())
}

/// /项目/ 完全由仓库生成，整站构建时整体重建，避免删除/改名后的旧文件残留。
fn clean_project_output(root: &Path) -> Result<()> {
    let dir = root.join(crate::project::PROJECT_NAMESPACE);
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    Ok(())
}

/// 全站构建时清掉 /css 下由内容生成的 .css；其它静态资源保留。
fn clean_styles(root: &Path) -> Result<()> {
    let dir = root.join("css");
    if !dir.exists() {
        return Ok(());
    }
    fn clean(dir: &Path) -> Result<bool> {
        let mut empty = true;
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let file_type = entry.file_type()?;
            if file_type.is_dir() {
                if clean(&path)? {
                    std::fs::remove_dir(&path)?;
                } else {
                    empty = false;
                }
            } else if file_type.is_file() {
                if path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("css"))
                {
                    std::fs::remove_file(&path)?;
                } else {
                    empty = false;
                }
            } else {
                empty = false;
            }
        }
        Ok(empty)
    }
    clean(&dir)?;
    Ok(())
}

pub async fn run(pool: &PgPool, cfg: &Config, out: &Path) -> Result<()> {
    let settings = service::get_settings(pool).await?;
    let all = service::list_published(pool).await?;

    let mut contents = Vec::new();
    let mut styles = Vec::new();
    /// 原样输出的静态资源（目前是 SVG）：不参与页面渲染、目录树与 sitemap，
    /// 只按 slug 把字节写回磁盘。
    let mut raw_assets: Vec<Content> = Vec::new();
    for content in all {
        if content.format() == ContentFormat::Css {
            if service::valid_style_slug(&content.slug) {
                styles.push(content);
            } else {
                tracing::warn!("跳过非法 CSS slug: {:?}", content.slug);
            }
        } else if content.format() == ContentFormat::Svg {
            if service::valid_svg_slug(&content.slug) {
                raw_assets.push(content);
            } else {
                tracing::warn!("跳过非法 SVG slug: {:?}", content.slug);
            }
        } else if service::valid_content_slug(&content.slug) {
            contents.push(content);
        } else {
            // 历史脏数据不该让整站构建永久失败。新增数据已在 save_content 拦住，
            // 这里只作兜底：跳过并告警，索引和目录树里也不会出现它。
            tracing::warn!("跳过非法 slug: {:?}", content.slug);
        }
    }
    styles.sort_by(|a, b| a.slug.cmp(&b.slug));

    // 项目仓库是 /项目/ 下内容的唯一来源：把默认分支的文件编译成普通页面。
    let snapshots = crate::project::snapshots(pool).await?;
    let mut project_styles = Vec::new();
    let mut project_assets = Vec::new();
    let mut project_typst: HashMap<String, (render::ProjectFiles, String)> = HashMap::new();
    let mut project_links = Vec::new();
    /// 项目 slug -> 图标 URL（/项目/<slug>/icon.svg）。
    let mut project_icons: HashMap<String, String> = HashMap::new();
    let mut seen_slugs: HashSet<String> = contents.iter().map(|item| item.slug.clone()).collect();

    for snapshot in &snapshots {
        // 每个文件的内容在这里复制**一次**，之后所有引用同一份 Bytes；
        // 同项目下的多个页面共享同一个 Arc，不再各自复制整份快照。
        let files_map: render::ProjectFiles = std::sync::Arc::new(
            snapshot
                .files
                .iter()
                .map(|(path, data)| (path.clone(), typst::foundations::Bytes::new(data.clone())))
                .collect(),
        );
        // 项目图标：优先用仓库根目录的自定义 SVG，否则按项目名生成字母图标。
        // 输出成固定的 icon.svg，供项目页面 <link rel="icon"> 使用。
        let icon_href = format!(
            "/{}",
            project_asset_slug(&snapshot.project.slug, crate::project::PROJECT_ICON_ASSET)
        );
        let icon_data = match crate::project::project_icon_source(&snapshot.files) {
            Some((_, data)) => data.clone(),
            None => crate::project::project_icon_svg(&snapshot.project.slug).into_bytes(),
        };
        project_assets.push((
            project_asset_slug(&snapshot.project.slug, crate::project::PROJECT_ICON_ASSET),
            icon_data,
        ));
        project_icons.insert(snapshot.project.slug.clone(), icon_href);

        for (path, data) in &snapshot.files {
            // 所有 .svg 都按静态资源原样输出（见下方 Svg 分支），
            // 图标源文件因此也不会被编译成页面，无需单独跳过。
            if crate::git::lfs::is_pointer(data) {
                tracing::warn!(
                    project = %snapshot.project.slug,
                    path = %path,
                    "跳过 Git LFS 指针文件；构建暂不解析 LFS 内容"
                );
                continue;
            }
            if !crate::git::object::is_text(data) {
                tracing::warn!(
                    project = %snapshot.project.slug,
                    path = %path,
                    "跳过非文本项目文件；二进制请使用 Git LFS"
                );
                continue;
            }
            let extension = path
                .rsplit_once('.')
                .map(|(_, ext)| ext)
                .unwrap_or_default();
            match ContentFormat::from_extension(extension) {
                Some(ContentFormat::Css) => {
                    project_styles.push((
                        project_asset_slug(&snapshot.project.slug, path),
                        data.clone(),
                    ));
                }
                Some(ContentFormat::Svg) => {
                    // SVG 是静态资源：保持仓库里的原路径与扩展名原样输出，
                    // 不转成 Content、不生成 .html 页面、不进目录树与 sitemap。
                    project_assets.push((
                        project_asset_slug(&snapshot.project.slug, path),
                        data.clone(),
                    ));
                }
                Some(format) => {
                    let slug = project_page_slug(&snapshot.project.slug, path);
                    if !seen_slugs.insert(slug.clone()) {
                        tracing::warn!(
                            project = %snapshot.project.slug,
                            path = %path,
                            slug = %slug,
                            "项目文件输出路径冲突，保留先到者并跳过"
                        );
                        continue;
                    }
                    let body = String::from_utf8(data.clone())
                        .with_context(|| format!("项目文件不是 UTF-8: {path}"))?;
                    contents.push(Content {
                        id: Uuid::new_v4(),
                        slug: slug.clone(),
                        // 项目页面不参与短 UUID：空串让构建层跳过它们。
                        short_uuid: String::new(),
                        format: format.as_str().to_string(),
                        body,
                        head: String::new(),
                        published: true,
                        created_at: snapshot.committed_at,
                        updated_at: snapshot.committed_at,
                        rev_seq: 0,
                    });
                    if format == ContentFormat::Typst {
                        project_typst
                            .insert(slug, (std::sync::Arc::clone(&files_map), path.clone()));
                    }
                }
                None => {
                    project_assets.push((
                        project_asset_slug(&snapshot.project.slug, path),
                        data.clone(),
                    ));
                }
            }
        }
        if let Some(home) = project_home_slug(&snapshot.project.slug, &snapshot.files) {
            project_links.push(PostLink {
                title: snapshot.project.slug.clone(),
                href: content_url(&home),
                date: snapshot.committed_at.format("%Y-%m-%d").to_string(),
            });
        }
    }
    project_links.sort_by(|a, b| a.title.cmp(&b.title));

    let mut tree = TreeNode::default();
    let mut wikidot_includes = HashMap::new();
    for content in &contents {
        tree.insert(&content.slug, content);
        if content.format() == ContentFormat::Wikidot {
            let stem = content.slug.strip_suffix(".html").unwrap_or(&content.slug);
            let page = stem.replace('/', ":");
            wikidot_includes.insert(page.clone(), content.body.clone());
            let normalized = PageRef::page_only(&page).page;
            wikidot_includes.insert(normalized, content.body.clone());
        }
    }
    tree.sort();
    let tree_html = tree.render();

    // 先把所有页面渲染到内存。任何一篇 Typst 编译失败都不会触碰磁盘。
    // 渲染是 CPU 密集操作（Typst 每篇编译 PDF + HTML 各一次），挪进
    // spawn_blocking 避免阻塞 tokio 工作线程拖死同期 API 请求；有界并行
    // 利用多核，上限 4 防止并发编译的内存叠加。Typst/Wikidot 结果按内容
    // 哈希缓存，未变化的页面整站重建时不再重复编译。
    let cache = std::sync::Arc::new(crate::render_cache::RenderCache::new(
        crate::render_cache::cache_dir(out),
    ));
    let root_hash = std::sync::Arc::new(crate::render_cache::root_snapshot(&cfg.content_root));
    let includes = std::sync::Arc::new(wikidot_includes);
    let project_typst = std::sync::Arc::new(project_typst);
    let project_icons = std::sync::Arc::new(project_icons);
    let concurrency = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .min(4);
    let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(concurrency));
    let mut handles = Vec::new();
    for (idx, content) in contents.iter().enumerate() {
        let page_name = content
            .slug
            .strip_suffix(".html")
            .unwrap_or(&content.slug)
            .replace('/', ":");
        let base = project_style_base(&content.slug);
        let (styles, body) = parse_page_styles_with_base(&content.body, base)
            .with_context(|| format!("页面 CSS 声明非法: {}", content.slug))?;
        let filename = source_filename(&content.slug, content.format());
        let permit = semaphore.clone().acquire_owned().await?;
        let content = content.clone();
        let cache = cache.clone();
        let root_hash = root_hash.clone();
        let includes = includes.clone();
        let project_typst = project_typst.clone();
        let project_icons = project_icons.clone();
        let root = cfg.content_root.clone();
        let settings = settings.clone();
        let admin_url = cfg.admin_url.clone();
        let canonical = format!(
            "{}{}",
            cfg.site_url.trim_end_matches('/'),
            content_url(&content.slug)
        );
        let tree_html = tree_html.clone();
        handles.push(tokio::task::spawn_blocking(move || -> Result<Option<_>> {
            let _permit = permit;
            let ctx = render::DocContext {
                page: &page_name,
                title: &filename,
                includes: &includes,
            };
            let project = project_typst.get(&content.slug);
            let identity = crate::render_cache::PageIdentity {
                slug: &content.slug,
                title: &filename,
                asset_base: &project_asset_base(&content.slug),
            };
            let cache_key = match content.format() {
                ContentFormat::Typst => match project {
                    Some((files, main_path)) => Some(cache.key_typst_page(
                        identity,
                        &body,
                        main_path,
                        // 只按本页实际引用的文件算摘要：改一张没被引用的图，
                        // 本页缓存仍然有效。无法静态解析时自动回退全项目摘要。
                        &render::page_files_digest(&body, files),
                        &root_hash,
                    )),
                    None => Some(cache.key_typst_page(
                        identity,
                        &body,
                        "main.typ",
                        &render::files_digest(&std::sync::Arc::new(HashMap::new())),
                        &root_hash,
                    )),
                },
                ContentFormat::Wikidot => Some(cache.key_wikidot_page(identity, &body, &includes)),
                _ => None,
            };
            let rendered = match cache_key.as_deref().and_then(|key| cache.get(key)) {
                Some(hit) => hit,
                None => {
                    let result = match project {
                        Some((files, main_path)) => render::render_doc_with_project(
                            content.format(),
                            &body,
                            &root,
                            &ctx,
                            files,
                            main_path,
                            &project_asset_base(&content.slug),
                        ),
                        None => render::render_doc(content.format(), &body, &root, &ctx),
                    };
                    let value =
                        result.with_context(|| format!("页面渲染失败: {}", content.slug))?;
                    if let Some(key) = &cache_key {
                        cache.put(key, &value);
                    }
                    value
                }
            };

            let date = content.updated_at.format("%Y-%m-%d").to_string();
            let pdf_url = if rendered.pdf.is_some() {
                format!("/{}", encode_path(&pdf_path(&content.slug)))
            } else {
                String::new()
            };
            // 项目页优先用项目自带的 icon.svg，没有则回退站点图标。
            let project_icon = project_icon_href(&content.slug, &project_icons);
            let icon = if project_icon.is_empty() {
                settings.icon_url.clone()
            } else {
                project_icon
            };
            let page_title = display_page_title(&content.slug, &filename, &settings.site_name);
            let template = PageTemplate {
                site: settings,
                admin_url,
                canonical,
                page_title,
                content: rendered.html,
                pdf_url,
                tree: tree_html,
                styles,
                icon,
                head: content.head.clone(),
                theme_css: theme_css_name(),
            };
            let html = template
                .render()
                .with_context(|| format!("页面模板渲染失败: {}", content.slug))?;
            Ok(Some((
                idx,
                BuiltPage {
                    slug: content.slug.clone(),
                    title: filename
                        .rsplit_once('.')
                        .map(|(stem, _)| stem)
                        .unwrap_or(&filename)
                        .to_string(),
                    date,
                    html,
                    pdf: rendered.pdf,
                },
                cache_key,
            )))
        }));
    }
    let mut ordered = Vec::new();
    let mut used_keys = std::collections::HashSet::new();
    for handle in handles {
        if let Some((idx, page, key)) = handle.await.context("页面构建任务异常退出")?? {
            ordered.push((idx, page));
            if let Some(key) = key {
                used_keys.insert(key);
            }
        }
    }
    ordered.sort_by_key(|(idx, _)| *idx);
    let mut pages: Vec<BuiltPage> = ordered.into_iter().map(|(_, page)| page).collect();

    // 短 UUID 覆盖成功渲染的普通页面，以及随本次构建输出的 CSS/SVG 资源。
    let rendered: HashSet<String> = pages
        .iter()
        .map(|page| page.slug.clone())
        .chain(styles.iter().map(|style| style.slug.clone()))
        .chain(raw_assets.iter().map(|asset| asset.slug.clone()))
        .collect();
    let uuid_output = uuid_pages(
        &contents,
        &styles,
        &raw_assets,
        &rendered,
        &settings.icon_url,
    );

    // /项目/ 索引页由项目列表自动生成，不允许被普通内容占用。
    if !snapshots.is_empty() {
        let index_slug = format!("{}/index.html", crate::project::PROJECT_NAMESPACE);
        if !seen_slugs.insert(index_slug.clone()) {
            tracing::warn!(slug = %index_slug, "项目索引与普通内容路径冲突，跳过项目索引");
        } else {
            let html = IndexTemplate {
                site: settings.clone(),
                admin_url: cfg.admin_url.clone(),
                canonical: format!(
                    "{}{}",
                    cfg.site_url.trim_end_matches('/'),
                    content_url(&index_slug)
                ),
                posts: project_links,
                tree: tree_html.clone(),
                styles: Vec::new(),
                icon: settings.icon_url.clone(),
                head: String::new(),
                theme_css: theme_css_name(),
            }
            .render()?;
            pages.push(BuiltPage {
                slug: index_slug,
                title: "项目".to_string(),
                date: String::new(),
                html,
                pdf: None,
            });
        }
    }

    // 只有数据库里没有主页内容时才回退到自动文章列表。
    // 正常情况下 index.html 是内容，且 API 禁止删除。
    let index_html = if pages.iter().any(|page| page.slug == service::HOME_SLUG) {
        None
    } else {
        let mut links: Vec<PostLink> = pages
            .iter()
            .map(|page| PostLink {
                title: page.title.clone(),
                href: content_url(&page.slug),
                date: page.date.clone(),
            })
            .collect();
        links.sort_by(|a, b| b.date.cmp(&a.date));
        Some(
            IndexTemplate {
                site: settings.clone(),
                admin_url: cfg.admin_url.clone(),
                canonical: cfg.site_url.clone(),
                posts: links,
                tree: tree_html.clone(),
                styles: Vec::new(),
                icon: settings.icon_url.clone(),
                head: String::new(),
                theme_css: theme_css_name(),
            }
            .render()?,
        )
    };

    // 清理旧产物之前预校验全部输出路径：非法路径或文件/目录冲突
    // （a.html 与 a.html/b）在这里就失败，而不是等到「删完旧产物再写盘」
    // 的写盘阶段才失败，留下半删的站点。
    let mut outputs: Vec<String> = Vec::new();
    for style in &styles {
        outputs.push(style.slug.clone());
    }
    for (slug, _) in &project_styles {
        outputs.push(slug.clone());
    }
    for (slug, _) in &project_assets {
        outputs.push(slug.clone());
    }
    for asset in &raw_assets {
        outputs.push(asset.slug.clone());
    }
    for page in &pages {
        outputs.push(page.slug.clone());
        if page.pdf.is_some() {
            outputs.push(pdf_path(&page.slug));
        }
    }
    for (slug, _) in &uuid_output {
        outputs.push(slug.clone());
    }
    outputs.push(service::HOME_SLUG.to_string());
    outputs.push(theme_css_name());
    for slug in &outputs {
        safe_output_path(out, slug)?;
    }
    outputs.sort();
    outputs.dedup();
    for pair in outputs.windows(2) {
        if pair[1].starts_with(&format!("{}/", pair[0])) {
            bail!("输出路径存在文件/目录冲突: {} 与 {}", pair[0], pair[1]);
        }
    }

    // 所有渲染与路径校验成功后，在旧目录的隐藏副本里清理和写入。任何失败
    // 都只丢弃暂存区，旧站点保持完整；Unix 最后用目录 exchange 一步切换。
    let stage = BuildStage::new(out)?;
    let staged = stage.staging.as_path();
    clean_generated(staged)?;
    clean_styles(staged)?;
    write_theme_css(staged)?;
    clean_project_output(staged)?;

    for style in &styles {
        write_style(staged, style)?;
    }
    for (slug, data) in &project_styles {
        write_raw(staged, slug, data)?;
    }

    for page in &pages {
        let target = safe_output_path(staged, &page.slug)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
            make_parent_dirs_public(staged, parent)?;
        }
        write_atomic(&target, page.html.as_bytes())?;
        make_public(&target, false)?;
        if let Some(pdf) = &page.pdf {
            let pdf_target = safe_output_path(staged, &pdf_path(&page.slug))?;
            if let Some(parent) = pdf_target.parent() {
                std::fs::create_dir_all(parent)?;
                make_parent_dirs_public(staged, parent)?;
            }
            write_atomic(&pdf_target, pdf)?;
            make_public(&pdf_target, false)?;
        }
    }
    for (slug, html) in &uuid_output {
        write_raw(staged, slug, html.as_bytes())?;
    }
    // 项目资产（SVG/未知扩展名文件）按原路径输出，可能撞上页面产物：
    // 仓库里的 x.pdf 会覆盖 x.typ 编译出的 PDF。页面产物优先，冲突资产跳过。
    let page_outputs: std::collections::HashSet<String> = pages
        .iter()
        .flat_map(|page| {
            let mut paths = vec![page.slug.clone()];
            if page.pdf.is_some() {
                paths.push(pdf_path(&page.slug));
            }
            paths
        })
        .collect();
    for (slug, data) in &project_assets {
        if page_outputs.contains(slug) {
            tracing::warn!(slug = %slug, "项目资产与页面产物路径冲突，跳过该资产");
            continue;
        }
        write_raw(staged, slug, data)?;
    }
    for asset in &raw_assets {
        write_raw(staged, &asset.slug, asset.body.as_bytes())?;
    }
    if let Some(index_html) = index_html {
        let index_path = safe_output_path(staged, service::HOME_SLUG)?;
        write_atomic(&index_path, index_html.as_bytes())?;
        make_public(&index_path, false)?;
    }
    install_static(staged)?;
    write_sitemap(staged, cfg, &pages)?;
    remove_appledouble(staged)?;
    stage.publish()?;
    // 只有新目录发布后才清理缓存，失败构建不能误删上一版仍在使用的缓存。
    cache.sweep(&used_keys);
    Ok(())
}

/// 编译单个内容页；管理端保存后调用。
///
/// 不清理整站，只写/删这一页。目录树会按当前全部已发布内容重建，
/// 因此这一页上的树是最新的；其它页面的树要等整站重建刷新。
pub async fn run_one(
    pool: &PgPool,
    cfg: &Config,
    out: &Path,
    only: &str,
    remove: Option<&str>,
) -> Result<()> {
    if !service::valid_content_slug(only)
        && !service::valid_style_slug(only)
        && !service::valid_svg_slug(only)
    {
        bail!("非法内容路径: {only}");
    }

    let settings = service::get_settings(pool).await?;
    let all = service::list_published(pool).await?;
    let mut contents = Vec::new();
    let mut styles = Vec::new();
    let mut raw_assets: Vec<Content> = Vec::new();
    for content in all {
        if content.format() == ContentFormat::Css {
            if service::valid_style_slug(&content.slug) {
                styles.push(content);
            }
        } else if content.format() == ContentFormat::Svg {
            if service::valid_svg_slug(&content.slug) {
                raw_assets.push(content);
            }
        } else if service::valid_content_slug(&content.slug) {
            contents.push(content);
        }
    }
    styles.sort_by(|a, b| a.slug.cmp(&b.slug));

    let stage = BuildStage::new(out)?;
    let staged = stage.staging.as_path();
    if service::valid_svg_slug(only) {
        if let Some(asset) = raw_assets.iter().find(|asset| asset.slug == only) {
            write_raw(staged, only, asset.body.as_bytes())?;
        } else {
            remove_output(staged, only)?;
        }
        if let Some(old) = remove.filter(|old| *old != only) {
            remove_output(staged, old)?;
        }
        sync_uuid_pages(staged, &contents, &styles, &raw_assets, &settings.icon_url)?;
        stage.publish()?;
        return Ok(());
    }

    if service::valid_style_slug(only) {
        if let Some(style) = styles.iter().find(|style| style.slug == only) {
            write_style(staged, style)?;
        } else {
            remove_output(staged, only)?;
        }
        if let Some(old) = remove.filter(|old| *old != only) {
            remove_output(staged, old)?;
        }
        sync_uuid_pages(staged, &contents, &styles, &raw_assets, &settings.icon_url)?;
        stage.publish()?;
        return Ok(());
    }

    let mut tree = TreeNode::default();
    let mut wikidot_includes = HashMap::new();
    for content in &contents {
        tree.insert(&content.slug, content);
        if content.format() == ContentFormat::Wikidot {
            let stem = content.slug.strip_suffix(".html").unwrap_or(&content.slug);
            let page = stem.replace('/', ":");
            wikidot_includes.insert(page.clone(), content.body.clone());
            let normalized = PageRef::page_only(&page).page;
            wikidot_includes.insert(normalized, content.body.clone());
        }
    }
    tree.sort();
    let tree_html = tree.render();

    let Some(content) = contents.iter().find(|content| content.slug == only) else {
        if only == service::HOME_SLUG {
            bail!("主页不能被删除或取消发布");
        }
        remove_output(staged, only)?;
        sync_uuid_pages(staged, &contents, &styles, &raw_assets, &settings.icon_url)?;
        stage.publish()?;
        return Ok(());
    };

    let (page_styles, body) = parse_page_styles(&content.body)?;
    let page = content
        .slug
        .strip_suffix(".html")
        .unwrap_or(&content.slug)
        .replace('/', ":");
    let filename = source_filename(&content.slug, content.format());
    let ctx = render::DocContext {
        page: &page,
        title: &filename,
        includes: &wikidot_includes,
    };
    // 与整站构建共用渲染缓存：保存未变化格式/正文的页面时直接命中。
    let cache = crate::render_cache::RenderCache::new(crate::render_cache::cache_dir(out));
    let identity = crate::render_cache::PageIdentity {
        slug: &content.slug,
        title: &filename,
        asset_base: &project_asset_base(&content.slug),
    };
    let cache_key = match content.format() {
        ContentFormat::Typst => {
            let root_hash = crate::render_cache::root_snapshot(&cfg.content_root);
            // 单页构建不加载项目文件，摘要按空集合算。
            Some(cache.key_typst_page(
                identity,
                &body,
                "main.typ",
                &render::files_digest(&std::sync::Arc::new(HashMap::new())),
                &root_hash,
            ))
        }
        ContentFormat::Wikidot => Some(cache.key_wikidot_page(identity, &body, &wikidot_includes)),
        _ => None,
    };
    let rendered = match cache_key.as_deref().and_then(|key| cache.get(key)) {
        Some(hit) => hit,
        None => {
            let value = render::render_doc(content.format(), &body, &cfg.content_root, &ctx)
                .with_context(|| format!("渲染 {} 失败", content.slug))?;
            if let Some(key) = &cache_key {
                cache.put(key, &value);
            }
            value
        }
    };
    let pdf_url = if rendered.pdf.is_some() {
        format!("/{}", encode_path(&pdf_path(&content.slug)))
    } else {
        String::new()
    };
    let html = PageTemplate {
        site: settings.clone(),
        admin_url: cfg.admin_url.clone(),
        canonical: format!(
            "{}{}",
            cfg.site_url.trim_end_matches('/'),
            content_url(&content.slug)
        ),
        page_title: display_page_title(&content.slug, &filename, &settings.site_name),
        content: rendered.html,
        pdf_url,
        tree: tree_html,
        styles: page_styles,
        icon: settings.icon_url.clone(),
        head: content.head.clone(),
        theme_css: theme_css_name(),
    }
    .render()?;

    // 渲染成功后才删旧路径：改名 + 渲染失败时旧页面还在，不会丢页。
    if let Some(old) = remove {
        if old != only
            && (service::valid_content_slug(old)
                || service::valid_style_slug(old)
                || service::valid_svg_slug(old))
        {
            remove_output(staged, old)?;
        }
    }

    make_public(staged, true)?;
    write_theme_css(staged)?;
    let target = safe_output_path(staged, &content.slug)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
        make_parent_dirs_public(staged, parent)?;
    }
    write_atomic(&target, html.as_bytes())?;
    make_public(&target, false)?;
    if let Some(pdf) = rendered.pdf {
        let pdf_target = safe_output_path(staged, &pdf_path(&content.slug))?;
        if let Some(parent) = pdf_target.parent() {
            std::fs::create_dir_all(parent)?;
            make_parent_dirs_public(staged, parent)?;
        }
        write_atomic(&pdf_target, &pdf)?;
        make_public(&pdf_target, false)?;
    } else {
        let pdf_target = safe_output_path(staged, &pdf_path(&content.slug))?;
        match std::fs::remove_file(&pdf_target) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    sync_uuid_pages(staged, &contents, &styles, &raw_assets, &settings.icon_url)?;
    stage.publish()?;
    Ok(())
}

/// 删除单页产物，并清掉因此变空的目录。
fn remove_output(out: &Path, slug: &str) -> Result<()> {
    if !service::valid_content_slug(slug)
        && !service::valid_style_slug(slug)
        && !service::valid_svg_slug(slug)
    {
        return Ok(());
    }
    let target = safe_output_path(out, slug)?;
    let pdf = if service::valid_content_slug(slug) {
        Some(safe_output_path(out, &pdf_path(slug))?)
    } else {
        None
    };
    for path in [Some(&target), pdf.as_ref()].into_iter().flatten() {
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    let mut current = target.parent();
    while let Some(dir) = current {
        if dir == out || !dir.starts_with(out) {
            break;
        }
        match std::fs::read_dir(dir).and_then(|mut entries| entries.next().transpose()) {
            Ok(None) => {
                std::fs::remove_dir(dir)?;
                current = dir.parent();
            }
            Ok(Some(_)) => break,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                current = dir.parent();
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// 删除 dist 下旧的 HTML/PDF 产物，并移除因此变空的目录；其它资源保留。
fn clean_generated(root: &Path) -> Result<()> {
    fn clean_dir(dir: &Path) -> Result<bool> {
        let mut empty = true;
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let file_type = entry.file_type()?;
            if file_type.is_dir() {
                if clean_dir(&path)? {
                    std::fs::remove_dir(&path)?;
                } else {
                    empty = false;
                }
            } else if file_type.is_file() {
                let keep = match path.extension().and_then(|ext| ext.to_str()) {
                    Some(ext)
                        if ext.eq_ignore_ascii_case("html")
                            || ext.eq_ignore_ascii_case("pdf")
                            || ext.eq_ignore_ascii_case("svg") =>
                    {
                        std::fs::remove_file(&path)?;
                        false
                    }
                    _ => true,
                };
                if keep {
                    empty = false;
                }
            } else {
                empty = false;
            }
        }
        Ok(empty)
    }
    clean_dir(root)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> SiteSettings {
        SiteSettings::default()
    }

    fn sample_content(slug: &str, short_uuid: &str) -> Content {
        Content {
            id: Uuid::new_v4(),
            slug: slug.to_string(),
            short_uuid: short_uuid.to_string(),
            format: "markdown".into(),
            body: String::new(),
            head: String::new(),
            published: true,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
            rev_seq: 0,
        }
    }

    #[test]
    fn uuid_pages_only_cover_regular_rendered_pages() {
        let regular = sample_content("xef/index.html", "Abc123_-");
        let project = sample_content("项目/demo/说明.html", "");
        let unrendered = sample_content("broken.html", "Zz_98765");
        let rendered: HashSet<String> = ["xef/index.html", "项目/demo/说明.html"]
            .iter()
            .map(|s| s.to_string())
            .collect();

        let pages = uuid_pages(&[regular, project, unrendered], &[], &[], &rendered, "");
        assert_eq!(pages.len(), 2, "一个跳转页 + 一个索引页");
        assert_eq!(pages[0].0, "uuid/Abc123_-/index.html");
        assert!(pages[0]
            .1
            .contains("http-equiv=\"refresh\" content=\"0;url=/xef/\""));
        assert!(pages[0].1.contains("location.replace"));
        assert_eq!(pages[1].0, "uuid/index.html");
        assert!(!pages[1].1.contains("项目/demo"));
        assert!(!pages[1].1.contains("Zz_98765"));
        // 短链页沿用内容站晨昏主题：首屏主题脚本、主题键与切换控件都要在。
        for (_, html) in &pages {
            assert!(html.contains("kych-net-theme"));
            assert!(html.contains("saved === \"light\" || saved === \"dark\""));
            assert!(html.contains("data-theme"));
            assert!(html.contains("--dawn"));
            assert!(html.contains("--dusk"));
            assert!(html.contains("theme-toggle"));
        }
        assert!(pages[1].1.contains("class=\"page-title\""));
        assert!(pages[1].1.contains("class=\"post-list\""));
        assert!(pages[1].1.contains("id=\"copy-status\""));
        assert!(pages[1].1.contains("aria-live=\"polite\""));
        // 索引页每条短链带一个「复制链接」按钮，复制脚本用短码拼出完整地址。
        assert!(pages[1].1.contains("class=\"copy-link\""));
        assert!(pages[1].1.contains("data-code=\"Abc123_-\""));
        assert!(pages[1].1.contains("navigator.clipboard.writeText"));
        assert!(pages[1].1.contains("setTimeout(fallback, 1200)"));
        assert!(pages[1].1.contains("复制失败，请手动复制地址栏链接"));
    }

    #[test]
    fn uuid_pages_use_site_icon_or_default_favicon() {
        let content = sample_content("hello.html", "Icon12345");
        let rendered: HashSet<String> = ["hello.html"].iter().map(|s| s.to_string()).collect();
        let icon_url = "https://cdn.example.com/icon.svg?a=1&b=2";

        let pages = uuid_pages(&[content], &[], &[], &rendered, icon_url);
        assert_eq!(pages.len(), 2);
        for (_, html) in &pages {
            assert!(html.contains(
                "<link rel=\"icon\" href=\"https://cdn.example.com/icon.svg?a=1&amp;b=2\">"
            ));
            assert_eq!(html.matches("rel=\"icon\"").count(), 1);
            assert!(!html.contains("/favicon.svg"));
        }

        let pages = uuid_pages(&[], &[], &[], &HashSet::new(), "");
        for (_, html) in &pages {
            assert!(
                html.contains("<link rel=\"icon\" href=\"/favicon.svg\" type=\"image/svg+xml\">")
            );
            assert!(html.contains("<link rel=\"alternate icon\" href=\"/favicon.ico\">"));
        }
    }

    #[test]
    fn uuid_pages_include_published_css_and_svg_assets() {
        let mut image = sample_content("图片/图标.svg", "Image123");
        image.format = "svg".into();
        let mut style = sample_content("css/theme.css", "Style123");
        style.format = "css".into();
        let rendered: HashSet<String> = ["图片/图标.svg", "css/theme.css"]
            .iter()
            .map(|s| s.to_string())
            .collect();

        let pages = uuid_pages(&[], &[style], &[image], &rendered, "");
        assert_eq!(pages.len(), 3);
        assert_eq!(pages[0].0, "uuid/Image123/index.html");
        let image_target = pages[0]
            .1
            .lines()
            .find(|line| line.contains("http-equiv"))
            .unwrap();
        assert!(
            image_target.contains("url=/%E5%9B%BE%E7%89%87/%E5%9B%BE%E6%A0%87.svg"),
            "{image_target}"
        );
        assert_eq!(pages[1].0, "uuid/Style123/index.html");
        assert!(pages[1].1.contains("url=/css/theme.css"));
        assert_eq!(pages[2].0, "uuid/index.html");
        assert!(pages[2]
            .1
            .contains("href=\"/%E5%9B%BE%E7%89%87/%E5%9B%BE%E6%A0%87.svg\""));
        assert!(pages[2].1.contains("href=\"/css/theme.css\""));
    }

    #[test]
    fn sync_uuid_pages_uses_existing_outputs_and_preserves_unmanaged_files() {
        let base = std::env::temp_dir().join(format!("kych-net-uuid-sync-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let uuid = base.join("uuid");
        std::fs::create_dir_all(uuid.join("Abc123_-")).unwrap();
        std::fs::write(uuid.join("Abc123_-/index.html"), "old").unwrap();
        std::fs::write(uuid.join("keep.html"), "keep").unwrap();
        std::fs::create_dir_all(uuid.join("notes")).unwrap();
        std::fs::write(uuid.join("notes/index.html"), "keep").unwrap();
        std::fs::write(base.join("ready.html"), "ready").unwrap();

        let ready = sample_content("ready.html", "Ready123");
        let missing = sample_content("missing.html", "Missing1");
        sync_uuid_pages(&base, &[ready, missing], &[], &[], "").unwrap();

        assert!(!uuid.join("Abc123_-/index.html").exists());
        assert!(uuid.join("Ready123/index.html").exists());
        assert!(!uuid.join("Missing1/index.html").exists());
        assert!(uuid.join("keep.html").exists());
        assert!(uuid.join("notes/index.html").exists());
        assert!(uuid.join("index.html").exists());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn svg_is_a_static_asset_not_a_page() {
        // SVG 走 project_asset_slug：保持 .svg 原路径与扩展名原样输出。
        assert_eq!(
            project_asset_slug("地狱之下", "图标.svg"),
            "项目/地狱之下/图标.svg"
        );
        // 对比：页面类文件才会被 project_page_slug 改写为 .html。
        assert_eq!(
            project_page_slug("地狱之下", "说明.md"),
            "项目/地狱之下/说明.html"
        );
    }

    #[test]
    fn page_titles_drop_extension_and_home_uses_site_name() {
        assert_eq!(
            display_page_title("index.html", "index.html", "跨越晨昏"),
            "跨越晨昏"
        );
        assert_eq!(
            display_page_title("长征.html", "长征.html", "跨越晨昏"),
            "长征 · 跨越晨昏"
        );
        assert_eq!(
            display_page_title("笔记.md", "笔记.md", "站点"),
            "笔记 · 站点"
        );
    }

    #[test]
    fn index_and_page_templates_render() {
        let tree = "<ul class=\"dir-tree\"></ul>".to_string();
        let index = IndexTemplate {
            site: settings(),
            admin_url: "https://eo.kych.net/管理/".into(),
            canonical: "https://eo.kych.net/".into(),
            posts: vec![PostLink {
                title: "第一篇".into(),
                href: "/hello.html".into(),
                date: "2026-11-06".into(),
            }],
            tree: tree.clone(),
            styles: Vec::new(),
            icon: String::new(),
            head: String::new(),
            theme_css: theme_css_name(),
        };
        let html = index.render().unwrap();
        assert!(html.contains("第一篇"));
        assert!(html.contains("管理端"));

        let page = PageTemplate {
            site: settings(),
            admin_url: "https://eo.kych.net/管理/".into(),
            canonical: "https://eo.kych.net/demo/".into(),
            page_title: "演示页 · 跨越晨昏".into(),
            content: "<p>正文</p>".into(),
            pdf_url: "/demo.pdf".into(),
            tree,
            styles: Vec::new(),
            icon: String::new(),
            head: String::new(),
            theme_css: theme_css_name(),
        };
        let html = page.render().unwrap();
        assert!(html.contains("<p>正文</p>"));
        assert!(html.contains("下载 PDF"));
        assert!(html.contains("theme-toggle"));
        assert!(html.contains("<title>演示页 · 跨越晨昏</title>"));
        // 主题样式外置为哈希文件名的链接，不再每页内联。
        assert!(html.contains("rel=\"stylesheet\" href=\"/theme."));
        assert!(!html.contains("<style>"));
    }

    #[test]
    fn beian_footer_only_renders_when_configured() {
        let tree = "<ul class=\"dir-tree\"></ul>".to_string();
        let mut site = settings();
        let index = IndexTemplate {
            site: site.clone(),
            admin_url: "https://eo.kych.net/管理/".into(),
            canonical: "https://eo.kych.net/".into(),
            posts: Vec::new(),
            tree: tree.clone(),
            styles: Vec::new(),
            icon: String::new(),
            head: String::new(),
            theme_css: theme_css_name(),
        };
        let plain = index.render().unwrap();
        assert!(
            !plain.contains("<footer"),
            "未配置备案号时不应输出 footer 标签"
        );

        site.icp_beian = "京ICP备12345678号-1".into();
        site.police_beian = "京公网安备 11010802012345号".into();
        let page = PageTemplate {
            site,
            admin_url: "https://eo.kych.net/管理/".into(),
            canonical: "https://eo.kych.net/demo/".into(),
            page_title: "演示页 · 跨越晨昏".into(),
            content: "<p>正文</p>".into(),
            pdf_url: String::new(),
            tree,
            styles: Vec::new(),
            icon: String::new(),
            head: String::new(),
            theme_css: theme_css_name(),
        };
        let html = page.render().unwrap();
        assert!(html.contains("京ICP备12345678号-1"));
        assert!(html.contains("京公网安备 11010802012345号"));
        assert!(html.contains("https://beian.miit.gov.cn/"));
        assert!(html.contains("recordcode=11010802012345"));
        assert!(html.contains("noopener noreferrer"));
    }

    #[test]
    fn source_footer_renders_without_beian_and_escapes_url_attributes() {
        let mut site = settings();
        site.source_url = "https://example.com/repo?tab=readme&x=\"y\"".into();
        let index = IndexTemplate {
            site,
            admin_url: "https://kych.net/管理/".into(),
            canonical: "https://kych.net/".into(),
            posts: Vec::new(),
            tree: "<ul class=\"dir-tree\"></ul>".into(),
            styles: Vec::new(),
            icon: String::new(),
            head: String::new(),
            theme_css: theme_css_name(),
        };
        let html = index.render().unwrap();
        assert!(html.contains("<footer class=\"site-footer\">"));
        assert!(html.contains("源代码仓库</a>"));
        assert!(html.contains(
            "href=\"https://example.com/repo?tab=readme&amp;x=&quot;y&quot;\" target=\"_blank\" rel=\"noopener noreferrer\""
        ));
        assert!(!html.contains("beian.miit.gov.cn"));
    }

    #[test]
    fn encodes_unicode_segments_for_url() {
        assert_eq!(content_url("你好.html"), "/%E4%BD%A0%E5%A5%BD.html");
        assert_eq!(content_url("café.html"), "/caf%C3%A9.html");
        assert_eq!(content_url("a-b_1.html"), "/a-b_1.html");
        assert_eq!(content_url("index.html"), "/");
        assert_eq!(content_url("xef/index.html"), "/xef/");
        assert_eq!(content_url("reff/93df/l.html"), "/reff/93df/l.html");
        assert_eq!(content_url("你好/index.html"), "/%E4%BD%A0%E5%A5%BD/");
    }

    #[test]
    fn tree_renders_directories_and_files() {
        let mut tree = TreeNode::default();
        let content = |slug: &str, _title: &str| Content {
            id: uuid::Uuid::new_v4(),
            slug: slug.to_string(),
            short_uuid: String::new(),
            format: "markdown".into(),
            body: String::new(),
            head: String::new(),
            published: true,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
            rev_seq: 0,
        };
        tree.insert("index.html", &content("index.html", "主页"));
        tree.insert("xef/index.html", &content("xef/index.html", "xef"));
        tree.insert("xef/a.html", &content("xef/a.html", "A"));
        tree.sort();
        let html = tree.render();
        assert!(html.contains("dir-toggle"));
        assert!(html.contains("href=\"/xef/\""));
        assert!(html.contains("href=\"/xef/a.html\""));
        assert!(html.contains("index.md"));
    }

    #[test]
    fn cleans_only_generated_files() {
        let base = std::env::temp_dir().join(format!("kych-net-build-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("old")).unwrap();
        std::fs::write(base.join("old/page.html"), "old").unwrap();
        std::fs::write(base.join("old/page.pdf"), "old").unwrap();
        std::fs::write(base.join("asset.png"), "keep").unwrap();
        clean_generated(&base).unwrap();
        assert!(!base.join("old").exists());
        assert!(base.join("asset.png").exists());
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn staged_build_failure_preserves_previous_output_and_publish_switches_directory() {
        let base = std::env::temp_dir().join(format!(
            "kych-net-stage-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        let out = base.join("dist");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("index.html"), "previous").unwrap();
        std::fs::write(out.join("asset.png"), "keep").unwrap();

        let stage = BuildStage::new(&out).unwrap();
        let staging = stage.staging.clone();
        write_raw(&staging, "index.html", b"unfinished").unwrap();
        assert_eq!(
            std::fs::read_to_string(out.join("index.html")).unwrap(),
            "previous"
        );
        drop(stage);
        assert!(!staging.exists());
        assert_eq!(
            std::fs::read_to_string(out.join("index.html")).unwrap(),
            "previous"
        );

        let stage = BuildStage::new(&out).unwrap();
        write_raw(&stage.staging, "index.html", b"published").unwrap();
        write_raw(&stage.staging, "new/page.html", b"new").unwrap();
        stage.publish().unwrap();
        assert_eq!(
            std::fs::read_to_string(out.join("index.html")).unwrap(),
            "published"
        );
        assert_eq!(
            std::fs::read_to_string(out.join("new/page.html")).unwrap(),
            "new"
        );
        assert_eq!(
            std::fs::read_to_string(out.join("asset.png")).unwrap(),
            "keep"
        );
        assert!(!base
            .read_dir()
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry
                .file_name()
                .to_string_lossy()
                .starts_with(".dist.build-")));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn safe_output_path_rejects_escape() {
        let base = Path::new("/tmp/dist");
        assert_eq!(
            safe_output_path(base, "a/b.html").unwrap(),
            Path::new("/tmp/dist/a/b.html")
        );
        for bad in [
            "",
            "/abs.html",
            "../x.html",
            "a/../../x.html",
            "a//b.html",
            "a\\b.html",
        ] {
            assert!(safe_output_path(base, bad).is_err(), "应拒绝 {bad:?}");
        }
    }

    #[test]
    fn generated_files_are_readable_by_nginx() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("kych-net-perm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("nested")).unwrap();
        std::fs::write(base.join("nested/page.html"), "x").unwrap();
        std::fs::set_permissions(
            base.join("nested/page.html"),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        std::fs::set_permissions(base.join("nested"), std::fs::Permissions::from_mode(0o700))
            .unwrap();
        make_parent_dirs_public(&base, &base.join("nested")).unwrap();
        make_public(&base.join("nested/page.html"), false).unwrap();
        assert_eq!(
            std::fs::metadata(base.join("nested"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o755
        );
        assert_eq!(
            std::fs::metadata(base.join("nested/page.html"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o644
        );
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn parses_page_css_declaration() {
        let (styles, body) =
            parse_page_styles("---\ncss: /css/theme.css, /css/wikidot\n---\n\n**正文**\n").unwrap();
        assert_eq!(styles, vec!["/css/theme.css", "/css/wikidot.css"]);
        assert_eq!(body, "\n**正文**\n");

        let (styles, body) = parse_page_styles("**正文**").unwrap();
        assert!(styles.is_empty());
        assert_eq!(body, "**正文**");
    }

    #[test]
    fn remove_output_removes_page_and_empty_dirs() {
        let base = std::env::temp_dir().join(format!("kych-net-remove-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("a/b")).unwrap();
        std::fs::write(base.join("a/b/page.html"), "x").unwrap();
        std::fs::write(base.join("a/b/page.pdf"), "x").unwrap();
        remove_output(&base, "a/b/page.html").unwrap();
        assert!(!base.join("a/b/page.html").exists());
        assert!(!base.join("a/b/page.pdf").exists());
        assert!(!base.join("a").exists());
        std::fs::remove_dir_all(&base).ok();
    }
}
