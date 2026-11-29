# KychNet

新版个人网站。

## 架构

前后端分离,后端使用最高性能的方式.

前端分为内容前端和管理前端:

- 内容前端是纯静态站,由后端编译输出 html,由源站 nginx 托管、EdgeOne 只做加速回源.
- 管理前端是 React SPA,与内容站同域挂在 `/管理/` 下,以 JSON API 读写内容.

后端为单一二进制 `kych-net`,同时提供 HTTP 服务、Git smart HTTP、MCP 和命令行管理能力,共用同一套 service 层.中英文命令行是同一个二进制的两个入口:中文命令先被翻译成英文参数,再交给同一个 clap 解析器.

## 域名与入口

| 地址 | 用途 |
| --- | --- |
| `kych.net` | 统一入口,EdgeOne 加速回源源站 nginx:`/` 内容站、`/管理/` 管理端 SPA、`/编辑器/` 独立编辑器 SPA、`/api/*`、`/git/*`、`/mcp` 后端接口 |
| `git.kych.net:2222` | Git over SSH,不经过 EdgeOne;HTTPS Git 仍使用 `https://kych.net/git/` |

`eo.kych.net` / `c.kych.net` / `m.kych.net` / `api.kych.net` / `www.kych.net`
为历史入口,DNS 记录已删除(2026-11-13 实测 NXDOMAIN)。主域直接接入 EdgeOne 后,
回源 HOST/SNI 应为 `kych.net`(以 EO 控制台回源配置为准),不再需要为子域单独签证书。

管理端与 API 同域,生产构建的 `VITE_API_BASE_URL` 由 CI 固定注入 `https://kych.net`。

## 内容格式

每篇内容在数据库中记录一种主格式:

| 格式 | 渲染方式 |
| --- | --- |
| markdown | pulldown-cmark,保留 raw HTML 透传 |
| html | 原样注入模板,不做转义与过滤 |
| typst | typst 编译为 HTML,并同时输出 PDF 供下载 |
| wikidot | ftml 解析 Wikidot 语法并渲染 HTML,支持 `[[include]]`;项目因此按 AGPL-3.0 分发 |
| css | 原样写入 `/css/*.css`,供页面显式引用 |
| svg | 校验后原样写入 `/图片/*.svg` 等路径,供页面显式引用 |

这些格式均不做内容限制,内容作者均为邀请注册的可信用户,因此允许存储型 XSS 是项目明确的取舍.

内容不保存单独的标题字段:页面标题直接在正文里写,例如 HTML 的 `<h1>…</h1>`、Markdown 的 `# …`、Wikidot 的 `+ …`、Typst 的 `= …`.页面 `<title>`、目录树、首页回退列表、API/MCP 的展示名统一使用源文件名.

必须注意:**三端合并到同域后已没有跨源边界**。`kych.net` 同时承载内容站、管理端与 API(同源),`SameSite` Cookie、CORS 与写接口的 Origin 白名单(放行 `ADMIN_ORIGIN`)都只能挡住来自**其他域**的请求:内容页与管理端发出的 `Origin` 完全相同,后端无法据此区分二者。后端仍保留 Origin 校验,但它不再构成「内容站 XSS 冒用管理员会话」的隔离层。原先「子域划分 + 内容作者可信」的两层前提,现在实质只剩「内容作者可信 + 邀请注册」;若要允许不可信作者,需要把内容页放到完全独立的站点(不同 eTLD+1)并对内容页加 CSP。

## 界面

- 内容端顶栏:左侧站点图标,图标右侧为目录树按钮,中间为可编辑导航链接(管理端「站点设置」维护),右侧为主题切换与管理端入口.
- 内容端页脚备案信息:管理端「站点设置 → 备案信息」可填 ICP 备案号与公安联网备案号,配置后重建站点即在所有内容页页脚显示并链接至工信部备案系统(`beian.miit.gov.cn`)与公安机关互联网站安全管理服务平台(`beian.gov.cn`);两项留空则页脚整块不渲染,打印/PDF 也不带页脚.公安备案编号可单独填纯数字用于生成查询链接,留空时自动从备案号文本中提取最长数字段;编号始终只取数字,不会把任意文本拼进 URL.备案号属于运营主体信息,由部署者自行填写,代码与仓库不含任何具体号码.
- 管理端顶栏:左侧站点图标,图标右侧为目录树按钮,中间为功能导航(内容/项目/执行器/邀请码/用户/站点设置/资源监控),右侧为头像菜单(用户设置/网站管理/前往内容端)与主题切换.
- 两端共用浅色、深色两套主题,基于 CSS 变量实现,选择持久化在 localStorage.
- 内容站正文使用自托管的 `LXGW WenKai Screen`;管理端编辑器使用 CodeMirror 6,按格式高亮.
- 管理端 Markdown/HTML 预览在浏览器端渲染,Wikidot 预览走服务端 ftml,统一放进无脚本 sandbox iframe.
- 用户头像为上传的 SVG 文件,由服务端校验确为纯矢量:必须是合法 XML 且根元素为 `svg`,至少包含一个矢量图形,禁止内嵌/外链位图、`<script>`、`<foreignObject>`、事件属性、DTD 与实体声明、`<animate>`/`<set>` 等属性动画元素,`href` 只允许指向文档内图元(`#xxx`);内容上限 256 KB,传输上限 257 KB.
- 独立编辑器 `/编辑器/` 是移动优先的 SPA,顶部可切换「页面 / 项目」两种模式:页面模式编辑普通内容(与内容版本历史配套),项目模式打开项目仓库工作区(见「项目与 Git → 编辑器项目工作区」)。项目模式按标签页组织文件 / 变更 / 历史 / 分支 / 标签 / PR,窄屏下文件树与编辑器分屏切换,CodeMirror 6 按扩展名高亮。

## 短链接

普通内容页（不含 `/项目/` 下的项目页面）在 `contents.short_uuid` 里保存一个稳定的 8 位短码：字符集为大小写字母、数字、`-` 与 `_`（base64url，共 64 种），搜索空间 2^48。短码在内容创建时由 CSPRNG 分配并持久化，改名或修改正文都不会变化；内容列表/详情 API 会带上该字段。

整站构建输出 `/uuid/{短码}/index.html` 自动跳转页与 `/uuid/index.html` 索引页：访问前者跳到内容页真实地址，访问后者查看全部「短码 → 页面」对应关系。`/uuid/` 是保留命名空间，普通内容与 SVG 不能写入；项目页面不参与，删除或取消发布后的旧跳转页会在下次构建时清除。

## 精简版版本历史

普通文章(不含项目 Git)有单文件、单线历史的精简版版本管理,历史存在 PostgreSQL 的 `content_revisions` 表:

- 每次保存,正文或格式实际变化才落一条版本;只改路径/发布状态不产生新版本;
- 历史以行级增量存储(`content_revisions.data` 为 copy/insert/delete/replace 操作序列),不存全文快照;每 20 个增量或增量超过新正文 40% 时自动落一次全文检查点,任意版本的重建最多回放 20 个增量;
- 回滚是移动指针:直接把 `contents.rev_seq` 指向目标版本并把正文写回,不产生新版本;之后的版本仍保留在历史中,下一次保存基于移动后的指针继续延伸;
- 管理端内容页右栏是「Git」区域,内容相关的 Git 操作全部集中在这里:非必填的版本说明(提交信息)、版本列表、任意两版本的 unified diff(源文本行级比较)、版本预览、快照下载、逐行追溯与一键回滚;版本说明随编辑器的「保存」一起提交(窄屏下对应「Git」选项卡),编辑器表单只保留正文、格式与发布状态;
- API:`GET/POST /api/contents/{id}/revisions[/{seq}[/diff|/revert]]`,权限与内容写接口一致。


## 技术栈

| 层 | 选型 |
| --- | --- |
| 后端框架 | Rust + Axum + Tokio |
| 静态生成 | Askama 模板 + `build` 子命令 |
| 内容渲染 | pulldown-cmark / typst / ftml / CSS |
| 数据库 | PostgreSQL + SQLx |
| 认证 | webauthn-rs(Passkey) + totp-rs(TOTP) |
| 会话 | tower-sessions + Postgres store(schema `tower_sessions`,表 `session`) + HttpOnly/Secure/SameSite=Strict Cookie,登录后轮换会话 ID,有效期 8 小时(进程重启不掉线,超时不活动才失效) |
| 命令行 | clap |
| 管理前端 | React + TypeScript + Vite |
| 数据与表单 | 原生 fetch + React state |
| 样式 | 原生 CSS |
| 部署 | 源站 nginx 静态托管 + EdgeOne 加速回源（两者同域 `kych.net`） |
| 项目/Git | PostgreSQL Git 对象 + Git smart HTTP + LFS |

## 目录结构

```text
.
├── src/
│   ├── main.rs          # 入口与 clap 子命令分发
│   ├── config.rs        # 环境变量配置
│   ├── db.rs            # 连接池与迁移
│   ├── models.rs        # 领域模型(用户/邀请码/内容/站点设置)
│   ├── service.rs       # 数据库访问层,API 与 CLI 共用
│   ├── auth.rs          # Passkey / TOTP / 认证流程
│   ├── oauth.rs         # MCP OAuth 授权服务器
│   ├── history.rs       # 版本历史:快照、差异与回放
│   ├── render.rs        # markdown / html / typst 渲染
│   ├── svg.rs           # 上传头像的 SVG 校验
│   ├── rate.rs          # 登录/注册接口的有界内存限流
│   ├── api/             # Axum 路由与处理器(mod/content/project/auth/git)
│   ├── build.rs         # 静态站生成
│   ├── mcp.rs           # MCP Streamable HTTP 中文工具服务器（内容/项目/PR）
│   ├── project.rs       # 项目管理
│   ├── collab.rs        # 分支/PR/讨论协作
│   ├── workflow/        # 工作流执行(runner 派发、事件出箱)
│   ├── cli_cn.rs        # 中文输出格式化(CLI)
│   └── git/             # PostgreSQL Git、LFS、smart HTTP
├── plugins/             # 内置 MCP 客户端插件（dsh-mcp-kychnet）
├── templates/           # Askama 模板(layout / index / page)
├── migrations/          # SQLx 迁移(当前 0001–0025)
├── admin/               # 管理前端(独立 Vite 工程)
└── editor/              # 独立编辑器 SPA(/编辑器/,移动优先)
    └── src/project/     # 项目工作区:文件树、草稿、差异、历史、分支/标签/PR
```

## 命令行

```text
kych-net serve                          # 启动 HTTP 服务
kych-net build --out dist               # 生成静态站
kych-net build --only xef/index.html    # 只编译一页(管理端保存时调用)
kych-net db migrate                     # 执行迁移

kych-net invite create --uses 1 --expires 7d
kych-net invite list
kych-net invite revoke <code>

kych-net user create --admin          # 创建管理员并输出 TOTP 密钥
kych-net user create                  # 创建普通成员
kych-net user list
kych-net user disable <user>
kych-net user enable <user>
kych-net passkey reset <user>

kych-net gc --project <项目名>   # 清理不可达 Git 对象与孤立 LFS 文件

# Linux 受限发布与 root 备份写入
kych-net publish-static              # 从 stdin 读取发布请求,原子替换 admin/editor
kych-net backup-write --directory /opt/kych-net/backups --filename kychnet-backup.tar.gz.gpg
kych-net deploy approve --artifact-dir /opt/kych-net/server-builds \
  --request-dir /opt/kych-net/server-builds/deploy-requests \
  --approval-dir /opt/kych-net/deploy-approvals <request-id>
```

## 中文命令行

同一个二进制 `kych-net` 同时提供中英文两套命令。英文命令直接给 clap；中文命令先被翻译成英文参数，再交给同一个 clap 解析器——因此两者走完全相同的执行路径和同一个 service 层，不需要第二个二进制，也不需要在 PATH 里另找程序。

中文命令按中文语序书写，且**连写、不加空格**：

```text
kych-net 启动服务
kych-net 生成静态站到public
kych-net 创建邀请码可用三次有效期七天
kych-net 作废邀请码ABCD1234
kych-net 创建管理员爱丽丝
kych-net 创建用户爱丽丝设为管理员
kych-net 重置爱丽丝的通行密钥
```

项目只保留**用户名**这一个名字（`display_name` 已移除）；用户名支持中文、日文与 emoji，注册、用户列表和通行密钥的展示名都用它。中文不像英文靠空格分词，程序先去掉空白，再按中文短语切出命令名、数量、时长、所属与参数；支持中文数字（`三次`）、中文时长（`七天`、`永不过期`）和多种说法（`运行服务`、`撤销邀请码`、`解禁用户`）。

`kych-net --help` 打印完整帮助：上半是 clap 的英文子命令列表，下半是中文命令一览，两边共用同一份子命令定义。

### 中文名「跨越晨昏」：在服务器环境变量里设置别名

中文命令名由**服务器环境变量/初始化文件里的别名**提供，不改动二进制与源码名。最直接的是 `alias`：

| 场景 | 写入位置 | 内容 |
| --- | --- | --- |
| 所有登录用户（推荐） | 新建 `/etc/profile.d/kych-net-alias.sh` | `alias 跨越晨昏='kych-net'` |
| 单个用户 | `~/.bashrc` / `~/.zshrc` / `~/.profile` | 同上 |
| 仅当前会话 | 直接执行 | `alias 跨越晨昏='kych-net'` |

前提是 `kych-net` 所在目录已在服务器环境变量 `PATH` 里（例如装到 `/usr/local/bin`；若放在自定义目录，在同一份脚本里先加 `export PATH=/opt/kych-net:$PATH`）。重新登录后：

```bash
alias 跨越晨昏                              # 确认别名已生效
跨越晨昏 创建邀请码可用三次有效期七天
```

**一处要注意**：`alias` 是 shell 内置命令，**不是环境变量**，不会出现在 `env` 或 `systemctl show -p Environment` 里；systemd 的 `Environment=`、Docker 的 `ENV`、`/etc/environment` 这些只能设置变量的地方写不了 `alias`。服务托管与容器场景改用 PATH 目录里的**同名链接**作为命令别名，效果一样且不依赖 shell：

```bash
ln -sfn /opt/kych-net/kych-net /usr/local/bin/跨越晨昏
export PATH=/usr/local/bin:$PATH            # 通常已默认包含
```

中文解析实现在 `src/cli_cn.rs`：只依赖标准库，不新增任何依赖，内含单元测试（`cargo test cli_cn`）。它把原始参数翻译成英文参数交给 clap，不 fork 子进程，因此中文命令的启动开销与英文命令完全一致。

## 注册与登录

- 注册必须持有有效邀请码.邀请码可由 CLI 或管理员在管理前端生成,支持设置使用次数与有效期.
- 邀请码由 CSPRNG 生成、Base32 编码,长度不少于 16 字符(约 80 bit 熵).数据库只存 SHA-256 摘要与前 6 位前缀,明文仅在生成时返回一次,管理端列表不再显示完整码;作废时管理端按 ID、CLI 按完整码操作.
- 注册用户默认为普通成员;管理员通过 `kych-net user create --admin` 创建.
- 普通成员可管理内容与个人设置;邀请码、用户管理、站点设置仅管理员可见.
- 登录支持通行密钥(Passkey)与 TOTP 动态验证码,用户注册后可绑定任一或全部.
- 会话存放于 HttpOnly + Secure + SameSite Cookie,不落地到前端存储;登录或注册成功后会轮换会话 ID,避免会话固定.
- 会话记录存在 Postgres(schema `tower_sessions`,表 `session`),由 `serve` 启动时自动建表,每 5 分钟清理过期行;`kych-net db migrate` 不涉及它,但数据库角色需要有建 schema 的权限.换成集中存储后,进程重启不再让所有人掉登录,多实例也能共享会话,内存也不再随会话数无上限增长.代价是每个带 Cookie 的请求多一次按主键的会话读.
- 登录相关接口有限流(按用户名与客户端 IP 双路计数):`login/start` 每用户名 10 次/分钟、`totp/login` 每账号 5 次/15 分钟(成功即清零)、注册每 IP 10 次/分钟,超额返回 429.限流是进程内的,重启清零、多实例各自计数,要跨实例统一得换集中存储.
- 客户端 IP 默认取 TCP 对端地址;只有确实只经可信 CDN/反代进来时才设 `TRUST_PROXY_HEADERS=1`,同时用 `TRUSTED_PROXY_CIDRS` 明确列出可信回源网段.应用先验证 TCP 对端属于可信网段,再从 `X-Forwarded-For` 右向左取第一个不可信跳,客户端无法靠伪造最左跳挑选限流额度;CDN 场景应使用其官方公布的回源网段.
- 绑定 TOTP 时新密钥先进 `pending_secret`,输入正确验证码确认后才替换旧密钥;中途放弃不会把原来能用的 TOTP 打死.
- `login/start` 与 `totp/login` 的失败响应统一成同一条消息:这两个接口匿名可调,"用户不存在""账号已禁用""没绑定通行密钥"如果是可区分的,就等于在向外枚举用户名和每个人的 2FA 配置.真实原因只进日志.
- 过期的 `auth_flows` 由 `serve` 内的后台任务每 60 秒清理一次;`login_start` 每次调用都会插一行,不清理就会被匿名请求撑爆.
- 注册改为「凭证通过才落库」:`/api/auth/register` 只读校验邀请码并把用户资料暂存在认证流程里,`/api/auth/register/finish` 校验 Passkey 成功后才在一个事务内扣邀请码、建用户、存凭证.浏览器取消仪式不再消耗邀请名额,也不会留下没有凭证的孤立用户;撞用户名由唯一约束兜底.
- 修改凭证需要 step-up:`totp/setup`、`passkey/setup`、`passkey/setup/finish` 要求会话在最近一次真实认证的 5 分钟内;过期后管理端会弹窗要求输入 TOTP 或使用通行密钥重新确认,验证成功后自动重试原操作.只拿到旧 cookie 或只读到 `/api/me` 的攻击者无法把受害者的二次验证换绑到自己设备上.`totp/confirm` 不要求 step-up(pending 密钥只能由已 step-up 的 setup 产生),但每账号限 5 次/15 分钟.
- 管理员启停账号有护栏:不能禁用自己的账号,也不能禁用最后一个可用管理员(同一事务内锁行判断,并发互关时后提交者失败).`kych-net user` CLI 不受此限制,保留为应急入口.
- 请求体上限显式声明:全局 2 MiB,头像 257 KB,git 传输 256 MiB,不再依赖框架默认值.

## MCP 服务器

MCP 使用标准 **OAuth 2.1**：MCP 客户端通过动态客户端注册、授权码 + PKCE 登录 KychNet 账号，拿到短期 access token 和 refresh token。不再使用静态 Bearer token。

公网地址是 **`https://kych.net/mcp`**。

### 端点

- 资源元数据：`https://kych.net/.well-known/oauth-protected-resource`
- 授权服务器元数据：`https://kych.net/.well-known/oauth-authorization-server`
- 动态注册：`POST https://kych.net/oauth/register`
- 授权：`GET https://kych.net/oauth/authorize`
- Token：`POST https://kych.net/oauth/token`
- MCP：`https://kych.net/mcp`

### 登录

客户端第一次连 `/mcp` 会收到 `401` 和 `WWW-Authenticate: Bearer resource_metadata=...`，然后自动完成发现和注册，并打开 KychNet 授权页。授权页使用现有账号 + 动态验证码登录；登录后确认权限即可。

普通成员和管理员都可以读写 MCP；项目 Git 提交、讨论和 PR 操作使用当前登录用户作为身份。授权页只展示客户端本次申请的权限；未指定 scope 时才申请全部六项权限。当前支持读取内容、写入内容、读取项目、写入项目、读取 PR、写入 PR，写 scope 不授予管理员、部署或凭据管理能力。

### 工具

从 0.4.0 起，MCP 工具名、标题、说明以及输入/输出 JSON 字段全部使用中文。工具 schema 与返回值里都是中文键（如 `项目`、`页面路径`、`标题`、`来源分支`、`正文`、`数量`、`列表项`、`详情`）；旧英文键作为兼容别名仍可解析，但界面上不再展示。转换只在 MCP 层完成，普通管理端 HTTP API 的 JSON 结构不变。升级后需要在 MCP 客户端里重新连接以刷新工具列表和 OAuth scope。

例如「创建拉取请求」：

```json
// 输入
{ "项目": "跨越晨昏", "标题": "修复页脚", "说明": "对齐移动端", "来源分支": "feat/footer", "目标分支": "main" }
// 输出
{ "项目": "跨越晨昏", "详情": { "编号": 12, "标题": "修复页脚", "来源分支": "feat/footer", "状态": "open", "作者": "crossdark" } }
```

- 内容读取（`content:read`）：`列出站点页面`、`读取站点页面`、`搜索站点内容`、`站点信息`、`列出内容修订`、`读取内容修订`、`比较内容修订`
- 内容写入（`content:write`）：`保存站点内容`、`删除站点内容`、`回滚内容修订`
- 项目读取（`project:read`）：`列出项目`、`列出项目文件`、`读取项目文件`、`列出项目分支`、`列出项目提交`、`查看项目提交`、`比较项目分支`、`查看项目文件历史`、`列出项目讨论`、`查看项目讨论`
- 项目写入（`project:write`）：`写入项目文件`、`删除项目文件`、`创建项目分支`、`创建项目讨论`、`评论项目讨论`、`关闭项目讨论`
- PR 读取（`pr:read`）：`列出拉取请求`、`查看拉取请求`
- PR 写入（`pr:write`）：`创建拉取请求`、`评论拉取请求`、`合并拉取请求`、`关闭拉取请求`

推荐审查流程：先用 `列出项目提交` / `比较项目分支` 定位改动，再用 `查看项目提交` 或 `读取项目文件` 检查详情，最后创建 PR。页面改错时，先用 `列出内容修订` 找到序号，再 `读取内容修订` / `比较内容修订` 确认，最后才 `回滚内容修订`；回滚只移动当前指针，不产生新修订。

`保存站点内容` 的可选 `修订说明` 会写入内容历史。`删除站点内容` 默认按 HTML 页面处理，删除 CSS/SVG 时必须把 `格式` 设为 `css` / `svg`。`创建项目分支` 的来源可以是分支、标签或提交 OID；项目历史与讨论工具复用项目读写 scope，不需要新增权限。

### 客户端安装

MCP 客户端需要支持 **Streamable HTTP + OAuth**。不要给客户端配置静态 `Authorization` 头。

#### Claude Desktop

编辑：

- macOS：`~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows：`%APPDATA%\\Claude\\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "kych-net": {
      "url": "https://kych.net/mcp"
    }
  }
}
```

保存后完全退出并重启 Claude Desktop，首次连接会在浏览器打开授权页。

#### Claude Code

```bash
claude mcp add --transport http kych-net https://kych.net/mcp
```

#### Cursor

项目级 `.cursor/mcp.json`，或全局 `~/.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "kych-net": {
      "url": "https://kych.net/mcp"
    }
  }
}
```

#### VS Code / GitHub Copilot MCP

`.vscode/mcp.json`：

```json
{
  "servers": {
    "kych-net": {
      "type": "http",
      "url": "https://kych.net/mcp"
    }
  }
}
```

#### Trae

Trae 目前不原生执行 MCP OAuth，直接填远程 `url` 会得到 401。用 `mcp-remote` 作为本地 stdio 桥接，由它完成浏览器 OAuth，再把工具转给 Trae。

先确认本机有 Node.js 22+ 和 `npx`。在 Trae 的 **设置 → MCP → 手动配置** 中加入：

```json
{
  "mcpServers": {
    "kych-net": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://kych.net/mcp"]
    }
  }
}
```

也可以直接编辑全局配置：

- macOS：`~/Library/Application Support/Trae/User/mcp.json`
- Windows：`%APPDATA%\Trae\User\mcp.json`
- Linux：`~/.config/Trae/User/mcp.json`

保存后首次连接会在浏览器打开 KychNet 授权页。`mcp-remote` 会在本地缓存 token；不要额外配置 `Authorization` 头。

#### DSH / DeepSeek Harness

DSH 直接用本仓库自带的插件 `dsh-mcp-kychnet`（见 `plugins/dsh-mcp-kychnet/`）接入。
插件本身只是配置 bundle，OAuth 2.1 的全部流程交给
[`dsh-mcp-oauth-client`](https://github.com/fangzaozao/dsh-mcp-oauth-client) 完成，
因此是原生的 Streamable HTTP 连接，不需要 `mcp-remote` 之类的 stdio 桥接。

```bash
dsh plugin --profile <profile> add /absolute/path/to/plugins/dsh-mcp-kychnet
```

重启 `dsh web` 后，**设置 → 插件** 里会出现「KychNet 站点」，**设置 → MCP** 里会出现
`mcp-kychnet`。首次调用 `mcp__kych-net__*` 工具时会打开授权页；工具与上面的「工具」
一节一一对应。

不使用插件、直接写 Cordis overlay 时，把下面的 `insert` 合并到
`$DSH_HOME/profiles/<name>/cordis.patch.yml`（只对该 profile 生效），或
`$DSH_HOME/cordis.patch.yml`（本机所有 profile 生效）：

```yaml
- insert:
    - id: mcp-kychnet
      name: dsh-mcp-oauth-client
      config:
        entryId: mcp-kychnet
        manager: false
        serverName: kych-net
        transport: streamable-http
        resourceUrl: https://kych.net/mcp
        authType: oauth
        scope: content:read content:write project:read project:write pr:read pr:write
```

> 老版本 DSH 如果既没有 bundle 支持也没有带 OAuth 的 MCP 客户端，才需要退回
> `npx -y mcp-remote https://kych.net/mcp` 的 stdio 桥接。桥接只解决 OAuth，不改变
> KychNet 的权限模型；登录用户仍然是 Git 提交身份。

### 自检

未带 token 请求 `/mcp`，应得到 401 和发现地址：

```bash
curl -i https://kych.net/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream"
```

也可以直接检查元数据：

```bash
curl -sS https://kych.net/.well-known/oauth-protected-resource
curl -sS https://kych.net/.well-known/oauth-authorization-server
```

### 故障排查

- `401`：还没有完成 OAuth，或 access token 过期；客户端应自动刷新；
- `403`：请求 `Host` 不是 `kych.net`/localhost，或反向代理未正确传 Host；
- `404`：路径不是 `/mcp`，或 nginx 未转发；
- 客户端只支持 stdio：当前服务是 Streamable HTTP，需要支持远程 HTTP MCP 的客户端。

### 撤销授权

撤销某个用户的全部 MCP 授权：

```sql
DELETE FROM oauth_tokens WHERE user_id = '<用户 UUID>';
```

撤销所有 MCP 授权：

```sql
DELETE FROM oauth_tokens;
```

access token 一小时内自然过期；refresh token 最长 30 天。数据库迁移 `0012_oauth` 创建客户端、授权码和 token 表。

## 项目与 Git

- 项目管理在管理端「项目」页,数据落在 PostgreSQL 的 Git 表和 `LFS_ROOT` 文件目录;
- 仓库地址:`https://kych.net/git/<项目 slug>.git`;
- Git smart HTTP 和 LFS 都通过 `kych.net` 的 nginx `/git/` 反代;
- 匿名可以 clone 公开仓库,写操作可用 Git token 或登录会话;
- git smart HTTP 协议版本 v2(/git/ls-refs 等 v2 组接口,serve、info/refs 与导出为 v1 回退);runner 对内容仓库的写走登录会话,规则与匿名读、LFS 内容、代码归档只读一致;
- 归档为管理员或项目创建者专属操作,普通登录用户不能归档他人项目;
- 隐藏(hidden)与归档相互独立:隐藏项目只是不参与 `snapshots()` 的静态站点构建(页面、项目图标、`/项目/` 索引都不生成,整站重建时旧产物随 `/项目/` 目录一起清掉),Git 匿名 clone/推送、Git token、MCP 读写、管理端列表、编辑器与工作流等其它能力全部照旧;隐藏同为管理员或项目创建者专属操作,迁移 `0024_project_hidden` 增加 `projects.hidden` 列(默认 false,存量项目可见);
- 管理端「项目」页可以从外部仓库克隆导入:填仓库地址(可自动带出项目名)、描述与可选分支,服务端走 Git smart HTTP v0 拉全量 pack,对象、分支与提交历史一并落库,不依赖系统 git 或 libgit2;
- 导入只接受 http/https 公开仓库,地址里不能带账号密码、查询串或锚点;目标必须是公网地址,禁止重定向(避免 SSRF 与 302 绕过校验),内网自建 Git 服务器需显式设置 `KYCHNET_IMPORT_ALLOW_PRIVATE=1`;
- 导入上限:30 个分支、10 万个对象、5000 个提交、单个 pack 128 MiB,按用户与 IP 各限流 5 次 / 10 分钟;历史里含二进制文件的仓库会被拒(站内 Git 只存 UTF-8 文本),校验在写库前完成,失败不留半个项目;
- 创建项目时可选一个站内项目作为模板:新项目按浅克隆语义只复制模板默认分支的最新文件快照,并生成一条无父提交(提交信息记「从模板「x」创建」),不携带模板的提交历史;默认分支名沿用模板,模板已归档或尚无提交时拒绝创建;模板里的 LFS 指针会连同 `lfs_objects` 索引与内容一起复制,内容用硬链接零拷贝共享(跨文件系统退回字节复制),两个项目各自持有链接,删除其一不影响另一个;模板缺 LFS 内容时直接拒绝创建,创建失败会清掉已链接的文件,不留孤立目录;
- 已知限制:协议 v0 浅克隆(`--depth`)修复待 PR 发布,命令行 git 与 v2 客户端不受影响;
- 迁移 `0009_projects` / `0010_lfs` 创建项目、对象、refs、commits、PR、讨论与 LFS 索引;
- `kych-net gc --project <slug>` 清理不可达对象。

### 编辑器项目工作区

`/编辑器/` 的「项目」模式提供一套移动优先的 Git 工作区,面向不想装 Git 客户端、直接在浏览器里改仓库文件的场景。站内仓库没有磁盘工作树,前端把未提交的改动按「项目 + ref」分桶存进 localStorage 模拟暂存区,提交时一次性走 `commit_project_changes` 写一个 commit;提交成功后清掉对应路径的本地草稿。深链为 `?project=<id>&ref=<ref>&file=<path>&tab=<tab>`(原有 `?page=<id>` 页面深链不变)。

工作区按六个标签页组织:文件(懒加载单层目录树 + 单文件编辑 + 本地行级 diff + 文件历史 + 逐行 blame)、变更(勾选暂存 / 放弃草稿 / 批量提交)、历史(分页提交列表 + 提交详情差异 + 还原 + 从提交建分支)、分支(切换 / 新建 / 删除 / 两 ref 比较 / 合并 / 重置 / clone 地址)、标签(轻量与附注标签的增删、按标签浏览)、PR(列表 / 创建 / 评论 / 合并 / 关闭 / 冲突差异)。

只读与可写严格区分:**只有分支名可写**;标签名、40 位 commit OID、`refs/heads/…` / `refs/tags/…` 都作为只读版本入口,用于浏览历史版本而不误改 ref。所有读接口统一走 `project::resolve_read_ref()`:支持短分支 / 标签名、完整 ref、OID,附注标签经 `store::peel_to_commit()` 逐层剥到 commit;`/git/<项目>/tree|file|archive` 的文件树接口也复用它,因此 worktree 通道同样能按标签和 OID 读取。

本次为编辑器补齐的后端能力(全部复用现有 service 层,不引入新依赖):

| 能力 | 说明 |
| --- | --- |
| 附注标签 | `git::object::encode_tag()` 生成标准 tag 对象,`create_tag()` 写 `refs/tags/…`;`list_tags()` / `delete_tag()` 配套。轻量标签直接指 commit |
| 分支合并 | `collab::merge_branches()` 复用 `merge_base()` / `merged_tree()` / `three_way_merge()`:快进移 ref,非快进生成双亲 merge commit,冲突时整单失败不动目标分支 |
| 分支重置 | `project::reset_branch()` 等价 `reset --hard` 但只移动分支 ref(不碰工作树):默认只允许重置到当前分支历史内的提交,`force` 才允许任意 ref |
| 文件历史 | `file_history()` 沿第一父链逐对比较 tree 里的 blob OID,不依赖 `git_commit_paths` 索引,外部导入与 push 上来的提交同样能查 |
| 逐行 blame | `blame()` 用现有 `similar = "2"` 的 `TextDiff` / `DiffOp`,按相邻版本行级 diff 把当前行映射回父版本,新出现的行归属当前 commit;有字节 / 行数 / 回溯提交数上限,超限返回 `truncated` |

合并与重置若改变了默认分支,与管理端写文件一致会触发一次 `build_ctl.build_all()` 重建静态站。

新增 API(均要求登录会话,权限与既有 `/api/projects/{id}/*` 一致):

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/projects/{id}/refs?ref=` | 一次性取分支、标签、默认分支、当前 ref 与 head OID |
| `GET` / `POST` | `/api/projects/{id}/tags` | 标签列表 / 创建(带 `message` 为附注标签) |
| `DELETE` | `/api/projects/{id}/tags/{*name}` | 删除标签(支持含 `/` 的标签名) |
| `POST` | `/api/projects/{id}/merge` | 分支合并 `{ source, target?, message? }` |
| `POST` | `/api/projects/{id}/reset` | 分支重置 `{ ref, commit, force? }` |
| `GET` | `/api/projects/{id}/file-history?ref=&path=&limit=` | 单文件提交历史 |
| `GET` | `/api/projects/{id}/blame?ref=&path=` | 单文件逐行追溯 |

`GET /api/projects/{id}` 的返回值同时补上了 `tags`。前端统一通过 `admin/src/api.ts` 发请求(`ProjectRefs` / `TagInfo` / `MergeResult` / `ResetResult` / `FileHistoryEntry` / `BlameResult` 等类型也在此定义),编辑器经 `@admin` 别名复用,见 [deploy/README.md](deploy/README.md)。

### Git over SSH

后端可另起一个内建 SSH 服务端（russh 实现），复用 smart HTTP 同一套协议层与 PostgreSQL 对象存储，磁盘上不产生裸仓库，也不需要系统账号：

```bash
# .env / 环境变量：显式配置才启动；未设置时行为与升级前完全一致
SSH_BIND=0.0.0.0:2222        # 监听地址，与系统 sshd（登录 22 端口）互不相干
SSH_HOST_KEY=ssh_host_ed25519_key   # 主机私钥路径，首次启动自动生成（0600）
```

使用流程：

1. 管理端（或 `POST /api/ssh-keys`）登记 OpenSSH 公钥，公钥指纹唯一，可被多个账号同时持有校验；
2. `git clone ssh://git@git.kych.net:2222/<项目 slug>.git`，URL 里的用户名随意（认证只认公钥指纹）；
3. 推拉权限与 HTTP 侧一致：登录用户可读写，禁用账号一律拒绝。

实现要点：认证只认公钥、密码登录一律拒绝；协议版本由客户端 `GIT_PROTOCOL=version=2` env 请求协商（等价 sshd 的 AcceptEnv）；v0 fetch 为有状态会话（多轮 want/have/done 累积后走 `upload_pack_request`），v0 push 纯删除时立即回 report（不读 pack、不等 EOF），其余读到客户端关写端再整体解析；会话错误以 pkt-line `ERR` 送达客户端。


## 开发

```bash
# 后端
cp .env.example .env        # DATABASE_URL / ADMIN_ORIGIN / WEBAUTHN_RP_ID / WEBAUTHN_ORIGIN
cargo run -- db migrate
cargo run -- serve

# 生成静态站
cargo run -- build --out dist

# 管理前端
cd admin && pnpm install && cp .env.example .env && pnpm dev
```

开发时 `VITE_API_BASE_URL` 留空,`/api` 由 vite 代理转发到后端。生产构建由 CI 固定注入完整 origin `https://kych.net`(与管理端同域),避免把开发期代理行为带进产物;后端 CORS 与写接口 Origin 白名单均以 `ADMIN_ORIGIN` 为准。

## 构建与部署

1. [.github/workflows/build.yml](.github/workflows/build.yml) 在 push、PR 和手动触发时运行测试,并编译 Linux 二进制;推送 `v*` 标签时自动创建 Release.
   - `x86_64-unknown-linux-gnu`:依赖系统 glibc,在 Ubuntu 26.04 x86-64 runner 上构建并打包发布.
   - **服务器直接编译**：「站点设置 → 前后端构建与部署」可由管理员在重新验证身份后,从站内 KychNet 仓库最新 `main` 的同一完整提交构建 Rust 后端、admin 和 editor.源码从 Git 对象存储导出到隔离快照,不再读取手工源码目录;后端使用 `cargo build --release --locked --jobs 1 --target <本机平台>`,前端使用 Node 22、pnpm 10 执行 frozen install 与生产构建.`SERVER_BUILD_PROJECT` 指定仓库 slug,`SERVER_BUILD_CARGO` / `SERVER_BUILD_RUSTC` / `SERVER_BUILD_NODE` / `SERVER_BUILD_PNPM` 指定共享工具链;`CARGO_HOME`、`RUSTUP_HOME`、`CARGO_TARGET_DIR` 与 pnpm store 应放在服务账号可访问且不在 `ProtectHome` 范围内的共享路径.`SERVER_BUILD_TIMEOUT_SECS` 控制超时(默认 3600 秒).同一时刻只允许一次构建,失败保留上一次成功产物;构建子进程不继承 `DATABASE_URL` 等业务凭据.由于 Cargo 与前端构建会执行源码中的代码,只应把受信任的仓库开放给此功能.
   - **编译后提交部署批准**：安装 `deploy/systemd/` 中的部署器并设置 `SERVER_BUILD_AUTO_DEPLOY=1` 后,构建成功只会提交请求;root 核对产物并使用 `kych-net deploy approve` 保存批准快照后,独立 root oneshot 才原子发布后端、admin 和 editor,重启服务并轮询 `/api/health`,失败自动恢复旧版本.批准目录由 root 独占,服务账号不能改写批准快照或部署结果;回滚失败时分别保留批准快照和原始请求供人工恢复.详见 [deploy/README.md](deploy/README.md) 的信任边界.
2. 管理端保存内容后会自动编译当前页(改路径时同时删除旧产物);「站点设置 → 整站重建」或 `kych-net build --out dist` 重建全站.Typst 页面同时产出 `.pdf`.构建先在输出目录的同级暂存目录复制旧产物、渲染并写入新文件,全部成功后才原子发布;失败会丢弃暂存目录并保留上一份完整站点.暂存目录的父目录必须对服务账号可写.
3. 内容站产物与管理端产物由源站 nginx 直接托管:生产环境内容站为 `/opt/kych-net/content/dist/`,管理端为 `/opt/kych-admin/`(见 [deploy/README.md](deploy/README.md)).EdgeOne 只做加速回源,不再依赖 Pages.管理端和编辑器通过 Rust `publish-static` 从可信 stdin 请求读取目标目录与暂存目录,校验路径、所有权和符号链接后原子替换目录,不再由 shell 调用 Python.
4. 服务器 nginx 把 `/api/`、`/git/`、`/mcp` 等后端路径反代到 `127.0.0.1:8080`;主域 `kych.net` 直接接入 EdgeOne,回源 HOST/SNI 均为 `kych.net`,复用主域证书(旧入口 `eo.kych.net` 的 vhost 现仅作 301 兼容跳转).
5. 项目 Git 对象存 PostgreSQL,LFS 文件存 `LFS_ROOT`;systemd 需要该目录的写权限.对象内容按 zlib 压缩后入库(不足 256 字节或压不动的存原样),`size` 列记原始长度;历史对象用 `kych-net db compress` 补齐压缩,可重复执行.迁移 `0020` 把 `git_objects.data` 设为 `STORAGE EXTERNAL`:保留行外存储,关掉 PostgreSQL 对已压缩 bytea 的 pglz 二次压缩;只影响新写入或被重写的行,需要一次性重写可执行 `VACUUM FULL git_objects`.push、导入与模板复制都把 pack 解析/组装、delta 还原与压缩挪到写事务外(CPU 密集部分走 `spawn_blocking`),事务内只做一次批量 INSERT,持锁时间不再随对象数线性增长.`kych-net db compress` 同样按 `(project_id, oid)` 游标分页、每批 500 行一次 `unnest` 批量 UPDATE,并在 SQL 层滤掉不足 256 字节的行,重复执行不再反复扫描小对象;批量 UPDATE 会留下 TOAST 死元组,需在运维窗口执行 `VACUUM FULL git_objects` 才能回收磁盘空间(会锁表),命令输出会给出提示.
6. upload-pack 按 512 个对象一批增量组包:`PackBuilder` 直接把库里已压缩的 zlib 字节写进 pack,blob 不再解压 / 二次压缩,commit、tree、tag 的解析与组包放到 `spawn_blocking`;内存从「全部对象 + 完整 pack」降到「一批对象 + 完整 pack」.祖先快进校验与 REF_DELTA 基准查询也由逐条 SELECT 改为批量取.
7. 全量 clone 的 pack 结果按「项目 + want 集合」缓存在进程内(上限 64 MiB,按插入顺序淘汰).只缓存无 have / 无 shallow / 无 filter 的干净全量 clone,增量 fetch 与浅克隆仍实时组装;ref 变更时 `store::set_ref` / `delete_ref` 立即失效该项目缓存.Git 对象按内容寻址,缓存里的 pack 内容不会陈旧,失效主要用于控制内存;缓存是进程内的,多实例部署各自持有一份.本地 1.4 万对象仓库实测:全量 clone 冷启动约 2.0 s、缓存命中约 0.25 s.
8. 可选的**磁盘 Git 对象后端**:默认 `GIT_OBJECT_BACKEND=pg`,行为与升级前完全一致,不产生任何磁盘目录.显式设为 `disk` 并配置 `GIT_ROOT` 后,push / 导入 / 模板复制会**双写**——PG 保留 `git_objects` 行,同时把对象编成标准 packfile v2 + `.idx` v2 落到 `$GIT_ROOT/<project_id>/objects/pack/`.格式与 Git 完全兼容(`git verify-pack` / `git cat-file` / `git fsck` 可直接读),跨版本冗余用自研 OFS_DELTA 差掉(窗口 50、最大链深 50).
   - **一致性顺序**:磁盘 pack 原子落盘 → PG 事务提交 refs / 元数据.PG 失败只会留下不可达的孤儿 pack(repack 可清),反过来会产生无法恢复的悬空引用.写路径全部收敛在 `store::insert_prepared`,读路径收敛在 `get_object` / `get_objects_raw` 的 miss 回退;refs、提交索引、PR 等元数据始终留在 PG 作唯一权威,`pg_advisory_xact_lock` 不变.
   - **切换到 S3**:`kych-net db offload --project <slug>` 先把 PG 全量对象导出成一个全量 pack 并写好 `FULL` 标记(此时 PG 仍保留全量字节,是双写观察期);确认稳定后加 `--drop-cold`,只保留默认分支 tip 的单棵快照作热缓存,冷行删除后读路径自动回退到磁盘.模板浅克隆复制的正是 tip 快照,所以 `project.rs` 那套纯 SQL `INSERT ... SELECT` 无需改动.回滚把 pack 解回 PG 即可.
   - **全量 clone**:`FULL` 标记存在且请求是无 have / 无 shallow / 无 filter 的干净全量 clone 时,直接把磁盘 pack 字节发出,跳过对象图遍历与组包;ref 变更会清掉标记,增量 fetch 仍走 want/have 协商.
   - **必须 repack**:每次 push 写的 pack 自包含,OFS_DELTA 只能引用本 pack 内的偏移,历史版本链被切断后压缩率会持续退化(本地 1.4 万对象实测:1 个 pack 1.59 MiB,256 个 pack 5.08 MiB).低峰期跑 `kych-net db repack --project <slug>` 合并成单 pack;`--prune` 额外只保留 refs 可达对象(同样保护排队中的工作流快照).`db offload` / `db repack` 是低频运维命令,只提供英文形式.
   - **自动 offload**:`GIT_OBJECT_BACKEND=disk` 时,serve 后台任务默认每小时扫描一次,PG 对象行数超过 `GIT_OFFLOAD_MIN_OBJECTS`(默认 5000,设 0 禁用)的项目自动执行 offload + 删冷行——大仓库的早期历史自动进磁盘,PG 只留默认分支 tip 热缓存,无需人工跑运维命令;扫描间隔可用 `GIT_OFFLOAD_INTERVAL_SECS` 调整.删行范围限定在本轮已写入磁盘 pack 的对象,与并发 push 无竞态.
   - 本地 `kych_test` 的 14,219 对象仓库实测:`.pack` 1,670,264 B + `.idx` 399,204 B = 1.974 MiB,PG 热缓存 143 行 0.500 MiB,**合计 2.474 MiB**,相比当前逐对象 zlib 的 9.03 MiB 省 72.6%;`git verify-pack` 校验通过,13,973 / 14,219 个对象编成 delta,抽查 200 个对象与 PG 逐字节一致.
   - 代价:磁盘成为对象字节的唯一副本,必须与 PG 在同一时间点备份;多实例部署需要共享磁盘或按 `project_id` 粘滞路由.单仓库不到几十 MiB 时不建议启用.

## 约定

- 内容以数据库为唯一事实源,构建直接读库,不调用线上 API.
- 站点名称、图标、顶栏导航、ICP 备案号与公安联网备案号存于 `site_settings`,由管理端编辑,构建时读取;备案字段缺省为空,兼容升级前已保存的设置 JSON.
- 内容路径允许嵌套目录,路径段只允许 Unicode 字母/数字、`-` `_`;目录主页必须显式写出文件名,例如 `/xef/index` 归一化为 `xef/index.html`;不再接受 `/xef/`.页面可写 `/reff/93df/l.html`,也可写 `.md/.typ/.wj` 由扩展名决定格式,但最终都输出 `.html`,同一路径只保留一条.`/api` 与 `/css` 保留;`index.html` 固定为网站主页,可编辑不可删除.路径总长上限 512 字节、单段上限 200 字节;链接中的非 ASCII 路径段按 `%XX` 编码,磁盘文件名保持原始 UTF-8.
- 自定义 CSS 使用 CSS 格式,路径必须写成 `/css/theme` 或 `/css/theme.css`,输出 `css/theme.css`;页面要在正文最前面显式声明才会加载:
  ```text
  ---
  css: /css/theme.css, /css/wikidot.css
  ---
  ```
  只有声明了 `css:` 的页面才会生成对应的 `<link rel="stylesheet">`;CSS 文件本身不会出现在内容站目录树里.
- 技术栈中的内容渲染包含 pulldown-cmark、Typst、ftml;管理端和技术栈表不再单独维护 CSS 项.
- 模板与 API 共用同一套领域模型,避免两端口径漂移.
- Typst 在当前进程内编译,由 `VirtualPath::resolve(root)` 加 canonicalize 双重校验把文件读取限制在 `CONTENT_ROOT` 内,避免内容作者通过 `#include` 读到构建机上的任意文件;父目录校验之外还会对目标文件本身做 `symlink_metadata` 判断,内容目录里的符号链接一律拒绝(否则 `link.png -> /etc/passwd` 会被 `fs::read` 跟进去).生产仍建议放进断网容器并加 CPU/内存限额,构建机上的 `.env` 与云凭据不要落在可读目录.
- Wikidot 由 [ftml](https://docs.rs/ftml) 渲染,`[[include]]` 在构建时从数据库预取 Wikidot 页面并限制 8 层递归;`ftml` 是 AGPL-3.0,因此本项目也按 AGPL-3.0 分发,见 `LICENSE`.
- Typst/Wikidot 编译产物按内容哈希缓存在输出目录同级的 `.kychnet-render-cache/`(键覆盖正文、项目文件快照、内容目录磁盘快照与 include 集合),整站重建只重编变化的页面;每轮构建结束清理未使用条目.渲染在 `spawn_blocking` 里有界并行(上限 4),不再阻塞 tokio 工作线程.
- 静态产物保持平台中立:只用相对路径、不写死域名,重定向与 404 由 nginx 配置.
- 静态资源使用哈希文件名并长缓存,HTML 短缓存;压缩交给 CDN.
