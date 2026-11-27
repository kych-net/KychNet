# 前端部署（kych.net）

内容站、管理端与后端接口合并在**主域 `kych.net`** 下，由 EdgeOne 加速、源站 nginx 直接托管：

```
https://kych.net/        → /opt/kych-net/dist   内容站（后端 build 产出）
https://kych.net/管理/   → /opt/kych-admin      管理端 SPA（全栈构建或 GitHub Actions 发布）
https://kych.net/编辑器/ → /opt/kych-editor     独立编辑器 SPA（全栈构建或 GitHub Actions 发布）
https://kych.net/api/…   → 127.0.0.1:8080      后端接口（同源，不再是独立子域）
```

EdgeOne 只做加速回源，静态文件全部由源站 nginx 托管。旧入口
`eo.kych.net`、`c.kych.net`、`m.kych.net` 已停用：2026-11-13 实测公网 DNS
均为 NXDOMAIN，记录已删除。

## DNS 与子域现状

2026-11-13 通过 DoH 实测：

| 名称 | 记录 | 值 | 说明 |
| --- | --- | --- | --- |
| `kych.net` | CNAME | `kych.net.eo.dnse0.com` | 主域接入 EdgeOne，递归返回 EO 节点 A 记录 |
| `www.kych.net` | A | `<源站IP>` | 直连源站，nginx 301 → `https://kych.net/` |
| `eo` / `c` / `m` / `api.kych.net` | — | 无记录（NXDOMAIN） | 历史入口，已删除 |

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
# 部署专用账号：无 sudo，只对 /opt/kych-admin 有写权限
useradd -m -s /bin/bash deploy-admin
install -d -m 700 -o deploy-admin -g deploy-admin /home/deploy-admin/.ssh
install -d -m 755 -o deploy-admin -g deploy-admin /opt/kych-admin
# 编辑器与管理端共用该账号，另建编辑器产物目录并授予写权限
install -d -m 755 -o deploy-admin -g deploy-admin /opt/kych-editor
# 把 CI 公钥写入 authorized_keys（chmod 600）

# nginx（本目录 kychnet.conf）
install -m 644 deploy/nginx/kychnet.conf /etc/nginx/conf.d/kychnet.conf
nginx -t && systemctl reload nginx
```

> `deploy/nginx/kychnet.conf` 与当前主域架构一致：`kych.net` vhost 同时托管
> 内容站、管理端、编辑器，并把 `/api/`、`/git/`、`/mcp`、`/oauth/`、
> `/.well-known/oauth-*` 反代到 `127.0.0.1:8080`；`www.kych.net` 与历史入口
> `eo.kych.net` 仅 301 到主域。旧文件 `kychnet-eo.conf` 已删除。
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
| `ADMIN_ORIGIN` | `https://kych.net` | 管理端的 **origin**。CORS 与写接口的 Origin 白名单拿它做等值比较，**必须纯 scheme://host，不能带路径** |
| `ADMIN_URL` | `https://kych.net/管理/`（可省略） | 页面里「管理端」按钮的地址，允许带子路径；缺省由 `ADMIN_ORIGIN` 拼出 `/管理/` |
| `WEBAUTHN_ORIGIN` | `https://kych.net` | WebAuthn 校验的 origin |
| `WEBAUTHN_RP_ID` | `kych.net` | 通行密钥的绑定域，不要写成子域 |
| `SERVER_BUILD_PROJECT` | `KychNet` | 站内源码仓库 slug；构建入口固定读取其 `refs/heads/main` |
| `SERVER_BUILD_WORK_DIR` | `/opt/kych-net/server-build-worktrees` | main 提交的私有隔离快照目录，构建结束自动删除 |
| `SERVER_BUILD_OUT_DIR` | `/opt/kych-net/server-builds` | 前后端产物、部署请求与部署结果目录 |
| `SERVER_BUILD_CARGO` | `/opt/kych-net/rust/cargo/bin/cargo` | 服务账号可访问的 cargo 绝对路径 |
| `SERVER_BUILD_RUSTC` | `/opt/kych-net/rust/cargo/bin/rustc` | 服务账号可访问的 rustc 绝对路径 |
| `SERVER_BUILD_NODE` | `/opt/kych-node/bin/node` | Node 22 绝对路径 |
| `SERVER_BUILD_PNPM` | `/opt/kych-node/bin/pnpm10` | pnpm 10 绝对路径 |
| `SERVER_BUILD_PNPM_STORE_DIR` | `/opt/kych-node/pnpm-store` | 服务账号可写的 pnpm 共享缓存 |
| `CARGO_HOME` | `/opt/kych-net/rust/cargo` | 共享 Cargo 缓存，必须允许服务账号写入 |
| `RUSTUP_HOME` | `/opt/kych-net/rust/rustup` | 共享 Rust 工具链，root 所有、服务账号可读 |
| `CARGO_TARGET_DIR` | `/opt/kych-net/rust/target` | 共享构建目录，必须允许服务账号写入 |
| `SERVER_BUILD_TIMEOUT_SECS` | `3600` | 单次前后端构建超时，允许 60–86400 秒 |
| `SERVER_BUILD_AUTO_DEPLOY` | `0` | 改为 `1` 后统一安装后端、admin、editor，重启并健康检查 |
| `SERVER_BUILD_DEPLOY_TIMEOUT_SECS` | `180` | 等待结果的提醒超时；超时后仍保持排队并继续轮询，不中断 root 部署 |

`ADMIN_ORIGIN` 与 `ADMIN_URL` 分开是必要的：前者参与等值比较，一旦带上 `/管理/`
就再也匹配不上浏览器发来的 `Origin: https://kych.net`，会导致所有写请求被拒。

> `.env.example` 与 `src/config.rs` 的 `SITE_URL` / `ADMIN_ORIGIN` /
> `WEBAUTHN_ORIGIN` 默认值均已同步为 `https://kych.net`；生产环境仍应在 `.env`
> 中显式配置，避免后续默认值变化影响部署。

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
ssh root@<源站IP> "sudo -u kych-net bash -c 'cd /opt/kych-net && ./kych-net build'"
```

替换二进制不会动 `.env`；若本次改了配置项，需同步修改 `/opt/kych-net/.env` 并重启。

### 从管理端编译前后端并自动部署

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

# 3. 安装本仓库的 systemd 示例；先保持 SERVER_BUILD_AUTO_DEPLOY=0
install -m 644 deploy/systemd/kych-net.service /etc/systemd/system/kych-net.service
install -m 644 deploy/systemd/kych-net-deploy.path /etc/systemd/system/kych-net-deploy.path
install -m 644 deploy/systemd/kych-net-deploy.service /etc/systemd/system/kych-net-deploy.service
systemctl daemon-reload
```

构建不再读取 `/opt/kych-net-src` 或其他手工源码目录。`SERVER_BUILD_PROJECT`
必须与站内仓库 slug 完全一致；每次触发时解析该仓库当前 `refs/heads/main`，
钉住完整 commit OID，再导出私有工作树快照。Rust 后端、`admin`、`editor` 都从
这一份快照构建，前端依次执行 `pnpm install --frozen-lockfile` 与 `pnpm build`，
并注入 `VITE_API_BASE_URL=https://kych.net`。快照在构建结束后删除，Cargo target
与 pnpm store 仍作为共享缓存复用。

`.env` 使用本节前面的共享路径配置。`kych-net.service` 的 `ReadWritePaths` 必须包含
`SERVER_BUILD_OUT_DIR`、`SERVER_BUILD_WORK_DIR`、`SERVER_BUILD_PNPM_STORE_DIR`、
`CARGO_HOME` 和 `CARGO_TARGET_DIR`；Node、pnpm 与 `RUSTUP_HOME` 只需可读。
快照、Cargo 缓存、pnpm store、产物目录和临时目录所在文件系统均需至少剩余 2 GiB。
编译固定使用单任务以降低内存峰值，生产环境仍建议配置 cgroup 内存限额。

> **信任边界**：开启自动部署后，`kych-net` 服务账号和它读取的站内 main 提交会被
> root 部署器信任为“可以替换线上后端与前端”。部署器会拒绝符号链接、路径穿越、
> 特殊归档条目、非 ELF 文件以及大小/摘要不匹配的产物，且不执行归档中的脚本；但服务
> 账号被攻破仍可提交任意 ELF 与静态页面。只应启用本功能于受信任源码和已加固的服务
> 账号，不要把它当作对服务账号的权限隔离。

首次启用前，先按上一节用 root 手工安装包含 `deploy` 子命令的新二进制并重启，确认
`/api/health` 正常。随后把 `.env` 中的 `SERVER_BUILD_AUTO_DEPLOY` 改为 `1`，重启后端并启用
路径触发器：

```bash
systemctl restart kych-net
systemctl enable --now kych-net-deploy.path
systemctl start kych-net-deploy.service
journalctl -u kych-net-deploy.service -n 50 --no-pager
```

之后在「站点设置 → 前后端构建与部署」重新验证管理员身份并点击“编译前后端并自动部署”：

1. `kych-net` 记录 main 的完整 OID，导出同一快照，编译 Rust 后端、管理端和编辑器；
   实时日志覆盖快照、Rust、pnpm 安装、两端构建、打包与部署阶段。
2. 后端二进制与两个前端 `tar.gz` 分别校验大小和 SHA-256；前端归档和解压均限制
   100 MiB、20,000 个条目，只接受普通文件与目录，必须包含 `index.html` 与
   `assets/` 下的文件。
3. 产物元数据记录分支、完整提交、干净工作区、后端/前端/总耗时；部署请求绑定同一批
   前后端摘要，服务重启后会恢复未完成意图。
4. 服务账号只在 `deploy-requests/` 写请求；root oneshot 通过 `kych-net-deploy.path`
   触发，每次处理一个请求。部署器重新校验产物，备份旧后端和两个前端目录，原子替换
   `/opt/kych-net/kych-net`、`/opt/kych-admin`、`/opt/kych-editor`，避免新旧 chunk 混杂。
   `kych-net-deploy.service` 的 `ReadWritePaths=/opt` 让这三个目录及部署暂存/备份处于
   同一 mount namespace；若分别声明目录，systemd 会创建独立 bind mount，使同盘原子
   `rename` 也返回 `EXDEV`。其余系统仍由 `ProtectSystem=strict` 保护。
5. 部署器执行 `systemctl restart kych-net`，轮询 `http://127.0.0.1:8080/api/health`。
   失败时统一恢复后端与前端并再次重启、健康检查；最终状态写入 `deploy-results/`。
6. 中断恢复优先使用已有备份，不依赖新产物仍然存在。回滚失败时把请求移入
   `deploy-requests/failed/`，保留备份与 `rolling_back` 标记供人工恢复，避免阻塞后续部署；
   人工处理后可将请求移回 `deploy-requests/` 重试。只有健康检查成功才写入 `verified`，
   确认恢复标记清除后才删除备份。

多次编译只保留最近一份成功产物，元数据和最近部署结果会在服务重启后恢复；构建失败时
可继续下载上一份后端产物。部署请求提交成功后才删除旧产物；自动部署期间关闭页面不会
中断操作，排队期间也会阻止新构建删除仍被部署器使用的产物。等待结果超过
`SERVER_BUILD_DEPLOY_TIMEOUT_SECS` 只显示检查提示，状态仍为“已排队”并继续轮询。
健康检查地址不是 127.0.0.1:8080 时，必须同步修改 `kych-net-deploy.service` 的
`--health-url`；`TimeoutStartSec` 还须大于部署超时加回滚预算（默认 180 + 160 秒，因此
示例为 400 秒）。

## GitHub Secrets

| Secret | 值 |
| --- | --- |
| `DEPLOY_HOST` | `<源站IP>` |
| `DEPLOY_USER` | `deploy-admin` |
| `DEPLOY_PATH` | `/opt/kych-admin/` |
| `DEPLOY_SSH_KEY` | 部署私钥全文 |

编辑器流水线复用 `DEPLOY_HOST` / `DEPLOY_USER` / `DEPLOY_SSH_KEY`，目标目录
`/opt/kych-editor/` 直接写死在 workflow 里（非敏感），**不需要新增 secret**；
`DEPLOY_PATH` 仍只用于管理端。

## 手工发版

管理端：

```bash
cd admin && VITE_API_BASE_URL=https://kych.net pnpm build
rsync -az --delete admin/dist/ deploy-admin@<源站IP>:/opt/kych-admin/ \
  -e "ssh -i ~/.ssh/kych-deploy"
```

编辑器（复用 admin 源码，本地两个工程的依赖都需已安装）：

```bash
cd editor && VITE_API_BASE_URL=https://kych.net pnpm build
rsync -az --delete editor/dist/ deploy-admin@<源站IP>:/opt/kych-editor/ \
  -e "ssh -i ~/.ssh/kych-deploy"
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

2026-11-13 实测（经 EO 与直连源站）：

| 请求 | 结果 |
| --- | --- |
| `GET https://kych.net/` | `200`，`Cache-Control: no-cache`，内容站首页 |
| `GET https://kych.net/管理/` | `200`，`no-cache`，管理端 SPA |
| `GET https://kych.net/管理/assets/<hash>.js` | `200`，`public, max-age=2592000, immutable` |
| `GET https://kych.net/项目/地狱之下/` | `200`，内容页 |
| `GET http://www.kych.net/` | `301` → `https://kych.net/` |
| `eo` / `c` / `m` / `api.kych.net` | DNS NXDOMAIN |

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
