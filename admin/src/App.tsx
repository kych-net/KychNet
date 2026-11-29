import { lazy, Suspense, useEffect, useState } from "react";
import { api, ApiError, SiteSettings, User } from "./api";
import { AuthPage } from "./pages/AuthPage";
import { applyTheme, readTheme, Theme } from "./theme";
import { ConfirmProvider } from "./components/ConfirmProvider";
import { NavigationGuardProvider } from "./components/NavigationGuardProvider";

// 登录后再加载管理端 Shell，避免把 CodeMirror 等重依赖塞进首屏。
const Shell = lazy(() => import("./components/Shell").then((module) => ({ default: module.Shell })));

const defaultSite: SiteSettings = {
  // 站点名以 /api/settings 返回为准；留空让标题与页眉先呈现中性文案，
  // 接口失败也不至于显示错误品牌。
  site_name: "",
  description: "",
  logo_url: "",
  icon_url: "",
  source_url: "",
  nav: [],
  icp_beian: "",
  police_beian: "",
  police_beian_code: "",
  source_repo: "",
  source_branch: "",
};

export function App() {
  return (
    <ConfirmProvider>
      <NavigationGuardProvider>
        <AppContent />
      </NavigationGuardProvider>
    </ConfirmProvider>
  );
}

function AppContent() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState("");
  const [authAttempt, setAuthAttempt] = useState(0);
  // 内容站地址以 API 返回的 SITE_URL 为准；这里只是首帧渲染前的兜底，
  // 取不到时宁可不显示「前往内容端」链接，也不要指向一个错的域名。
  const [siteUrl, setSiteUrl] = useState("");
  const [site, setSite] = useState<SiteSettings>(defaultSite);
  const [theme, setTheme] = useState<Theme>(() => readTheme());

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  // 标题跟随站点设置，不再硬编码品牌名；PWA 加到主屏后的名称同源。
  useEffect(() => {
    document.title = site.site_name ? `${site.site_name} 管理` : "管理";
  }, [site.site_name]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setAuthError("");
    api
      .me(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setUser(value);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) setUser(null);
        else setAuthError(error instanceof Error ? error.message : "无法连接服务器");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [authAttempt]);

  useEffect(() => {
    const controller = new AbortController();
    api
      .getSettings(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setSiteUrl(result.site_url);
        setSite(result.site);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  if (loading) {
    return <p className="hint">加载中…</p>;
  }
  if (authError) {
    return (
      <div className="auth error-boundary" role="alert">
        <h1>暂时无法验证登录状态</h1>
        <p>网络或服务器暂时不可用，请重试。{authError}</p>
        <button type="button" className="btn btn-accent" onClick={() => setAuthAttempt((value) => value + 1)}>
          重试
        </button>
      </div>
    );
  }
  if (!user) {
    return <AuthPage onLogin={setUser} />;
  }
  return (
    <Suspense fallback={<p className="hint">加载管理端…</p>}>
      <Shell
        user={user}
        site={site}
        siteUrl={siteUrl}
        theme={theme}
        onThemeChange={setTheme}
        onUserChange={setUser}
        onLogout={() => setUser(null)}
      />
    </Suspense>
  );
}
