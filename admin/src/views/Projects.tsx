import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Project, type ProjectDirItem, type ProjectFile } from "../lib/api";
import { useBusy, useMediaQuery } from "./projects/hooks";
import { useResource } from "../hooks/useResource";
import { useGuardCtx } from "../hooks/useGuard";
import { Badge, EmptyState, ErrorState, Skeleton, Tabs, useConfirm, useToast, type TabItem } from "../ui/primitives";
import { draftKey, flushPersist, loadChanges, persistChanges, type ChangeMap } from "../lib/drafts";
import type { Locks, Workspace, WorkspaceTab } from "./projects/common";
import { ProjectNav, ProjectSidebar } from "./projects/ProjectList";
import { ProjectWorkspaceHeader, useProjectActions } from "./projects/Topbar";
import { FilePane } from "./projects/FilePane";
import { CommitPanel } from "./projects/CommitPanel";
import { HistoryPanel } from "./projects/HistoryPanel";
import { BranchPanel } from "./projects/BranchPanel";
import { PrPanel, type PrForm } from "./projects/PrPanel";
import { DiscussionPanel, type DiscussionForm } from "./projects/DiscussionPanel";
import { ProjectWorkflowsPanel } from "./Workflows";

/**
 * 项目视图（邮箱式布局，不跳页）：左侧项目列表常驻（260px＋折叠的
 * 新建 / 导入入口），右侧为当前选中项目的工作区（信息行与 Tabs 同行、面板满高）。
 * 窄屏（≤860px）左列收成顶部「项目 ▾」菜单按钮（大触控目标）。未选项目时右侧为空态提示。
 * 草稿与编辑器共用 localStorage 分桶存储；跨面板状态与代际守卫集中在这里。
 */
export function Projects({
  isAdmin,
  projectId,
  refName,
  filePath,
  onLocationChange,
}: {
  isAdmin: boolean;
  projectId?: string;
  refName?: string;
  filePath?: string;
  onLocationChange: (project?: string, ref?: string, file?: string, replace?: boolean) => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const [showArchived, setShowArchived] = useState(false);
  const projects = useResource(async () => (await api.projects(showArchived)).items, [showArchived]);
  // 邮箱式分栏断点：窄屏左列收成顶部菜单。
  const narrow = useMediaQuery("(max-width: 860px)");

  // 动作按面板拆分 busy：某个面板在跑时不影响其他面板；面板卸载重挂也不解锁在途动作。
  const locks: Locks = {
    form: useBusy(),
    project: useBusy(),
    branch: useBusy(),
    commit: useBusy(),
    loadMore: useBusy(),
    revert: useBusy(),
    prCreate: useBusy(),
    prComment: useBusy(),
    prAction: useBusy(),
    discussionCreate: useBusy(),
    discussionComment: useBusy(),
    discussionAction: useBusy(),
  };

  const [linkLoading, setLinkLoading] = useState(!!projectId);
  const [linkError, setLinkError] = useState("");
  const [linkRetry, setLinkRetry] = useState(0);
  const [selected, setSelected] = useState<Project | null>(null);
  const [branch, setBranch] = useState("main");
  const [branches, setBranches] = useState<string[]>([]);
  const [dir, setDir] = useState("");
  const [items, setItems] = useState<ProjectDirItem[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [file, setFile] = useState<ProjectFile | null>(null);
  const [draftPath, setDraftPath] = useState("");
  const [content, setContent] = useState("");
  // SVG 默认展开预览；用户对单个文件切换后保持到下次打开别的类型。
  const [svgPreviewOn, setSvgPreviewOn] = useState(true);
  const [commitMessage, setCommitMessage] = useState("");
  const [changes, setChanges] = useState<ChangeMap>({});
  const [tab, setTab] = useState<WorkspaceTab>("files");
  const [branchSelectKey, setBranchSelectKey] = useState(0);
  const [detailResetToken, setDetailResetToken] = useState(0);

  // PR / 讨论表单字段跨选项卡保留（面板随选项卡卸载，字段留在这里）。
  const [prForm, setPrForm] = useState<PrForm>({
    title: "",
    body: "",
    source: "",
    target: "",
    comment: "",
  });
  const [discussionForm, setDiscussionForm] = useState<DiscussionForm>({
    title: "",
    body: "",
    comment: "",
  });

  // 代际守卫：文件 / 目录树各自独立计数；详情（PR / 提交 / 讨论）共用一个。
  const fileGen = useRef(0);
  const treeGen = useRef(0);
  const detailGen = useRef(0);
  // 渲染期同步的最新值，供异步回调判断「发起时的项目 / 分支是否仍是当前值」。
  const selectedRef = useRef<Project | null>(null);
  selectedRef.current = selected;
  const branchRef = useRef(branch);
  branchRef.current = branch;

  const pendingCount = Object.keys(changes).length;
  const pendingRef = useRef(0);
  pendingRef.current = pendingCount;
  const { canLeave, setGuard, setDirty: setGlobalDirty } = useGuardCtx();

  // 草稿随改动节流落盘；桶 key 跟随当前项目 / 分支，切换时不会串写。
  useEffect(() => {
    if (!selected) return;
    persistChanges(draftKey(selected.id, branch), changes);
  }, [selected, branch, changes]);

  // 待提交更改接入全局离开守卫：切顶栏视图先确认，刷新/关页走浏览器原生提示。
  useEffect(() => setGlobalDirty(pendingCount > 0), [pendingCount, setGlobalDirty]);

  useEffect(() => {
    setGuard(async () => {
      if (pendingRef.current === 0) return true;
      return confirm("当前项目有待提交的更改，草稿会保留在本机，回来后还能继续提交。确定离开吗？", {
        title: "未提交的更改",
        okLabel: "离开",
        cancelLabel: "继续编辑",
        danger: true,
      });
    });
    return () => setGuard(null);
  }, [setGuard, confirm]);

  useEffect(() => {
    if (pendingCount === 0) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      flushPersist();
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [pendingCount]);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // 卸载前把待写草稿立刻落盘，并统一作废在途响应。
      flushPersist();
      fileGen.current += 1;
      treeGen.current += 1;
      detailGen.current += 1;
    };
  }, []);

  const changesRef = useRef(changes);
  changesRef.current = changes;
  const handledLocation = useRef<string>();
  const locations = useRef(new Map<string, { ref: string; file?: string }>());
  const locationKey = (project?: string, ref?: string, path?: string) => JSON.stringify([project, ref, path]);

  function publishLocation(project?: string, ref?: string, path?: string, replace = false) {
    if (!mounted.current) return;
    if (project && ref) locations.current.set(project, { ref, file: path });
    handledLocation.current = locationKey(project, ref, path);
    onLocationChange(project, ref, path, replace);
  }

  useEffect(() => {
    const key = locationKey(projectId, refName, filePath);
    if (handledLocation.current === key) return;
    let cancelled = false;
    setLinkError("");
    if (!projectId) {
      clearProject();
      return;
    }
    setLinkLoading(true);
    fileGen.current += 1;
    treeGen.current += 1;
    void (async () => {
      try {
        const detail = await api.project(projectId);
        if (cancelled) return;
        const next = refName || detail.item.default_branch;
        openWorkspace(detail.item, next, detail.branches);
        const folder = filePath?.split("/").slice(0, -1).join("/") ?? "";
        const operations = [loadTree(detail.item, next, folder, true)];
        if (filePath) operations.push(openFile(filePath, true));
        await Promise.all(operations);
        if (!cancelled) {
          locations.current.set(projectId, { ref: next, file: filePath });
          if (!refName) publishLocation(projectId, next, filePath, true);
        }
      } catch (error) {
        if (!cancelled) setLinkError((error as Error).message);
      } finally {
        if (!cancelled) setLinkLoading(false);
      }
    })();
    return () => { cancelled = true; };
    // URL 改变时应用已通过全局离开守卫的目标。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, refName, filePath, linkRetry]);

  function closeEditor(updateUrl = true) {
    fileGen.current += 1;
    setFile(null);
    setDraftPath("");
    setContent("");
    if (updateUrl && selectedRef.current) publishLocation(selectedRef.current.id, branchRef.current);
  }

  function clearProject() {
    flushPersist();
    closeEditor(false);
    changesRef.current = {};
    treeGen.current += 1;
    detailGen.current += 1;
    selectedRef.current = null;
    setSelected(null);
    setChanges({});
    setItems([]);
    setDir("");
    setCommitMessage("");
    setLinkError("");
    setLinkLoading(false);
  }

  function restoreDrafts(project: Project, ref: string) {
    // 先把旧桶的待写草稿落盘，再换到新桶。
    flushPersist();
    const restored = loadChanges(draftKey(project.id, ref));
    changesRef.current = restored;
    setChanges(restored);
    const count = Object.keys(restored).length;
    if (count > 0) toast(`恢复自上次未提交的改动（${count} 个文件）`, "info");
  }

  async function loadTree(project: Project, ref: string, path: string, linked = false) {
    const gen = ++treeGen.current;
    setTreeLoading(true);
    try {
      const result = await api.projectTree(project.id, ref, path);
      // 代际或项目已变：丢弃陈旧响应（含快速切换项目时的慢响应）。
      if (gen !== treeGen.current || selectedRef.current?.id !== project.id) return;
      setItems(result.items);
      setBranches(Array.from(new Set([...(result.branches.length ? result.branches : [project.default_branch]), ref])));
      setDir(path);
      setTreeLoading(false);
    } catch (e) {
      if (gen !== treeGen.current || selectedRef.current?.id !== project.id) return;
      setTreeLoading(false);
      if (linked) throw e;
      toast((e as Error).message, "danger");
    }
  }

  async function openFile(path: string, linked = false) {
    const project = selectedRef.current;
    if (!project) return;
    const gen = ++fileGen.current;
    try {
      const result = await api.projectFile(project.id, branchRef.current, path);
      if (gen !== fileGen.current) return;
      const item = result.item;
      const existing = changesRef.current[path];
      if (!item && existing?.kind !== "add") throw new Error("文件不存在");
      setFile(item);
      setDraftPath(path);
      setContent(existing && existing.kind !== "delete" ? existing.content : item?.content ?? "");
      if (!linked) publishLocation(project.id, branchRef.current, path);
      // 重新打开文件即取消其删除标记；其余草稿保持不动。
      if (existing?.kind === "delete") {
        setChanges((current) => {
          const rest = { ...current };
          delete rest[path];
          return rest;
        });
      }
    } catch (e) {
      if (gen !== fileGen.current) return;
      if (linked) throw e;
      toast((e as Error).message, "danger");
    }
  }

  function openWorkspace(project: Project, ref: string, refs = [ref]) {
    setSelected(project);
    selectedRef.current = project;
    setBranch(ref);
    branchRef.current = ref;
    setBranches(Array.from(new Set([...refs, ref])));
    setDir("");
    setItems([]);
    detailGen.current += 1;
    setDetailResetToken(value => value + 1);
    closeEditor(false);
    setCommitMessage("");
    restoreDrafts(project, ref);
    setTab("files");
    setPrForm(form => ({ ...form, source: ref, target: project.default_branch }));
  }

  async function selectProject(project: Project) {
    if (selectedRef.current?.id === project.id && !linkError && !linkLoading) return;
    if (!(await canLeave())) return;
    const remembered = locations.current.get(project.id);
    const ref = remembered?.ref ?? project.default_branch;
    setLinkError("");
    setLinkLoading(false);
    openWorkspace(project, ref);
    publishLocation(project.id, ref, remembered?.file);
    const folder = remembered?.file?.split("/").slice(0, -1).join("/") ?? "";
    void loadTree(project, ref, folder);
    if (remembered?.file) void openFile(remembered.file, true).catch(error => setLinkError(error.message));
  }

  /** 切换分支的统一入口：草稿留在原分支桶、清空详情、刷新文件树。 */
  async function switchBranch(next: string) {
    // 用 ref 读最新值：深链链条在重渲染前调用时闭包 state 还是旧的。
    const project = selectedRef.current;
    if (!project || next === branchRef.current) return;
    if (
      pendingCount > 0 &&
      !(await confirm("待提交的更改会留在原分支的本机草稿里，切回来可以继续提交。继续切换？", {
        title: "未提交的更改",
        okLabel: "继续切换",
        danger: true,
      }))
    ) {
      setBranchSelectKey((value) => value + 1);
      return;
    }
    // 确认期间用户已切到别的项目：丢弃这次切换。
    if (selectedRef.current?.id !== project.id) return;
    restoreDrafts(project, next);
    setCommitMessage("");
    setBranch(next);
    branchRef.current = next;
    detailGen.current += 1;
    setDetailResetToken((value) => value + 1);
    closeEditor(false);
    publishLocation(project.id, next);
    setLinkError("");
    setDir("");
    setItems([]);
    await loadTree(project, next, "");
  }

  const actions = useProjectActions({
    selected,
    setSelected,
    selectedRef,
    refreshProjects: projects.refresh,
    projectBusy: locks.project,
    clearWorkspace: () => {
      clearProject();
      publishLocation();
    },
  });

  // 邮箱式右栏：选中项目 → 工作区（头部信息与 Tabs 同行，面板直接铺满）；
  // 未选中 → 空态提示。
  let workspace: ReactNode;
  if (linkLoading) {
    workspace = <Skeleton rows={5} />;
  } else if (selected) {
    const ws: Workspace = {
      project: selected,
      branch,
      branches,
      branchSelectKey,
      dir,
      items,
      treeLoading,
      changes,
      setChanges,
      commitMessage,
      setCommitMessage,
      file,
      setFile,
      draftPath,
      setDraftPath: (value: string) => {
        setDraftPath(value);
        if (value) publishLocation(selected.id, branchRef.current, value);
      },
      content,
      setContent,
      svgPreviewOn,
      setSvgPreviewOn,
      selectedRef,
      branchRef,
      fileGen,
      detailGen,
      detailResetToken,
      loadTree,
      refreshProjects: projects.refresh,
      switchBranch,
      setBranches,
      setBranch: (value: string) => {
        setBranch(value);
        branchRef.current = value;
        publishLocation(selected.id, value);
      },
      openFile,
      closeEditor: () => closeEditor(),
      gotoTab: setTab,
    };

    const tabItems: TabItem<WorkspaceTab>[] = [
      { key: "files", label: "文件" },
      {
        key: "changes",
        label: (
          <span className="row-tight">
            更改{pendingCount > 0 && <Badge tone="warn">{pendingCount}</Badge>}
          </span>
        ),
      },
      { key: "history", label: "历史" },
      { key: "branches", label: "分支" },
      { key: "prs", label: "PR" },
      { key: "discussions", label: "讨论" },
      ...(isAdmin ? [{ key: "workflows" as const, label: "工作流" }] : []),
    ];

    workspace = (
      <div className="ws-pane" style={{ flex: 1, minHeight: 0 }}>
        {/* 项目信息 / 分支 / 操作与 Tabs 合入同一行，不再有独立 view-bar 与返回列表。 */}
        <ProjectWorkspaceHeader
          ws={ws}
          actions={actions}
          busy={locks.project}
          tabs={<Tabs items={tabItems} value={tab} onChange={setTab} label="项目工作区" />}
        />
        {/* 面板区满高，各面板内部滚动，页面零滚动。 */}
        <div className="ws-body">
          {tab === "files" && <FilePane ws={ws} commitBusy={locks.commit} />}
          {tab === "changes" && <CommitPanel ws={ws} commitBusy={locks.commit} />}
          {tab === "history" && (
            <HistoryPanel ws={ws} loadMoreBusy={locks.loadMore} revertBusy={locks.revert} />
          )}
          {tab === "branches" && <BranchPanel key={selected.id} ws={ws} branchBusy={locks.branch} />}
          {tab === "prs" && (
            <PrPanel
              key={selected.id}
              ws={ws}
              form={prForm}
              setForm={setPrForm}
              createBusy={locks.prCreate}
              commentBusy={locks.prComment}
              actionBusy={locks.prAction}
            />
          )}
          {tab === "discussions" && (
            <DiscussionPanel
              key={selected.id}
              ws={ws}
              form={discussionForm}
              setForm={setDiscussionForm}
              createBusy={locks.discussionCreate}
              commentBusy={locks.discussionComment}
              actionBusy={locks.discussionAction}
            />
          )}
          {tab === "workflows" && isAdmin && (
            <ProjectWorkflowsPanel key={selected.id} projectId={selected.id} projectSlug={selected.slug} />
          )}
        </div>
      </div>
    );
  } else {
    workspace = (
      <div className="ws-pane" style={{ flex: 1, minHeight: 0 }}>
        <div className="ws-scroll">
          <EmptyState
            title="从左侧选择一个项目"
            hint={
              narrow
                ? "使用顶部「项目 ▾」菜单选择项目，或新建 / 从 Git 导入一个项目。"
                : "点击左侧列表中的项目进入工作区；也可以新建或从 Git 导入。"
            }
          />
        </div>
      </div>
    );
  }

  const onSelect = (project: Project) => void selectProject(project);
  const linkFeedback = linkError && (
    <ErrorState message={linkError} onRetry={() => {
      handledLocation.current = undefined;
      setLinkRetry(current => current + 1);
    }} />
  );

  // 窄屏：左列收成顶部「项目 ▾」菜单按钮＋新建 / 导入，工作区占满剩余高度。
  if (narrow) {
    return (
      <div className="ws">
        <ProjectNav
          resource={projects}
          selectedId={selected?.id ?? null}
          onSelect={onSelect}
          onBack={selected ? async () => {
            if (!(await canLeave())) return;
            clearProject();
            publishLocation();
          } : undefined}
          formBusy={locks.form}
        />
        {linkFeedback}
        {workspace}
      </div>
    );
  }

  return (
    <div className="ws">
      {/* 邮箱式分栏：左 260px 项目列表常驻，右为当前项目工作区，切换不跳页。 */}
      <div className="ws-split">
        <ProjectSidebar
          resource={projects}
          showArchived={showArchived}
          setShowArchived={setShowArchived}
          selectedId={selected?.id ?? null}
          onSelect={onSelect}
          formBusy={locks.form}
        />
        <div className="ws-pane">{linkFeedback}{workspace}</div>
      </div>
    </div>
  );
}
