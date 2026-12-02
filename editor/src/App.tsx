import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Content, type ContentFormat, type Project } from "@admin/api";
import type { PageLink } from "@admin/components/editorCompletions";
import { useResource } from "@shared/hooks/useResource";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { Button } from "@shared/ui/controls";
import { Badge, Card } from "@shared/ui/surfaces";
import { ErrorState, Loading } from "@shared/ui/States";
import { Menu } from "@shared/ui/Menu";
import { Tabs } from "@shared/ui/Tabs";
import { useToast } from "@shared/ui/Toast";
import { CommandPalette, type Command } from "@shared/ui/CommandPalette";
import { NewPageDialog, PagePicker } from "./PagePicker";
import { ProjectPicker } from "./project/ProjectPicker";
import { useSession, useTheme, useVisualViewport } from "./hooks";

// 编辑器与项目工作区（CodeMirror 核心较重）都按需加载，选择器先轻量呈现。
const EditorShell = lazy(() =>
  import("./EditorShell").then((m) => ({ default: m.EditorShell })),
);
const ProjectShell = lazy(() =>
  import("./project/ProjectShell").then((m) => ({ default: m.ProjectShell })),
);

type Mode = "pages" | "projects";

function initialMode(): Mode {
  const params = new URLSearchParams(window.location.search);
  return params.has("project") || params.get("tab") === "projects" ? "projects" : "pages";
}

export function App() {
  const vp = useVisualViewport();
  const toast = useToast();
  const { canLeave, dirty } = useNavigationGuard();
  const { theme, toggleTheme } = useTheme();
  const { user, setUser, authError, retry } = useSession();
  const [mode, setMode] = useState<Mode>(initialMode);

  const [active, setActive] = useState<Content | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  // 编辑器实例由「打开动作」决定，而不是页面 id：自动保存把新建页变成有 id
  // 的页面时不能重建组件，否则输入内容 / undo / 光标都会丢。
  const [editorKey, setEditorKey] = useState(0);

  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [projectRef, setProjectRef] = useState<string | undefined>(undefined);
  const [projectFile, setProjectFile] = useState<string | undefined>(undefined);
  const deepLinkOpened = useRef(false);
  const [menuOpen, setMenuOpen] = useState(false);

  // 列表三态交给 useResource（内建代际守卫）。未登录时保持加载态：
  // 挂起的 Promise 不会 resolve，登录完成后 deps 变化再真正拉取，
  // 避免登录前闪现「空列表」。失败与「没有内容」必须区分。
  const pagesRes = useResource<Content[]>(
    () => (user ? api.contents().then((res) => res.items) : new Promise<Content[]>(() => {})),
    [user?.id],
  );
  const projectsRes = useResource<Project[]>(
    () => (user ? api.projects().then((res) => res.items) : new Promise<Project[]>(() => {})),
    [user?.id],
  );
  const pages = pagesRes.data ?? [];
  const projects = projectsRes.data ?? [];

  // 深链 ?page=<id> 直达某页；只在首次拿到列表时处理一次：
  // 保存后列表刷新不能把用户踢回别的页面。
  useEffect(() => {
    if (!user || pagesRes.loading || deepLinkOpened.current) return;
    const id = new URLSearchParams(window.location.search).get("page");
    if (!id) {
      deepLinkOpened.current = true;
      return;
    }
    const found = pages.find((p) => p.id === id);
    if (found) {
      deepLinkOpened.current = true;
      setActive(found);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, pagesRes.loading, pagesRes.data]);

  // 深链 ?project=<id>&ref=&file= 直达项目工作区（同样只处理一次）。
  useEffect(() => {
    if (!user) return;
    const params = new URLSearchParams(window.location.search);
    const id = params.get("project");
    if (!id) return;
    let cancelled = false;
    setProjectRef(params.get("ref") ?? undefined);
    setProjectFile(params.get("file") ?? undefined);
    api
      .project(id)
      .then((res) => {
        if (!cancelled) {
          setActiveProject(res.item);
          setMode("projects");
        }
      })
      .catch(() => {
        if (!cancelled) setActiveProject(null);
      });
    return () => {
      cancelled = true;
    };
  }, [user]);

  const pageLinks: PageLink[] = useMemo(
    () => pages.map((p) => ({ label: p.slug, path: "/" + p.slug })),
    [pages],
  );

  const onSaved = useCallback((item: Content) => {
    // 只同步数据，不动 editorKey：组件保持同一个实例。
    setActive(item);
    pagesRes.setData((prev) => {
      const list = prev ?? [];
      const idx = list.findIndex((p) => p.id === item.id);
      if (idx >= 0) {
        const next = [...list];
        next[idx] = item;
        return next;
      }
      return [item, ...list];
    });
    const url = new URL(window.location.href);
    url.searchParams.set("page", item.id);
    window.history.replaceState(null, "", url);
  }, [pagesRes.setData]);

  const onBack = useCallback(() => {
    setActive(null);
    deepLinkOpened.current = true;
    const url = new URL(window.location.href);
    url.searchParams.delete("page");
    window.history.replaceState(null, "", url);
    pagesRes.refresh();
  }, [pagesRes.refresh]);

  const createNew = useCallback(async (slug: string, format: ContentFormat) => {
    if (!(await canLeave())) return;
    setActive({
      id: "",
      slug,
      format,
      body: "",
      head: "",
      published: false,
      created_at: "",
      updated_at: "",
      rev_seq: 0,
    });
    setEditorKey((value) => value + 1);
    setNewOpen(false);
  }, [canLeave]);

  const openPage = useCallback(async (found: Content) => {
    if (!(await canLeave())) return;
    setActive(found);
    setEditorKey((value) => value + 1);
  }, [canLeave]);

  // Ctrl+K 命令面板：模式切换/新建/主题/管理端。
  const [paletteOpen, setPaletteOpen] = useState(false);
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

  const switchMode = useCallback(async (next: Mode): Promise<boolean> => {
    if (!(await canLeave())) return false;
    setMode(next);
    setActive(null);
    setActiveProject(null);
    const url = new URL(window.location.href);
    url.searchParams.delete("page");
    url.searchParams.delete("project");
    url.searchParams.delete("ref");
    url.searchParams.delete("file");
    if (next === "projects") url.searchParams.set("tab", "projects");
    else url.searchParams.delete("tab");
    window.history.replaceState(null, "", url);
    return true;
  }, [canLeave]);

  const commands = useMemo<Command[]>(
    () => [
      { id: "mode-pages", label: "内容编辑", hint: "切换模式", run: () => void switchMode("pages") },
      { id: "mode-projects", label: "项目工作区", hint: "切换模式", run: () => void switchMode("projects") },
      {
        id: "new-page",
        label: "新建页面",
        hint: "内容",
        run: () => {
          void switchMode("pages").then((ok) => {
            if (ok) setNewOpen(true);
          });
        },
      },
      {
        id: "theme",
        label: theme === "dark" ? "切换到浅色" : "切换到深色",
        hint: "主题",
        run: toggleTheme,
      },
      {
        id: "admin",
        label: "前往管理端",
        hint: "/管理/",
        run: () => window.open("/管理/", "_blank", "noreferrer"),
      },
    ],
    [switchMode, theme, toggleTheme],
  );

  const openProject = useCallback(async (id: string) => {
    if (!(await canLeave())) return;
    try {
      const res = await api.project(id);
      setActiveProject(res.item);
      setProjectRef(undefined);
      setProjectFile(undefined);
      setMode("projects");
      const url = new URL(window.location.href);
      url.searchParams.set("project", id);
      url.searchParams.delete("page");
      url.searchParams.delete("ref");
      url.searchParams.delete("file");
      url.searchParams.delete("tab");
      window.history.replaceState(null, "", url);
    } catch (error) {
      toast(error instanceof Error ? error.message : "打开项目失败", "danger");
    }
  }, [canLeave, toast]);

  const backToProjects = useCallback(() => {
    setActiveProject(null);
    const url = new URL(window.location.href);
    for (const key of ["project", "ref", "file"]) url.searchParams.delete(key);
    url.searchParams.set("tab", "projects");
    window.history.replaceState(null, "", url);
    projectsRes.refresh();
  }, [projectsRes.refresh]);

  const createProject = useCallback(
    async (slug: string, description: string) => {
      const res = await api.createProject({ slug, description });
      projectsRes.refresh();
      await openProject(res.item.id);
    },
    [projectsRes.refresh, openProject],
  );

  const importProject = useCallback(
    async (url: string, slug: string, description: string, branch: string) => {
      const res = await api.importProject({ url, slug, description, branch: branch || undefined });
      projectsRes.refresh();
      await openProject(res.item.id);
    },
    [projectsRes.refresh, openProject],
  );

  const logout = useCallback(async () => {
    setMenuOpen(false);
    if (!(await canLeave())) return;
    try {
      await api.logout();
      setUser(null);
      setActive(null);
      setActiveProject(null);
    } catch (error) {
      toast(error instanceof Error ? error.message : "退出登录失败", "danger");
    }
  }, [canLeave, toast]);

  const appStyle = { height: vp.height > 0 ? vp.height : "100dvh", top: vp.offsetTop };

  // 会话门：登录态未知 / 服务不可用 / 未登录，都用 Card 呈现。
  if (!user) {
    return (
      <div className="ed-app ed-gate" style={appStyle}>
        <Card className="ed-gate-card">
          {user === undefined && !authError && <Loading text="正在验证登录状态…" />}
          {user === undefined && authError && (
            <>
              <h1>暂时无法验证登录状态</h1>
              <ErrorState
                message={`网络或服务器暂时不可用，请重试。${authError}`}
                onRetry={retry}
              />
            </>
          )}
          {user === null && (
            <>
              <span className="ed-brand-mark" aria-hidden="true">✎</span>
              <h1>需要登录</h1>
              <p className="k-muted">编辑器使用与管理端相同的账号。请先登录后再回来。</p>
              <a className="k-btn k-btn-primary" href="/管理/">前往登录</a>
            </>
          )}
        </Card>
      </div>
    );
  }

  return (
    <div className="ed-app" style={appStyle}>
      <header className="ed-topbar">
        <div className="ed-topbar-inner">
          <span className="ed-brand">
            <span aria-hidden="true">✎</span>
            <strong>跨越晨昏</strong>
          </span>
          <Tabs
            items={[
              { key: "pages", label: "页面" },
              { key: "projects", label: "项目" },
            ]}
            value={mode}
            onChange={(next) => void switchMode(next)}
            label="编辑模式"
          />
          <span className="k-grow" />
          {dirty && <Badge tone="warn">未保存</Badge>}
          <Button size="sm" variant="ghost" onClick={() => setPaletteOpen(true)} title="命令面板（Ctrl+K）">
            ⌘K
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={toggleTheme}
            title={theme === "dark" ? "切换为浅色主题" : "切换为深色主题"}
            aria-label={theme === "dark" ? "切换为浅色主题" : "切换为深色主题"}
          >
            ◐
          </Button>
          <div className="ed-menu-wrap">
            <button
              type="button"
              className="k-avatar"
              onClick={() => setMenuOpen((open) => !open)}
              aria-label={`账号：${user.username}`}
            >
              {user.avatar_url ? (
                <img src={user.avatar_url} alt="" />
              ) : (
                user.username.slice(0, 1).toUpperCase()
              )}
            </button>
            <Menu open={menuOpen} onClose={() => setMenuOpen(false)} label="账号菜单">
              <p className="k-small k-muted ed-menu-user">{user.username}</p>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  window.open("/管理/", "_blank", "noreferrer");
                }}
              >
                前往管理端
              </button>
              <button type="button" role="menuitem" onClick={() => void logout()}>
                退出登录
              </button>
            </Menu>
          </div>
        </div>
      </header>

      <main className="ed-body">
        {!active && !activeProject && mode === "pages" && (
          <div className="ed-picker-wrap">
            <PagePicker
              pages={pages}
              loading={pagesRes.loading}
              error={pagesRes.error}
              onRetry={pagesRes.retry}
              onOpen={(id) => {
                const found = pages.find((p) => p.id === id);
                if (found) void openPage(found);
              }}
              onNew={() => setNewOpen(true)}
            />
          </div>
        )}

        {!active && !activeProject && mode === "projects" && (
          <div className="ed-picker-wrap">
            <ProjectPicker
              projects={projects}
              loading={projectsRes.loading}
              error={projectsRes.error}
              onRetry={projectsRes.retry}
              onOpen={(id) => void openProject(id)}
              onCreate={createProject}
              onImport={importProject}
            />
          </div>
        )}

        {active && mode === "pages" && (
          <Suspense fallback={<Loading text="编辑器加载中…" />}>
            <EditorShell
              key={editorKey}
              page={active}
              pages={pageLinks}
              onBack={onBack}
              onSaved={onSaved}
              userId={user.id}
            />
          </Suspense>
        )}

        {activeProject && (
          <Suspense fallback={<Loading text="项目工作区加载中…" />}>
            <ProjectShell
              key={activeProject.id}
              project={activeProject}
              initialRef={projectRef}
              initialFile={projectFile}
              onBack={backToProjects}
            />
          </Suspense>
        )}
      </main>

      <NewPageDialog
        open={newOpen}
        onCreate={(slug, format) => void createNew(slug, format)}
        onClose={() => setNewOpen(false)}
      />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} />
    </div>
  );
}