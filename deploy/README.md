# 前端部署（kych.net）

内容站、管理端与后端接口合并在**主域 `kych.net`** 下，由 EdgeOne 加速、源站 nginx 直接托管：

```
https://kych.net/        → /opt/kych-net/content/dist   内容站（后端 build 产出）
https://kych.net/管理/   → /opt/kych-admin      管理端 SPA（全栈构建或 GitHub Actions 发布）
https://kych.net/编辑器/ → /opt/kych-editor     独立编辑器 SPA（全栈构建或 GitHub Actions 发布）
https://kych.net/api/…   → 127.0.0.1:8080      后端接口（同源，不再是独立子域）
```

EdgeOne 只做加速回源，静态文件全部由源站 nginx 托管。旧入口
`eo.kych.net`、`c.kych.net`、`m.kych.net` 已停用：2026-11-13 实测公网 DNS
均为 NXDOMAIN，记录已删除。

## DNS 与子域现状

2026-11-28 公网检查结果：

| 名称 | 记录 | 值 | 说明 |
| --- | --- | --- | --- |
| `kych.net` | CNAME | `kych.net.eo.dnse0.com` | 主域接入 EdgeOne，递归返回 EO 节点 A 记录 |
| `git.kych.net` | CNAME | `<源站IPv6>` | 仅供 Git SSH：2222；HTTPS 证书未覆盖此域名 |
| `eo` / `c` / `m` / `api.kych.net` / `www.kych.net` | — | 无记录（NXDOMAIN） | 历史入口，已删除 |

`git.kych.net` 的文档入口是 SSH，不需要 HTTPS；源站证书 SAN 不含该域名，
直连 `https://git.kych.net/git/` 会证书不匹配且返回 404。若将来提供 Git HTTPS，
必须先给源站证书加入该 SAN，并配置对应 nginx vhost，不能只改 DNS。

权威 DNS 仍在 DNSPod（`phecda.dnspod.net` / `hospital.dnspod.net`），
所以域名记录要在 DNSPod 改，EO 侧只管加速与回源配置。

## 回源与证书

主域直接接入 EO 后，不再需要为子域单独签证书，也不再需要拆 HOST/SNI：

| 配置 | 值 | 作用 |
| --- | --- | --- |
| 边缘证书 | EO 托管（免费证书自动申请/续期） | 浏览器 → EO 的 HTTPS |
| 回源地址 | `<源站IP>:443` | EO → 源站 nginx |
| 回源 HOST / SNI | `kych.net` | nginx 按它选证书与 vhost，复用主域那张 Let's Encrypt 证书 |

实测源站行为（SNI 固定 `kych.net`）：

| 回源 Host | 结果 |
| --- | --- |
| `kych.net` | `200`，内容站首页，`Cache-Control: no-cache` |
| `eo.kych.net` | `301` → `https://kych.net/`（旧 vhost 仅作兼容跳转） |

也就是说源站现在由 `kych.net` vhost 同时托管内容站、管理端并反代后端路径，
回源 HOST 必须填 `kych.net`。请仍与 EO 控制台的回源配置核对一次——
旧方案曾用「SNI=`kych.net` + HOST=`eo.kych.net`」复用证书，那个组合现在会
命中 301，导致回源重定向循环。

自检命令（绕过 EO 直连源站）：

```bash
printf 'GET / HTTP/1.1\r\nHost: kych.net\r\nConnection: close\r\n\r\n' \
  | openssl s_client -quiet -connect <源站IP>:443 -servername kych.net
```

## 管理端的子路径

管理端挂在 `/管理/`（中文路径）。两点必须注意：

1. `admin/vite.config.ts` 的 `base` 必须是 `/管理/`，否则资源会去请求内容站的 `/assets/`
2. nginx 的 `location ^~ /管理/` 必须带 `^~`，否则 `/管理/assets/*.js` 会被内容站的
   `\.js$` 正则 location 抢走，管理端所有 chunk 404

浏览器把 `/管理/` 编码成 `/%E7%AE%A1%E7%90%86/` 发出，nginx 解码后再匹配 location，
所以配置里直接写中文即可。

## 独立编辑器的子路径

移动优先的独立编辑器挂在 `/编辑器/`，与管理端同构（`editor/vite.config.ts` 的
`base` 默认 `/编辑器/`，nginx `location ^~ /编辑器/` alias 到 `/opt/kych-editor/`，
深链接回退 `/编辑器/index.html`，assets 长缓存、入口 no-cache）。三点注意：

1. 编辑器通过 `@admin` 别名复用 `admin/src` 的 `api.ts` / `CodeEditor.tsx` /
   `editorCompletions.ts`，**不是**独立复制一份。这些共享文件改动会同时触发
   管理端与编辑器两条流水线。
2. 编辑器构建（`tsc --noEmit`）会编译上述 admin 源文件，它们的 bare import 按
   node 解析落到 `admin/node_modules`。因此 [deploy-editor.yml](../.github/workflows/deploy-editor.yml)
   在构建前**先装 admin 依赖、再装 editor 依赖**，只装 editor 会报「Cannot find module」。
3. 编辑器与管理端共用同一部署账号与 `DEPLOY_HOST` / `DEPLOY_USER` / `DEPLOY_SSH_KEY`，
   目标目录固定写死 `/opt/kych-editor/`（非敏感，无需新增 secret）。
4. 编辑器的「项目」工作区(`editor/src/project/`)依赖后端新增的
   `/api/projects/{id}/refs|tags|merge|reset|file-history|blame` 等路由，以及
   `GET /api/projects/{id}` 返回值里的 `tags` 字段。**这些前端必须与后端同批上线**：
   前端先发而后端未升级时，项目工作区会在拉取引用概览时报错；后端升级不影响
   旧前端。共享的 `admin/src/api.ts` 已在触发路径里，改动它会同时重建管理端与编辑器。

## 服务器侧一次性准备

```bash
# 部署专用账号：仅允许通过受限 sudo 调用 Rust 原子发布器
useradd -m -s /bin/bash deploy-admin
install -d -m 700 -o deploy-admin -g deploy-admin /home/deploy-admin/.ssh
install -d -m 755 -o root -g root /opt/kych-admin /opt/kych-editor
# sticky 暂存区允许部署账号创建本次运行目录，但不能替换或删除他人的目录
install -d -m 1777 -o root -g root /opt/kych-releases
install -m 440 deploy/sudoers-kychnet-static /etc/sudoers.d/kychnet-static
visudo -cf /etc/sudoers.d/kychnet-static
# 先安装支持 publish-static 与 backup-write 的 /opt/kych-net/kych-net，再使用上述授权。
# 把 CI 公钥写入 authorized_keys（chmod 600）

# nginx（先装统一安全头 snippet，再装本目录 kychnet.conf）
install -d -m 755 /etc/nginx/snippets
install -m 644 deploy/nginx/kychnet-security-headers.conf /etc/nginx/snippets/kychnet-security-headers.conf
install -m 644 deploy/nginx/kychnet.conf /etc/nginx/conf.d/kychnet.conf
nginx -t && systemctl reload nginx
```

> `deploy/nginx/kychnet.conf` 与当前主域架构一致：`kych.net` vhost 同时托管
> 内容站、管理端、编辑器，并把 `/api/`、`/git/`、`/mcp`、`/oauth/`、
> `/.well-known/oauth-*` 反代到 `127.0.0.1:8080`；历史 `eo.kych.net` vhost
> 仅作兼容跳转，当前 DNS 检查未发现 `eo` 或 `www` 记录。旧文件
> `kychnet-eo.conf` 已删除。
> 若服务器上还有历史遗留的同名旧配置，先移除再安装，避免 vhost 冲突。

## 历史：域名切换脚本

`deploy/switch-to-eo.sh` 是当初从 `c.kych.net` / `m.kych.net` 切到
`eo.kych.net` 的一次性脚本，会把 `.env` 的 `SITE_URL` / `ADMIN_ORIGIN` /
`WEBAUTHN_ORIGIN` 写成 `https://eo.kych.net`，然后重启后端、重建内容站。

**该域名已停用，不要再执行此脚本**：`ADMIN_ORIGIN` 是 CORS 与写接口
Origin 白名单的等值比较基准，写成已停用的域名会让管理端登录与所有写请求
立刻失败。当前正确值是 `https://kych.net`。脚本仅作历史记录保留。

重建内容站必须在 `/opt/kych-net` 目录下执行，配置靠 `dotenvy` 读当前目录的 `.env`。

## 环境变量（后端）

| 变量 | 值 | 说明 |
| --- | --- | --- |
| `SITE_URL` | `https://kych.net` | 内容站的对外地址，决定 canonical 与「前往内容端」链接 |
| `BUILD_OUT_DIR` | `/opt/kych-net/content/dist` | 生产内容站输出目录；必须位于服务账号可写的父目录内 |
| `ADMIN_ORIGIN` | `https://kych.net` | 管理端的 **origin**。CORS 与写接口的 Origin 白名单拿它做等值比较，**必须纯 scheme://host，不能带路径** |
| `ADMIN_URL` | `https://kych.net/管理/`（可省略） | 页面里「管理端」按钮的地址，允许带子路径；缺省由 `ADMIN_ORIGIN` 拼出 `/管理/` |
| `WEBAUTHN_ORIGIN` | `https://kych.net` | WebAuthn 校验的 origin |
| `WEBAUTHN_RP_ID` | `kych.net` | 通行密钥的绑定域，不要写成子域 |
| `SERVER_BUILD_PROJECT` | `KychNet` | 默认站内源码仓库 slug；站点设置可覆盖，分支缺省为 `main` |
| `SERVER_BUILD_WORK_DIR` | `/opt/kych-net/server-build-worktrees` | 所选提交的私有隔离快照目录，构建结束自动删除 |
| `SERVER_BUILD_OUT_DIR` | `/opt/kych-net/server-builds` | 前后端产物与部署请求目录 |
| `SERVER_BUILD_RESULT_DIR` | `/opt/kych-net/deploy-results` | root 所有、服务账号只读的部署结果目录 |
| `SERVER_BUILD_CARGO` | `/opt/kych-net/rust/cargo/bin/cargo` | 服务账号可访问的 cargo 绝对路径 |
| `SERVER_BUILD_RUSTC` | `/opt/kych-net/rust/cargo/bin/rustc` | 服务账号可访问的 rustc 绝对路径 |
| `SERVER_BUILD_NODE` | `/opt/kych-node/bin/node` | Node 22 绝对路径 |
| `SERVER_BUILD_PNPM` | `/opt/kych-node/bin/pnpm10` | pnpm 10 绝对路径 |
| `SERVER_BUILD_PNPM_STORE_DIR` | `/opt/kych-node/pnpm-store` | 服务账号可写的 pnpm 共享缓存 |
| `CARGO_HOME` | `/opt/kych-net/rust/cargo` | 共享 Cargo 缓存，必须允许服务账号写入 |
| `RUSTUP_HOME` | `/opt/kych-net/rust/rustup` | 共享 Rust 工具链，root 所有、服务账号可读 |
| `CARGO_TARGET_DIR` | `/opt/kych-net/rust/target` | 共享构建目录，必须允许服务账号写入 |
| `SERVER_BUILD_TIMEOUT_SECS` | `3600` | 单次前后端构建超时，允许 60–86400 秒 |
| `SERVER_BUILD_AUTO_DEPLOY` | `0` | 改为 `1` 后构建成功即提交部署批准请求；root 批准前不会替换线上产物 |
| `SERVER_BUILD_DEPLOY_TIMEOUT_SECS` | `180` | 等待结果的提醒超时；超时后仍保持排队并继续轮询，不中断 root 批准或部署 |
| `TRUST_PROXY_HEADERS` | `0` | 改为 `1` 后按可信网段解析 `X-Forwarded-For`；开启时必须同时配置 `TRUSTED_PROXY_CIDRS`，否则服务拒绝启动 |
| `TRUSTED_PROXY_CIDRS` | 无 | 逗号分隔的可信代理 CIDR，例如 `127.0.0.0/8,::1/128`；经 CDN 回源时还必须加入其官方公布的回源网段 |
| `GIT_OFFLOAD_MIN_OBJECTS` | `5000` | PG 对象数门槛；设为 `0` 关闭整个自动 offload/合并 |
| `GIT_OFFLOAD_MIN_PACKS` | `32` | pack 数达到该值时合并为全量 pack；`0` 禁用此项 |
| `GIT_OFFLOAD_MIN_PACK_BYTES` | `268435456` | pack 与 idx 总字节数门槛；`0` 禁用此项 |
| `GIT_OFFLOAD_INTERVAL_SECS` | `3600` | 自动扫描间隔，最小 60 秒 |

`ADMIN_ORIGIN` 与 `ADMIN_URL` 分开是必要的：前者参与等值比较，一旦带上 `/管理/`
就再也匹配不上浏览器发来的 `Origin: https://kych.net`，会导致所有写请求被拒。

> `.env.example` 与 `src/config.rs` 的 `SITE_URL` / `ADMIN_ORIGIN` /
> `WEBAUTHN_ORIGIN` 默认值均已同步为 `https://kych.net`；生产环境仍应在 `.env`
> 中显式配置，避免后续默认值变化影响部署。

## 内容站构建目录

生产环境固定使用 `/opt/kych-net/content/dist`，nginx 的 `root` 与后端
`BUILD_OUT_DIR` 必须一致。不能把输出目录放在 `/opt/kych-net/dist`：构建会在输出
目录的**父目录**创建 `.dist.build-*` 暂存目录，而 `ProtectSystem=strict` 下
`/opt/kych-net` 根目录不可写；`/opt/kych-net/content` 已在 `ReadWritePaths` 中且由
服务账号所有。`deploy/systemd/kych-net.service` 已固定该环境变量，新安装无需再写
drop-in；已有服务可通过 `/etc/systemd/system/kych-net.service.d/build-output.conf`
覆盖：

```ini
[Service]
ExecStart=
ExecStart=/usr/bin/env BUILD_OUT_DIR=/opt/kych-net/content/dist /opt/kych-net/kych-net serve
```

`EnvironmentFile=` 的值会覆盖普通 `Environment=`，因此必须重置 `ExecStart` 并由
`/usr/bin/env` 在进程启动前覆盖 `BUILD_OUT_DIR`；只写 drop-in 的 `Environment=` 不足以
修正已有 `.env` 中的旧路径。

从旧目录迁移时，先备份配置和旧产物，记录文件数量与 SHA-256，再完整复制到新目录
并逐项校验；确认 nginx 与后端都指向新目录后，旧 `/opt/kych-net/dist` 可留作回滚
副本，不要直接删除。手工构建也必须显式指定输出目录：

```bash
sudo -u kych-net /opt/kych-net/kych-net build --out /opt/kych-net/content/dist
```

服务启动时会建立两个 PostgreSQL 连接池：业务查询池最多 10 个连接，内容写锁池
最多 8 个连接。锁连接会跨越页面构建与失败补偿，因此必须与业务池分离，避免并发
内容保存耗尽业务连接。多实例部署时按实例数预留数据库连接，并确保 PostgreSQL
的 `max_connections` 留有余量。

## GitHub Actions 二进制发布（备用）

GitHub Actions 仍可独立发布 admin/editor；后端 `kych-net` 二进制则由
[build.yml](../.github/workflows/build.yml) 在 push 到 `main` 时编译并上传 artifact。
本节保留为手工备用流程，日常前后端发布使用下方的管理端全栈构建。

```bash
# 1. 找到 main 上最新一次 build
gh run list --repo kych-net/KychNet --branch main --workflow build --limit 3

# 2. 下载产物（international 带宽差时可用 gh api 断点续传）
gh run download <run-id> --name kych-net-x86_64-unknown-linux-gnu -D /tmp/kych-build
cd /tmp/kych-build && tar -xzf kych-net-x86_64-unknown-linux-gnu.tar.gz

# 3. 备份旧二进制后替换
scp kych-net root@<源站IP>:/tmp/kych-net.new
ssh root@<源站IP> '
  set -e
  systemctl stop kych-net
  cp -a /opt/kych-net/kych-net /opt/kych-net/kych-net.pre-$(date +%Y%m%d%H%M%S)
  install -m 755 -o root -g kych-net /tmp/kych-net.new /opt/kych-net/kych-net
  systemctl start kych-net
  systemctl is-active kych-net
'

# 4. 模板或 SITE_URL 有变动时重建内容站
ssh root@<源站IP> "sudo -u kych-net /opt/kych-net/kych-net build --out /opt/kych-net/content/dist"
```

替换二进制不会动 `.env`；若本次改了配置项，需同步修改 `/opt/kych-net/.env` 并重启。

### 从管理端编译前后端并提交部署批准

前后端可以**分别更新**：构建范围可选「前后端 / 仅后端 / 仅前端」
（`POST /api/system/server-build` 带 `{"scope":"all|backend|frontends"}`），
未构建的组件沿用上一版产物，元数据按组件合并；工具链也按范围检查，
只缺 cargo/rustc 时仍可构建前端，反之亦然。部署同样可分组件：
`POST /api/system/server-build/deploy` 带同样 scope，不重新编译直接对当前
产物提交部署请求。仅前端请求不携带后端产物字段，root 部署器只换入
admin/editor 目录、**不重启后端服务**；仅后端请求只装二进制并重启服务。
批准与拒绝仍绑定请求内各组件的 SHA-256，root 独立鉴权边界不变。

共享工具链必须放在 `/home` 之外：当前服务是 `User=kych-net` 且启用了
`ProtectHome=true`，不能直接使用 `/home/ubuntu/.cargo`。服务器还需安装 Node 22
与 pnpm 10；下面复用已有 Ubuntu Rust 工具链，只复制工具链和依赖缓存，
**不要复制 Cargo 凭据文件**。

```bash
# 1. 准备共享 Rust 工具链与缓存（root 执行）
install -d -m 755 -o root -g root /opt/kych-net/rust
cp -a /home/ubuntu/.rustup /opt/kych-net/rust/rustup
install -d -m 755 -o root -g root /opt/kych-net/rust/cargo
cp -a /home/ubuntu/.cargo/bin /opt/kych-net/rust/cargo/bin
for dir in registry git; do
  if [ -d "/home/ubuntu/.cargo/$dir" ]; then
    cp -a "/home/ubuntu/.cargo/$dir" "/opt/kych-net/rust/cargo/$dir"
  fi
done
chmod -R a+rX /opt/kych-net/rust/rustup
chown -R root:root /opt/kych-net/rust/rustup
install -d -m 750 -o kych-net -g kych-net /opt/kych-net/rust/target
chown -R kych-net:kych-net /opt/kych-net/rust/cargo /opt/kych-net/rust/target

# 2. 安装 Node 22 与固定版本 pnpm 10 到 /opt/kych-node，并准备服务账号可写目录
# 先把经过校验的 Node 22 Linux x64 官方压缩包放到 /tmp，再解压；不要执行未审计的远程安装脚本。
install -d -m 755 -o root -g root /opt/kych-node
tar -xJf /tmp/node-v22-linux-x64.tar.xz -C /opt/kych-node --strip-components=1
export PATH=/opt/kych-node/bin:$PATH
corepack enable --install-directory /opt/kych-node/bin
COREPACK_HOME=/opt/kych-node/corepack corepack install --global pnpm@10.34.9
ln -s /opt/kych-node/corepack/v1/pnpm/10.34.9/bin/pnpm.cjs /opt/kych-node/bin/pnpm10
sudo -u kych-net sh -c 'cd /opt/kych-net && PATH=/opt/kych-node/bin:/usr/bin:/bin /opt/kych-node/bin/pnpm10 --version'
install -d -m 750 -o kych-net -g kych-net /opt/kych-net/server-builds
install -d -m 750 -o kych-net -g kych-net /opt/kych-net/server-build-worktrees
install -d -m 750 -o kych-net -g kych-net /opt/kych-node/pnpm-store
install -d -m 755 -o root -g root /opt/kych-admin /opt/kych-editor

# 批准快照只能由 root 写；结果目录由 root 写、服务账号只读。
install -d -m 700 -o root -g root /opt/kych-net/deploy-approvals
install -d -m 750 -o root -g kych-net /opt/kych-net/deploy-results

# 3. 安装 nginx 安全头与本仓库的 systemd 示例；先保持 SERVER_BUILD_AUTO_DEPLOY=0
install -d -m 755 /etc/nginx/snippets
install -m 644 deploy/nginx/kychnet-security-headers.conf /etc/nginx/snippets/kychnet-security-headers.conf
install -m 644 deploy/systemd/kych-net.service /etc/systemd/system/kych-net.service
install -m 644 deploy/systemd/kych-net-deploy.path /etc/systemd/system/kych-net-deploy.path
install -m 644 deploy/systemd/kych-net-deploy.service /etc/systemd/system/kych-net-deploy.service
systemctl daemon-reload
```

构建不再读取 `/opt/kych-net-src` 或其他手工源码目录。站点设置的“源代码仓库”和
“分支”优先；两项留空时分别回退到 `SERVER_BUILD_PROJECT` 与 `main`。每次触发时解析
所选仓库当前分支，钉住完整 commit OID，再导出私有工作树快照。Rust 后端、`admin`、
`editor` 都从这一份快照构建，前端依次执行 `pnpm install --frozen-lockfile` 与
`pnpm build`，并注入 `VITE_API_BASE_URL=https://kych.net`。快照在构建结束后删除，Cargo
target 与 pnpm store 仍作为共享缓存复用。

`.env` 使用本节前面的共享路径配置。`SERVER_BUILD_RESULT_DIR` 必须指向
`/opt/kych-net/deploy-results`，不能放在服务账号可写的 `server-builds/` 内。
`kych-net.service` 的 `ReadWritePaths` 必须包含 `SERVER_BUILD_OUT_DIR`、
`SERVER_BUILD_WORK_DIR`、`SERVER_BUILD_PNPM_STORE_DIR`、`CARGO_HOME` 和
`CARGO_TARGET_DIR`；Node、pnpm 与 `RUSTUP_HOME` 只需可读。快照、Cargo 缓存、pnpm
store、产物目录和临时目录所在文件系统均需至少剩余 2 GiB。编译固定使用单任务；
`kych-net.service` 模板把 CPU 限制为 2 核、内存软阈值 3 GiB、硬上限 4 GiB、
swap 上限 3 GiB，并限制 512 个任务。部署到内存更小或更大的主机时，必须按实际
构建峰值调整这些值，并在真实全栈构建期间观察 `systemctl show kych-net -p
MemoryCurrent -p MemoryPeak -p CPUUsageNSec`；构建被 OOM killer 终止时先调整
限额或把构建拆到独立主机，不要直接取消所有限制。

> **信任边界**：服务账号只能编译产物并在 `deploy-requests/` 提交请求，不能触发
> root 部署，也不能改写批准快照或部署结果。root 先核对请求和产物的大小、SHA-256、
> 后端 ELF 与前端归档摘要，再把原始请求字节保存到 root 独占的 `deploy-approvals/`；
> 路径触发器只监听该目录。部署器仍会重新校验产物、安全解包前端归档、拒绝路径穿越和
> 特殊归档条目，且不执行归档中的脚本。root 批准前须通过可信渠道核对完整 commit 与
> 产物摘要，不能只信任服务账号可改写的元数据；批准本身不证明恶意源码安全，静态页面
> 也不能防御其自身的 XSS。

升级到批准流程时，先停用旧路径触发器，防止旧单元继续监听应用可写的
`deploy-requests/`。随后按上一节安装包含 `deploy approve` 的新二进制、安装新单元并
确认 `/api/health` 正常。把 `.env` 中的 `SERVER_BUILD_AUTO_DEPLOY` 改为 `1`（表示
“编译后提交部署批准请求”），重启后端并启用触发器：

```bash
systemctl disable --now kych-net-deploy.path
# 先安装新二进制和三个新 unit，再执行：
systemctl daemon-reload
systemctl restart kych-net
curl -fsS http://127.0.0.1:8080/api/health
systemctl enable --now kych-net-deploy.path
journalctl -u kych-net-deploy.service -n 50 --no-pager
```

之后在「站点设置 → 前后端构建与部署」重新验证管理员身份并点击
“编译前后端并提交部署”：

1. `kych-net` 记录所选分支的完整 OID，导出同一快照，编译 Rust 后端、管理端和
   编辑器；实时日志覆盖快照、Rust、pnpm 安装、两端构建与打包阶段。
2. 后端二进制与两个前端 `tar.gz` 分别记录大小和 SHA-256；前端归档和解压均限制
   100 MiB、20,000 个条目，只接受普通文件与目录，必须包含 `index.html` 与
   `assets/` 下的文件。
3. 产物元数据记录分支、完整提交、干净工作区、后端/前端/总耗时；部署请求绑定同一批
   前后端摘要，服务重启后会恢复未完成意图。
4. root 核对请求后显式批准，`<request-id>` 可从管理端部署状态或请求文件名取得：

   ```bash
   /opt/kych-net/kych-net deploy approve \
     --artifact-dir /opt/kych-net/server-builds \
     --request-dir /opt/kych-net/server-builds/deploy-requests \
     --approval-dir /opt/kych-net/deploy-approvals \
     <request-id>
   ```

5. 批准快照写入后，`kych-net-deploy.path` 触发 root oneshot，每次处理一个请求。
   部署器重新校验产物，备份旧后端和两个前端目录，原子替换 `/opt/kych-net/kych-net`、
   `/opt/kych-admin`、`/opt/kych-editor`，避免新旧 chunk 混杂。
   `kych-net-deploy.service` 的 `ReadWritePaths=/opt` 让这三个目录及部署暂存/备份处于
   同一 mount namespace；若分别声明目录，systemd 会创建独立 bind mount，使同盘原子
   `rename` 也返回 `EXDEV`。其余系统仍由 `ProtectSystem=strict` 保护。
6. 部署器执行 `systemctl restart kych-net`，轮询 `http://127.0.0.1:8080/api/health`。
   健康检查同时查询数据库，数据库不可用时返回 503。失败时统一恢复后端与前端并再次
   重启、健康检查；最终状态写入 `deploy-results/`。
7. 中断恢复优先使用已有备份，不依赖新产物仍然存在。执行失败且无法继续恢复的
   顶层批准请求会移入同文件系统的 `deploy-approvals/failed/`，避免跨挂载点 `rename`
   失败后阻塞队列；回滚失败时分别把批准快照和原始请求移入
   `deploy-approvals/failed/` 与 `deploy-requests/failed/`，保留备份与
   `rolling_back` 标记供人工恢复，避免阻塞后续部署。人工处理后将批准快照移回
   `deploy-approvals/` 重试；只有健康检查成功才写入 `verified`，确认恢复标记清除后
   才删除备份。

多次编译只保留最近一份成功产物，元数据和最近部署结果会在服务重启后恢复；构建失败时
可继续下载上一份后端产物。部署请求提交成功后才删除旧产物；等待 root 批准期间关闭页面
不会中断操作，新构建也会等待未完成部署。等待结果超过
`SERVER_BUILD_DEPLOY_TIMEOUT_SECS` 只显示检查提示，状态仍为“已排队”并继续轮询。
健康检查地址不是 127.0.0.1:8080 时，必须同步修改 `kych-net-deploy.service` 的
`--health-url`；`TimeoutStartSec` 还须大于部署超时加回滚预算（默认 180 + 160 秒，因此
示例为 400 秒）。

## 自动安全更新

在仓库根目录安装 `unattended-upgrades`，保留服务器原有配置的带时间戳备份，再安装本仓库模板：

```bash
apt-get update
apt-get install -y unattended-upgrades
if [ -f /etc/apt/apt.conf.d/50unattended-upgrades ]; then
  cp -a /etc/apt/apt.conf.d/50unattended-upgrades \
    /etc/apt/apt.conf.d/50unattended-upgrades.bak-$(date +%Y%m%d%H%M%S)
fi
install -m 644 deploy/apt/50unattended-upgrades /etc/apt/apt.conf.d/50unattended-upgrades
unattended-upgrade --dry-run --debug
```

模板启用 security 与 updates 来源，关闭自动重启和未使用依赖清理。内核升级仍需在
维护窗口安排重启；不要仅凭无人值守任务“成功”就跳过补丁与重启核对。

## 加密备份与恢复演练

在仓库根目录执行以下安装命令。`deploy/backup.sh` 以 root 运行，使用 PostgreSQL
custom dump，并备份 `.env`、当前
后端二进制、SSH host keys、内容站、Git 对象、LFS、Typst 包、工作流数据、nginx、
Let's Encrypt、systemd 与自动更新配置。明文只存在于 root 独占临时目录，归档通过
GPG AES-256 对称加密后才写入目标；最终原子写入由 `/opt/kych-net/kych-net backup-write`
完成，不调用 Python。目标文件权限为 `0600`，并输出 SHA-256。

```bash
# 1. 将异地存储先挂载到 /mnt/kychnet-backup；目标必须由 root 所有。
install -d -m 700 -o root -g root /mnt/kychnet-backup
if [ ! -e /root/kychnet-backup.passphrase ]; then
  umask 077
  openssl rand -base64 48 > /root/kychnet-backup.passphrase
fi
chmod 600 /root/kychnet-backup.passphrase

# 2. 编辑 /etc/default/kychnet-backup，写入下列值；不要把口令正文放进环境文件。
# KYCHNET_BACKUP_DEST=/mnt/kychnet-backup
# KYCHNET_BACKUP_PASSPHRASE_FILE=/root/kychnet-backup.passphrase
# KYCHNET_BACKUP_RETENTION_DAYS=14

# 3. 安装脚本与每日 03:30 的 timer，先手工运行一次验证。
install -m 755 deploy/backup.sh /usr/local/sbin/kychnet-backup
install -m 644 deploy/systemd/kychnet-backup.service /etc/systemd/system/kychnet-backup.service
install -m 644 deploy/systemd/kychnet-backup.timer /etc/systemd/system/kychnet-backup.timer
systemctl daemon-reload
systemctl start kychnet-backup.service
systemctl enable --now kychnet-backup.timer
journalctl -u kychnet-backup.service -n 50 --no-pager
systemctl list-timers kychnet-backup.timer
```

若备份目标是单独挂载点，再为实际目标添加 `RequiresMountsFor`，避免存储未挂载时把
备份写进根文件系统：

```ini
# /etc/systemd/system/kychnet-backup.service.d/mount.conf
[Unit]
RequiresMountsFor=/mnt/kychnet-backup
```

口令文件必须另行保存到安全的异地位置；只备份加密归档而没有口令无法恢复。每日
备份对应 RPO 至多约 24 小时，默认保留 14 天。启用 timer 后至少按季度做一次恢复
演练：校验 SHA-256、解密并检查归档、把数据库恢复到独立测试库，再核对 Git refs、
LFS 与内容站文件。记录实际恢复耗时作为 RTO；未演练的备份不能视为可恢复备份。

## SSH、防火墙与日志加固

以下是可直接审阅的模板，不会自动应用到服务器。先确认云安全组、现有 sshd
`Include` 顺序和防火墙规则，再逐项安装；每次只改一类，并保留现有会话。

```bash
# 先验证语法，再用新 SSH 连接确认能登录，最后才 reload。
install -m 644 deploy/ssh/sshd-kychnet.conf /etc/ssh/sshd_config.d/00-kychnet.conf
sshd -t && systemctl reload ssh

# 如果没有其他 nftables 规则，可先检查再安装本模板。
nft -c -f deploy/nftables-kychnet.conf
install -m 644 deploy/nftables-kychnet.conf /etc/nftables.conf
systemctl enable --now nftables

# 限制 journal 总体积，同时至少保留 1 GiB 空闲空间。
install -d -m 755 /etc/systemd/journald.conf.d
install -m 644 deploy/systemd/journald-kychnet.conf /etc/systemd/journald.conf.d/kychnet.conf
systemctl restart systemd-journald
journalctl --disk-usage
```

SSH 模板关闭 root 密码/交互登录与 X11、agent、TCP forwarding，仅允许密钥登录；
日常管理使用 `ubuntu` 账号和 sudo。安装后检查 `deploy-admin` 的 authorized_keys
是否仍被 CI 使用，不再使用的账号和密钥应及时清理。Git SSH 由 `kych-net` 的
2222 端口提供，不受系统 sshd forwarding 设置影响。

nftables 模板只放行回环、已建立连接、必要 ICMP/ICMPv6、SSH 22/2222 和
HTTP/HTTPS 80/443，默认丢弃入站与转发。若主机运行 Docker、其他 VPN 或需要
额外端口，必须先合并现有规则，不能直接覆盖；云安全组也应采用同一份端口清单。
启用后从另一个网络位置验证 SSH 和 `git.kych.net:2222`，再关闭原会话。

日志模板把系统 journal 限制为 200 MiB，并开启压缩和限速；应用自身的构建与
工作流日志仍有独立保留策略。调整后同时检查 `journalctl --disk-usage` 与关键
错误是否被限速丢弃。

## 磁盘与旧发布产物

正常批准部署成功后，部署器会删除本次备份；失败回滚成功也会清理对应备份，
只有未完成恢复或回滚失败的现场会保留。历史手工复制留下的 `kych-net.pre-*`
不在该生命周期内，建议先列出超过 30 天的文件，确认当前版本和回滚窗口后再删除：

```bash
find /opt/kych-net -maxdepth 1 -type f -name 'kych-net.pre-*' -mtime +30 -ls
```

Cargo target、pnpm store 和 rustup 是复用缓存，不应按日期直接删除。先确认全栈
构建只使用 `/opt/kych-net/rust` 与 `/opt/kych-node`，再通过 `cargo clean` 或包
管理器清理未使用缓存；至少保留一次完整构建加回滚所需的磁盘余量。

## GitHub Secrets

| Secret | 值 |
| --- | --- |
| `DEPLOY_HOST` | `<源站IP>` |
| `DEPLOY_USER` | `deploy-admin` |
| `DEPLOY_SSH_KEY` | 部署私钥全文 |

编辑器与管理端流水线复用 `DEPLOY_HOST` / `DEPLOY_USER` / `DEPLOY_SSH_KEY`，目标目录
分别是固定的 `/opt/kych-admin` 与 `/opt/kych-editor`，**不需要额外 secret**。
`DEPLOY_PATH` 已不再使用，可从仓库 Secrets 中清理。

## 手工发版

管理端：

```bash
cd admin && VITE_API_BASE_URL=https://kych.net pnpm build
release=/opt/kych-releases/admin-manual-$(date -u +%Y%m%dT%H%M%SZ)
rsync -az --delete admin/dist/ deploy-admin@<源站IP>:"$release"/ \
  -e "ssh -i ~/.ssh/kych-deploy"
printf '%s\n' /opt/kych-admin "$release" | ssh -i ~/.ssh/kych-deploy deploy-admin@<源站IP> \
  "sudo -n /opt/kych-net/kych-net publish-static"
```

编辑器（复用 admin 源码，本地两个工程的依赖都需已安装）：

```bash
cd editor && VITE_API_BASE_URL=https://kych.net pnpm build
release=/opt/kych-releases/editor-manual-$(date -u +%Y%m%dT%H%M%SZ)
rsync -az --delete editor/dist/ deploy-admin@<源站IP>:"$release"/ \
  -e "ssh -i ~/.ssh/kych-deploy"
printf '%s\n' /opt/kych-editor "$release" | ssh -i ~/.ssh/kych-deploy deploy-admin@<源站IP> \
  "sudo -n /opt/kych-net/kych-net publish-static"
```

发版后如果浏览器仍看到旧页面，检查 EO 是否开了「强制缓存」：`/管理/`、`/编辑器/`
与各自的 `index.html` 必须保持 `no-cache`，只有带 hash 的 `assets/*` 才能长缓存。
必要时刷新 `https://kych.net/管理/` 或 `https://kych.net/编辑器/` 的缓存。

## 回滚

| 场景 | 做法 |
| --- | --- |
| 前端发版有问题 | `git revert` 后重新发布 |
| 域名配置要退回 | `cp -a /opt/kych-net/.env.bak-<时间戳> /opt/kych-net/.env`，重启后端并重建内容站 |
| nginx 配置要退回 | 配置备份在服务器 `/root/nginx-backup-<时间戳>/` |
| EO 出问题 | 控制台暂停加速域名，或 DNS 直指 `<源站IP>` |

## 已验证响应

2026-11-28 实测（经 EO 与直连源站）：

| 请求 | 结果 |
| --- | --- |
| `GET https://kych.net/` | `200`，`Cache-Control: no-cache`，内容站首页 |
| `GET https://kych.net/管理/` | `200`，`no-cache`，管理端 SPA |
| `GET https://kych.net/管理/assets/<hash>.js` | `200`，`public, max-age=2592000, immutable` |
| `GET https://kych.net/项目/地狱之下/` | `200`，内容页 |
| `GET http://www.kych.net/` | DNS NXDOMAIN，不再配置跳转 |
| `eo` / `c` / `m` / `api.kych.net` / `www.kych.net` | DNS NXDOMAIN |

以下为 nginx 配置约定，部署后应自行复核：`GET /管理` → `301 /管理/`、
`/管理/` 下任意深链接回退到管理端 `index.html`、未知 Host 的 80 请求返回 `444`。

`/uuid/` 单独配置了与内容页相同的 5 分钟 CDN 缓存（含不带斜杠时的 301）。短码绑定
内容 ID 而非路径，改 slug 后跳转页会更新到新路径，但旧目标可能存活一个缓存周期；
如需立即生效，应在 EO 控制台刷新对应短链。启用迁移前需确认 `contents` 中没有
`/uuid/...` 路径；如有，迁移会中止，需先迁移这些内容，避免构建清理误删。

## 只走 HTTPS

源站 80 端口只放行 `/.well-known/acme-challenge/`，其余一律 301 到 HTTPS，
未知 Host 返回 444。**不能直接不监听 80**：证书靠 webroot 续期，
`certbot.timer` 每天要访问该路径，关掉端口会让续期失效。

浏览器侧访问 `http://kych.net/` 由 EdgeOne 处理，源站管不到——
需要在 EO 控制台开启 **HTTPS 配置 → 强制 HTTPS 跳转** 才会 301。
