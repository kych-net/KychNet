import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, avatarUrl, SiteSettings, User } from "../api";
import { Theme } from "../theme";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { useRoute } from "@shared/hooks/useRoute";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { Menu } from "@shared/ui/Menu";
import { CommandPalette, type Command } from "@shared/ui/CommandPalette";
import { Button } from "@shared/ui/controls";
import { Badge, Skeleton } from "@shared/ui/surfaces";

const ContentsView = lazy(() => import("../views/ContentsView").then((m) => ({ default: m.ContentsView })));
const InvitesView = lazy(() => import("../views/InvitesView").then((m) => ({ default: m.InvitesView })));
const ProfileView = lazy(() => import("../views/ProfileView").then((m) => ({ default: m.ProfileView })));
const ProjectsView = lazy(() => import("../views/ProjectsView").then((m) => ({ default: m.ProjectsView })));
const SettingsView = lazy(() => import("../views/SettingsView").then((m) => ({ default: m.SettingsView })));
const RunnersView = lazy(() => import("../views/RunnersView").then((m) => ({ default: m.RunnersView })));
const ResourcesView = lazy(() => import("../views/ResourcesView").then((m) => ({ default: m.ResourcesView })));
const LogsView = lazy(() => import("../views/LogsView").then((m) => ({ default: m.LogsView })));
const UsersView = lazy(() => import("../views/UsersView").then((m) => ({ default: m.UsersView })));

type View = "contents" | "projects" | "runners" | "invites" | "users" | "settings" | "profile" | "system" | "logs";

type Props = {
  user: User;
  site: SiteSettings;
  siteUrl: string;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  skin?: string | null;
  onUserChange: (user: User) => void;
  onLogout: () => void;
};

const adminViews: View[] = ["runners", "invites", "users", "settings", "system", "logs"];
const validViews: View[] = ["contents", "projects", "runners", "invites", "users", "settings", "profile", "system", "logs"];

const viewMeta: Record<View, { title: string; subtitle: string }> = {
  contents: { title: "内容", subtitle: "页面、样式与发布状态" },
  projects: { title: "项目", subtitle: "站内 Git 仓库、分支与协作" },
  runners: { title: "执行器", subtitle: "工作流执行器与注册码" },
  invites: { title: "邀请码", subtitle: "注册入口与有效期" },
  users: { title: "用户", subtitle: "账号状态与权限" },
  settings: { title: "站点设置", subtitle: "站点信息、导航与发布" },
  profile: { title: "个人资料", subtitle: "头像、Git 令牌与安全" },
  system: { title: "资源监控", subtitle: "负载、内存、磁盘与存储" },
  logs: { title: "日志中心", subtitle: "系统、部署、构建与认证事件" },
};

const BASE = "/管理/";

/** 深链初始选中（吸收自独立编辑器 App）：?page=<id> / ?project=<id>&ref=&file=。 */
type DeepLink = {
  pageId?: string;
  projectId?: string;
  ref?: string;
  file?: string;
};

export function Shell({ user, site, siteUrl, theme, skin, onThemeChange, onUserChange, onLogout }: Props) {
  // 必须在 useRoute 读取 pathname 之前消费深链：读一次参数并 replaceState 清掉，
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

  const { canLeave, dirty } = useNavigationGuard();
  const { route, navigate } = useRoute(BASE, "contents", canLeave);

  // 项目深链兜底：路径已指向 projects 时此 effect 无事可做；
  // 旧链接（/管理/?project=…）落在 contents 时导航过去。ref 防 StrictMode 重复导航。
  const deepLinkNavRef = useRef(false);
  useEffect(() => {
    if (!deepLink.projectId || deepLinkNavRef.current) return;
    deepLinkNavRef.current = true;
    if (route !== "projects") void navigate("projects");
  }, [deepLink.projectId, route, navigate]);
  const view: View = validViews.includes(route as View)
    ? (route as View)
    : "contents";
  const effective: View = !user.is_admin && adminViews.includes(view) ? "contents" : view;

  const [menuOpen, setMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  // 与底部栏 / 视图窄屏断点一致：底部 tab bar 精简与「更多」菜单只在窄屏生效。
  const narrow = useMediaQuery("(max-width: 860px)");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const initial = user.username.slice(0, 1).toUpperCase();

  useEffect(() => {
    setAvatarFailed(false);
  }, [user.id, user.avatar_url]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const navGroups: Array<{ label: string; items: View[] }> = [
    { label: "工作区", items: ["contents", "projects"] },
    ...(user.is_admin ? [{ label: "管理", items: adminViews }] : []),
    { label: "账户", items: ["profile"] as View[] },
  ];
  // 底部 tab bar 精简：窄屏最多 5 个入口（内容 / 项目 / 监控 / 设置 +「更多」），
  // 其余视图收进「更多」菜单；非管理员本就只有 3 个可达入口，无需「更多」。
  const primaryViews: View[] = user.is_admin
    ? ["contents", "projects", "system", "settings"]
    : ["contents", "projects", "profile"];
  const moreViews: View[] = validViews.filter(
    (v) => !primaryViews.includes(v) && (user.is_admin || !adminViews.includes(v)),
  );

  const commands = useMemo<Command[]>(() => {
    const views: Command[] = navGroups.flatMap((group) => group.items).map((v) => ({
      id: `view-${v}`,
      label: viewMeta[v].title,
      hint: "切换视图",
      keywords: v,
      run: () => void navigate(v),
    }));
    return [
      ...views,
      {
        id: "theme",
        label: skin ? "返回晨昏主题" : theme === "dark" ? "切换到浅色" : "切换到深色",
        hint: "主题",
        run: () => onThemeChange(theme === "dark" ? "light" : "dark"),
      },
      ...(siteUrl
        ? [{ id: "site", label: "前往内容端", hint: siteUrl, run: () => window.open(siteUrl, "_blank", "noreferrer") } as Command]
        : []),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.is_admin, theme, siteUrl, navigate]);

  return (
    <div className="k-shell">
      <aside className="k-sidebar">
        <div className="k-sidebar-brand">
          {site.logo_url ? (
            <img src={site.logo_url} alt="" width={28} height={28} style={{ borderRadius: 6 }} />
          ) : (
            <span className="k-avatar" aria-hidden="true">{site.site_name.slice(0, 1)}</span>
          )}
          <strong className="k-truncate">{site.site_name || "KychNet"}</strong>
        </div>
        <nav aria-label="主导航">
          {narrow ? (
            /* 窄屏底部 tab bar：主入口直接可达，其余收进「更多」向上弹出的菜单；
               k-nav 设 relative 让菜单锚在栏的右上沿。 */
            <div className="k-nav" style={{ position: "relative" }}>
              {primaryViews.map((v) => (
                <button
                  key={v}
                  type="button"
                  className={effective === v ? "k-nav-item k-nav-item-active" : "k-nav-item"}
                  aria-current={effective === v ? "page" : undefined}
                  onClick={() => void navigate(v)}
                >
                  <span>{viewMeta[v].title}</span>
                  {dirty && effective === v && <Badge tone="warn">未保存</Badge>}
                </button>
              ))}
              {moreViews.length > 0 && (
                <>
                  <button
                    type="button"
                    className={
                      moreViews.includes(effective) ? "k-nav-item k-nav-item-active" : "k-nav-item"
                    }
                    aria-haspopup="menu"
                    aria-expanded={moreOpen}
                    onClick={() => setMoreOpen((open) => !open)}
                  >
                    <span>更多</span>
                  </button>
                  <Menu open={moreOpen} onClose={() => setMoreOpen(false)} label="更多导航">
                    {moreViews.map((v) => (
                      <button
                        key={v}
                        type="button"
                        role="menuitem"
                        className={effective === v ? "k-menu-current" : undefined}
                        aria-current={effective === v ? "page" : undefined}
                        onClick={() => {
                          setMoreOpen(false);
                          void navigate(v);
                        }}
                      >
                        <span>{viewMeta[v].title}</span>
                        {dirty && effective === v && <Badge tone="warn">未保存</Badge>}
                      </button>
                    ))}
                  </Menu>
                </>
              )}
            </div>
          ) : (
            navGroups.map((group) => (
              <div key={group.label}>
                <div className="k-nav-group" aria-hidden="true">{group.label}</div>
                <div className="k-nav">
                  {group.items.map((v) => (
                    <button
                      key={v}
                      type="button"
                      className={effective === v ? "k-nav-item k-nav-item-active" : "k-nav-item"}
                      aria-current={effective === v ? "page" : undefined}
                      onClick={() => void navigate(v)}
                    >
                      <span>{viewMeta[v].title}</span>
                      {dirty && effective === v && <Badge tone="warn">未保存</Badge>}
                    </button>
                  ))}
                </div>
              </div>
            ))
          )}
        </nav>
        <div className="k-sidebar-foot">
          <Button variant="ghost" size="sm" onClick={() => setPaletteOpen(true)}>
            命令面板 ⌘K
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onThemeChange(theme === "dark" ? "light" : "dark")}>
            {skin ? "返回晨昏主题" : theme === "dark" ? "浅色模式" : "深色模式"}
          </Button>
          <div style={{ position: "relative" }}>
            <button
              type="button"
              className="k-avatar"
              onClick={() => setMenuOpen((open) => !open)}
              aria-label="用户菜单"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
            >
              {!avatarFailed && avatarUrl(user.avatar_url) ? (
                <img src={avatarUrl(user.avatar_url) ?? undefined} alt="" onError={() => setAvatarFailed(true)} />
              ) : (
                initial
              )}
            </button>
            <Menu open={menuOpen} onClose={() => setMenuOpen(false)} label="用户菜单">
              <button role="menuitem" onClick={() => void navigate("profile")}>用户设置</button>
              {siteUrl && (
                <a role="menuitem" href={siteUrl} target="_blank" rel="noreferrer">前往内容端</a>
              )}
              <button
                role="menuitem"
                className="k-menu-danger"
                onClick={async () => {
                  if (!(await canLeave())) return;
                  await api.logout().catch(() => undefined);
                  onLogout();
                }}
              >
                退出登录
              </button>
            </Menu>
          </div>
        </div>
      </aside>

      <main className={effective === "contents" || effective === "projects" ? "k-main k-main-fill" : "k-main"}>
        <header className="k-page-head">
          <h1>{viewMeta[effective].title}</h1>
          <p>{viewMeta[effective].subtitle}</p>
        </header>
        <Suspense fallback={<Skeleton rows={5} />}>
          {effective === "contents" && (
            <ContentsView initialPageId={deepLink.pageId} onInitialConsumed={consumePageLink} />
          )}
          {effective === "projects" && (
            <ProjectsView
              isAdmin={user.is_admin}
              initialProjectId={deepLink.projectId}
              initialRef={deepLink.ref}
              initialFile={deepLink.file}
              onInitialConsumed={consumeProjectLink}
            />
          )}
          {effective === "runners" && user.is_admin && <RunnersView />}
          {effective === "invites" && user.is_admin && <InvitesView />}
          {effective === "users" && user.is_admin && <UsersView />}
          {effective === "settings" && user.is_admin && <SettingsView />}
          {effective === "system" && user.is_admin && <ResourcesView />}
          {effective === "logs" && user.is_admin && <LogsView />}
          {effective === "profile" && <ProfileView user={user} onUserChange={onUserChange} />}
        </Suspense>
      </main>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} />
    </div>
  );
}