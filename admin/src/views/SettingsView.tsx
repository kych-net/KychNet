import { useEffect, useRef, useState } from "react";
import { api, BuildStatus, BuildScope, isStepUpRequired, NavLink, Project, ServerBuildStatus } from "../api";
import { StepUpDialog } from "../components/StepUpDialog";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { useFeedback } from "@shared/hooks/useFeedback";
import { useBusy } from "@shared/hooks/useBusy";

function formatTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString();
}

function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null) return "未知";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`;
}

function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function SettingsView() {
  const [siteName, setSiteName] = useState("");
  const [description, setDescription] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  const [iconUrl, setIconUrl] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [icpBeian, setIcpBeian] = useState("");
  const [policeBeian, setPoliceBeian] = useState("");
  const [policeBeianCode, setPoliceBeianCode] = useState("");
  const [sourceRepo, setSourceRepo] = useState("");
  const [sourceBranch, setSourceBranch] = useState("");
  const [projects, setProjects] = useState<Project[]>([]);
  const [sourceBranches, setSourceBranches] = useState<string[]>([]);
  const [nav, setNav] = useState<NavLink[]>([]);
  const { error, notice, setError, setNotice } = useFeedback();
  const { busy, run } = useBusy();
  const rebuildBusy = useBusy();
  const confirm = useConfirm();
  const { setGuard, setDirty: setGlobalDirty } = useNavigationGuard();
  const [build, setBuild] = useState<BuildStatus | null>(null);
  const [buildError, setBuildError] = useState("");
  const [serverBuild, setServerBuild] = useState<ServerBuildStatus | null>(null);
  const [serverBuildError, setServerBuildError] = useState("");
  const [serverBuildStarting, setServerBuildStarting] = useState(false);
  const [buildScope, setBuildScope] = useState<BuildScope>("all");
  const deployBusy = useBusy();
  const [serverBuildDownloading, setServerBuildDownloading] = useState(false);
  const [deploymentAction, setDeploymentAction] = useState<"approve" | "reject" | null>(null);
  const [digestCopied, setDigestCopied] = useState(false);

  // 审批框「复制摘要」：把请求 ID/提交/各组件摘要一次复制，便于可信渠道核对。
  async function copyDeploymentDigest() {
    const request = serverBuild?.request;
    const artifact = serverBuild?.artifact;
    if (!request) return;
    const lines = [
      `部署请求：${request.id}`,
      `提交：${artifact?.commit || "未知"}`,
      request.sha256 ? `后端 SHA-256：${request.sha256}` : "后端：本次不更新",
      ...request.frontends.map(
        (frontend) => `${frontend.name} SHA-256：${frontend.sha256}（${frontend.size} 字节）`,
      ),
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setDigestCopied(true);
      window.setTimeout(() => setDigestCopied(false), 1600);
    } catch {
      setServerBuildError("复制失败，请手动选择摘要文本");
    }
  }
  const [resolvedDeploymentId, setResolvedDeploymentId] = useState<string | null>(null);
  const [deploymentDecisionError, setDeploymentDecisionError] = useState("");
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);
  const serverBuildGeneration = useRef(0);

  // 表单快照比对：加载成功前不算脏，避免初始空值误报「未保存」。
  const settingsSnap = JSON.stringify([
    siteName, description, logoUrl, iconUrl, sourceUrl, nav,
    icpBeian, policeBeian, policeBeianCode, sourceRepo, sourceBranch,
  ]);
  const savedSettingsRef = useRef<string | null>(null);
  const settingsDirty = savedSettingsRef.current !== null && settingsSnap !== savedSettingsRef.current;
  const settingsDirtyRef = useRef(false);
  settingsDirtyRef.current = settingsDirty;

  useEffect(() => {
    setGlobalDirty(settingsDirty);
  }, [settingsDirty, setGlobalDirty]);

  useEffect(() => {
    setGuard(async () => {
      if (!settingsDirtyRef.current) return true;
      return confirm("站点设置有未保存的改动，离开将丢失这些改动。确定离开吗？", {
        title: "未保存的改动",
        confirmLabel: "放弃改动并离开",
        cancelLabel: "继续编辑",
        danger: true,
      });
    });
    return () => setGuard(null);
  }, [setGuard, confirm]);

  useEffect(() => {
    if (!settingsDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [settingsDirty]);

  useEffect(() => {
    api
      .getSettings()
      .then((result) => {
        setSiteName(result.site.site_name);
        setDescription(result.site.description);
        setLogoUrl(result.site.logo_url);
        setIconUrl(result.site.icon_url ?? "");
        setSourceUrl(result.site.source_url ?? "");
        setIcpBeian(result.site.icp_beian ?? "");
        setPoliceBeian(result.site.police_beian ?? "");
        setPoliceBeianCode(result.site.police_beian_code ?? "");
        setSourceRepo(result.site.source_repo ?? "");
        setSourceBranch(result.site.source_branch ?? "");
        setNav(result.site.nav);
        savedSettingsRef.current = JSON.stringify([
          result.site.site_name, result.site.description, result.site.logo_url,
          result.site.icon_url ?? "", result.site.source_url ?? "", result.site.nav,
          result.site.icp_beian ?? "", result.site.police_beian ?? "",
          result.site.police_beian_code ?? "", result.site.source_repo ?? "",
          result.site.source_branch ?? "",
        ]);
      })
      .catch((e) => setError((e as Error).message));
    api
      .projects(true)
      .then((result) => setProjects(result.items))
      .catch((e) => setError((e as Error).message));
    const controller = new AbortController();
    const generation = serverBuildGeneration.current;
    api.buildStatus(controller.signal).then(setBuild).catch(() => {
      // 构建状态只是辅助信息，加载失败不挡设置页
    });
    api
      .serverBuildStatus(controller.signal)
      .then((result) => {
        if (generation === serverBuildGeneration.current) {
          setServerBuild(result);
          setServerBuildError("");
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setServerBuildError((e as Error).message);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!sourceRepo) {
      setSourceBranches([]);
      return;
    }
    const project = projects.find((item) => item.slug === sourceRepo);
    if (!project) return;
    let cancelled = false;
    api
      .project(project.id)
      .then((result) => {
        if (!cancelled) setSourceBranches(result.branches);
      })
      .catch((e) => {
        if (!cancelled) setError((e as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [projects, sourceRepo]);

  useEffect(() => {
    const serverBuildPending =
      !!serverBuild?.running || serverBuild?.deployment?.state === "queued";
    if (!build?.running && !serverBuildPending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    async function poll() {
      const generation = serverBuildGeneration.current;
      await Promise.all([
        build?.running
          ? api
              .buildStatus(controller.signal)
              .then((result) => {
                if (!disposed) {
                  setBuild(result);
                  setBuildError("");
                }
              })
              .catch((e) => {
                if (!disposed) setBuildError((e as Error).message);
              })
          : Promise.resolve(),
        serverBuildPending
          ? api
              .serverBuildStatus(controller.signal)
              .then((result) => {
                if (!disposed && generation === serverBuildGeneration.current) {
                  setServerBuild(result);
                  setServerBuildError("");
                }
              })
              .catch((e) => {
                if (!disposed) setServerBuildError((e as Error).message);
              })
          : Promise.resolve(),
      ]);
      if (!disposed) timer = setTimeout(poll, 2000);
    }

    void poll();
    return () => {
      disposed = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [build?.running, serverBuild?.running, serverBuild?.deployment?.state]);

  function requestStepUp(action: () => Promise<void>) {
    setPendingAction(() => action);
    setStepUpOpen(true);
  }

  async function triggerRebuild() {
    await rebuildBusy.run(async () => {
      setBuildError("");
      try {
        setBuild(await api.rebuild());
      } catch (e) {
        if (isStepUpRequired(e)) {
          requestStepUp(triggerRebuild);
        } else {
          setBuildError((e as Error).message);
        }
      }
    });
  }

  async function refreshServerBuild() {
    const generation = ++serverBuildGeneration.current;
    try {
      const result = await api.serverBuildStatus();
      if (generation === serverBuildGeneration.current) {
        setServerBuild(result);
        setServerBuildError("");
      }
    } catch (e) {
      if (generation === serverBuildGeneration.current) {
        setServerBuildError((e as Error).message);
      }
    }
  }

  function requestServerBuildAccess() {
    serverBuildGeneration.current += 1;
    setPendingAction(() => refreshServerBuild);
    setStepUpOpen(true);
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
      if (isStepUpRequired(e)) {
        requestStepUp(triggerServerBuild);
      } else {
        setServerBuildError((e as Error).message);
      }
    } finally {
      setServerBuildStarting(false);
    }
  }

  // 不重新编译，按组件提交部署请求：前后端可分别更新。
  async function triggerDeploy(scope: BuildScope) {
    await deployBusy.run(async () => {
      setServerBuildError("");
      try {
        setServerBuild(await api.deployServerBuild(scope));
      } catch (e) {
        if (isStepUpRequired(e)) {
          requestStepUp(() => triggerDeploy(scope));
        } else {
          setServerBuildError((e as Error).message);
        }
      }
    });
  }

  async function performServerBuildDownload() {
    const generation = ++serverBuildGeneration.current;
    setServerBuildDownloading(true);
    setServerBuildError("");
    try {
      const latest = await api.serverBuildStatus();
      if (generation !== serverBuildGeneration.current) return;
      setServerBuild(latest);
      if (latest.step_up_required) {
        requestStepUp(performServerBuildDownload);
        return;
      }
      if (!latest.artifact) throw new Error("还没有可下载的二进制");
      const { blob, filename } = await api.downloadServerBuild(latest.artifact);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      if (isStepUpRequired(e)) {
        requestStepUp(performServerBuildDownload);
      } else {
        setServerBuildError((e as Error).message);
      }
    } finally {
      setServerBuildDownloading(false);
    }
  }

  function downloadServerBuild() {
    if (serverBuild?.step_up_required) {
      serverBuildGeneration.current += 1;
      requestStepUp(performServerBuildDownload);
      return;
    }
    void performServerBuildDownload();
  }

  async function performDeploymentDecision(action: "approve" | "reject") {
    const generation = ++serverBuildGeneration.current;
    setDeploymentAction(action);
    setDeploymentDecisionError("");
    try {
      const latest = await api.serverBuildStatus();
      if (generation !== serverBuildGeneration.current) return;
      setServerBuild(latest);
      if (latest.step_up_required) {
        requestStepUp(() => performDeploymentDecision(action));
        return;
      }
      const artifact = latest.artifact;
      const requestId = artifact?.deployment_request_id ?? latest.deployment?.id;
      if (!artifact || !requestId || latest.deployment?.state !== "queued") {
        throw new Error("当前没有待处理的部署请求，请刷新后重试");
      }
      const frontends = (latest.request
        ? latest.request.frontends
        : (artifact.frontends ?? [])
      ).map(({ name, filename, size, sha256 }) => ({
        name,
        filename,
        size,
        sha256,
      }));
      const backendSha = latest.request ? latest.request.sha256 : artifact.sha256;
      const rejecting = action === "reject";
      const consequence = rejecting
        ? "拒绝后不会安装任何产物，当前线上程序保持不变。"
        : "批准后将由 root 部署器替换所选组件的线上产物，并自动执行健康检查与失败回滚。";
      const scopeLines = backendSha
        ? `后端提交：${artifact.commit || "未知"}\nSHA-256：${backendSha}\n`
        : "本次仅更新前端，不替换后端程序\n";
      if (!(await confirm(
        `确认${rejecting ? "拒绝" : "批准"}部署 ${requestId}？\n${scopeLines}前端产物：${frontends.length} 个\n\n${consequence}`,
        {
          title: rejecting ? "拒绝部署" : "批准部署",
          confirmLabel: rejecting ? "拒绝" : "批准",
          danger: true,
        },
      ))) return;
      if (rejecting) {
        await api.rejectDeployment(requestId, artifact.sha256, frontends);
      } else {
        await api.approveDeployment(requestId, artifact.sha256, frontends);
      }
      setResolvedDeploymentId(requestId);
      setServerBuild({
        ...latest,
        deployment: {
          ...latest.deployment,
          message: rejecting
            ? "已通过网站拒绝部署；未安装任何产物。"
            : "已通过网站批准，root 部署器正在校验并部署；健康检查失败时自动回滚。",
        },
      });
    } catch (e) {
      if (isStepUpRequired(e)) {
        requestStepUp(() => performDeploymentDecision(action));
      } else {
        setDeploymentDecisionError((e as Error).message);
      }
    } finally {
      setDeploymentAction(null);
    }
  }

  function decideDeployment(action: "approve" | "reject") {
    if (serverBuild?.step_up_required) {
      serverBuildGeneration.current += 1;
      requestStepUp(() => performDeploymentDecision(action));
      return;
    }
    void performDeploymentDecision(action);
  }

  function updateLink(index: number, field: keyof NavLink, value: string) {
    setNav((links) => links.map((link, i) => (i === index ? { ...link, [field]: value } : link)));
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    await run(async () => {
      setError("");
      try {
        await api.saveSettings({
          site_name: siteName,
          description,
          logo_url: logoUrl,
          icon_url: iconUrl,
          source_url: sourceUrl,
          nav,
          icp_beian: icpBeian,
          police_beian: policeBeian,
          police_beian_code: policeBeianCode,
          source_repo: sourceRepo,
          source_branch: sourceBranch,
        });
        setNotice("站点设置已保存；构建源代码将在下次编译时生效，页脚地址将在下次重建站点后生效");
        savedSettingsRef.current = settingsSnap;
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  const pendingDeployment =
    serverBuild?.deployment?.state === "queued" &&
    serverBuild.deployment.id !== resolvedDeploymentId
      ? serverBuild.deployment
      : null;

  return (
    <section className={pendingDeployment ? "settings-view has-deployment-approval" : "settings-view"}>
      <h2>站点设置</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      <form onSubmit={save}>
        <div className="row">
          <label>
            站点名称
            <input value={siteName} onChange={(e) => setSiteName(e.target.value)} required />
          </label>
          <label>
            页头 Logo URL
            <input
              value={logoUrl}
              onChange={(e) => setLogoUrl(e.target.value)}
              placeholder="留空则显示站点名首字"
            />
          </label>
        </div>
        <label>
          网站图标（favicon）
          <input
            value={iconUrl}
            onChange={(e) => setIconUrl(e.target.value)}
            placeholder="浏览器标签页图标 URL，如 https://…/icon.svg；留空用内置默认图标"
          />
        </label>
        <label>
          站点描述
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={300}
            placeholder="用于 meta description / Open Graph，最多 300 字"
          />
        </label>

        <h3>前后端构建源代码</h3>
        <p className="hint">
          选择站内源代码仓库和分支，用于编译 Rust 后端、管理端和编辑器。留空时使用服务器默认仓库与
          <code>main</code>；保存后在下一次前后端编译时生效。
        </p>
        <div className="row">
          <label>
            源代码仓库
            <select value={sourceRepo} onChange={(e) => setSourceRepo(e.target.value)}>
              <option value="">默认（服务器配置）</option>
              {projects.map((project) => (
                <option key={project.id} value={project.slug} disabled={project.archived_at !== null}>
                  {project.slug}{project.archived_at ? "（已归档）" : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            分支
            <input
              value={sourceBranch}
              onChange={(e) => setSourceBranch(e.target.value)}
              list="source-repo-branches"
              maxLength={200}
              placeholder="留空使用 main"
            />
            <datalist id="source-repo-branches">
              {sourceBranches.map((branch) => <option key={branch} value={branch} />)}
            </datalist>
          </label>
        </div>

        <h3>页脚源代码地址</h3>
        <label>
          源代码仓库地址
          <input
            type="url"
            value={sourceUrl}
            onChange={(e) => setSourceUrl(e.target.value)}
            maxLength={512}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="例如：https://github.com/用户名/仓库名"
          />
        </label>
        <p className="hint">填写不含账号密码的 http(s) 绝对地址；留空则页脚不显示「源代码仓库」，保存后需重建站点生效。</p>

        <h3>备案信息</h3>
        <p className="hint">
          按《互联网信息服务管理办法》与公安机关互联网站安全管理要求，境内运营的网站需在页脚展示备案号并链接至官方查询平台。留空则不显示对应条目；保存后需重建站点生效。
        </p>
        <div className="row">
          <label>
            ICP 备案号
            <input
              value={icpBeian}
              onChange={(e) => setIcpBeian(e.target.value)}
              maxLength={64}
              placeholder="例如：京ICP备12345678号-1"
            />
          </label>
        </div>
        <div className="row">
          <label>
            公安联网备案号
            <input
              value={policeBeian}
              onChange={(e) => setPoliceBeian(e.target.value)}
              maxLength={64}
              placeholder="例如：京公网安备 11010802012345号"
            />
          </label>
          <label>
            公安备案编号（数字，可选）
            <input
              value={policeBeianCode}
              onChange={(e) => setPoliceBeianCode(e.target.value)}
              maxLength={32}
              inputMode="numeric"
              placeholder="留空则从左侧备案号自动提取"
            />
          </label>
        </div>

        <h3>顶栏链接</h3>
        {nav.map((link, index) => (
          <div className="row align" key={index}>
            <label>
              标签
              <input value={link.label} onChange={(e) => updateLink(index, "label", e.target.value)} />
            </label>
            <label>
              地址
              <input value={link.href} onChange={(e) => updateLink(index, "href", e.target.value)} />
            </label>
            <button type="button" onClick={() => setNav(nav.filter((_, i) => i !== index))}>
              删除
            </button>
          </div>
        ))}
        <button type="button" onClick={() => setNav([...nav, { label: "", href: "" }])}>
          新增链接
        </button>
        <div className="row align">
          <button type="submit" disabled={busy}>{busy ? "保存中…" : "保存"}</button>
        </div>
      </form>

      <h3>整站重建</h3>
      {buildError && <p className="error">{buildError}</p>}
      <div className="row align">
        <button type="button" onClick={triggerRebuild} disabled={rebuildBusy.busy || !!build?.running}>
          {rebuildBusy.busy ? "提交中…" : build?.running ? "构建中…" : "重建站点"}
        </button>
        {build?.running && <span>正在生成静态页面，完成后本页自动刷新状态。</span>}
      </div>
      {build?.last && !build.running && (
        <p>
          上次构建：
          {build.last.exit_code === null
            ? "启动失败"
            : build.last.exit_code === 0
              ? "成功"
              : `失败（退出码 ${build.last.exit_code}）`}
          {build.last.finished_at !== null && <>，{formatTime(build.last.finished_at)} 结束</>}
        </p>
      )}
      {build?.last?.exit_code != null && build.last.exit_code !== 0 && (
        <pre className="build-log">{build.last.tail || "（无输出）"}</pre>
      )}

      <h3>前后端构建与部署</h3>
      <p className="hint">
        从源代码仓库 <code>{serverBuild?.source_repo || "默认仓库"}</code> 的{" "}
        <code>{serverBuild?.source_branch || "main"}</code> 分支同一提交构建，范围可选前后端、仅后端或仅前端；
        未构建的组件沿用上一版产物，部署时也可按组件分别提交。
        {serverBuild?.auto_deploy
          ? " 编译成功后提交部署请求；在网站上重新验证并批准或拒绝后，root 部署器才会替换线上产物，健康检查失败时恢复旧版本。"
          : " 构建不会替换正在运行的程序；部署前请校验产物 SHA-256 并备份旧版本。"}
      </p>
      {serverBuildError && <p className="error" role="alert">{serverBuildError}</p>}
      {serverBuild && !serverBuild.available && (
        <p className="error">{serverBuild.unavailable_reason || "当前服务器不支持前后端构建"}</p>
      )}
      {serverBuild?.available && (
        <p className="hint">
          最长 {Math.round(serverBuild.timeout_secs / 60)} 分钟
          {serverBuild.auto_deploy && <> · 编译后提交部署批准</>}
          {<> · 构建源：仓库 {serverBuild.source_repo} · 分支 {serverBuild.source_branch}</>}
          {!serverBuild.step_up_required && (
            <> · 快照目录：<code>{serverBuild.source_dir}</code></>
          )}
        </p>
      )}
      {serverBuild?.step_up_required && (
        <p className="hint">重新验证后可查看快照目录、编译日志和下载产物。</p>
      )}
      <label>
        构建范围
        <select
          value={buildScope}
          onChange={(event) => setBuildScope(event.target.value as BuildScope)}
          disabled={!!serverBuild?.running || serverBuild?.deployment?.state === "queued"}
        >
          <option value="all" disabled={!serverBuild?.backend_ready || !serverBuild?.frontends_ready}>
            前后端
          </option>
          <option value="backend" disabled={!serverBuild?.backend_ready}>仅后端</option>
          <option value="frontends" disabled={!serverBuild?.frontends_ready}>仅前端</option>
        </select>
      </label>
      <div className="row align">
        <button
          type="button"
          className="primary"
          onClick={triggerServerBuild}
          disabled={
            !serverBuild?.available ||
            !!serverBuild?.running ||
            serverBuild?.deployment?.state === "queued" ||
            serverBuildStarting
          }
        >
          {serverBuild?.deployment?.state === "queued"
            ? "等待网站审批…"
            : serverBuild?.running
              ? "编译中…"
              : serverBuildStarting
                ? "正在启动…"
                : serverBuild?.auto_deploy
                  ? buildScope === "all"
                    ? "编译前后端并提交部署"
                    : buildScope === "backend"
                      ? "编译后端并提交部署"
                      : "编译前端并提交部署"
                  : buildScope === "all"
                    ? "编译前后端产物"
                    : buildScope === "backend"
                      ? "编译后端产物"
                      : "编译前端产物"}
        </button>
        {serverBuild?.step_up_required && (
          <button type="button" onClick={requestServerBuildAccess}>
            重新验证以查看构建详情
          </button>
        )}
        {serverBuild?.artifact && (
          <button type="button" onClick={downloadServerBuild} disabled={serverBuildDownloading || !serverBuild.artifact.sha256}>
            {serverBuildDownloading ? "正在校验并下载…" : "下载后端产物"}
          </button>
        )}
      </div>
      {serverBuild?.available && !serverBuild?.step_up_required && serverBuild?.artifact && (
        <div className="row align">
          <span className="hint">不重新编译，分别更新：</span>
          <button
            type="button"
            onClick={() => void triggerDeploy("backend")}
            disabled={
              deployBusy.busy ||
              !!serverBuild?.running ||
              serverBuild?.deployment?.state === "queued" ||
              !serverBuild.artifact.sha256
            }
          >
            部署后端
          </button>
          <button
            type="button"
            onClick={() => void triggerDeploy("frontends")}
            disabled={
              deployBusy.busy ||
              !!serverBuild?.running ||
              serverBuild?.deployment?.state === "queued" ||
              (serverBuild.artifact.frontends?.length ?? 0) !== 2
            }
          >
            部署前端
          </button>
          <button
            type="button"
            onClick={() => void triggerDeploy("all")}
            disabled={
              deployBusy.busy ||
              !!serverBuild?.running ||
              serverBuild?.deployment?.state === "queued" ||
              !serverBuild.artifact.sha256 ||
              (serverBuild.artifact.frontends?.length ?? 0) !== 2
            }
          >
            全部部署
          </button>
        </div>
      )}
      {(serverBuild?.running || serverBuild?.deployment?.state === "queued") && (
        <p>
          {serverBuild.deployment?.state === "queued"
            ? "编译已完成，请核对产物摘要并在网站上批准或拒绝；处理前不会替换线上程序。"
            : "服务器正在编译前后端，关闭页面不会中断；重新打开页面可继续查看状态。"}
        </p>
      )}
      {serverBuild?.deployment && (
        <div className="settings-panel">
          <p>
            部署状态：
            {serverBuild.deployment.state === "queued"
              ? "等待网站审批"
              : serverBuild.deployment.state === "succeeded"
                ? "成功"
                : serverBuild.deployment.state === "rolled_back"
                  ? "失败并已回滚"
                  : serverBuild.deployment.state === "rejected"
                    ? "已拒绝"
                    : "失败"}
            {serverBuild.deployment.finished_at !== null && (
              <>，{formatTime(serverBuild.deployment.finished_at)} 结束</>
            )}
          </p>
          <p
            className={
              serverBuild.deployment.state === "succeeded" ||
              serverBuild.deployment.state === "queued" ||
              serverBuild.deployment.state === "rejected"
                ? "hint"
                : "error"
            }
          >
            {serverBuild.deployment.message}
          </p>
        </div>
      )}
      {serverBuild?.last && (
        <p>
          {serverBuild.running ? "本次编译：" : "上次编译："}
          {serverBuild.last.exit_code === null
            ? serverBuild.running
              ? "进行中"
              : "构建失败"
            : serverBuild.last.exit_code === 0
              ? "成功"
              : `失败（退出码 ${serverBuild.last.exit_code}）`}
          {serverBuild.last.finished_at !== null && <>，{formatTime(serverBuild.last.finished_at)} 结束</>}
          {serverBuild.last.duration_secs != null && <> · 总耗时 {formatDuration(serverBuild.last.duration_secs)}</>}
        </p>
      )}
      {serverBuild?.artifact && (
        <div className="settings-panel">
          <p>
            <strong>后端</strong>
          </p>
          <p>
            <code>{serverBuild.artifact.filename}</code> · {formatBytes(serverBuild.artifact.size)}
          </p>
          <p className="hint">
            目标平台：<code>{serverBuild.artifact.target}</code> · 版本 {serverBuild.artifact.version}
          </p>
          <p className="hint">
            仓库：<code>{serverBuild.artifact.repository || "未知"}</code> · 分支：<code>{serverBuild.artifact.branch || "未知"}</code> · 提交：{" "}
            <code title={serverBuild.artifact.commit || undefined}>
              {serverBuild.artifact.commit || "未知"}
            </code>
          </p>
          <p className="hint">
            工作区：{serverBuild.artifact.dirty == null ? "未知" : serverBuild.artifact.dirty ? "有未提交改动" : "干净"}
          </p>
          <p className="hint">
            后端编译耗时：{formatDuration(serverBuild.artifact.build_duration_secs)} · 总耗时：
            {formatDuration(serverBuild.artifact.total_duration_secs)}
          </p>
          <p className="hint">构建于 {formatTime(serverBuild.artifact.built_at)}</p>
          <p className="hint">
            SHA-256：<code>{serverBuild.artifact.sha256}</code>
          </p>
          {serverBuild.last && serverBuild.last.exit_code !== 0 && (
            <p>最近一次编译未成功，当前下载的是上一次成功产物。</p>
          )}
        </div>
      )}
      {serverBuild?.artifact?.frontends?.map((frontend) => (
        <div className="settings-panel" key={frontend.name}>
          <p>
            <strong>{frontend.name === "admin" ? "管理端" : "编辑器"}</strong>
          </p>
          <p>
            <code>{frontend.filename}</code> · {formatBytes(frontend.size)}
          </p>
          <p className="hint">编译耗时：{formatDuration(frontend.build_duration_secs)}</p>
          <p className="hint">
            SHA-256：<code>{frontend.sha256}</code>
          </p>
        </div>
      ))}
      {serverBuild?.last && (
        <pre className="build-log" aria-label="前后端编译日志">
          {serverBuild.last.tail || "正在等待编译输出…"}
        </pre>
      )}

      {pendingDeployment && (
        <aside className="deployment-approval-bar" aria-label="待批准部署">
          <div className="deployment-approval-summary">
            <div>
              <strong>有待批准的部署</strong>
              <p>产物已构建完成，批准或拒绝后此框会消失。</p>
            </div>
            <div className="deployment-approval-meta">
              <span>请求：<code>{pendingDeployment.id}</code></span>
              <span>
                范围：
                {serverBuild?.request
                  ? serverBuild.request.sha256
                    ? serverBuild.request.frontends.length > 0
                      ? "后端 + 管理端/编辑器"
                      : "仅后端"
                    : "仅前端（不替换后端程序）"
                  : "未知（刷新后核对）"}
              </span>
              {serverBuild?.artifact && (
                <>
                  <span>提交：<code>{serverBuild.artifact.commit || "未知"}</code></span>
                  <span>
                    SHA-256：
                    <code>{serverBuild.request?.sha256 || "（本次无后端产物）"}</code>
                  </span>
                </>
              )}
              <button type="button" onClick={() => void copyDeploymentDigest()}>
                {digestCopied ? "已复制" : "复制摘要"}
              </button>
              {serverBuild?.step_up_required && (
                <span>重新验证身份后可核对并处理部署。</span>
              )}
            </div>
          </div>
          {deploymentDecisionError && (
            <p className="error" role="alert">{deploymentDecisionError}</p>
          )}
          <div className="deployment-approval-actions">
            <button
              type="button"
              className="danger"
              onClick={() => decideDeployment("reject")}
              disabled={deploymentAction !== null}
            >
              {deploymentAction === "reject" ? "正在拒绝…" : "拒绝部署"}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => decideDeployment("approve")}
              disabled={deploymentAction !== null}
            >
              {deploymentAction === "approve"
                ? "正在批准…"
                : serverBuild?.step_up_required
                  ? "重新验证并批准"
                  : "核对并批准"}
            </button>
          </div>
        </aside>
      )}

      <StepUpDialog
        open={stepUpOpen}
        onClose={() => {
          setStepUpOpen(false);
          setPendingAction(null);
        }}
        onSuccess={() => {
          setStepUpOpen(false);
          const action = pendingAction;
          setPendingAction(null);
          if (action) void action();
        }}
      />
    </section>
  );
}
