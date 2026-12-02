import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Project, type ProjectDirItem, type ProjectFile } from "../api";
import { useBusy } from "@shared/hooks/useBusy";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { useResource } from "@shared/hooks/useResource";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { useToast } from "@shared/ui/Toast";
import { draftKey, flushPersist, loadChanges, persistChanges, type ChangeMap } from "@shared/lib/drafts";
import { Tabs, type TabItem } from "@shared/ui/Tabs";
import { Badge, EmptyState } from "@shared/ui/surfaces";
import type { Locks, Workspace, WorkspaceTab } from "./projects/common";
import { ProjectNav, ProjectSidebar } from "./projects/ProjectList";
import { ProjectWorkspaceHeader, useProjectActions } from "./projects/ProjectTopbar";
import { FilePane } from "./projects/FilePane";
import { CommitPanel } from "./projects/CommitPanel";
import { HistoryPanel } from "./projects/HistoryPanel";
import { BranchPanel } from "./projects/BranchPanel";
import { PrPanel, type PrForm } from "./projects/PrPanel";
import { DiscussionPanel, type DiscussionForm } from "./projects/DiscussionPanel";
import { ProjectWorkflowsPanel } from "./WorkflowsView";

/**
 * 项目视图（邮箱式布局，不跳页）：左侧项目列表常驻（280px 紧凑列表＋折叠的
 * 新建 / 导入入口），右侧为当前选中项目的工作区（信息行与 Tabs 同行、面板满高）。
 * 窄屏（≤860px）左列收成顶部项目 Select。未选项目时右侧为空态提示。
 * 草稿与编辑器共用 localStorage 分桶存储；跨面板状态与代际守卫集中在这里。
 */
export function ProjectsView({
  isAdmin,
  initialProjectId,
  initialRef,
  initialFile,
  onInitialConsumed,
}: {
  isAdmin: boolean;
  /** 深链 ?project=<id>&ref=&file=：列表就绪后自动打开一次，刷新列表不重复触发。 */
  initialProjectId?: string;
  initialRef?: string;
  initialFile?: string;
  onInitialConsumed?: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const [showArchived, setShowArchived] = useState(false);
  const projects = useResource(async () => (await api.projects(showArchived)).items, [showArchived]);
  // 邮箱式分栏断点：窄屏左列收成顶部 Select。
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
  // 窄屏顶部项目 Select 的重建令牌：守卫拒绝切换后受控下拉回到真实选中。
  const [navSelectKey, setNavSelectKey] = useState(0);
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
  const { setGuard, setDirty: setGlobalDirty } = useNavigationGuard();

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
        confirmLabel: "离开",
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

  useEffect(() => {
    return () => {
      // 卸载前把待写草稿立刻落盘，并统一作废在途响应。
      flushPersist();
      fileGen.current += 1;
      treeGen.current += 1;
      detailGen.current += 1;
    };
  }, []);

  // 深链只在首次拿到项目列表时消费一次：打开项目 → 切到指定 ref → 打开文件。
  // 每步之间用 selectedRef 校验，期间用户切走就中止，不抢用户的操作。
  const deepLinkDone = useRef(false);
  useEffect(() => {
    // 加载失败时不消费：重试成功后再打开，避免把网络错误误报成「项目不存在」。
    if (!initialProjectId || deepLinkDone.current || projects.loading || projects.error) return;
    deepLinkDone.current = true;
    onInitialConsumed?.();
    const found = (projects.data ?? []).find((project) => project.id === initialProjectId);
    if (!found) {
      toast("链接指向的项目不存在或无权访问", "danger");
      return;
    }
    void (async () => {
      await selectProject(found);
      if (selectedRef.current?.id !== found.id) return;
      if (initialRef && initialRef !== branchRef.current) await switchBranch(initialRef);
      if (initialFile && selectedRef.current?.id === found.id) await openFile(initialFile);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialProjectId, projects.loading, projects.data]);

  function closeEditor() {
    fileGen.current += 1;
    setFile(null);
    setDraftPath("");
    setContent("");
  }

  function restoreDrafts(project: Project, ref: string) {
    // 先把旧桶的待写草稿落盘，再换到新桶。
    flushPersist();
    const restored = loadChanges(draftKey(project.id, ref));
    setChanges(restored);
    const count = Object.keys(restored).length;
    if (count > 0) toast(`恢复自上次未提交的改动（${count} 个文件）`, "info");
  }

  async function loadTree(project: Project, ref: string, path: string) {
    const gen = ++treeGen.current;
    setTreeLoading(true);
    try {
      const result = await api.projectTree(project.id, ref, path);
      // 代际或项目已变：丢弃陈旧响应（含快速切换项目时的慢响应）。
      if (gen !== treeGen.current || selectedRef.current?.id !== project.id) return;
      setItems(result.items);
      setBranches(result.branches.length > 0 ? result.branches : [project.default_branch]);
      setDir(path);
      setTreeLoading(false);
    } catch (e) {
      if (gen !== treeGen.current || selectedRef.current?.id !== project.id) return;
      setTreeLoading(false);
      toast((e as Error).message, "danger");
    }
  }

  async function openFile(path: string) {
    const project = selectedRef.current;
    if (!project) return;
    const gen = ++fileGen.current;
    try {
      const result = await api.projectFile(project.id, branchRef.current, path);
      if (gen !== fileGen.current) return;
      if (!result.item) {
        toast("文件不存在", "danger");
        return;
      }
      const item = result.item;
      setFile(item);
      setDraftPath(item.path);
      const existing = changes[item.path];
      setContent(existing && existing.kind !== "delete" ? existing.content : item.content);
      // 重新打开文件即取消其删除标记；其余草稿保持不动。
      if (existing?.kind === "delete") {
        setChanges((current) => {
          const rest = { ...current };
          delete rest[item.path];
          return rest;
        });
      }
    } catch (e) {
      if (gen !== fileGen.current) return;
      toast((e as Error).message, "danger");
    }
  }

  async function selectProject(project: Project) {
    if (
      selected &&
      selected.id !== project.id &&
      pendingCount > 0 &&
      !(await confirm("待提交的更改会保留为本机草稿，重新打开这个项目可以继续提交。继续切换？", {
        title: "未提交的更改",
        confirmLabel: "继续切换",
        danger: true,
      }))
    ) {
      // 窄屏受控下拉显示被拒绝的选择：重建令牌让它回到真实选中。
      setNavSelectKey((value) => value + 1);
      return;
    }
    setSelected(project);
    // 渲染期同步的 ref 这里立即跟上：深链的「选项目→切分支→开文件」链条
    // 与快速连点场景都要在 React 重渲染前读到最新选中。
    selectedRef.current = project;
    setBranch(project.default_branch);
    branchRef.current = project.default_branch;
    setBranches([project.default_branch]);
    setDir("");
    setItems([]);
    detailGen.current += 1;
    setDetailResetToken((value) => value + 1);
    closeEditor();
    setCommitMessage("");
    restoreDrafts(project, project.default_branch);
    setTab("files");
    setPrForm((form) => ({ ...form, source: project.default_branch, target: project.default_branch }));
    try {
      const detail = await api.project(project.id);
      // 快速连点两个项目时，先发起的响应回来不能覆盖当前项目的分支列表。
      if (selectedRef.current?.id !== project.id) return;
      setBranches(detail.branches.length > 0 ? detail.branches : [project.default_branch]);
      await loadTree(project, project.default_branch, "");
    } catch (e) {
      if (selectedRef.current?.id === project.id) toast((e as Error).message, "danger");
    }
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
        confirmLabel: "继续切换",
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
    closeEditor();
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
      // 归档 / 删除后回列表：草稿已落盘，清掉内存态避免守卫误报。
      flushPersist();
      setChanges({});
      closeEditor();
      setItems([]);
      setDir("");
      setCommitMessage("");
      detailGen.current += 1;
      setDetailResetToken((value) => value + 1);
    },
  });

  // 邮箱式右栏：选中项目 → 工作区（头部信息与 Tabs 同行，面板直接铺满）；
  // 未选中 → 空态提示。flex:1 兼顾窄屏 k-view 的满高（宽屏下是 grid 子项，无副作用）。
  let workspace: ReactNode;
  if (selected) {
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
      setDraftPath,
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
      setBranch,
      openFile,
      closeEditor,
      gotoTab: setTab,
    };

    const tabItems: TabItem<WorkspaceTab>[] = [
      { key: "files", label: "文件" },
      {
        key: "changes",
        label: (
          <span className="k-row-tight">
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
      <div className="k-pane" style={{ flex: 1 }}>
        {/* 项目信息 / 分支 / 操作与 Tabs 合入同一 k-row，不再有独立 view-bar 与返回列表。 */}
        <ProjectWorkspaceHeader
          ws={ws}
          actions={actions}
          busy={locks.project}
          tabs={<Tabs items={tabItems} value={tab} onChange={setTab} label="项目工作区" />}
        />
        {/* 面板区满高，各面板内部滚动，页面零滚动。 */}
        <div className="k-panes">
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
      <div className="k-pane" style={{ flex: 1 }}>
        <div className="k-scroll k-scroll-y">
          <EmptyState
            title="从左侧选择一个项目"
            hint={
              narrow
                ? "使用顶部下拉选择项目，或新建 / 从 Git 导入一个项目。"
                : "点击左侧列表中的项目进入工作区；也可以新建或从 Git 导入。"
            }
          />
        </div>
      </div>
    );
  }

  const onSelect = (project: Project) => void selectProject(project);

  // 窄屏：左列收成顶部 Select＋新建 / 导入，工作区占满剩余高度。
  if (narrow) {
    return (
      <div className="k-view">
        <ProjectNav
          resource={projects}
          selectedId={selected?.id ?? null}
          navSelectKey={navSelectKey}
          onSelect={onSelect}
          formBusy={locks.form}
        />
        {workspace}
      </div>
    );
  }

  return (
    <div className="k-view">
      {/* 邮箱式分栏：左 280px 项目列表常驻，右为当前项目工作区，切换不跳页。 */}
      <div className="k-split" style={{ gridTemplateColumns: "280px minmax(0, 1fr)" }}>
        <ProjectSidebar
          resource={projects}
          showArchived={showArchived}
          setShowArchived={setShowArchived}
          selectedId={selected?.id ?? null}
          onSelect={onSelect}
          formBusy={locks.form}
        />
        {workspace}
      </div>
    </div>
  );
}