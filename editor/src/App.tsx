import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type Content, type ContentFormat, type Project, type User } from "@admin/api";
import type { PageLink } from "@admin/components/editorCompletions";
import { useResource } from "@shared/hooks/useResource";
import { CommandPalette, type Command } from "@shared/ui/CommandPalette";
import { PagePicker } from "./PagePicker";
import { ProjectPicker } from "./project/ProjectPicker";
import { Modal } from "./Modal";
import { useVisualViewport } from "./hooks";

// 编辑器与项目工作区（CodeMirror 核心较重）都按需加载，页面选择器先轻量呈现。
const EditorShell = lazy(() =>
  import("./EditorShell").then((m) => ({ default: m.EditorShell })),
);
const ProjectShell = lazy(() =>
  import("./project/ProjectShell").then((m) => ({ default: m.ProjectShell })),
);

const FORMATS: ContentFormat[] = ["markdown", "html", "typst", "wikidot", "css", "svg"];
type Mode = "pages" | "projects";

function initialTheme(): "light" | "dark" {
  try {
    // 与管理端 / 内容站共用同一个主题键；旧编辑器键只作一次性迁移来源。
    const saved = localStorage.getItem("kych-net-theme") ?? localStorage.getItem("kychnet-editor-theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // 存储被禁用时仍可使用默认主题。
  }
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function initialMode(): Mode {
  const params = new URLSearchParams(window.location.search);
  return params.has("project") || params.get("tab") === "projects" ? "projects" : "pages";
}

function Loading({ text }: { text: string }) {
  return (
    <div className="splash">
      <div className="spinner" aria-hidden="true" />
      <p>{text}</p>
    </div>
  );
}

export function App() {
  const vp = useVisualViewport();
  const [theme, setTheme] = useState<"light" | "dark">(initialTheme);
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [authError, setAuthError] = useState("");
  const [authAttempt, setAuthAttempt] = useState(0);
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

  // 列表三态交给 useResource（内建代际守卫）。未登录时保持加载态：
  // 挂起的 Promise 不会 resolve，登录完成后 deps 变化再真正拉取，
  // 避免登录前闪现「空列表」。失败与「没有内容」必须区分，否则用户会
  // 以为内容被清空了。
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

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("kych-net-theme", theme);
      localStorage.removeItem("kychnet-editor-theme");
    } catch {
      // 主题偏好写入失败不影响编辑器使用。
    }
  }, [theme]);

  useEffect(() => {
    const controller = new AbortController();
    setAuthError("");
    api
      .me(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setUser(value);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) setUser(null);
        else {
          setUser(undefined);
          setAuthError(error instanceof Error ? error.message : "无法连接服务器");
        }
      });
    return () => controller.abort();
  }, [authAttempt]);

  // 深链 ?page=<id> 直达某页；?project=<id> 直达项目工作区。
  // 只在首次拿到列表时处理一次：保存后列表刷新不能把用户踢回别的页面。
  useEffect(() => {
    if (!user || pagesRes.loading || deepLinkOpened.current) return;
    const params = new URLSearchParams(window.location.search);
    const id = params.get("page");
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

  const createNew = useCallback((slug: string, format: ContentFormat) => {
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
  }, []);

  const openPage = useCallback((found: Content) => {
    setActive(found);
    setEditorKey((value) => value + 1);
  }, []);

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

  const switchMode = useCallback((next: Mode) => {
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
  }, []);

  const commands = useMemo<Command[]>(
    () => [
      {
        id: "mode-pages",
        label: "内容编辑",
        hint: "切换模式",
        run: () => switchMode("pages"),
      },
      {
        id: "mode-projects",
        label: "项目工作区",
        hint: "切换模式",
        run: () => switchMode("projects"),
      },
      {
        id: "new-page",
        label: "新建页面",
        hint: "内容",
        run: () => {
          switchMode("pages");
          setNewOpen(true);
        },
      },
      {
        id: "theme",
        label: theme === "dark" ? "切换到浅色" : "切换到深色",
        hint: "主题",
        run: () => setTheme((t) => (t === "dark" ? "light" : "dark")),
      },
      {
        id: "admin",
        label: "前往管理端",
        hint: "/管理/",
        run: () => window.open("/管理/", "_blank", "noreferrer"),
      },
    ],
    [switchMode, theme],
  );

  const openProject = useCallback(async (id: string) => {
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
      window.alert(error instanceof Error ? error.message : "打开项目失败");
    }
  }, []);

  const backToProjects = useCallback(() => {
    setActiveProject(null);
    const url = new URL(window.location.href);
    for (const key of ["project", "ref", "file", "tab"]) url.searchParams.delete(key);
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
      const res = await api.importProject({
        url,
        slug,
        description,
        branch: branch || undefined,
      });
      projectsRes.refresh();
      await openProject(res.item.id);
    },
    [projectsRes.refresh, openProject],
  );

  return (
    <div className="app" style={{ height: vp.height > 0 ? vp.height : "100dvh", top: vp.offsetTop }}>
      {user === undefined && !authError && <Loading text="加载中…" />}

      {user === undefined && authError && (
        <div className="splash login" role="alert">
          <h1>暂时无法验证登录状态</h1>
          <p>网络或服务器暂时不可用，请重试。{authError}</p>
          <button type="button" className="btn btn-accent" onClick={() => setAuthAttempt((value) => value + 1)}>
            重试
          </button>
        </div>
      )}

      {user === null && (
        <div className="splash login">
          <span className="brand-mark big" aria-hidden="true">✎</span>
          <h1>需要登录</h1>
          <p>编辑器使用与管理端相同的账号。请先登录后再回来。</p>
          <a className="btn btn-accent" href="/管理/">前往登录</a>
        </div>
      )}

      {user && !active && !activeProject && mode === "pages" && (
        <PagePicker
          pages={pages}
          loading={pagesRes.loading}
          error={pagesRes.error}
          onRetry={pagesRes.retry}
          mode={mode}
          onMode={switchMode}
          onOpen={(id) => {
            const found = pages.find((p) => p.id === id);
            if (found) openPage(found);
          }}
          onNew={() => setNewOpen(true)}
        />
      )}

      {user && !active && !activeProject && mode === "projects" && (
        <ProjectPicker
          projects={projects}
          loading={projectsRes.loading}
          error={projectsRes.error}
          onRetry={projectsRes.retry}
          onMode={switchMode}
          onOpen={(id) => void openProject(id)}
          onCreate={createProject}
          onImport={importProject}
        />
      )}

      {user && active && mode === "pages" && (
        <Suspense fallback={<Loading text="编辑器加载中…" />}>
          <EditorShell
            key={editorKey}
            page={active}
            pages={pageLinks}
            onBack={onBack}
            onSaved={onSaved}
            userId={user.id}
            theme={theme}
            onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          />
        </Suspense>
      )}

      {user && activeProject && (
        <Suspense fallback={<Loading text="项目工作区加载中…" />}>
          <ProjectShell
            key={activeProject.id}
            project={activeProject}
            initialRef={projectRef}
            initialFile={projectFile}
            theme={theme}
            onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            onBack={backToProjects}
          />
        </Suspense>
      )}

      {newOpen && (
        <NewPageModal onCreate={createNew} onClose={() => setNewOpen(false)} />
      )}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={commands}
      />
    </div>
  );
}

function NewPageModal({
  onCreate,
  onClose,
}: {
  onCreate: (slug: string, format: ContentFormat) => void;
  onClose: () => void;
}) {
  const [slug, setSlug] = useState("");
  const [format, setFormat] = useState<ContentFormat>("markdown");
  const valid = slug.trim().length > 0;
  return (
    <Modal title="新建页面" onClose={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (valid) onCreate(slug.trim(), format);
      }}>
        <label className="field">
          <span>路径</span>
          <input
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder="如 notes/hello.md"
            autoFocus
            required
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        <label className="field">
          <span>格式</span>
          <select value={format} onChange={(e) => setFormat(e.target.value as ContentFormat)}>
            {FORMATS.map((f) => (
              <option key={f} value={f}>{f}</option>
            ))}
          </select>
        </label>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="submit" className="btn btn-accent" disabled={!valid}>创建</button>
        </div>
      </form>
    </Modal>
  );
}
