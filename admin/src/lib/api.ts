export type User = {
  id: string;
  username: string;
  disabled: boolean;
  is_admin: boolean;
  created_at: string;
  /** 头像图片链接；为空时回退到历史上传的 SVG 或首字母。 */
  avatar_url?: string;
};

export type NavLink = { label: string; href: string };

export type WorkflowItem = {
  path: string;
  enabled: boolean;
  approved_at: string | null;
};

export type WorkflowRun = {
  id: string;
  workflow_path: string;
  event_kind: string;
  ref_name: string;
  status: string;
  conclusion: string | null;
  skipped_reason: string | null;
  attempt: number;
  workflow_dir: string;
  created_at: string;
  finished_at: string | null;
};

export type WorkflowRunner = {
  id: string;
  name: string;
  enabled: boolean;
  protocol_version: number;
  labels: string[];
  last_seen_at: string | null;
};


export type SiteSettings = {
  site_name: string;
  description: string;
  logo_url: string;
  /** 站点图标（浏览器标签页 favicon）；留空时用内置默认图标。 */
  icon_url: string;
  /** 源代码仓库地址；留空时页脚不显示「源代码仓库」。 */
  source_url: string;
  nav: NavLink[];
  icp_beian: string;
  police_beian: string;
  police_beian_code: string;
  source_repo: string;
  source_branch: string;
};

export type Invite = {
  id: string;
  code_prefix: string;
  created_by: string | null;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

export type ContentFormat = "markdown" | "html" | "typst" | "wikidot" | "css" | "svg";

export type Content = {
  id: string;
  slug: string;
  format: ContentFormat;
  body: string;
  /** 页面自定义 <head>：仅管理员可写，只对会产出 HTML 的格式生效。 */
  head: string;
  published: boolean;
  created_at: string;
  updated_at: string;
  /** 当前版本指针：指向 content_revisions 里正在展示的版本。 */
  rev_seq: number;
};

/// 列表摘要：不含正文与 head。打开编辑器时再取全文。
export type ContentSummary = {
  id: string;
  slug: string;
  format: ContentFormat;
  published: boolean;
  created_at: string;
  updated_at: string;
  rev_seq: number;
  size: number;
};

export type ContentRevision = {
  id: string;
  content_id: string;
  seq: number;
  parent_seq: number | null;
  kind: "full" | "delta";
  slug: string;
  format: string;
  added: number;
  removed: number;
  author_id: string | null;
  author_name: string | null;
  message: string;
  byte_size: number;
  created_at: string;
  is_current: boolean;
};

/** 输出路径对应的源文件路径，用于编辑器展示。 */
export function sourcePath(item: { slug: string; format: ContentFormat }): string {
  if (item.format === "css") return item.slug;
  const ext =
    item.format === "markdown"
      ? ".md"
      : item.format === "typst"
        ? ".typ"
        : item.format === "wikidot"
          ? ".wj"
          : item.format === "svg"
            ? ".svg"
            : ".html";
  return item.slug.replace(/\.(html|svg)$/, ext);
}

/** 编辑器里显示的绝对路径，例如 /eoe/index.md。 */
export function editorPath(item: { slug: string; format: ContentFormat }): string {
  return `/${sourcePath(item)}`;
}

export type BuildRecord = {
  started_at: number;
  finished_at: number | null;
  duration_secs?: number | null;
  exit_code: number | null;
  tail: string;
};

export type BuildStatus = {
  running: boolean;
  last: BuildRecord | null;
};

export type FrontendArtifact = {
  name: "admin";
  filename: string;
  size: number;
  sha256: string;
  build_duration_secs?: number | null;
};

export type ServerArtifact = {
  filename: string;
  version: string;
  target: string;
  size: number;
  sha256: string;
  built_at: number;
  branch?: string | null;
  repository?: string | null;
  commit?: string | null;
  dirty?: boolean | null;
  /** Rust 后端编译耗时。 */
  build_duration_secs?: number | null;
  /** 兼容尚未返回前端产物的旧响应。 */
  frontends?: FrontendArtifact[];
  /** 后端与所有前端构建的总耗时。 */
  total_duration_secs?: number | null;
  /** 待批准或最近一次部署请求 ID。 */
  deployment_request_id?: string | null;
};

export type DeploymentState = "queued" | "succeeded" | "failed" | "rolled_back" | "rejected";

export type DeploymentFrontend = {
  name: string;
  filename: string;
  size: number;
  sha256: string;
};

/** 排队中的部署请求：filename/sha256 为空表示仅前端更新。 */
export type DeploymentRequest = {
  id: string;
  filename: string;
  size: number;
  sha256: string;
  requested_at: number;
  frontends: DeploymentFrontend[];
};

export type BuildScope = "all" | "backend" | "frontends";

export type DeploymentResult = {
  id: string;
  artifact_sha256: string;
  state: DeploymentState;
  message: string;
  finished_at: number | null;
};

export type ServerBuildStatus = {
  available: boolean;
  unavailable_reason: string | null;
  backend_ready: boolean;
  frontends_ready: boolean;
  /** 本次构建实际使用的站内仓库与分支。 */
  source_repo: string;
  source_branch: string;
  /** 本次仓库快照的隔离构建目录。 */
  source_dir: string;
  out_dir: string;
  timeout_secs: number;
  auto_deploy: boolean;
  deploy_timeout_secs: number;
  running: boolean;
  step_up_required: boolean;
  target: string | null;
  artifact: ServerArtifact | null;
  deployment: DeploymentResult | null;
  request: DeploymentRequest | null;
  last: BuildRecord | null;
};

export type Project = {
  id: string;
  slug: string;
  description: string;
  default_branch: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  /** 是否在内容端隐藏：隐藏项目只从公开站点剔除，其它照旧。 */
  hidden: boolean;
};

export type ProjectDirItem = {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  oid: string;
};

export type ProjectFile = {
  path: string;
  oid: string;
  content: string;
};

export type GitToken = {
  id: string;
  name: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
};

export type GitSshKey = {
  id: string;
  name: string;
  fingerprint: string;
  public_key: string;
  created_at: string;
  last_used_at: string | null;
};

/** 轻量标签或附注标签；oid 始终是最终指向的 commit。 */
export type TagInfo = {
  name: string;
  oid: string;
  tag_oid: string | null;
  message: string;
  author_name: string;
  created_at: string;
};

/** 编辑器工作区一次拉取的引用概览。 */
export type ProjectRefs = {
  branches: string[];
  tags: TagInfo[];
  default_branch: string;
  ref: string;
  head: string | null;
};

export type MergeResult = {
  commit: string;
  fast_forward: boolean;
  already_up_to_date: boolean;
};

export type ResetResult = {
  commit: string;
  previous: string;
};

export type FileHistoryEntry = {
  oid: string;
  author_name: string;
  message: string;
  committed_at: string;
  change: "add" | "modify" | "delete";
  old_oid: string | null;
  new_oid: string | null;
};

export type BlameLine = {
  line: number;
  commit: string;
  author_name: string;
  message: string;
  committed_at: string;
  text: string;
};

export type BlameResult = {
  path: string;
  oid: string;
  truncated: boolean;
  lines: BlameLine[];
};


export type PrStatus = "open" | "merged" | "closed";

export type PullRequest = {
  id: string;
  project_id: string;
  number: number;
  title: string;
  body: string;
  source_branch: string;
  target_branch: string;
  status: PrStatus;
  created_at: string;
  updated_at: string;
  merged_at: string | null;
  author_name: string;
};

export type PrComment = {
  id: string;
  author_name: string;
  body: string;
  created_at: string;
};

export type PrDiffLine = {
  kind: "context" | "add" | "del";
  old_line: number | null;
  new_line: number | null;
  text: string;
};

export type PrDiffHunk = {
  header: string;
  lines: PrDiffLine[];
};

export type PrFileDiff = {
  path: string;
  status: "add" | "modify" | "delete";
  old_oid?: string | null;
  new_oid?: string | null;
  additions: number;
  deletions: number;
  /** 文件过大或不是文本时为 true，此时 hunks 为空。 */
  truncated: boolean;
  hunks: PrDiffHunk[];
};

export type PrDetail = PullRequest & {
  files: PrFileDiff[];
  mergeable: boolean;
  /** 目标分支是否已经是来源分支的祖先。 */
  is_fast_forward: boolean;
  /** 保留兼容旧后端；新后端恒为 false，不再覆盖目标分支。 */
  overwrites_target: boolean;
  /** 两侧相对合并基点都有不同改动的文件；非空时禁止合并。 */
  conflicts: string[];
  merge_base: string | null;
  comments: PrComment[];
};

export type DiskUsage = {
  label: string;
  path: string;
  /** 所在文件系统的已用/总量（多个目录同分区时会相同）。 */
  used_bytes: number;
  total_bytes: number;
  /** 目录自身（递归）占用的字节数。 */
  dir_bytes: number;
};

/** 一条提交在仓库监控里的展示信息。 */
export type RepoCommitStats = {
  oid: string;
  short_oid: string;
  message: string;
  author_name: string;
  committed_at: string;
  /** 提交对象原始字节。 */
  size: number;
  /** 提交对象在 PG 里的实际存储字节（压缩后）。 */
  pg_bytes: number;
  /** 存放位置：pg / disk / missing。 */
  backend: "pg" | "disk" | "missing";
};

/** 一个分支的展示信息。 */
export type RepoBranchStats = {
  name: string;
  tip_oid: string;
  short_oid: string;
  /** tip 提交对象原始字节。 */
  size: number;
  /** tip 提交对象在 PG 中的存储字节（在磁盘上则为 0）。 */
  stored_bytes: number;
  backend: "pg" | "disk" | "missing";
};

/** 单个仓库在 PG 与硬盘上的存储占用。 */
export type RepoStats = {
  id: string;
  slug: string;
  default_branch: string;
  objects: number;
  /** git_objects.data 实际存储字节（压缩后，近似 PG 占用）。 */
  pg_bytes: number;
  /** git_objects.size 之和（原始字节）。 */
  raw_bytes: number;
  /** 磁盘 packfile + idx 字节。 */
  disk_bytes: number;
  disk_packs: number;
  commits: number;
  branches: number;
  tags: number;
};

/** 展开仓库卡片时才请求的明细。 */
export type RepoDetail = {
  id: string;
  slug: string;
  default_branch: string;
  branch_list: RepoBranchStats[];
  commit_list: RepoCommitStats[];
};

export type ResourceSample = {
  at: number;
  cpu_percent: number | null;
  load1: number;
  mem_used: number;
  mem_total: number;
  swap_used: number;
  swap_total: number;
  process_rss: number;
  disk_used: number;
  disk_total: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
};

export type NetworkCheck = { name: string; ok: boolean; detail: string };
export type NetworkEvent = {
  at: number;
  severity: "info" | "warning" | "critical";
  message: string;
  failed_checks: string[];
  consecutive_failures: number;
};
export type NetworkStatus = {
  checked_at: number;
  healthy: boolean;
  interface: string;
  expected_address: string;
  gateway: string;
  consecutive_failures: number;
  last_healthy_at: number | null;
  last_change_at: number;
  checks: NetworkCheck[];
  recent_events: NetworkEvent[];
};
export type NetworkHealth = { available: boolean; status: NetworkStatus | null };

export type LogEntry = {
  timestamp: string;
  service: string;
  priority: string;
  request_id: string | null;
  message: string;
};
export type LogsResponse = { items: LogEntry[]; retention_hint: string };

export type SystemResources = {
  load1: number;
  load5: number;
  load15: number;
  cpu_cores: number;
  cpu_percent: number | null;
  uptime_secs: number;
  mem_total: number;
  mem_available: number;
  swap_total: number;
  swap_used: number;
  process_rss: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
  disks: DiskUsage[];
  history: ResourceSample[];
  network: NetworkHealth;
  db_bytes: number;
  git_objects: number;
  git_objects_bytes: number;
  lfs_bytes: number;
  /** 所有仓库在 PG 与硬盘上的存储占用明细。 */
  repos: RepoStats[];
};

export type CommitSummary = {
  oid: string;
  parent_oid: string | null;
  second_parent_oid: string | null;
  tree_oid: string;
  author_name: string;
  message: string;
  committed_at: string;
};

export type CommitDetail = CommitSummary & {
  files: PrFileDiff[];
};

export type BranchCompare = {
  merge_base: string | null;
  commits: CommitSummary[];
  files: PrFileDiff[];
};

export type Discussion = {
  id: string;
  project_id: string;
  title: string;
  body: string;
  author_name: string;
  created_at: string;
  closed_at: string | null;
  comment_count: number;
};

export type DiscussionComment = {
  id: string;
  author_name: string;
  body: string;
  created_at: string;
};

export type DiscussionDetail = Discussion & {
  comments: DiscussionComment[];
};

// API 基址：开发环境留空，请求走 vite 的 /api 代理（见 vite.config.ts）；
// 生产环境把 VITE_API_BASE_URL 设为 API 服务的完整 origin（如 https://kych.net）。
// 管理前端是独立发布的静态站，本身没有同源 /api 可以转发，必须显式指向 API 子域。
const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/+$/, "");

function apiUrl(path: string): string {
  return `${API_BASE}/api${path}`;
}

/** 头像地址同样要跟随 API 基址，否则生产环境下头像会 404。 */
/** 头像地址：只有用户填了链接才有图，否则调用方回退成用户名首字母。 */
export function avatarUrl(custom?: string | null): string | null {
  const link = custom?.trim();
  return link ? link : null;
}

/** 公开的 Git 仓库地址；项目名按 URL 段编码。 */
/// 同域部署时 API_BASE 为空，克隆地址必须回到当前页面的 origin，
/// 否则界面上只会显示 `/git/xxx.git` 这样的路径，无法直接使用。
function siteOrigin(): string {
  if (API_BASE) return API_BASE;
  if (typeof window !== "undefined") return window.location.origin;
  return "";
}

export function gitUrl(slug: string): string {
  // Git 用 URL 最后一段作为默认克隆目录名；这里保留原始 UTF-8 项目名，
  // 否则中文项目会被克隆成 %E5%... 目录。服务端本来就会解码路径。
  return `${siteOrigin()}/git/${slug}.git`;
}

/** Git over SSH 的对外主机：SSH 直连源站，不走 EdgeOne（CDN 不转发 2222）。 */
const GIT_SSH_HOST = (import.meta.env.VITE_GIT_SSH_HOST ?? "git.kych.net").trim();
/** Git over SSH 的对外端口，服务端 SSH_BIND 默认 2222。 */
const GIT_SSH_PORT = (import.meta.env.VITE_GIT_SSH_PORT ?? "2222").trim();

/** Git over SSH 地址；项目名保留原始 UTF-8，避免克隆出百分号编码的目录名。 */
export function sshGitUrl(slug: string): string {
  return `ssh://git@${GIT_SSH_HOST}:${GIT_SSH_PORT}/${slug}.git`;
}

/** SSH 克隆地址的模板（界面上展示 `<项目>` 占位符用），跟随上面的主机配置。 */
export function sshCloneTemplate(): string {
  return `ssh://git@${GIT_SSH_HOST}:${GIT_SSH_PORT}/<项目>.git`;
}

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function isStepUpRequired(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

async function responseError(response: Response): Promise<ApiError> {
  const data = await response.json().catch(() => null);
  return new ApiError(data?.error ?? response.statusText, response.status);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(apiUrl(path), {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  if (!response.ok) throw await responseError(response);
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

async function requestBlob(path: string, init?: RequestInit): Promise<Blob> {
  const response = await fetch(apiUrl(path), { credentials: "include", ...init });
  if (!response.ok) throw await responseError(response);
  return response.blob();
}

export const api = {
  me: (signal?: AbortSignal) => request<User | null>("/me", { signal }),
  /** 设置头像链接；传空字符串恢复默认头像。 */
  setAvatarUrl: (url: string) =>
    request<User>("/me/avatar-url", { method: "PUT", body: JSON.stringify({ url }) }),
  logout: () => request<void>("/auth/logout", { method: "POST" }),

  register: (code: string, username: string) =>
    request<{ user: User; flow_id: string; options: any }>("/auth/register", {
      method: "POST",
      body: JSON.stringify({ code, username }),
    }),
  finishRegister: (flowId: string, credential: any) =>
    request<User>("/auth/register/finish", {
      method: "POST",
      body: JSON.stringify({ flow_id: flowId, credential }),
    }),

  loginStart: (username: string) =>
    request<{ flow_id: string; options: any }>("/auth/login/start", {
      method: "POST",
      body: JSON.stringify({ username }),
    }),
  loginFinish: (flowId: string, credential: any) =>
    request<User>("/auth/login/finish", {
      method: "POST",
      body: JSON.stringify({ flow_id: flowId, credential }),
    }),
  totpLogin: (username: string, code: string) =>
    request<User>("/auth/totp/login", {
      method: "POST",
      body: JSON.stringify({ username, code }),
    }),

  stepUpTotp: (code: string) =>
    request<{ ok: boolean }>("/auth/step-up/totp", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  stepUpPasskeyStart: () =>
    request<{ flow_id: string; options: any }>("/auth/step-up/passkey/start", {
      method: "POST",
    }),
  stepUpPasskeyFinish: (flowId: string, credential: any) =>
    request<{ ok: boolean }>("/auth/step-up/passkey/finish", {
      method: "POST",
      body: JSON.stringify({ flow_id: flowId, credential }),
    }),

  totpSetup: () =>
    request<{ otpauth_url: string; secret: string }>("/totp/setup", { method: "POST" }),
  totpConfirm: (code: string) =>
    request<{ ok: boolean }>("/totp/confirm", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  passkeySetup: () =>
    request<{ flow_id: string; options: any }>("/passkey/setup", { method: "POST" }),
  passkeySetupFinish: (flowId: string, credential: any) =>
    request<void>("/passkey/setup/finish", {
      method: "POST",
      body: JSON.stringify({ flow_id: flowId, credential }),
    }),

  contents: () => request<{ items: Content[] }>("/contents"),
  /// 摘要列表（分页）。列表页优先用这个，避免一次拉取全部正文。
  contentSummaries: (limit = 100, offset = 0, query = "") =>
    request<{ items: ContentSummary[]; total: number }>(
      `/contents?summary=1&limit=${limit}&offset=${offset}&q=${encodeURIComponent(query)}`,
    ),
  /// 单条全文。
  content: (id: string) => request<{ item: Content }>(`/contents/${encodeURIComponent(id)}`),
  saveContent: (payload: {
    id?: string;
    slug: string;
    format: ContentFormat;
    body: string;
    head?: string;
    published: boolean;
    message?: string;
  }) =>
    request<{ item: Content }>("/contents", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteContent: (id: string) => request<void>(`/contents/${id}`, { method: "DELETE" }),
  revisions: (id: string, signal?: AbortSignal) =>
    request<{ items: ContentRevision[]; current_seq: number }>(`/contents/${id}/revisions`, { signal }),
  revisionBody: (id: string, seq: number, signal?: AbortSignal) =>
    request<{ seq: number; format: string; body: string }>(`/contents/${id}/revisions/${seq}`, { signal }),
  revisionDiff: (id: string, seq: number, against?: number, signal?: AbortSignal) =>
    request<{ diff: string }>(
      `/contents/${id}/revisions/${seq}/diff${against ? `?against=${against}` : ""}`,
      { signal },
    ),
  revertRevision: (id: string, seq: number) =>
    request<{ item: Content }>(`/contents/${id}/revisions/${seq}/revert`, { method: "POST" }),
  previewContent: (format: ContentFormat, body: string) =>
    request<{ html: string }>("/preview", {
      method: "POST",
      body: JSON.stringify({ format, body }),
    }),

  invites: () => request<{ items: Invite[] }>("/invites"),
  createInvite: (maxUses: number, expiresInDays: number) =>
    request<{ item: Invite; code: string }>("/invites", {
      method: "POST",
      body: JSON.stringify({ max_uses: maxUses, expires_in_days: expiresInDays }),
    }),
  revokeInvite: (id: string) => request<void>(`/invites/${id}`, { method: "DELETE" }),

  users: () => request<{ items: User[] }>("/users"),
  setDisabled: (id: string, disabled: boolean) =>
    request<void>(`/users/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ disabled }),
    }),

  getSettings: (signal?: AbortSignal) =>
    request<{ site: SiteSettings; site_url: string }>("/settings", { signal }),
  saveSettings: (site: SiteSettings) =>
    request<{ site: SiteSettings }>("/settings", {
      method: "PUT",
      body: JSON.stringify(site),
    }),

  buildStatus: (signal?: AbortSignal) => request<BuildStatus>("/admin/rebuild", { signal }),
  rebuild: () => request<BuildStatus>("/admin/rebuild", { method: "POST" }),
  serverBuildStatus: (signal?: AbortSignal) =>
    request<ServerBuildStatus>("/system/server-build", { signal }),
  startServerBuild: (scope: BuildScope = "all") =>
    request<ServerBuildStatus>("/system/server-build", {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),
  deployServerBuild: (scope: BuildScope) =>
    request<ServerBuildStatus>("/system/server-build/deploy", {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),
  approveDeployment: (id: string, sha256: string, frontends: DeploymentFrontend[]) =>
    request<{ approved: boolean; rejected: boolean; request_id: string }>(`/deploy/requests/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      body: JSON.stringify({ sha256, frontends }),
    }),
  rejectDeployment: (id: string, sha256: string, frontends: DeploymentFrontend[]) =>
    request<{ approved: boolean; rejected: boolean; request_id: string }>(`/deploy/requests/${encodeURIComponent(id)}/reject`, {
      method: "POST",
      body: JSON.stringify({ sha256, frontends }),
    }),
  downloadServerBuild: async (artifact: ServerArtifact) => {
    const blob = await requestBlob(
      `/system/server-build/download?sha256=${encodeURIComponent(artifact.sha256)}`,
    );
    if (blob.size !== artifact.size) {
      throw new ApiError("下载文件大小与构建记录不一致", 409);
    }
    if (!crypto.subtle) throw new Error("当前浏览器无法校验下载文件");
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (sha256 !== artifact.sha256) {
      throw new ApiError("下载文件 SHA-256 校验失败", 409);
    }
    return { blob, filename: artifact.filename };
  },

  projects: (includeArchived = false) =>
    request<{ items: Project[] }>(
      `/projects${includeArchived ? "?include_archived=true" : ""}`,
    ),
  createProject: (payload: { slug: string; description: string; template?: string }) =>
    request<{ item: Project; template: string | null }>("/projects", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  // 从外部公开 Git 仓库克隆出一个项目；branch 缺省时导入远端全部分支。
  importProject: (payload: {
    slug: string;
    description: string;
    url: string;
    branch?: string;
  }) =>
    request<{ item: Project; branches: string[]; objects: number; commits: number }>(
      "/projects/import",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  project: (id: string) =>
    request<{ item: Project; branches: string[]; tags: TagInfo[] }>(`/projects/${id}`),
  updateProject: (
    id: string,
    payload: { description?: string; archived?: boolean; hidden?: boolean },
  ) =>
    request<{ item: Project }>(`/projects/${id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteProject: (id: string) =>
    request<void>(`/projects/${id}`, { method: "DELETE" }),
  projectTree: (id: string, ref: string, path: string) =>
    request<{ items: ProjectDirItem[]; branches: string[]; default_branch: string }>(
      `/projects/${id}/tree?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}`,
    ),
  projectFile: (id: string, ref: string, path: string) =>
    request<{ item: ProjectFile | null }>(
      `/projects/${id}/file?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}`,
    ),
  saveProjectFile: (
    id: string,
    payload: {
      ref: string;
      path: string;
      content: string;
      message?: string;
      base_oid?: string;
    },
  ) =>
    request<{ item: { commit: string; path: string; oid: string } }>(`/projects/${id}/file`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  deleteProjectFile: (id: string, ref: string, path: string) =>
    request<void>(
      `/projects/${id}/file?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    ),
  moveProjectFile: (
    id: string,
    payload: { ref: string; from: string; to: string; message?: string },
  ) =>
    request<{ item: { commit: string; path: string; oid: string } }>(
      `/projects/${id}/move`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  commitProjectChanges: (
    id: string,
    payload: {
      ref: string;
      message?: string;
      changes: Array<{ path: string; content?: string; delete?: boolean }>;
    },
  ) =>
    request<{ item: { commit: string; paths: string[] } }>(`/projects/${id}/commit`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  commits: (id: string, ref?: string, limit = 50, offset = 0) =>
    request<{ items: CommitSummary[] }>(
      `/projects/${id}/commits?limit=${limit}&offset=${offset}` +
        (ref ? `&ref=${encodeURIComponent(ref)}` : ""),
    ),
  commitDetail: (id: string, oid: string) =>
    request<{ item: CommitDetail }>(`/projects/${id}/commits/${oid}`),
  compare: (id: string, source: string, target: string, signal?: AbortSignal) =>
    request<{ item: BranchCompare }>(
      `/projects/${id}/compare?source=${encodeURIComponent(source)}` +
        `&target=${encodeURIComponent(target)}`,
      { signal },
    ),
  revertCommit: (id: string, payload: { ref: string; commit: string; message?: string }) =>
    request<{ item: { commit: string } }>(`/projects/${id}/revert`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  createBranch: (id: string, payload: { name: string; from?: string }) =>
    request<{ branches: string[] }>(`/projects/${id}/branches`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteBranch: (id: string, name: string) =>
    request<{ branches: string[] }>(
      `/projects/${id}/branches/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),

  /** 一次性取分支、标签、默认分支与当前 ref 的 commit OID。 */
  projectRefs: (id: string, ref?: string) =>
    request<ProjectRefs>(
      `/projects/${id}/refs${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
    ),
  projectTags: (id: string) =>
    request<{ items: TagInfo[] }>(`/projects/${id}/tags`),
  createProjectTag: (
    id: string,
    payload: { name: string; ref?: string; message?: string },
  ) =>
    request<{ item: TagInfo }>(`/projects/${id}/tags`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteProjectTag: (id: string, name: string) =>
    request<{ items: TagInfo[] }>(
      `/projects/${id}/tags/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),
  /** 直接合并分支（不经 PR）：快进或生成双亲 merge commit，冲突时报错。 */
  mergeProjectBranches: (
    id: string,
    payload: { source: string; target?: string; message?: string },
  ) =>
    request<{ item: MergeResult }>(`/projects/${id}/merge`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  /** 把分支指针移动到某个提交；默认只允许退回当前历史。 */
  resetProjectBranch: (
    id: string,
    payload: { ref: string; commit: string; force?: boolean },
  ) =>
    request<{ item: ResetResult }>(`/projects/${id}/reset`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  fileHistory: (id: string, ref: string, path: string, limit = 50, signal?: AbortSignal) =>
    request<{ items: FileHistoryEntry[] }>(
      `/projects/${id}/file-history?ref=${encodeURIComponent(ref)}` +
        `&path=${encodeURIComponent(path)}&limit=${limit}`,
      { signal },
    ),
  blame: (id: string, ref: string, path: string, signal?: AbortSignal) =>
    request<{ item: BlameResult }>(
      `/projects/${id}/blame?ref=${encodeURIComponent(ref)}` +
        `&path=${encodeURIComponent(path)}`,
      { signal },
    ),

  prs: (id: string) => request<{ items: PullRequest[] }>(`/projects/${id}/prs`),
  createPr: (
    id: string,
    payload: { title: string; body: string; source_branch: string; target_branch: string },
  ) =>
    request<{ item: PullRequest }>(`/projects/${id}/prs`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  prDetail: (id: string, number: number) =>
    request<{ item: PrDetail }>(`/projects/${id}/prs/${number}`),
  addPrComment: (id: string, number: number, body: string) =>
    request<{ item: PrComment }>(`/projects/${id}/prs/${number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }),
  mergePr: (id: string, number: number) =>
    request<{ item: PullRequest; overwrote_target: boolean }>(
      `/projects/${id}/prs/${number}/merge`,
      { method: "POST" },
    ),
  closePr: (id: string, number: number) =>
    request<{ item: PullRequest }>(`/projects/${id}/prs/${number}/close`, { method: "POST" }),

  discussions: (id: string) =>
    request<{ items: Discussion[] }>(`/projects/${id}/discussions`),
  createDiscussion: (id: string, payload: { title: string; body: string }) =>
    request<{ item: Discussion }>(`/projects/${id}/discussions`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  discussionDetail: (id: string, discussionId: string) =>
    request<{ item: DiscussionDetail }>(`/projects/${id}/discussions/${discussionId}`),
  addDiscussionComment: (id: string, discussionId: string, body: string) =>
    request<{ item: DiscussionComment }>(
      `/projects/${id}/discussions/${discussionId}/comments`,
      { method: "POST", body: JSON.stringify({ body }) },
    ),
  closeDiscussion: (id: string, discussionId: string) =>
    request<{ item: Discussion }>(
      `/projects/${id}/discussions/${discussionId}/close`,
      { method: "POST" },
    ),

  gitTokens: () => request<{ items: GitToken[] }>("/git-tokens"),
  createGitToken: (name: string) =>
    request<{ item: GitToken; token: string }>("/git-tokens", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  revokeGitToken: (id: string) =>
    request<void>(`/git-tokens/${id}`, { method: "DELETE" }),
  sshKeys: () => request<{ items: GitSshKey[] }>("/ssh-keys"),
  createSshKey: (name: string, publicKey: string) =>
    request<{ item: GitSshKey }>("/ssh-keys", {
      method: "POST",
      body: JSON.stringify({ name, public_key: publicKey }),
    }),
  revokeSshKey: (id: string) =>
    request<void>(`/ssh-keys/${id}`, { method: "DELETE" }),
  projectWorkflows: (id: string) =>
    request<{ workflow_dir: string; default_branch: string; items: WorkflowItem[] }>(
      `/projects/${id}/workflows`,
    ),
  setProjectWorkflow: (id: string, path: string, enabled: boolean) =>
    request<{ path: string; enabled: boolean }>(`/projects/${id}/workflows`, {
      method: "PUT",
      body: JSON.stringify({ path, enabled }),
    }),
  dispatchProjectWorkflow: (id: string) =>
    request<{ queued: boolean }>(`/projects/${id}/workflows/dispatch`, {
      method: "POST",
      body: JSON.stringify({ inputs: {} }),
    }),
  projectRuns: (id: string) => request<{ items: WorkflowRun[] }>(`/projects/${id}/runs`),
  systemResources: () => request<SystemResources>("/system/resources"),
  systemLogs: (query: string, signal?: AbortSignal) =>
    request<LogsResponse>(`/system/logs${query}`, { signal }),
  /// 单个仓库的分支与提交明细（含对象存放位置），展开卡片时按需请求。
  repoDetail: (id: string) => request<RepoDetail>(`/system/repos/${id}`),
  runners: () => request<{ items: WorkflowRunner[] }>("/runners"),
  createRunner: (name: string, labels: string[]) =>
    request<{ runner_id: string; registration_code: string }>("/runners", {
      method: "POST",
      body: JSON.stringify({ name, labels }),
    }),
  setRunnerEnabled: (id: string, enabled: boolean) =>
    request<{ id: string; enabled: boolean }>(`/runners/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),

};
