import { useEffect, useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { api, BuildStatus, BuildScope, isStepUpRequired, NavLink, Project, ServerArtifact, ServerBuildStatus, SiteSettings } from "../api";
import { StepUpDialog } from "../components/StepUpDialog";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { useBusy } from "@shared/hooks/useBusy";
import { useMediaQuery, usePolling } from "@shared/hooks/useMediaQuery";
import { useToast } from "@shared/ui/Toast";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Button, Field, Input, Select } from "@shared/ui/controls";
import { Badge, Card, Section } from "@shared/ui/surfaces";

const EMPTY_SITE: SiteSettings = {
  site_name: "", description: "", logo_url: "", icon_url: "", source_url: "", nav: [],
  icp_beian: "", police_beian: "", police_beian_code: "", source_repo: "", source_branch: "",
};

/** 分节导航：宽屏左侧固定竖列（k-split 左 180px），窄屏顶部水平滚动 pill 行；右侧一次只渲染一节。 */
type SectionId = "site" | "nav" | "repo" | "beian" | "rebuild" | "deploy";
const SECTIONS: { id: SectionId; label: string }[] = [
  { id: "site", label: "站点信息" },
  { id: "nav", label: "导航链接" },
  { id: "repo", label: "源代码仓库" },
  { id: "beian", label: "备案信息" },
  { id: "rebuild", label: "整站重建" },
  { id: "deploy", label: "构建与部署" },
];
/** 前四节是站点设置表单字段；整站重建与构建与部署不经表单提交。 */
const FORM_SECTIONS: readonly SectionId[] = ["site", "nav", "repo", "beian"];
const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleString();
const msg = (e: unknown) => (e as Error).message;
function fmtDuration(seconds: number | null | undefined): string {
  if (seconds == null) return "未知";
  if (seconds < 60) return `${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  return seconds % 60 ? `${m} 分 ${seconds % 60} 秒` : `${m} 分钟`;
}
function fmtBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes; let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function LogPre({ text, label }: { text: string; label: string }) {
  return (
    <pre className="k-mono k-xs" aria-label={label} style={{ margin: 0, padding: "var(--k-space-3)", background: "var(--k-surface-2)", border: "1px solid var(--k-border)", borderRadius: "var(--k-r-sm)", maxHeight: 260, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
      {text}
    </pre>
  );
}
function Meta({ children }: { children: ReactNode }) {
  return <p className="k-small k-muted" style={{ overflowWrap: "anywhere" }}>{children}</p>;
}
/** 后端产物元信息：文件、来源、耗时与摘要。 */
function ArtifactMeta({ a }: { a: ServerArtifact }) {
  return (
    <div className="k-stack" style={{ gap: 2 }}>
      <p className="k-small"><strong>后端</strong> <code>{a.filename}</code> · {fmtBytes(a.size)}</p>
      <Meta>目标平台：<code>{a.target}</code> · 版本 {a.version} · 工作区 {a.dirty == null ? "未知" : a.dirty ? "有未提交改动" : "干净"}</Meta>
      <Meta>仓库：<code>{a.repository || "未知"}</code> · 分支：<code>{a.branch || "未知"}</code> · 提交：<code title={a.commit || undefined}>{a.commit || "未知"}</code></Meta>
      <Meta>后端编译耗时 {fmtDuration(a.build_duration_secs)} · 总耗时 {fmtDuration(a.total_duration_secs)} · 构建于 {fmtTime(a.built_at)}</Meta>
      <Meta>SHA-256：<code>{a.sha256}</code></Meta>
    </div>
  );
}

export function SettingsView() {
  const [form, setForm] = useState<SiteSettings>(EMPTY_SITE);
  const patch = (p: Partial<SiteSettings>) => setForm((f) => ({ ...f, ...p }));
  const [section, setSection] = useState<SectionId>("site");
  // 与 k-split 单列断点一致：窄屏分节导航收成顶部水平滚动 pill 行。
  const narrow = useMediaQuery("(max-width: 860px)");
  const [projects, setProjects] = useState<Project[]>([]);
  const [sourceBranches, setSourceBranches] = useState<string[]>([]);
  const [loadError, setLoadError] = useState("");
  const toast = useToast();
  const confirm = useConfirm();
  const { busy, run } = useBusy();
  const rebuildBusy = useBusy();
  const deployBusy = useBusy();
  const { setGuard, setDirty: setGlobalDirty } = useNavigationGuard();
  const [build, setBuild] = useState<BuildStatus | null>(null);
  const [buildError, setBuildError] = useState("");
  const [serverBuild, setServerBuild] = useState<ServerBuildStatus | null>(null);
  const [serverBuildError, setServerBuildError] = useState("");
  const [serverBuildStarting, setServerBuildStarting] = useState(false);
  const [buildScope, setBuildScope] = useState<BuildScope>("all");
  const [downloading, setDownloading] = useState(false);
  const [deploymentAction, setDeploymentAction] = useState<"approve" | "reject" | null>(null);
  const [resolvedDeploymentId, setResolvedDeploymentId] = useState<string | null>(null);
  const [decisionError, setDecisionError] = useState("");
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const serverBuildGeneration = useRef(0);

  // 表单快照比对：加载成功前不算脏，避免初始空值误报「未保存」。
  const settingsSnap = JSON.stringify(form);
  const savedSettingsRef = useRef<string | null>(null);
  const settingsDirty = savedSettingsRef.current !== null && settingsSnap !== savedSettingsRef.current;
  const settingsDirtyRef = useRef(false);
  settingsDirtyRef.current = settingsDirty;
  useEffect(() => { setGlobalDirty(settingsDirty); }, [settingsDirty, setGlobalDirty]);
  useEffect(() => {
    setGuard(async () => {
      if (!settingsDirtyRef.current) return true;
      return confirm("站点设置有未保存的改动，离开将丢失这些改动。确定离开吗？", { title: "未保存的改动", confirmLabel: "放弃改动并离开", cancelLabel: "继续编辑", danger: true });
    });
    return () => setGuard(null);
  }, [setGuard, confirm]);
  useEffect(() => {
    if (!settingsDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [settingsDirty]);

  useEffect(() => {
    api.getSettings().then((result) => {
      const s = result.site;
      const site: SiteSettings = { ...s, icon_url: s.icon_url ?? "", source_url: s.source_url ?? "", nav: s.nav ?? [], icp_beian: s.icp_beian ?? "", police_beian: s.police_beian ?? "", police_beian_code: s.police_beian_code ?? "", source_repo: s.source_repo ?? "", source_branch: s.source_branch ?? "" };
      setForm(site);
      savedSettingsRef.current = JSON.stringify(site);
    }).catch((e) => setLoadError(msg(e)));
    api.projects(true).then((result) => setProjects(result.items)).catch((e) => setLoadError(msg(e)));
    api.buildStatus().then(setBuild).catch(() => {}); // 构建状态只是辅助信息，失败不挡设置页
    void refreshServerBuild();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!form.source_repo) { setSourceBranches([]); return; }
    const project = projects.find((item) => item.slug === form.source_repo);
    if (!project) return;
    let cancelled = false;
    api.project(project.id)
      .then((result) => { if (!cancelled) setSourceBranches(result.branches); })
      .catch((e) => { if (!cancelled) toast(msg(e), "danger"); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, form.source_repo]);

  const serverPending = !!serverBuild?.running || serverBuild?.deployment?.state === "queued";
  // 构建/审批进行中每 2 秒跟进状态；空闲时停表。
  usePolling(() => {
    if (build?.running) api.buildStatus().then((r) => { setBuild(r); setBuildError(""); }).catch((e) => setBuildError(msg(e)));
    if (serverPending) void refreshServerBuild();
  }, 2000, !!build?.running || serverPending);

  function requestStepUp(action: () => Promise<void>) { setPendingAction(() => action); setStepUpOpen(true); }
  async function refreshServerBuild() {
    const generation = ++serverBuildGeneration.current;
    try {
      const result = await api.serverBuildStatus();
      if (generation !== serverBuildGeneration.current) return;
      setServerBuild(result); setServerBuildError("");
    } catch (e) { if (generation === serverBuildGeneration.current) setServerBuildError(msg(e)); }
  }
  async function triggerRebuild() {
    await rebuildBusy.run(async () => {
      setBuildError("");
      try {
        setBuild(await api.rebuild());
        toast("已提交整站重建", "ok");
      } catch (e) { if (isStepUpRequired(e)) requestStepUp(triggerRebuild); else setBuildError(msg(e)); }
    });
  }
  async function triggerServerBuild() {
    if (serverBuildStarting) return;
    const generation = ++serverBuildGeneration.current;
    setServerBuildStarting(true);
    setServerBuildError("");
    try {
      const result = await api.startServerBuild(buildScope);
      if (generation === serverBuildGeneration.current) setServerBuild(result);
    } catch (e) { if (isStepUpRequired(e)) requestStepUp(triggerServerBuild); else setServerBuildError(msg(e)); }
    finally { setServerBuildStarting(false); }
  }
  // 不重新编译，按组件提交部署请求：前后端可分别更新。
  async function triggerDeploy(scope: BuildScope) {
    await deployBusy.run(async () => {
      setServerBuildError("");
      try {
        setServerBuild(await api.deployServerBuild(scope));
      } catch (e) { if (isStepUpRequired(e)) requestStepUp(() => triggerDeploy(scope)); else setServerBuildError(msg(e)); }
    });
  }
  async function performDownload() {
    const generation = ++serverBuildGeneration.current;
    setDownloading(true);
    setServerBuildError("");
    try {
      const latest = await api.serverBuildStatus();
      if (generation !== serverBuildGeneration.current) return;
      setServerBuild(latest);
      if (latest.step_up_required) { requestStepUp(performDownload); return; }
      if (!latest.artifact) throw new Error("还没有可下载的二进制");
      const { blob, filename } = await api.downloadServerBuild(latest.artifact);
      const url = URL.createObjectURL(blob);
      Object.assign(document.createElement("a"), { href: url, download: filename }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { if (isStepUpRequired(e)) requestStepUp(performDownload); else setServerBuildError(msg(e)); }
    finally { setDownloading(false); }
  }
  function downloadServerBuild() {
    if (serverBuild?.step_up_required) { serverBuildGeneration.current += 1; requestStepUp(performDownload); return; }
    void performDownload();
  }
  async function performDeploymentDecision(action: "approve" | "reject") {
    const generation = ++serverBuildGeneration.current;
    setDeploymentAction(action);
    setDecisionError("");
    try {
      const latest = await api.serverBuildStatus();
      if (generation !== serverBuildGeneration.current) return;
      setServerBuild(latest);
      if (latest.step_up_required) { requestStepUp(() => performDeploymentDecision(action)); return; }
      const artifact = latest.artifact;
      const requestId = artifact?.deployment_request_id ?? latest.deployment?.id;
      if (!artifact || !requestId || latest.deployment?.state !== "queued") throw new Error("当前没有待处理的部署请求，请刷新后重试");
      const frontends = (latest.request ? latest.request.frontends : (artifact.frontends ?? [])).map(({ name, filename, size, sha256 }) => ({ name, filename, size, sha256 }));
      const backendSha = latest.request ? latest.request.sha256 : artifact.sha256;
      const rejecting = action === "reject";
      const consequence = rejecting ? "拒绝后不会安装任何产物，当前线上程序保持不变。" : "批准后将由 root 部署器替换所选组件的线上产物，并自动执行健康检查与失败回滚。";
      const scopeLines = backendSha ? `后端提交：${artifact.commit || "未知"}\nSHA-256：${backendSha}\n` : "本次仅更新前端，不替换后端程序\n";
      const frontendLines = frontends.map((f) => `${f.name} SHA-256：${f.sha256}（${f.size} 字节）`).join("\n");
      if (!(await confirm(
        `确认${rejecting ? "拒绝" : "批准"}部署 ${requestId}？\n${scopeLines}前端产物：${frontends.length} 个\n${frontendLines}\n\n${consequence}`,
        { title: rejecting ? "拒绝部署" : "批准部署", confirmLabel: rejecting ? "拒绝" : "批准", danger: true },
      ))) return;
      if (rejecting) await api.rejectDeployment(requestId, artifact.sha256, frontends);
      else await api.approveDeployment(requestId, artifact.sha256, frontends);
      setResolvedDeploymentId(requestId);
      setServerBuild({
        ...latest,
        deployment: { ...latest.deployment, message: rejecting ? "已通过网站拒绝部署；未安装任何产物。" : "已通过网站批准，root 部署器正在校验并部署；健康检查失败时自动回滚。" },
      });
      toast(rejecting ? "已拒绝部署" : "已批准部署", "ok");
    } catch (e) { if (isStepUpRequired(e)) requestStepUp(() => performDeploymentDecision(action)); else setDecisionError(msg(e)); }
    finally { setDeploymentAction(null); }
  }
  function decideDeployment(action: "approve" | "reject") {
    if (serverBuild?.step_up_required) { serverBuildGeneration.current += 1; requestStepUp(() => performDeploymentDecision(action)); return; }
    void performDeploymentDecision(action);
  }
  // 「复制摘要」：请求 ID/提交/各组件摘要一次复制，便于可信渠道核对。
  async function copyDeploymentDigest() {
    const request = serverBuild?.request;
    if (!request) return;
    const lines = [
      `部署请求：${request.id}`,
      `提交：${serverBuild?.artifact?.commit || "未知"}`,
      request.sha256 ? `后端 SHA-256：${request.sha256}` : "后端：本次不更新",
      ...request.frontends.map((f) => `${f.name} SHA-256：${f.sha256}（${f.size} 字节）`),
    ];
    try { await navigator.clipboard.writeText(lines.join("\n")); toast("产物摘要已复制", "ok"); }
    catch { toast("复制失败，请手动选择摘要文本", "danger"); }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      try {
        await api.saveSettings(form);
        toast("站点设置已保存；构建源代码将在下次编译时生效，页脚地址将在下次重建站点后生效", "ok");
        savedSettingsRef.current = settingsSnap;
      } catch (e) { toast(msg(e), "danger"); }
    });
  }

  // 文本字段渲染助手（普通函数而非组件，避免每次渲染重挂输入框）。
  type TextKey = Exclude<keyof SiteSettings, "nav">;
  const textField = (key: TextKey, label: string, props: InputHTMLAttributes<HTMLInputElement> = {}, hint?: ReactNode, grow = false) => {
    const node = (
      <Field label={label} hint={hint}><Input value={form[key]} onChange={(e) => patch({ [key]: e.target.value } as Partial<SiteSettings>)} {...props} /></Field>
    );
    return grow ? <div className="k-grow" style={{ minWidth: 200 }}>{node}</div> : node;
  };
  const row = (children: ReactNode) => <div className="k-row" style={{ alignItems: "flex-start" }}>{children}</div>;
  const updateLink = (index: number, field: keyof NavLink, value: string) =>
    patch({ nav: form.nav.map((l, i) => (i === index ? { ...l, [field]: value } : l)) });
  type NavRow = NavLink & { index: number };
  const navColumns: Column<NavRow>[] = [
    { key: "label", head: "标签", render: (r) => <Input value={r.label} onChange={(e) => updateLink(r.index, "label", e.target.value)} /> },
    { key: "href", head: "地址", render: (r) => <Input value={r.href} onChange={(e) => updateLink(r.index, "href", e.target.value)} /> },
    { key: "actions", head: "", align: "right", width: "80px", render: (r) => <Button size="sm" variant="ghost" onClick={() => patch({ nav: form.nav.filter((_, i) => i !== r.index) })}>删除</Button> },
  ];

  const pendingDeployment = serverBuild?.deployment?.state === "queued" && serverBuild.deployment.id !== resolvedDeploymentId ? serverBuild.deployment : null;
  const scopeText = serverBuild?.request
    ? serverBuild.request.sha256 ? (serverBuild.request.frontends.length > 0 ? "后端 + 管理端" : "仅后端") : "仅前端（不替换后端程序）"
    : "未知（刷新后核对）";
  const queued = serverBuild?.deployment?.state === "queued";
  const deployBlocked = deployBusy.busy || !!serverBuild?.running || queued;
  const hasBackend = !!serverBuild?.artifact?.sha256;
  const hasFrontends = (serverBuild?.artifact?.frontends?.length ?? 0) === 2;
  const scopeLabel = buildScope === "all" ? "前后端" : buildScope === "backend" ? "仅后端" : "仅前端";

  // 当前分节内容：字段与控件同原纵向堆叠版一致，只按选中分节渲染一张卡。
  const sectionNode: ReactNode = section === "site" ? (
    <Section title="站点信息">
      <Card>
        {row(<>
          {textField("site_name", "站点名称", { required: true }, undefined, true)}
          {textField("logo_url", "页头 Logo URL", { placeholder: "留空则显示站点名首字" }, undefined, true)}
        </>)}
        {textField("icon_url", "网站图标（favicon）", { placeholder: "浏览器标签页图标 URL，如 https://…/icon.svg；留空用内置默认图标" })}
        {textField("description", "站点描述", { maxLength: 300, placeholder: "用于 meta description / Open Graph，最多 300 字" })}
      </Card>
    </Section>
  ) : section === "nav" ? (
    <Section title="导航链接" extra={<Button size="sm" onClick={() => patch({ nav: [...form.nav, { label: "", href: "" }] })}>新增链接</Button>}>
      <DataTable columns={navColumns} rows={form.nav.map((link, index) => ({ ...link, index }))} rowKey={(r) => String(r.index)} empty="还没有导航链接，点右上「新增链接」添加。" />
    </Section>
  ) : section === "repo" ? (
    <Section title="源代码仓库">
      <Card>
        <Meta>选择站内源代码仓库和分支，用于编译 Rust 后端、管理端和编辑器。留空时使用服务器默认仓库与 <code>main</code>；保存后在下一次前后端编译时生效。</Meta>
        {row(<>
          <div className="k-grow" style={{ minWidth: 200 }}>
            <Field label="构建源代码仓库">
              <Select value={form.source_repo} onChange={(e) => patch({ source_repo: e.target.value })}>
                <option value="">默认（服务器配置）</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.slug} disabled={project.archived_at !== null}>
                    {project.slug}{project.archived_at ? "（已归档）" : ""}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <div className="k-grow" style={{ minWidth: 200 }}>
            {textField("source_branch", "分支", { list: "source-repo-branches", maxLength: 200, placeholder: "留空使用 main" })}
            <datalist id="source-repo-branches">{sourceBranches.map((branch) => <option key={branch} value={branch} />)}</datalist>
          </div>
        </>)}
        {textField("source_url", "页脚源代码地址", { type: "url", maxLength: 512, autoCapitalize: "none", autoCorrect: "off", spellCheck: false, placeholder: "例如：https://github.com/用户名/仓库名" }, "填写不含账号密码的 http(s) 绝对地址；留空则页脚不显示「源代码仓库」，保存后需重建站点生效。")}
      </Card>
    </Section>
  ) : section === "beian" ? (
    <Section title="备案信息">
      <Card>
        <Meta>按《互联网信息服务管理办法》与公安机关互联网站安全管理要求，境内运营的网站需在页脚展示备案号并链接至官方查询平台。留空则不显示对应条目；保存后需重建站点生效。</Meta>
        {textField("icp_beian", "ICP 备案号", { maxLength: 64, placeholder: "例如：京ICP备12345678号-1" })}
        {row(<>
          {textField("police_beian", "公安联网备案号", { maxLength: 64, placeholder: "例如：京公网安备 11010802012345号" }, undefined, true)}
          {textField("police_beian_code", "公安备案编号（数字，可选）", { maxLength: 32, inputMode: "numeric", placeholder: "留空则从左侧备案号自动提取" }, undefined, true)}
        </>)}
      </Card>
    </Section>
  ) : section === "rebuild" ? (
    <Section title="整站重建">
      <Card>
        {buildError && <p className="k-small k-danger-text" role="alert">{buildError}</p>}
        <div className="k-row">
          <Button onClick={() => void triggerRebuild()} disabled={rebuildBusy.busy || !!build?.running}>{rebuildBusy.busy ? "提交中…" : build?.running ? "构建中…" : "重建站点"}</Button>
          {build?.running && <span className="k-small k-muted">正在生成静态页面，完成后本页自动刷新状态。</span>}
        </div>
        {build?.last && !build.running && (
          <Meta>上次构建：{build.last.exit_code === null ? "启动失败" : build.last.exit_code === 0 ? "成功" : `失败（退出码 ${build.last.exit_code}）`}{build.last.finished_at !== null && <>，{fmtTime(build.last.finished_at)} 结束</>}</Meta>
        )}
        {build?.last?.exit_code != null && build.last.exit_code !== 0 && <LogPre text={build.last.tail || "（无输出）"} label="整站重建日志" />}
      </Card>
    </Section>
  ) : (
    <Section title="构建与部署">
      <Card>
        <Meta>
          从源代码仓库 <code>{serverBuild?.source_repo || "默认仓库"}</code> 的 <code>{serverBuild?.source_branch || "main"}</code> 分支同一提交构建，范围可选前后端、仅后端或仅前端；
          未构建的组件沿用上一版产物，部署时也可按组件分别提交。
          {serverBuild?.auto_deploy
            ? " 编译成功后提交部署请求；在网站上重新验证并批准或拒绝后，root 部署器才会替换线上产物，健康检查失败时恢复旧版本。"
            : " 构建不会替换正在运行的程序；部署前请校验产物 SHA-256 并备份旧版本。"}
        </Meta>
        {serverBuildError && <p className="k-small k-danger-text" role="alert">{serverBuildError}</p>}
        {serverBuild && !serverBuild.available && <p className="k-small k-danger-text">{serverBuild.unavailable_reason || "当前服务器不支持前后端构建"}</p>}
        {serverBuild?.available && (
          <Meta>
            最长 {Math.round(serverBuild.timeout_secs / 60)} 分钟{serverBuild.auto_deploy && <> · 编译后提交部署批准</>}
            {!serverBuild.step_up_required && <> · 快照目录：<code>{serverBuild.source_dir}</code></>}
          </Meta>
        )}
        {serverBuild?.step_up_required && <Meta>重新验证后可查看快照目录、编译日志和下载产物。</Meta>}
        <div className="k-row" style={{ alignItems: "flex-end" }}>
          <Field label="构建范围">
            <Select value={buildScope} onChange={(e) => setBuildScope(e.target.value as BuildScope)} disabled={!!serverBuild?.running || queued}>
              <option value="all" disabled={!serverBuild?.backend_ready || !serverBuild?.frontends_ready}>前后端</option>
              <option value="backend" disabled={!serverBuild?.backend_ready}>仅后端</option>
              <option value="frontends" disabled={!serverBuild?.frontends_ready}>仅前端</option>
            </Select>
          </Field>
          <Button variant="primary" onClick={() => void triggerServerBuild()} disabled={!serverBuild?.available || !!serverBuild?.running || queued || serverBuildStarting}>{queued ? "等待网站审批…" : serverBuild?.running ? "编译中…" : serverBuildStarting ? "正在启动…" : `${serverBuild?.auto_deploy ? "编译并提交部署" : "编译产物"}（${scopeLabel}）`}</Button>
          {serverBuild?.step_up_required && (
            <Button onClick={() => { serverBuildGeneration.current += 1; requestStepUp(refreshServerBuild); }}>重新验证以查看构建详情</Button>
          )}
          {serverBuild?.artifact && (
            <Button onClick={downloadServerBuild} disabled={downloading || !hasBackend}>{downloading ? "正在校验并下载…" : "下载后端产物"}</Button>
          )}
        </div>
        {serverBuild?.available && !serverBuild.step_up_required && serverBuild.artifact && (
          <div className="k-row">
            <span className="k-small k-muted">不重新编译，分别更新：</span>
            <Button size="sm" onClick={() => void triggerDeploy("backend")} disabled={deployBlocked || !hasBackend}>部署后端</Button>
            <Button size="sm" onClick={() => void triggerDeploy("frontends")} disabled={deployBlocked || !hasFrontends}>部署前端</Button>
            <Button size="sm" onClick={() => void triggerDeploy("all")} disabled={deployBlocked || !hasBackend || !hasFrontends}>全部部署</Button>
          </div>
        )}
        {(serverBuild?.running || queued) && (
          <Meta>{queued ? "编译已完成，请核对产物摘要并在网站上批准或拒绝；处理前不会替换线上程序。" : "服务器正在编译前后端，关闭页面不会中断；重新打开页面可继续查看状态。"}</Meta>
        )}
        {serverBuild?.deployment && (
          <div className="k-stack" style={{ gap: 2 }}>
            <p className="k-small">部署状态：{serverBuild.deployment.state === "queued" ? "等待网站审批" : serverBuild.deployment.state === "succeeded" ? "成功" : serverBuild.deployment.state === "rolled_back" ? "失败并已回滚" : serverBuild.deployment.state === "rejected" ? "已拒绝" : "失败"}{serverBuild.deployment.finished_at !== null && <>，{fmtTime(serverBuild.deployment.finished_at)} 结束</>}</p>
            <p className={`k-small ${serverBuild.deployment.state === "failed" || serverBuild.deployment.state === "rolled_back" ? "k-danger-text" : "k-muted"}`}>{serverBuild.deployment.message}</p>
          </div>
        )}
        {serverBuild?.last && (
          <Meta>
            {serverBuild.running ? "本次编译：" : "上次编译："}{serverBuild.last.exit_code === null ? (serverBuild.running ? "进行中" : "构建失败") : serverBuild.last.exit_code === 0 ? "成功" : `失败（退出码 ${serverBuild.last.exit_code}）`}
            {serverBuild.last.finished_at !== null && <>，{fmtTime(serverBuild.last.finished_at)} 结束</>}{serverBuild.last.duration_secs != null && <> · 总耗时 {fmtDuration(serverBuild.last.duration_secs)}</>}
          </Meta>
        )}
        {serverBuild?.artifact && <ArtifactMeta a={serverBuild.artifact} />}
        {serverBuild?.last && serverBuild.last.exit_code !== 0 && serverBuild.artifact && <Meta>最近一次编译未成功，当前下载的是上一次成功产物。</Meta>}
        {serverBuild?.artifact?.frontends?.map((f) => (
          <div className="k-stack" key={f.name} style={{ gap: 2 }}>
            <p className="k-small"><strong>{f.name === "admin" ? "管理端" : "编辑器"}</strong> <code>{f.filename}</code> · {fmtBytes(f.size)}</p>
            <Meta>编译耗时 {fmtDuration(f.build_duration_secs)} · SHA-256：<code>{f.sha256}</code></Meta>
          </div>
        ))}
        {serverBuild?.last && <LogPre text={serverBuild.last.tail || "正在等待编译输出…"} label="前后端编译日志" />}
      </Card>
    </Section>
  );

  // 表单分节仍包在 <form> 内、保存行随分节常驻；整站重建与构建与部署直接渲染，各自面板内滚。
  const sectionBody = FORM_SECTIONS.includes(section) ? (
    <form className="k-scroll k-stack" onSubmit={(e) => void save(e)}>
      {sectionNode}
      <div className="k-row">
        <Button variant="primary" type="submit" disabled={busy}>{busy ? "保存中…" : "保存设置"}</Button>
        {settingsDirty && <Badge tone="warn">未保存</Badge>}
      </div>
    </form>
  ) : (
    <div className="k-scroll k-stack">{sectionNode}</div>
  );

  return (
    <div className="k-view">
      {loadError && <ErrorState message={loadError} />}
      {pendingDeployment && (
        <section className="k-card" style={{ borderColor: "var(--k-warn)", borderWidth: 2, flex: "none" }} aria-label="待批准部署">
          <div className="k-spread"><strong>有待批准的部署</strong><Badge tone="warn">需要处理</Badge></div>
          <p className="k-small k-muted">产物已构建完成，批准或拒绝后此框会消失。</p>
          <div className="k-stack k-small" style={{ gap: 2 }}>
            <span>请求：<code>{pendingDeployment.id}</code></span>
            <span>范围：{scopeText}</span>
            {serverBuild?.artifact && <span>提交：<code>{serverBuild.artifact.commit || "未知"}</code></span>}
            {serverBuild?.artifact && <span style={{ overflowWrap: "anywhere" }}>SHA-256：<code>{serverBuild.request?.sha256 || "（本次无后端产物）"}</code></span>}
          </div>
          {serverBuild?.step_up_required && <p className="k-small k-muted">重新验证身份后可核对并处理部署。</p>}
          {decisionError && <p className="k-small k-danger-text" role="alert">{decisionError}</p>}
          <div className="k-row">
            <Button size="sm" onClick={() => void copyDeploymentDigest()}>复制摘要</Button>
            <span className="k-grow" />
            <Button variant="danger" onClick={() => decideDeployment("reject")} disabled={deploymentAction !== null}>{deploymentAction === "reject" ? "正在拒绝…" : "拒绝部署"}</Button>
            <Button variant="primary" onClick={() => decideDeployment("approve")} disabled={deploymentAction !== null}>{deploymentAction === "approve" ? "正在批准…" : serverBuild?.step_up_required ? "重新验证并批准" : "核对并批准"}</Button>
          </div>
        </section>
      )}
      {narrow ? (
        <>
          {/* 窄屏：分节导航收成顶部水平滚动 pill 行，内容区面板内滚。 */}
          <nav aria-label="分节导航" style={{ flex: "none", display: "flex", gap: 6, overflowX: "auto", overscrollBehaviorX: "contain", paddingBottom: 2 }}>
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                type="button"
                className={section === s.id ? "k-nav-item k-nav-item-active" : "k-nav-item"}
                style={{ flex: "none", flexDirection: "row", minHeight: 0, padding: "6px 14px", borderRadius: "var(--k-r-full)", whiteSpace: "nowrap" }}
                aria-current={section === s.id ? "true" : undefined}
                onClick={() => setSection(s.id)}
              >
                <span>{s.label}</span>
                {settingsDirty && FORM_SECTIONS.includes(s.id) && <Badge tone="warn">未保存</Badge>}
              </button>
            ))}
          </nav>
          {sectionBody}
        </>
      ) : (
        <div className="k-split" style={{ gridTemplateColumns: "180px minmax(0, 1fr)" }}>
          {/* 宽屏：左侧固定分节导航，右侧仅渲染当前选中分节，切换不整页滚动。 */}
          <nav aria-label="分节导航" className="k-scroll k-scroll-y">
            <div className="k-nav">
              {SECTIONS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={section === s.id ? "k-nav-item k-nav-item-active" : "k-nav-item"}
                  aria-current={section === s.id ? "true" : undefined}
                  onClick={() => setSection(s.id)}
                >
                  <span>{s.label}</span>
                  {settingsDirty && FORM_SECTIONS.includes(s.id) && <Badge tone="warn">未保存</Badge>}
                </button>
              ))}
            </div>
          </nav>
          {sectionBody}
        </div>
      )}
      <StepUpDialog
        open={stepUpOpen}
        onClose={() => { setStepUpOpen(false); setPendingAction(null); }}
        onSuccess={() => { setStepUpOpen(false); const action = pendingAction; setPendingAction(null); if (action) void action(); }}
      />
    </div>
  );
}