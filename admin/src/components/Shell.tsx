import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { api, avatarUrl, SiteSettings, User } from "../api";
import { Theme } from "../theme";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { useRoute } from "@shared/hooks/useRoute";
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

export function Shell({ user, site, siteUrl, theme, onThemeChange, onUserChange, onLogout }: Props) {
  const { canLeave, dirty } = useNavigationGuard();
  const { route, navigate } = useRoute(BASE, "contents", canLeave);
  const view: View = validViews.includes(route as View)
    ? (route as View)
    : "contents";
  const effective: View = !user.is_admin && adminViews.includes(view) ? "contents" : view;

  const [menuOpen, setMenuOpen] = useState(false);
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

  const navViews: View[] = ["contents", "projects", ...(user.is_admin ? adminViews : []), "profile"];

  const commands = useMemo<Command[]>(() => {
    const views: Command[] = navViews.map((v) => ({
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
        label: theme === "dark" ? "切换到浅色" : "切换到深色",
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
        <nav className="k-nav" aria-label="主导航">
          {navViews.map((v) => (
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
        </nav>
        <div className="k-sidebar-foot">
          <Button variant="ghost" size="sm" onClick={() => setPaletteOpen(true)}>
            命令面板 ⌘K
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onThemeChange(theme === "dark" ? "light" : "dark")}>
            {theme === "dark" ? "浅色模式" : "深色模式"}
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

      <main className="k-main">
        <header className="k-page-head">
          <h1>{viewMeta[effective].title}</h1>
          <p>{viewMeta[effective].subtitle}</p>
        </header>
        <Suspense fallback={<Skeleton rows={5} />}>
          {effective === "contents" && <ContentsView />}
          {effective === "projects" && <ProjectsView isAdmin={user.is_admin} />}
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