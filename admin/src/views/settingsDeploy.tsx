import type { ReactNode } from "react";
import type { BuildScope, DeploymentRequest, FrontendArtifact, ServerArtifact, ServerBuildStatus } from "../lib/api";
import { Badge, Btn, Lbl, Sel } from "../ui/primitives";
import { fmtBytes, fmtSpan, fmtTime } from "./common";

/* ============ 展示小件 ============ */
export function Meta({ children }: { children: ReactNode }) {
  return <p style={{ margin: 0, color: "var(--muted)", fontSize: 13, overflowWrap: "anywhere" }}>{children}</p>;
}

export function LogPre({ text, label }: { text: string; label: string }) {
  return (
    <pre aria-label={label} style={{ margin: 0, padding: 12, background: "var(--panel2)", border: "1px solid var(--border)", borderRadius: 10, maxHeight: 260, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
      {text}
    </pre>
  );
}

/** 后端产物元信息：文件、来源、耗时与摘要。 */
function ArtifactMeta({ a }: { a: ServerArtifact }) {
  return (
    <div style={{ display: "grid", gap: 2 }}>
      <p style={{ margin: 0, fontSize: 13 }}><strong>后端</strong> <code>{a.filename}</code> · {fmtBytes(a.size)}</p>
      <Meta>目标平台：<code>{a.target}</code> · 版本 {a.version} · 工作区 {a.dirty == null ? "未知" : a.dirty ? "有未提交改动" : "干净"}</Meta>
      <Meta>仓库：<code>{a.repository || "未知"}</code> · 分支：<code>{a.branch || "未知"}</code> · 提交：<code title={a.commit || undefined}>{a.commit || "未知"}</code></Meta>
      <Meta>后端编译耗时 {fmtSpan(a.build_duration_secs)} · 总耗时 {fmtSpan(a.total_duration_secs)} · 构建于 {fmtTime(a.built_at)}</Meta>
      <Meta>SHA-256：<code>{a.sha256}</code></Meta>
    </div>
  );
}

function FrontendRow({ f }: { f: FrontendArtifact }) {
  return (
    <div style={{ display: "grid", gap: 2 }}>
      <p style={{ margin: 0, fontSize: 13 }}><strong>{f.name === "admin" ? "管理端" : "编辑器"}</strong> <code>{f.filename}</code> · {fmtBytes(f.size)}</p>
      <Meta>编译耗时 {fmtSpan(f.build_duration_secs)} · SHA-256：<code>{f.sha256}</code></Meta>
    </div>
  );
}

/* ============ 构建与部署分节 ============ */
export function DeploySection(props: {
  serverBuild: ServerBuildStatus | null;
  error: string;
  scope: BuildScope;
  onScopeChange: (scope: BuildScope) => void;
  starting: boolean;
  deploying: boolean;
  downloading: boolean;
  onBuild: () => void;
  onDeploy: (scope: BuildScope) => void;
  onDownload: () => void;
  onStepUp: () => void;
}) {
  const { serverBuild, error, scope, onScopeChange, starting, deploying, downloading, onBuild, onDeploy, onDownload, onStepUp } = props;
  const queued = serverBuild?.deployment?.state === "queued";
  const deployBlocked = deploying || !!serverBuild?.running || queued;
  const hasBackend = !!serverBuild?.artifact?.sha256;
  const hasFrontends = (serverBuild?.artifact?.frontends?.length ?? 0) === 2;
  const scopeLabel = scope === "all" ? "前后端" : scope === "backend" ? "仅后端" : "仅前端";
  return (
    <section className="card">
      <h2 className="card-title">构建与部署</h2>
      <Meta>
        从源代码仓库 <code>{serverBuild?.source_repo || "默认仓库"}</code> 的 <code>{serverBuild?.source_branch || "main"}</code> 分支同一提交构建，范围可选前后端、仅后端或仅前端；
        未构建的组件沿用上一版产物，部署时也可按组件分别提交。
        {serverBuild?.auto_deploy
          ? " 编译成功后提交部署请求；在网站上重新验证并批准或拒绝后，root 部署器才会替换线上产物，健康检查失败时恢复旧版本。"
          : " 构建不会替换正在运行的程序；部署前请校验产物 SHA-256 并备份旧版本。"}
      </Meta>
      {error && <p style={{ color: "var(--danger)", fontSize: 13, margin: 0 }} role="alert">{error}</p>}
      {serverBuild && !serverBuild.available && (
        <p style={{ color: "var(--danger)", fontSize: 13, margin: 0 }}>{serverBuild.unavailable_reason || "当前服务器不支持前后端构建"}</p>
      )}
      {serverBuild?.available && (
        <Meta>
          最长 {Math.round(serverBuild.timeout_secs / 60)} 分钟{serverBuild.auto_deploy && <> · 编译后提交部署批准</>}
          {!serverBuild.step_up_required && <> · 快照目录：<code>{serverBuild.source_dir}</code></>}
        </Meta>
      )}
      {serverBuild?.step_up_required && <Meta>重新验证后可查看快照目录、编译日志和下载产物。</Meta>}
      <div className="row" style={{ alignItems: "flex-end" }}>
        <Lbl label="构建范围">
          <Sel value={scope} onChange={(e) => onScopeChange(e.target.value as BuildScope)}
            disabled={!!serverBuild?.running || !!queued} style={{ width: 130 }}>
            <option value="all" disabled={!serverBuild?.backend_ready || !serverBuild?.frontends_ready}>前后端</option>
            <option value="backend" disabled={!serverBuild?.backend_ready}>仅后端</option>
            <option value="frontends" disabled={!serverBuild?.frontends_ready}>仅前端</option>
          </Sel>
        </Lbl>
        <Btn variant="primary" onClick={onBuild}
          disabled={!serverBuild?.available || !!serverBuild?.running || queued || starting}>
          {queued ? "等待网站审批…" : serverBuild?.running ? "编译中…" : starting ? "正在启动…" : `${serverBuild?.auto_deploy ? "编译并提交部署" : "编译产物"}（${scopeLabel}）`}
        </Btn>
        {serverBuild?.step_up_required && (
          <Btn onClick={onStepUp}>重新验证以查看构建详情</Btn>
        )}
        {serverBuild?.artifact && (
          <Btn onClick={onDownload} disabled={downloading || !hasBackend}>
            {downloading ? "正在校验并下载…" : "下载后端产物"}
          </Btn>
        )}
      </div>
      {serverBuild?.available && !serverBuild.step_up_required && serverBuild.artifact && (
        <div className="row">
          <span style={{ color: "var(--muted)", fontSize: 13 }}>不重新编译，分别更新：</span>
          <Btn size="sm" onClick={() => onDeploy("backend")} disabled={deployBlocked || !hasBackend}>部署后端</Btn>
          <Btn size="sm" onClick={() => onDeploy("frontends")} disabled={deployBlocked || !hasFrontends}>部署前端</Btn>
          <Btn size="sm" onClick={() => onDeploy("all")} disabled={deployBlocked || !hasBackend || !hasFrontends}>全部部署</Btn>
        </div>
      )}
      {(serverBuild?.running || queued) && (
        <Meta>{queued ? "编译已完成，请核对产物摘要并在网站上批准或拒绝；处理前不会替换线上程序。" : "服务器正在编译前后端，关闭页面不会中断；重新打开页面可继续查看状态。"}</Meta>
      )}
      {serverBuild?.deployment && (
        <div style={{ display: "grid", gap: 2 }}>
          <p style={{ margin: 0, fontSize: 13 }}>部署状态：{serverBuild.deployment.state === "queued" ? "等待网站审批" : serverBuild.deployment.state === "succeeded" ? "成功" : serverBuild.deployment.state === "rolled_back" ? "失败并已回滚" : serverBuild.deployment.state === "rejected" ? "已拒绝" : "失败"}{serverBuild.deployment.finished_at !== null && <>，{fmtTime(serverBuild.deployment.finished_at)} 结束</>}</p>
          <p style={{ margin: 0, fontSize: 13, color: serverBuild.deployment.state === "failed" || serverBuild.deployment.state === "rolled_back" ? "var(--danger)" : "var(--muted)" }}>{serverBuild.deployment.message}</p>
        </div>
      )}
      {serverBuild?.last && (
        <Meta>
          {serverBuild.running ? "本次编译：" : "上次编译："}{serverBuild.last.exit_code === null ? (serverBuild.running ? "进行中" : "构建失败") : serverBuild.last.exit_code === 0 ? "成功" : `失败（退出码 ${serverBuild.last.exit_code}）`}
          {serverBuild.last.finished_at !== null && <>，{fmtTime(serverBuild.last.finished_at)} 结束</>}{serverBuild.last.duration_secs != null && <> · 总耗时 {fmtSpan(serverBuild.last.duration_secs)}</>}
        </Meta>
      )}
      {serverBuild?.artifact && <ArtifactMeta a={serverBuild.artifact} />}
      {serverBuild?.last && serverBuild.last.exit_code !== 0 && serverBuild.artifact && (
        <Meta>最近一次编译未成功，当前下载的是上一次成功产物。</Meta>
      )}
      {serverBuild?.artifact?.frontends?.map((f) => <FrontendRow key={f.name} f={f} />)}
      {serverBuild?.last && <LogPre text={serverBuild.last.tail || "正在等待编译输出…"} label="前后端编译日志" />}
    </section>
  );
}

/* ============ 待批准部署卡：常驻设置页顶部 ============ */
export function PendingCard(props: {
  serverBuild: ServerBuildStatus;
  request: DeploymentRequest | null;
  decisionError: string;
  action: "approve" | "reject" | null;
  onCopy: () => void;
  onReject: () => void;
  onApprove: () => void;
}) {
  const { serverBuild, request, decisionError, action, onCopy, onReject, onApprove } = props;
  const scopeText = request
    ? request.sha256 ? (request.frontends.length > 0 ? "后端 + 管理端" : "仅后端") : "仅前端（不替换后端程序）"
    : "未知（刷新后核对）";
  return (
    <section className="card" style={{ borderColor: "var(--warn)", borderWidth: 2, flex: "none" }} aria-label="待批准部署">
      <div className="spread">
        <strong>有待批准的部署</strong>
        <Badge tone="warn">需要处理</Badge>
      </div>
      <p style={{ margin: 0, color: "var(--muted)", fontSize: 13 }}>产物已构建完成，批准或拒绝后此框会消失。</p>
      <div style={{ display: "grid", gap: 2, fontSize: 13 }}>
        <span>请求：<code>{request?.id ?? serverBuild.deployment?.id ?? "—"}</code></span>
        <span>范围：{scopeText}</span>
        {serverBuild.artifact && <span>提交：<code>{serverBuild.artifact.commit || "未知"}</code></span>}
        <span style={{ overflowWrap: "anywhere" }}>SHA-256：<code>{request?.sha256 || "（本次无后端产物）"}</code></span>
      </div>
      {serverBuild.step_up_required && (
        <p style={{ margin: 0, color: "var(--muted)", fontSize: 13 }}>重新验证身份后可核对并处理部署。</p>
      )}
      {decisionError && <p style={{ color: "var(--danger)", fontSize: 13, margin: 0 }} role="alert">{decisionError}</p>}
      <div className="row">
        <Btn size="sm" onClick={onCopy}>复制摘要</Btn>
        <span className="grow" />
        <Btn variant="danger" onClick={onReject} disabled={action !== null}>
          {action === "reject" ? "正在拒绝…" : "拒绝部署"}
        </Btn>
        <Btn variant="primary" onClick={onApprove} disabled={action !== null}>
          {action === "approve" ? "正在批准…" : serverBuild.step_up_required ? "重新验证并批准" : "核对并批准"}
        </Btn>
      </div>
    </section>
  );
}
