# 跨越晨昏

KychNet 是一个自托管的个人网站引擎。单个 Rust 二进制 `kych-net` 同时提供内容渲染、管理 API、Git 服务与 MCP，内容站编译为纯静态 HTML，由 nginx 托管、EdgeOne 加速回源。

## 能力

- **内容格式**：Markdown、HTML、Typst（同时输出 PDF）、Wikidot（支持 `[[include]]`）；CSS 与 SVG 作为静态资源管理。LaTeX 公式在服务端落成 MathML，浏览器原生渲染，不依赖前端 JS 与字体。
- **站内 Git**：smart HTTP 与 SSH 双协议，分支、拉取请求、讨论、文件历史与 blame，仓库直接驱动项目页面。
- **管理端**：React SPA 挂在 `/管理/`，内容维护、项目 Git、工作流执行器、日志中心、资源监控与部署审批同域完成；旧 `/编辑器/` 入口跳转到管理端。
- **发布**：构建产物原子换入，失败保留旧站；root 部署在网站上批准或拒绝，绑定产物摘要。
- **主题**：晨昏主题深浅两态，额外主题经下拉切换、固定外观不分深浅，现有雾雨一套。

## 入口

| 地址 | 用途 |
| --- | --- |
| `kych.net` | 内容站、管理端、编辑器与 API |
| `git.kych.net:2222` | Git over SSH |
| `kych.net/git/` | Git over HTTPS |

## 延伸阅读

- [README](README.html)：架构、域名、内容格式与部署细节
- [工作流](docs/workflows.html)：工作流定义与执行
- [工作流集成](docs/workflow-integration.html)：执行器接入
- [Git worktree API](docs/git-worktree-api.html)：工作树接口

源码以 AGPL-3.0 分发（Wikidot 渲染依赖 ftml）。