import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, SiteSettings, User, ApiError } from "./lib/api";
import { GuardProvider, useGuardCtx } from "./hooks/useGuard";
import { useNav } from "./hooks/useNav";
import { ToastProvider, ConfirmProvider, CmdK, type Cmd } from "./ui/primitives";
import { Btn, Inp, Lbl, Skeleton, MenuPop, useConfirm } from "./ui/primitives";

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

const META: Record<View, { title: string; sub: string; group: "work" | "admin" | "account" }> = {
  contents: { title: "内容", sub: "页面、样式与发布", group: "work" },
  projects: { title: "项目", sub: "Git 仓库、分支与协作", group: "work" },
  runners: { title: "执行器", sub: "工作流执行器与注册码", group: "admin" },
  invites: { title: "邀请码", sub: "注册入口与有效期", group: "admin" },
  users: { title: "用户", sub: "账号状态与权限", group: "admin" },
  settings: { title: "站点设置", sub: "站点信息、导航与部署", group: "admin" },
  system: { title: "资源监控", sub: "负载、内存、磁盘与存储", group: "admin" },
  logs: { title: "日志中心", sub: "系统与认证事件", group: "admin" },
  profile: { title: "个人资料", sub: "头像、令牌与安全", group: "account" },
};

const ADMIN_VIEWS: View[] = ["runners", "invites", "users", "settings", "system", "logs"];
const BASE = "/管理/";

/** 深链初始选中（继承自独立编辑器）：?page=<id> / ?project=<id>&ref=&file=。 */
type DeepLink = {
  pageId?: string;
  projectId?: string;
  ref?: string;
  file?: string;
};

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
  const [cmdOpen, setCmdOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const { canLeave, dirty } = useGuardCtx();
  const confirm = useConfirm();
  // 深链参数必须在 useNav 读取 pathname 之前消费：读一次参数并 replaceState 清掉，
  // 旧编辑器式链接（/管理/?project=…）按参数直达对应视图路径。
  // ref 保证 StrictMode 双渲染 / 双挂载下只消费一次。
  const deepLinkRef = useRef<DeepLink | null>(null);
  if (deepLinkRef.current === null) {
    const params = new URLSearchParams(window.location.search);
    const link: DeepLink = {
      pageId: params.get("page") ?? undefined,
      projectId: params.get("project") ?? undefined,
      ref: params.get("ref") ?? undefined,
      file: params.get("file") ?? undefined,
    };
    deepLinkRef.current = link;
    if (link.pageId || link.projectId || link.ref || link.file) {
      const url = new URL(window.location.href);
      for (const key of ["page", "project", "ref", "file"]) url.searchParams.delete(key);
      const target = link.projectId ? "projects" : link.pageId ? "contents" : null;
      const pathname = target ? `${BASE}${target}` : url.pathname;
      window.history.replaceState(window.history.state, "", `${pathname}${url.search}${url.hash}`);
    }
  }
  const [deepLink, setDeepLink] = useState<DeepLink>(() => deepLinkRef.current ?? {});
  // 视图消费掉初始选中后清空，切走再切回不会把用户踢回深链目标。
  const consumePageLink = useCallback(() => {
    setDeepLink((current) => ({ ...current, pageId: undefined }));
  }, []);
  const consumeProjectLink = useCallback(() => {
    setDeepLink((current) => ({ ...current, projectId: undefined, ref: undefined, file: undefined }));
  }, []);
  const { route, navigate } = useNav(BASE, "contents", canLeave);
  const view: View = (Object.keys(META) as View[]).includes(route as View) ? (route as View) : "contents";
  const eff: View = !user?.is_admin && ADMIN_VIEWS.includes(view) ? "contents" : view;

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
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setCmdOpen(o => !o); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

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
      { id: "theme", label: skin ? "返回晨昏主题" : theme === "dark" ? "切换到浅色" : "切换到深色", hint: "主题", run: () => { if (skin) { setSkin(null); } else { setTheme(t => t === "dark" ? "light" : "dark"); } } },
      ...(siteUrl ? [{ id: "site", label: "前往内容端", hint: siteUrl, run: () => window.open(siteUrl, "_blank", "noreferrer") } as Cmd] : []),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.is_admin, theme, skin, siteUrl, navigate, navGroups.items]);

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

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-seal" aria-hidden="true">{(site?.site_name ?? "K").slice(0, 1)}</span>
          <span className="brand-text">{site?.site_name || "KychNet"}</span>
        </div>
        <nav aria-label="主导航">
          {(["work", "admin", "account"] as const).filter(k => groups[k].length > 0).map(key => (
            <div key={key}>
              <div className="nav-group" aria-hidden="true">{key === "work" ? "工作区" : key === "admin" ? "管理" : "账户"}</div>
              <div className="nav">
                {groups[key].map(v => (
                  <button key={v} type="button" className={`nav-item ${eff === v ? "active" : ""}`}
                    aria-current={eff === v ? "page" : undefined} onClick={() => void navigate(v)}>
                    <span>{META[v].title}</span>
                    {dirty && eff === v && <span className="pill">未保存</span>}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </nav>
        <div className="side-foot">
          <button type="button" className="side-btn" onClick={() => setCmdOpen(true)}>命令面板 ⌘K</button>
          <button type="button" className="side-btn" onClick={() => { if (skin) setSkin(null); else setTheme(t => t === "dark" ? "light" : "dark"); }}>
            {skin ? "返回晨昏" : theme === "dark" ? "浅色模式" : "深色模式"}
          </button>
          <div style={{ position: "relative" }}>
            <button type="button" className="avatar" onClick={() => setMenuOpen(o => !o)} aria-label="用户菜单" aria-expanded={menuOpen} aria-haspopup="menu">
              {avatarUrl ? <img src={avatarUrl} alt="" onError={() => setAvatarFailed(true)} /> : initial}
            </button>
            <MenuPop open={menuOpen} onClose={() => setMenuOpen(false)} label="用户菜单">
              <button role="menuitem" onClick={() => void navigate("profile")}>用户设置</button>
              {siteUrl && <a role="menuitem" href={siteUrl} target="_blank" rel="noreferrer">前往内容端</a>}
              <button role="menuitem" className="danger" onClick={async () => {
                if (!(await canLeave())) return;
                await api.logout().catch(() => undefined);
                setUser(null);
              }}>退出登录</button>
            </MenuPop>
          </div>
        </div>
      </aside>

      <main className={eff === "contents" || eff === "projects" ? "main-full" : "main"}>
        <div className="page-head">
          <h1>{META[eff].title}</h1>
          <span className="sub">{META[eff].sub}</span>
        </div>
        <Suspense fallback={<Skeleton rows={5} />}>
          {eff === "contents" && (
            <Contents initialPageId={deepLink.pageId} onInitialConsumed={consumePageLink} />
          )}
          {eff === "projects" && (
            <Projects
              isAdmin={!!user.is_admin}
              initialProjectId={deepLink.projectId}
              initialRef={deepLink.ref}
              initialFile={deepLink.file}
              onInitialConsumed={consumeProjectLink}
            />
          )}
          {eff === "runners" && user.is_admin && <Runners />}
          {eff === "invites" && user.is_admin && <Invites />}
          {eff === "users" && user.is_admin && <Users />}
          {eff === "settings" && user.is_admin && <Settings />}
          {eff === "system" && user.is_admin && <Resources />}
          {eff === "logs" && user.is_admin && <Logs />}
          {eff === "profile" && <Profile user={user} onUserChange={setUser} />}
        </Suspense>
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
    <div style={{ display: "grid", placeItems: "center", minHeight: "100dvh", padding: 16 }}>
      <div className="card" style={{ width: "min(400px, 100%)", gap: 16 }}>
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
  );
}
