import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, SiteSettings, User, ApiError } from "./lib/api";
import { GuardProvider, useGuardCtx } from "./hooks/useGuard";
import { useMediaQuery } from "./views/projects/hooks";
import { useNav } from "./hooks/useNav";
import { ToastProvider, ConfirmProvider, CmdK, type Cmd } from "./ui/primitives";
import { Btn, Inp, Lbl, Skeleton, MenuPop, useConfirm } from "./ui/primitives";
import { Icon, type IconName } from "./ui/icons";

const Contents = lazy(() => import("./views/Contents").then(m => ({ default: m.Contents })));
const Projects = lazy(() => import("./views/Projects").then(m => ({ default: m.Projects })));
const Settings = lazy(() => import("./views/Settings").then(m => ({ default: m.Settings })));
const Users = lazy(() => import("./views/Users").then(m => ({ default: m.Users })));
const Invites = lazy(() => import("./views/Invites").then(m => ({ default: m.Invites })));
const Runners = lazy(() => import("./views/Runners").then(m => ({ default: m.Runners })));
const Resources = lazy(() => import("./views/Resources").then(m => ({ default: m.Resources })));
const Logs = lazy(() => import("./views/Logs").then(m => ({ default: m.Logs })));
const Profile = lazy(() => import("./views/Profile").then(m => ({ default: m.Profile })));

type View = "contents" | "projects" | "runners" | "invites" | "users" | "settings" | "profile" | "system" | "logs";

const META: Record<View, { title: string; sub: string; group: "work" | "admin" | "account"; icon: IconName }> = {
  contents: { title: "内容", sub: "页面、样式与发布", group: "work", icon: "contents" },
  projects: { title: "项目", sub: "Git 仓库、分支与协作", group: "work", icon: "projects" },
  runners: { title: "执行器", sub: "工作流执行器与注册码", group: "admin", icon: "runners" },
  invites: { title: "邀请码", sub: "注册入口与有效期", group: "admin", icon: "invites" },
  users: { title: "用户", sub: "账号状态与权限", group: "admin", icon: "users" },
  settings: { title: "站点设置", sub: "站点信息、导航与部署", group: "admin", icon: "settings" },
  system: { title: "资源监控", sub: "负载、内存、磁盘与存储", group: "admin", icon: "system" },
  logs: { title: "日志中心", sub: "系统与认证事件", group: "admin", icon: "logs" },
  profile: { title: "个人资料", sub: "头像、令牌与安全", group: "account", icon: "profile" },
};

const ADMIN_VIEWS: View[] = ["runners", "invites", "users", "settings", "system", "logs"];
const BASE = "/管理/";

function readTheme(): "light" | "dark" {
  try { const s = localStorage.getItem("kych-net-theme"); if (s === "light" || s === "dark") return s; } catch {}
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function readSkin(): string | null {
  try { const s = localStorage.getItem("kych-net-skin"); if (s === "wuyu" || s === "caihong") return s; } catch {}
  return null;
}

export function App() {
  return (
    <ToastProvider>
      <ConfirmProvider>
        <GuardProvider>
          <AppInner />
        </GuardProvider>
      </ConfirmProvider>
    </ToastProvider>
  );
}

function AppInner() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [authErr, setAuthErr] = useState("");
  const [authRetry, setAuthRetry] = useState(0);
  const [site, setSite] = useState<SiteSettings | null>(null);
  const [siteUrl, setSiteUrl] = useState("");
  const [theme, setTheme] = useState<"light" | "dark">(() => readTheme());
  const [skin, setSkin] = useState<string | null>(() => readSkin());
  const [menuOpen, setMenuOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem("kych-admin-sidebar") === "collapsed"; } catch { return false; }
  });
  const [avatarFailed, setAvatarFailed] = useState(false);
  const { canLeave, dirty } = useGuardCtx();
  const confirm = useConfirm();
  const mobile = useMediaQuery("(max-width: 860px)");
  const drawer = useRef<HTMLDivElement>(null);
  const drawerToggle = useRef<HTMLButtonElement>(null);
  const appbar = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);
  const drawerActive = mobile && drawerOpen;
  const { route, params, navigate: navigateTo, normalize, updateSelection } = useNav(BASE, "contents", canLeave);
  const view: View = Object.prototype.hasOwnProperty.call(META, route) ? route as View : "contents";
  const eff: View = !user?.is_admin && ADMIN_VIEWS.includes(view) ? "contents" : view;
  const navigate = useCallback(async (next: View) => {
    if (await navigateTo(next)) {
      setDrawerOpen(false);
      setMenuOpen(false);
    }
  }, [navigateTo]);

  const setPage = useCallback((page?: string, replace?: boolean) => {
    updateSelection("contents", { page }, replace);
  }, [updateSelection]);

  const setProjectLocation = useCallback((project?: string, ref?: string, file?: string, replace?: boolean) => {
    updateSelection("projects", { project, ref, file }, replace);
  }, [updateSelection]);

  useEffect(() => {
    if (user && eff !== route) normalize(eff);
  }, [eff, normalize, route, user]);

  useEffect(() => {
    const panel = drawer.current;
    if (!panel) return;
    panel.inert = mobile && !drawerActive;
    if (appbar.current) appbar.current.inert = drawerActive;
    if (main.current) main.current.inert = drawerActive;
    if (!drawerActive) return;
    (panel.querySelector<HTMLElement>('[aria-current="page"]') ?? panel).focus();
    function onKey(event: KeyboardEvent) {
      if (document.activeElement?.closest(".backdrop")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setDrawerOpen(false);
      } else if (event.key === "Tab") {
        const buttons = Array.from(panel!.querySelectorAll<HTMLButtonElement>("button:not([disabled])"))
          .filter(button => button.getClientRects().length > 0);
        const position = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (position === -1 || (event.shiftKey ? position === 0 : position === buttons.length - 1)) {
          event.preventDefault();
          (event.shiftKey ? buttons[buttons.length - 1] : buttons[0])?.focus();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (appbar.current) appbar.current.inert = false;
      if (main.current) main.current.inert = false;
      drawerToggle.current?.focus();
    };
  }, [drawerActive, mobile, user?.id]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!mobile || !viewport) return;
    const syncHeight = () => {
      const value = viewport.scale === 1 ? `${Math.round(viewport.height)}px` : "";
      document.documentElement.style.setProperty("--app-height", value);
    };
    syncHeight();
    viewport.addEventListener("resize", syncHeight);
    return () => {
      viewport.removeEventListener("resize", syncHeight);
      document.documentElement.style.removeProperty("--app-height");
    };
  }, [mobile]);

  useEffect(() => {
    if (!mobile) setDrawerOpen(false);
  }, [mobile]);

  useEffect(() => {
    document.documentElement.dataset.skin = skin ?? "";
    if (!skin) document.documentElement.dataset.theme = theme;
    else document.documentElement.dataset.theme = skin === "caihong" ? "light" : "dark";
    if (!skin) { try { localStorage.setItem("kych-net-theme", theme); } catch {} }
  }, [theme, skin]);

  useEffect(() => {
    const onStorage = () => { setSkin(readSkin()); setTheme(readTheme()); };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    const c = new AbortController();
    setAuthErr("");
    api.me(c.signal).then(v => { if (!c.signal.aborted) setUser(v); }).catch((e: unknown) => {
      if (c.signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) setUser(null);
      else { setUser(undefined); setAuthErr(e instanceof Error ? e.message : "无法连接服务器"); }
    });
    return () => c.abort();
  }, [authRetry]);

  useEffect(() => {
    api.getSettings().then(r => { setSite(r.site); setSiteUrl(r.site_url ?? ""); }).catch(() => {});
  }, []);

  useEffect(() => {
    document.title = site?.site_name ? `${site.site_name} 管理` : "管理";
  }, [site?.site_name]);

  useEffect(() => {
    setDrawerOpen(false);
    setMenuOpen(false);
    setThemeMenuOpen(false);
  }, [eff]);

  useEffect(() => {
    try { localStorage.setItem("kych-admin-sidebar", sidebarCollapsed ? "collapsed" : "expanded"); } catch {}
  }, [sidebarCollapsed]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!drawerActive && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setCmdOpen(o => !o); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); setSidebarCollapsed(o => !o); }
      if (e.key === "Escape") { setThemeMenuOpen(false); setMenuOpen(false); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerActive]);

  function persistSkin(next: string | null) {
    setSkin(next);
    document.documentElement.dataset.skin = next ?? "";
    try {
      if (next) localStorage.setItem("kych-net-skin", next);
      else localStorage.removeItem("kych-net-skin");
    } catch {}
  }

  function chooseTheme(next: "light" | "dark") {
    persistSkin(null);
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("kych-net-theme", next); } catch {}
    setThemeMenuOpen(false);
  }

  function chooseSkin(next: "wuyu" | "caihong") {
    persistSkin(next);
    document.documentElement.dataset.theme = next === "caihong" ? "light" : "dark";
    setThemeMenuOpen(false);
  }

  function toggleTheme() {
    if (skin) chooseTheme(theme);
    else chooseTheme(theme === "dark" ? "light" : "dark");
  }

  const groups = useMemo(() => {
    const g: Record<string, View[]> = { work: ["contents", "projects"], admin: [], account: ["profile"] };
    if (user?.is_admin) g.admin = ADMIN_VIEWS;
    return g;
  }, [user?.is_admin]);

  const navGroups = useMemo(() => {
    const all = Object.entries(groups).flatMap(([_, vs]) => vs);
    return { labels: ["工作区", "管理", "账户"], items: all };
  }, [groups]);

  const cmds = useMemo<Cmd[]>(() => {
    const all = [...navGroups.items];
    return [
      ...all.map(v => ({ id: `v-${v}`, label: META[v].title, hint: "切换视图", run: () => void navigate(v) })),
      { id: "theme", label: skin ? "返回晨昏主题" : theme === "dark" ? "切换到浅色" : "切换到深色", hint: "主题", run: toggleTheme },
      { id: "sidebar", label: sidebarCollapsed ? "展开侧栏" : "收起侧栏", hint: "⌘B", run: () => setSidebarCollapsed(o => !o) },
      ...(siteUrl ? [{ id: "site", label: "前往内容端", hint: siteUrl, run: () => window.open(siteUrl, "_blank", "noreferrer") } as Cmd] : []),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.is_admin, theme, skin, siteUrl, navigate, navGroups.items, sidebarCollapsed]);

  const initial = user?.username.slice(0, 1).toUpperCase() ?? "";
  const avatarUrl = !avatarFailed && user?.avatar_url ? user.avatar_url : null;

  if (user === undefined) {
    return authErr ? (
      <div style={{ display: "grid", placeItems: "center", minHeight: "100dvh" }}>
        <div className="card" style={{ maxWidth: 400 }}>
          <h2 className="card-title">暂时无法连接</h2>
          <p style={{ color: "var(--muted)", fontSize: 13 }}>{authErr}</p>
          <Btn variant="primary" onClick={() => setAuthRetry(r => r + 1)}>重试</Btn>
        </div>
      </div>
    ) : <div style={{ display: "grid", placeItems: "center", minHeight: "100dvh" }}><Skeleton rows={3} /></div>;
  }

  if (user === null) return <AuthPage site={site} onLogin={setUser} />;

  const userMenu = (
    <MenuPop open={menuOpen} onClose={() => setMenuOpen(false)} label="用户菜单">
      <div className="menu-user">
        <strong>{user.username}</strong>
        <span>{user.is_admin ? "管理员" : "成员"}</span>
      </div>
      <button role="menuitem" onClick={() => void navigate("profile")}>用户设置</button>
      {siteUrl && <a role="menuitem" href={siteUrl} target="_blank" rel="noreferrer">前往内容端</a>}
      <button role="menuitem" className="danger" onClick={async () => {
        if (!(await canLeave())) return;
        await api.logout().catch(() => undefined);
        setUser(null);
      }}>退出登录</button>
    </MenuPop>
  );

  const sidebar = (
    <aside className="sidebar" aria-label="主导航">
      <div className="sidebar-workspace">
        <span className="workspace-mark" aria-hidden="true">
          {site?.logo_url ? <img src={site.logo_url} alt="" /> : (site?.site_name ?? "K").slice(0, 1)}
        </span>
        <span className="workspace-copy">
          <strong>{site?.site_name || "KychNet"}</strong>
          <small>管理工作区</small>
        </span>
      </div>
      <nav className="sidebar-nav">
        {(["work", "admin", "account"] as const).filter(k => groups[k].length > 0).map((key) => (
          <div className="nav-group" key={key}>
            <span className="nav-group-label">{key === "work" ? "工作区" : key === "admin" ? "管理" : "账户"}</span>
            {groups[key].map(v => (
              <button key={v} type="button" className={`nav-item ${eff === v ? "active" : ""}`}
                aria-label={META[v].title} title={META[v].title}
                aria-current={eff === v ? "page" : undefined} onClick={() => void navigate(v)}>
                <Icon name={META[v].icon} />
                <span className="nav-label">{META[v].title}</span>
                {dirty && eff !== "contents" && eff === v && <span className="nav-dirty" aria-label="未保存" />}
              </button>
            ))}
          </div>
        ))}
      </nav>
      <div className="sidebar-foot">
        <button type="button" className="sidebar utility-item" onClick={() => { setDrawerOpen(false); setCmdOpen(true); }} title="命令面板 ⌘K">
          <Icon name="search" /><span className="nav-label">命令面板</span><kbd>⌘K</kbd>
        </button>
        <button type="button" className="sidebar utility-item" onClick={() => setSidebarCollapsed(o => !o)} title="收起或展开侧栏 ⌘B">
          <Icon name="panel" /><span className="nav-label">收起侧栏</span>
        </button>
        <button type="button" className="sidebar profile-item" onClick={() => void navigate("profile")}>
          <span className="avatar avatar-sm">{avatarUrl ? <img src={avatarUrl} alt="" /> : initial}</span>
          <span className="profile-copy"><strong>{user.username}</strong><small>{user.is_admin ? "管理员" : "成员"}</small></span>
          <Icon name="chevron" size={16} />
        </button>
      </div>
    </aside>
  );

  return (
    <div className={`app ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${drawerActive ? "drawer-open" : ""}`}>
      <header ref={appbar} className="appbar">
        <button ref={drawerToggle} type="button" className="icon-btn mobile-menu" aria-label="打开导航" aria-controls="admin-drawer" aria-expanded={drawerActive} onClick={() => setDrawerOpen(true)}>
          <Icon name="panel" />
        </button>
        <button type="button" className="brand" onClick={() => void navigate("contents")} title={site?.site_name || "KychNet"}>
          <span className="brand-seal" aria-hidden="true">
            {site?.logo_url ? <img src={site.logo_url} alt="" /> : (site?.site_name ?? "K").slice(0, 1)}
          </span>
          <span className="brand-text">{site?.site_name || "KychNet"}</span>
        </button>
        <button type="button" className="global-search" onClick={() => setCmdOpen(true)} aria-label="搜索命令">
          <Icon name="search" size={17} /><span>搜索功能或命令…</span><kbd>⌘ K</kbd>
        </button>
        <div className="appbar-actions">
          {dirty && eff !== "contents" && <span className="save-state"><span />有未保存改动</span>}
          {siteUrl && <a className="icon-btn site-link" href={siteUrl} target="_blank" rel="noreferrer" aria-label="前往内容端" title="前往内容端"><Icon name="external" /></a>}
          <div className="popover-anchor">
            <button type="button" className="icon-btn" aria-label="选择主题" title="主题" aria-haspopup="menu" aria-expanded={themeMenuOpen} onClick={() => setThemeMenuOpen(o => !o)}>
              <Icon name={skin || theme === "dark" ? "sun" : "moon"} />
            </button>
            <MenuPop open={themeMenuOpen} onClose={() => setThemeMenuOpen(false)} label="选择主题">
              <button role="menuitem" onClick={() => chooseTheme("light")}>晨昏 · 浅色{!skin && theme === "light" && <Icon name="check" size={15} />}</button>
              <button role="menuitem" onClick={() => chooseTheme("dark")}>晨昏 · 深色{!skin && theme === "dark" && <Icon name="check" size={15} />}</button>
              <button role="menuitem" onClick={() => chooseSkin("wuyu")}>雾雨{skin === "wuyu" && <Icon name="check" size={15} />}</button>
              <button role="menuitem" onClick={() => chooseSkin("caihong")}>彩虹{skin === "caihong" && <Icon name="check" size={15} />}</button>
            </MenuPop>
          </div>
          <div className="popover-anchor">
            <button type="button" className="avatar" onClick={() => setMenuOpen(o => !o)} aria-label="用户菜单" aria-expanded={menuOpen} aria-haspopup="menu">
              {avatarUrl ? <img src={avatarUrl} alt="" onError={() => setAvatarFailed(true)} /> : initial}
            </button>
            {userMenu}
          </div>
        </div>
      </header>

      <div ref={drawer} id="admin-drawer" className="sidebar-mount" tabIndex={-1}
        role={drawerActive ? "dialog" : undefined} aria-modal={drawerActive || undefined}
        aria-label={drawerActive ? "导航" : undefined} aria-hidden={mobile && !drawerActive ? true : undefined}>
        {drawerActive && <button type="button" className="drawer-close" onClick={() => setDrawerOpen(false)}>关闭导航</button>}
        {sidebar}
      </div>
      {drawerActive && <div className="drawer-backdrop" aria-hidden="true" onClick={() => setDrawerOpen(false)} />}

      <main ref={main} className="app-main">
        {eff !== "contents" && <div className="contextbar">
          <div className="context-title">
            <Icon name={META[eff].icon} size={17} />
            <h1>{META[eff].title}</h1>
            <span>{META[eff].sub}</span>
          </div>
          <div className="context-actions">
            {dirty && <span className="badge badge-warn">未保存</span>}
            <button type="button" className="context-search" onClick={() => setCmdOpen(true)} aria-label="搜索命令"><Icon name="search" size={16} /></button>
          </div>
        </div>}
        <div className={`view-host ${eff === "contents" || eff === "projects" || eff === "settings" ? "view-full" : "view-scroll"}`}>
          <Suspense fallback={<div className="view-loading"><Skeleton rows={6} /></div>}>
            {eff === "contents" && <Contents userId={user.id} pageId={params.get("page") || undefined} onPageChange={setPage} />}
            {eff === "projects" && <Projects isAdmin={!!user.is_admin} projectId={params.get("project") || undefined} refName={params.get("ref") || undefined} filePath={params.get("file") || undefined} onLocationChange={setProjectLocation} />}
            {eff === "runners" && user.is_admin && <Runners />}
            {eff === "invites" && user.is_admin && <Invites />}
            {eff === "users" && user.is_admin && <Users />}
            {eff === "settings" && user.is_admin && <Settings />}
            {eff === "system" && user.is_admin && <Resources />}
            {eff === "logs" && user.is_admin && <Logs />}
            {eff === "profile" && <Profile user={user} onUserChange={setUser} />}
          </Suspense>
        </div>
      </main>
      <CmdK open={cmdOpen} onClose={() => setCmdOpen(false)} cmds={cmds} />
    </div>
  );
}

/* ============ 登录/注册页 ============ */
function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new DOMException("等待通行密钥窗口超时", "NotAllowedError"));
    }, milliseconds);
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (error) => { window.clearTimeout(timer); reject(error); },
    );
  });
}

function completeLogin(user: User, onLogin: (u: User) => void) {
  onLogin(user);
  // OAuth 授权页会带 next 参数把用户送到管理端登录；只允许回跳本站授权地址。
  const next = new URLSearchParams(window.location.search).get("next");
  if (next && next.startsWith("https://kych.net/oauth/authorize?")) {
    window.location.assign(next);
  }
}

function authError(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError") return "通行密钥验证被取消或超时；请重试，或改用动态验证码。";
    if (error.name === "SecurityError") return "当前页面或浏览器不允许使用通行密钥；请改用动态验证码。";
  }
  return error instanceof Error ? error.message : String(error);
}

function AuthPage({ site, onLogin }: { site: SiteSettings | null; onLogin: (u: User) => void }) {
  const passkeySupported = typeof window !== "undefined" && "PublicKeyCredential" in window;
  const [tab, setTab] = useState<"login" | "register">("login");
  const [mode, setMode] = useState<"passkey" | "totp">(passkeySupported ? "passkey" : "totp");
  const [username, setUsername] = useState("");
  const [code, setCode] = useState("");
  const [invite, setInvite] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [platformOk, setPlatformOk] = useState<boolean | null>(passkeySupported ? null : false);

  useEffect(() => {
    if (!passkeySupported) return;
    if (typeof window.isSecureContext === "boolean" && !window.isSecureContext) {
      setPlatformOk(false);
      return;
    }
    const check = window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable;
    if (typeof check !== "function") { setPlatformOk(true); return; }
    let cancelled = false;
    check.call(window.PublicKeyCredential)
      .then(ok => { if (!cancelled) setPlatformOk(ok); })
      .catch(() => { if (!cancelled) setPlatformOk(false); });
    return () => { cancelled = true; };
  }, [passkeySupported]);

  async function login(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr("");
    try {
      if (mode === "totp") {
        completeLogin(await api.totpLogin(username, code), onLogin);
      } else {
        const started = await api.loginStart(username);
        const { startAuthentication } = await import("@simplewebauthn/browser");
        const credential = await withTimeout(
          startAuthentication({ optionsJSON: started.options.publicKey ?? started.options }),
          60_000,
        );
        completeLogin(await api.loginFinish(started.flow_id, credential), onLogin);
      }
    } catch (e2) {
      setErr(authError(e2));
    } finally { setBusy(false); }
  }

  async function register(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr("");
    try {
      const started = await api.register(invite, username);
      const { startRegistration } = await import("@simplewebauthn/browser");
      const credential = await withTimeout(
        startRegistration({ optionsJSON: started.options.publicKey ?? started.options }),
        60_000,
      );
      onLogin(await api.finishRegister(started.flow_id, credential));
    } catch (e2) {
      setErr(authError(e2));
    } finally { setBusy(false); }
  }

  return (
    <div className="auth-wrap">
      <section className="auth-story" aria-label="站点介绍">
        <div className="auth-story-brand">
          <span className="brand-seal" aria-hidden="true">{site?.logo_url ? <img src={site.logo_url} alt="" /> : (site?.site_name ?? "K").slice(0, 1)}</span>
          <span>{site?.site_name || "KychNet"}</span>
        </div>
        <div className="auth-story-copy">
          <h1>在晨昏之间，<br />照料这一片内容。</h1>
          <p>写作、版本、项目与发布，都在同一个安静而完整的工作区里。</p>
          <div className="auth-spectrum" aria-hidden="true" />
        </div>
        <span className="hint">内容工作站 · 安全登录</span>
      </section>
      <div className="auth-panel">
      <div className="card auth-card">
        <div className="brand" style={{ justifyContent: "center", paddingBottom: 6 }}>
          <span className="brand-seal" aria-hidden="true">{(site?.site_name ?? "K").slice(0, 1)}</span>
          <span className="brand-text">{site?.site_name || "管理"}</span>
        </div>
        <div className="tabs" role="tablist" aria-label="认证方式">
          <button className={`tab ${tab === "login" ? "on" : ""}`} role="tab" aria-selected={tab === "login"} onClick={() => !busy && setTab("login")}>登录</button>
          <button className={`tab ${tab === "register" ? "on" : ""}`} role="tab" aria-selected={tab === "register"} onClick={() => !busy && setTab("register")}>注册</button>
        </div>
        {tab === "login" ? (
          <form onSubmit={e => void login(e)} aria-busy={busy} style={{ display: "grid", gap: 12 }}>
            <div className="tabs" role="tablist" aria-label="登录方式">
              <button type="button" className={`tab ${mode === "passkey" ? "on" : ""}`} role="tab" aria-selected={mode === "passkey"} disabled={!passkeySupported || busy} onClick={() => setMode("passkey")}>通行密钥</button>
              <button type="button" className={`tab ${mode === "totp" ? "on" : ""}`} role="tab" aria-selected={mode === "totp"} disabled={busy} onClick={() => setMode("totp")}>动态验证码</button>
            </div>
            <Lbl label="用户名">
              <Inp value={username} onChange={e2 => setUsername(e2.target.value)} autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required />
            </Lbl>
            {mode === "totp" && (
              <Lbl label="动态验证码">
                <Inp value={code} onChange={e2 => setCode(e2.target.value)} inputMode="numeric" placeholder="6 位验证码" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required />
              </Lbl>
            )}
            {!passkeySupported && <p className="hint" style={{ color: "var(--warn)" }}>当前浏览器不支持 WebAuthn 通行密钥，请使用动态验证码。</p>}
            {mode === "passkey" && platformOk === false && (
              <p className="hint" style={{ color: "var(--warn)" }}>当前浏览器没有可用的平台认证器（Touch ID / Windows Hello）。请改用动态验证码，或换成正常安装的 Chrome/Safari/Edge。</p>
            )}
            <p className="hint">先填写用户名再登录。没有绑定过通行密钥，请先用动态验证码登录后在「个人资料」绑定。</p>
            {err && <p className="state state-error" role="alert">{err}</p>}
            <Btn variant="primary" type="submit" disabled={busy || !username.trim() || (mode === "totp" && !code.trim())}>
              {busy ? (mode === "passkey" ? "等待通行密钥窗口…" : "验证中…") : (mode === "passkey" ? "使用通行密钥登录" : "使用动态验证码登录")}
            </Btn>
            {busy && mode === "passkey" && <p className="hint">正在等待浏览器弹出通行密钥窗口；如果 60 秒内没有弹窗，可以改用动态验证码。</p>}
          </form>
        ) : (
          <form onSubmit={e => void register(e)} aria-busy={busy} style={{ display: "grid", gap: 12 }}>
            <Lbl label="邀请码">
              <Inp value={invite} onChange={e2 => setInvite(e2.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} required />
            </Lbl>
            <Lbl label="用户名">
              <Inp value={username} onChange={e2 => setUsername(e2.target.value)} minLength={3} maxLength={32} autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="3–32 个字符" required />
            </Lbl>
            <p className="hint">注册后将立即创建通行密钥。</p>
            {err && <p className="state state-error" role="alert">{err}</p>}
            <Btn variant="primary" type="submit" disabled={busy || !username.trim() || !invite.trim()}>
              {busy ? "处理中…" : "注册并绑定通行密钥"}
            </Btn>
          </form>
        )}
        <p className="hint" style={{ textAlign: "center" }}>端到端加密 · 通行密钥安全登录</p>
      </div>
      </div>
    </div>
  );
}
