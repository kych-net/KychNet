import { useEffect, useState } from "react";
import { api, BuildStatus, isStepUpRequired, NavLink, ServerBuildStatus } from "../api";
import { StepUpDialog } from "../components/StepUpDialog";
import { useFeedback } from "../hooks/useFeedback";
import { useBusy } from "../hooks/useBusy";

function formatTime(ts: number): string {
  return new Date(ts * 1000).toLocaleString();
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
  const [icpBeian, setIcpBeian] = useState("");
  const [policeBeian, setPoliceBeian] = useState("");
  const [policeBeianCode, setPoliceBeianCode] = useState("");
  const [nav, setNav] = useState<NavLink[]>([]);
  const { error, notice, setError, setNotice } = useFeedback();
  const { busy, run } = useBusy();
  const [build, setBuild] = useState<BuildStatus | null>(null);
  const [buildError, setBuildError] = useState("");
  const [serverBuild, setServerBuild] = useState<ServerBuildStatus | null>(null);
  const [serverBuildError, setServerBuildError] = useState("");
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  useEffect(() => {
    api
      .getSettings()
      .then((result) => {
        setSiteName(result.site.site_name);
        setDescription(result.site.description);
        setLogoUrl(result.site.logo_url);
        setIconUrl(result.site.icon_url ?? "");
        setIcpBeian(result.site.icp_beian ?? "");
        setPoliceBeian(result.site.police_beian ?? "");
        setPoliceBeianCode(result.site.police_beian_code ?? "");
        setNav(result.site.nav);
      })
      .catch((e) => setError((e as Error).message));
    api.buildStatus().then(setBuild).catch(() => {
      // 构建状态只是辅助信息，加载失败不挡设置页
    });
    api.serverBuildStatus().then(setServerBuild).catch((e) => {
      setServerBuildError((e as Error).message);
    });
  }, []);

  // 任一构建期间每 2 秒轮询一次状态，结束后再拉一次拿到最终结果。
  useEffect(() => {
    if (!build?.running && !serverBuild?.running) return;
    const timer = setInterval(() => {
      if (build?.running) {
        api
          .buildStatus()
          .then(setBuild)
          .catch((e) => setBuildError((e as Error).message));
      }
      if (serverBuild?.running) {
        api
          .serverBuildStatus()
          .then(setServerBuild)
          .catch((e) => setServerBuildError((e as Error).message));
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [build?.running, serverBuild?.running]);

  async function triggerRebuild() {
    setBuildError("");
    try {
      setBuild(await api.rebuild());
    } catch (e) {
      setBuildError((e as Error).message);
    }
  }

  async function triggerServerBuild() {
    setServerBuildError("");
    try {
      setServerBuild(await api.startServerBuild());
    } catch (e) {
      if (isStepUpRequired(e)) {
        setPendingAction(() => triggerServerBuild);
        setStepUpOpen(true);
      } else {
        setServerBuildError((e as Error).message);
      }
    }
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
          nav,
          icp_beian: icpBeian,
          police_beian: policeBeian,
          police_beian_code: policeBeianCode,
        });
        setNotice("站点设置已保存,重新构建后生效");
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  return (
    <section>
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
        <button type="button" onClick={triggerRebuild} disabled={!!build?.running}>
          {build?.running ? "构建中…" : "重建站点"}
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

      <h3>服务端二进制</h3>
      <p className="hint">
        在服务器上执行 <code>cargo build --release --locked</code>，编译当前源码并下载本机平台的
        <code>kych-net</code>。构建不会替换正在运行的程序；部署前请校验 SHA-256 并备份旧版本。
      </p>
      {serverBuildError && <p className="error" role="alert">{serverBuildError}</p>}
      {serverBuild && !serverBuild.available && (
        <p className="error">{serverBuild.unavailable_reason || "当前服务器不支持二进制构建"}</p>
      )}
      {serverBuild?.available && (
        <p className="hint">
          源码：<code>{serverBuild.source_dir}</code> · 最长 {Math.round(serverBuild.timeout_secs / 60)} 分钟
        </p>
      )}
      <div className="row align">
        <button
          type="button"
          className="primary"
          onClick={triggerServerBuild}
          disabled={!serverBuild?.available || !!serverBuild?.running}
        >
          {serverBuild?.running ? "编译中…" : "编译服务端二进制"}
        </button>
        {serverBuild?.artifact && (
          <a href={api.serverBuildDownloadUrl()} download>
            下载二进制
          </a>
        )}
      </div>
      {serverBuild?.running && <p>服务器正在编译，关闭页面不会中断；重新打开页面可继续查看状态。</p>}
      {serverBuild?.last && !serverBuild.running && (
        <p>
          上次编译：
          {serverBuild.last.exit_code === null
            ? "启动失败"
            : serverBuild.last.exit_code === 0
              ? "成功"
              : `失败（退出码 ${serverBuild.last.exit_code}）`}
          {serverBuild.last.finished_at !== null && <>，{formatTime(serverBuild.last.finished_at)} 结束</>}
        </p>
      )}
      {serverBuild?.artifact && (
        <div className="settings-panel">
          <p>
            <code>{serverBuild.artifact.filename}</code> · {formatBytes(serverBuild.artifact.size)}
          </p>
          <p className="hint">
            目标平台：<code>{serverBuild.artifact.target}</code> · 版本 {serverBuild.artifact.version}
          </p>
          <p className="hint">
            SHA-256：<code>{serverBuild.artifact.sha256}</code>
          </p>
          {serverBuild.last?.exit_code !== 0 && <p>最近一次编译未成功，当前下载的是上一次成功产物。</p>}
        </div>
      )}
      {!!serverBuild?.last?.tail && <pre className="build-log">{serverBuild.last.tail}</pre>}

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
