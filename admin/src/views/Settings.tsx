import { useEffect, useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { api, isStepUpRequired, type BuildScope, type BuildStatus, type NavLink, type Project, type ServerBuildStatus, type SiteSettings } from "../lib/api";
import { Badge, Btn, EmptyState, ErrorState, Inp, Lbl, Sel, useConfirm, useToast } from "../ui/primitives";
import { SecNav, errMsg, fmtTime, useDirtyGuard, usePolling } from "./common";
import { DeploySection, LogPre, Meta, PendingCard } from "./settingsDeploy";
import { StepUpDialog } from "./StepUp";

const EMPTY_SITE: SiteSettings = {
  site_name: "", description: "", logo_url: "", icon_url: "", source_url: "", nav: [],
  icp_beian: "", police_beian: "", police_beian_code: "", source_repo: "", source_branch: "",
};

/** 分节导航：左列竖排（窄屏自动收成顶部水平滚动行）；右侧一次只渲染一节。 */
type SectionId = "site" | "nav" | "repo" | "beian" | "rebuild" | "deploy";
const SECTIONS: { key: SectionId; label: string; form?: boolean }[] = [
  { key: "site", label: "站点信息", form: true },
  { key: "nav", label: "导航链接", form: true },
  { key: "repo", label: "源代码", form: true },
  { key: "beian", label: "备案", form: true },
  { key: "rebuild", label: "整站重建" },
  { key: "deploy", label: "构建部署" },
];
/** 前四节是站点设置表单字段；整站重建与构建部署不经表单提交。 */
const FORM_SECTIONS: readonly SectionId[] = ["site", "nav", "repo", "beian"];

export function Settings() {
  const [form, setForm] = useState<SiteSettings>(EMPTY_SITE);
  const patch = (p: Partial<SiteSettings>) => setForm((f) => ({ ...f, ...p }));
  const [section, setSection] = useState<SectionId>("site");
  const [projects, setProjects] = useState<Project[]>([]);
  const [sourceBranches, setSourceBranches] = useState<string[]>([]);
  const [loadError, setLoadError] = useState("");
  const toast = useToast();
  const confirm = useConfirm();
  const [saving, setSaving] = useState(false);
  const [rebuildBusy, setRebuildBusy] = useState(false);
  const [deployBusy, setDeployBusy] = useState(false);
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
  useDirtyGuard(settingsDirty, "站点设置有未保存的改动，离开将丢失这些改动。确定离开吗？", "未保存的改动");

  useEffect(() => {
    api.getSettings().then((result) => {
      const s = result.site;
      const site: SiteSettings = { ...s, icon_url: s.icon_url ?? "", source_url: s.source_url ?? "", nav: s.nav ?? [], icp_beian: s.icp_beian ?? "", police_beian: s.police_beian ?? "", police_beian_code: s.police_beian_code ?? "", source_repo: s.source_repo ?? "", source_branch: s.source_branch ?? "" };
      setForm(site);
      savedSettingsRef.current = JSON.stringify(site);
    }).catch((e) => setLoadError(errMsg(e)));
    api.projects(true).then((result) => setProjects(result.items)).catch((e) => setLoadError(errMsg(e)));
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
      .catch((e) => { if (!cancelled) toast(errMsg(e), "danger"); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, form.source_repo]);

  const serverPending = !!serverBuild?.running || serverBuild?.deployment?.state === "queued";
  // 构建/审批进行中每 2 秒跟进状态；空闲时停表。
  usePolling(() => {
    if (build?.running) api.buildStatus().then((r) => { setBuild(r); setBuildError(""); }).catch((e) => setBuildError(errMsg(e)));
    if (serverPending) void refreshServerBuild();
  }, 2000, !!build?.running || serverPending);

  function requestStepUp(action: () => Promise<void>) {
    setPendingAction(() => action);
    setStepUpOpen(true);
  }

  async function refreshServerBuild() {
    const generation = ++serverBuildGeneration.current;
    try {
      const result = await api.serverBuildStatus();
      if (generation !== serverBuildGeneration.current) return;
      setServerBuild(result);
      setServerBuildError("");
    } catch (e) {
      if (generation === serverBuildGeneration.current) setServerBuildError(errMsg(e));
    }
  }

  async function triggerRebuild() {
    setRebuildBusy(true);
    setBuildError("");
    try {
      setBuild(await api.rebuild());
      toast("已提交整站重建", "ok");
    } catch (e) {
      if (isStepUpRequired(e)) requestStepUp(triggerRebuild);
      else setBuildError(errMsg(e));
    } finally {
      setRebuildBusy(false);
    }
  }

  async function triggerServerBuild() {
    if (serverBuildStarting) return;
    const generation = ++serverBuildGeneration.current;
    setServerBuildStarting(true);
    setServerBuildError("");
    try {
      const result = await api.startServerBuild(buildScope);
      if (generation === serverBuildGeneration.current) setServerBuild(result);
    } catch (e) {
      if (isStepUpRequired(e)) requestStepUp(triggerServerBuild);
      else setServerBuildError(errMsg(e));
    } finally {
      setServerBuildStarting(false);
    }
  }

  // 不重新编译，按组件提交部署请求：前后端可分别更新。
  async function triggerDeploy(scope: BuildScope) {
    setDeployBusy(true);
    setServerBuildError("");
    try {
      setServerBuild(await api.deployServerBuild(scope));
    } catch (e) {
      if (isStepUpRequired(e)) requestStepUp(() => triggerDeploy(scope));
      else setServerBuildError(errMsg(e));
    } finally {
      setDeployBusy(false);
    }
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
    } catch (e) {
      if (isStepUpRequired(e)) requestStepUp(performDownload);
      else setServerBuildError(errMsg(e));
    } finally {
      setDownloading(false);
    }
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
      if (!(await confirmDecision(rejecting, requestId, scopeLines, frontends.length, frontendLines, consequence))) return;
      if (rejecting) await api.rejectDeployment(requestId, artifact.sha256, frontends);
      else await api.approveDeployment(requestId, artifact.sha256, frontends);
      setResolvedDeploymentId(requestId);
      setServerBuild({
        ...latest,
        deployment: { ...latest.deployment, message: rejecting ? "已通过网站拒绝部署；未安装任何产物。" : "已通过网站批准，root 部署器正在校验并部署；健康检查失败时自动回滚。" },
      });
      toast(rejecting ? "已拒绝部署" : "已批准部署", "ok");
    } catch (e) {
      if (isStepUpRequired(e)) requestStepUp(() => performDeploymentDecision(action));
      else setDecisionError(errMsg(e));
    } finally {
      setDeploymentAction(null);
    }
  }

  // 审批确认：绑定请求 ID、提交、各组件 SHA-256 摘要全文与后果说明。
  async function confirmDecision(rejecting: boolean, requestId: string, scopeLines: string, frontendCount: number, frontendLines: string, consequence: string): Promise<boolean> {
    return confirm(
      `确认${rejecting ? "拒绝" : "批准"}部署 ${requestId}？\n${scopeLines}前端产物：${frontendCount} 个\n${frontendLines}\n\n${consequence}`,
      { title: rejecting ? "拒绝部署" : "批准部署", okLabel: rejecting ? "拒绝" : "批准", danger: true },
    );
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
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      toast("产物摘要已复制", "ok");
    } catch {
      toast("复制失败，请手动选择摘要文本", "danger");
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      await api.saveSettings(form);
      toast("站点设置已保存；构建源代码将在下次编译时生效，页脚地址将在下次重建站点后生效", "ok");
      savedSettingsRef.current = settingsSnap;
    } catch (e) {
      toast(errMsg(e), "danger");
    } finally {
      setSaving(false);
    }
  }

  // 文本字段渲染助手（普通函数而非组件，避免每次渲染重挂输入框）。
  type TextKey = Exclude<keyof SiteSettings, "nav">;
  const textField = (key: TextKey, label: string, props: InputHTMLAttributes<HTMLInputElement> = {}, hint?: ReactNode, grow = false) => {
    const node = (
      <Lbl label={label} hint={hint}>
        <Inp value={form[key]} onChange={(e) => patch({ [key]: e.target.value } as Partial<SiteSettings>)} {...props} />
      </Lbl>
    );
    return grow ? <div className="grow" style={{ minWidth: 200 }}>{node}</div> : node;
  };
  const updateLink = (index: number, field: keyof NavLink, value: string) =>
    patch({ nav: form.nav.map((l, i) => (i === index ? { ...l, [field]: value } : l)) });

  const pendingDeployment = serverBuild?.deployment?.state === "queued" && serverBuild.deployment.id !== resolvedDeploymentId ? serverBuild.deployment : null;

  // 当前分节内容：字段与控件同原纵向堆叠版一致，只按选中分节渲染一张卡。
  const sectionNode: ReactNode = section === "site" ? (
    <section className="card">
      <h2 className="card-title">站点信息</h2>
      <div className="row" style={{ alignItems: "flex-start" }}>
        {textField("site_name", "站点名称", { required: true }, undefined, true)}
        {textField("logo_url", "页头 Logo URL", { placeholder: "留空则显示站点名首字" }, undefined, true)}
      </div>
      {textField("icon_url", "网站图标（favicon）", { placeholder: "浏览器标签页图标 URL，如 https://…/icon.svg；留空用内置默认图标" })}
      {textField("description", "站点描述", { maxLength: 300, placeholder: "用于 meta description / Open Graph，最多 300 字" })}
    </section>
  ) : section === "nav" ? (
    <section className="card">
      <div className="spread">
        <h2 className="card-title" style={{ margin: 0, fontSize: 16 }}>导航链接</h2>
        <Btn size="sm" onClick={() => patch({ nav: [...form.nav, { label: "", href: "" }] })}>新增链接</Btn>
      </div>
      {form.nav.length === 0 ? (
        <EmptyState title="还没有导航链接" hint="点右上「新增链接」添加。" />
      ) : (
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>标签</th>
                <th>地址</th>
                <th style={{ width: 80 }} />
              </tr>
            </thead>
            <tbody>
              {form.nav.map((link, index) => (
                <tr key={index}>
                  <td><Inp value={link.label} onChange={(e) => updateLink(index, "label", e.target.value)} /></td>
                  <td><Inp value={link.href} onChange={(e) => updateLink(index, "href", e.target.value)} /></td>
                  <td><Btn size="sm" variant="ghost" onClick={() => patch({ nav: form.nav.filter((_, i) => i !== index) })}>删除</Btn></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  ) : section === "repo" ? (
    <section className="card">
      <h2 className="card-title">源代码仓库</h2>
      <Meta>选择站内源代码仓库和分支，用于编译 Rust 后端和管理端。留空时使用服务器默认仓库与 <code>main</code>；保存后在下一次前后端编译时生效。</Meta>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <div className="grow" style={{ minWidth: 200 }}>
          <Lbl label="构建源代码仓库">
            <Sel value={form.source_repo} onChange={(e) => patch({ source_repo: e.target.value })}>
              <option value="">默认（服务器配置）</option>
              {projects.map((project) => (
                <option key={project.id} value={project.slug} disabled={project.archived_at !== null}>
                  {project.slug}{project.archived_at ? "（已归档）" : ""}
                </option>
              ))}
            </Sel>
          </Lbl>
        </div>
        <div className="grow" style={{ minWidth: 200 }}>
          {textField("source_branch", "分支", { list: "source-repo-branches", maxLength: 200, placeholder: "留空使用 main" })}
          <datalist id="source-repo-branches">{sourceBranches.map((branch) => <option key={branch} value={branch} />)}</datalist>
        </div>
      </div>
      {textField("source_url", "页脚源代码地址", { type: "url", maxLength: 512, autoCapitalize: "none", autoCorrect: "off", spellCheck: false, placeholder: "例如：https://github.com/用户名/仓库名" }, "填写不含账号密码的 http(s) 绝对地址；留空则页脚不显示「源代码仓库」，保存后需重建站点生效。")}
    </section>
  ) : section === "beian" ? (
    <section className="card">
      <h2 className="card-title">备案信息</h2>
      <Meta>按《互联网信息服务管理办法》与公安机关互联网站安全管理要求，境内运营的网站需在页脚展示备案号并链接至官方查询平台。留空则不显示对应条目；保存后需重建站点生效。</Meta>
      {textField("icp_beian", "ICP 备案号", { maxLength: 64, placeholder: "例如：京ICP备12345678号-1" })}
      <div className="row" style={{ alignItems: "flex-start" }}>
        {textField("police_beian", "公安联网备案号", { maxLength: 64, placeholder: "例如：京公网安备 11010802012345号" }, undefined, true)}
        {textField("police_beian_code", "公安备案编号（数字，可选）", { maxLength: 32, inputMode: "numeric", placeholder: "留空则从左侧备案号自动提取" }, undefined, true)}
      </div>
    </section>
  ) : section === "rebuild" ? (
    <section className="card">
      <h2 className="card-title">整站重建</h2>
      {buildError && <p style={{ color: "var(--danger)", fontSize: 13, margin: 0 }} role="alert">{buildError}</p>}
      <div className="row">
        <Btn onClick={() => void triggerRebuild()} disabled={rebuildBusy || !!build?.running}>
          {rebuildBusy ? "提交中…" : build?.running ? "构建中…" : "重建站点"}
        </Btn>
        {build?.running && <span style={{ color: "var(--muted)", fontSize: 13 }}>正在生成静态页面，完成后本页自动刷新状态。</span>}
      </div>
      {build?.last && !build.running && (
        <Meta>上次构建：{build.last.exit_code === null ? "启动失败" : build.last.exit_code === 0 ? "成功" : `失败（退出码 ${build.last.exit_code}）`}{build.last.finished_at !== null && <>，{fmtTime(build.last.finished_at)} 结束</>}</Meta>
      )}
      {build?.last?.exit_code != null && build.last.exit_code !== 0 && <LogPre text={build.last.tail || "（无输出）"} label="整站重建日志" />}
    </section>
  ) : (
    <DeploySection
      serverBuild={serverBuild}
      error={serverBuildError}
      scope={buildScope}
      onScopeChange={setBuildScope}
      starting={serverBuildStarting}
      deploying={deployBusy}
      downloading={downloading}
      onBuild={() => void triggerServerBuild()}
      onDeploy={(s) => void triggerDeploy(s)}
      onDownload={downloadServerBuild}
      onStepUp={() => { serverBuildGeneration.current += 1; requestStepUp(refreshServerBuild); }}
    />
  );

  // 表单分节仍包在 <form> 内、保存行随分节常驻；整站重建与构建部署直接渲染。
  const sectionBody = FORM_SECTIONS.includes(section) ? (
    <form onSubmit={(e) => void save(e)} className="settings-form" style={{ display: "grid", gap: 12 }}>
      {sectionNode}
      <div className="row settings-save">
        <Btn variant="primary" type="submit" disabled={saving}>{saving ? "保存中…" : "保存设置"}</Btn>
        {settingsDirty && <Badge tone="warn">未保存</Badge>}
      </div>
    </form>
  ) : (
    <div style={{ display: "grid", gap: 12 }}>{sectionNode}</div>
  );

  return (
    <div className="admin-view settings-view" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {loadError && <ErrorState message={loadError} />}
      {pendingDeployment && serverBuild && (
        <PendingCard
          serverBuild={serverBuild}
          request={serverBuild.request}
          decisionError={decisionError}
          action={deploymentAction}
          onCopy={() => void copyDeploymentDigest()}
          onReject={() => decideDeployment("reject")}
          onApprove={() => decideDeployment("approve")}
        />
      )}
      <div className="ws-split" style={{ flex: 1, minHeight: 0 }}>
        <div className="ws-pane">
          <SecNav items={SECTIONS} value={section} onChange={setSection} dirty={settingsDirty} />
        </div>
        <div className="ws-pane">
          <div className="ws-scroll">
            {sectionBody}
          </div>
        </div>
      </div>
      <StepUpDialog
        open={stepUpOpen}
        onClose={() => { setStepUpOpen(false); setPendingAction(null); }}
        onSuccess={() => {
          setStepUpOpen(false);
          const action = pendingAction;
          setPendingAction(null);
          if (action) void action();
        }}
      />
    </div>
  );
}
