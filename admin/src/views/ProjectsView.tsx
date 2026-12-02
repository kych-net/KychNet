import { useEffect, useRef, useState } from "react";
import {
  api,
  type BranchCompare,
  type CommitSummary,
  type Project,
  type ProjectDirItem,
  type ProjectFile,
} from "../api";
import { ProjectWorkflowsPanel } from "./WorkflowsView";
import { useFeedback } from "@shared/hooks/useFeedback";
import { useBusy } from "@shared/hooks/useBusy";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { draftKey, flushPersist, loadChanges, persistChanges, type ChangeMap } from "@shared/lib/drafts";
import { Tabs, type TabItem } from "@shared/ui/Tabs";
import { COMMIT_PAGE, InlineFeedback } from "./projects/common";
import { ProjectList } from "./projects/ProjectList";
import { ProjectTopbar, useProjectActions } from "./projects/ProjectTopbar";
import { FileTree } from "./projects/FileTree";
import { CommitPanel } from "./projects/CommitPanel";
import { HistoryPanel } from "./projects/HistoryPanel";
import { BranchComparePanel, BranchManager } from "./projects/BranchPanel";
import { PrPanel } from "./projects/PrPanel";
import { DiscussionPanel } from "./projects/DiscussionPanel";

type MiddleTab = "files" | "discussions" | "workflows";
type RightTab = "history" | "prs" | "compare";

export function ProjectsView({ isAdmin }: { isAdmin: boolean }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [projectsFailed, setProjectsFailed] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const { error, notice, setError, setNotice } = useFeedback();
  const confirm = useConfirm();
  // 动作按面板拆分 busy：某个面板在跑时不再让其他面板的按钮一起变灰、文案错乱。
  // useBusy 在 await confirm 之前就已上锁，确认框期间也不会重复提交。
  const formBusy = useBusy(); // 新建 / 导入项目
  const projectBusy = useBusy(); // 编辑信息 / 归档 / 删除项目
  const branchBusy = useBusy(); // 创建 / 删除分支
  const commitBusy = useBusy(); // 提交项目更改
  const loadMoreBusy = useBusy(); // 加载更多提交
  const revertBusy = useBusy(); // 还原提交
  const prCreateBusy = useBusy(); // 新建 PR
  const prCommentBusy = useBusy(); // PR 评论
  const prActionBusy = useBusy(); // 合并 / 关闭 PR
  const discussionCreateBusy = useBusy(); // 新建讨论
  const discussionCommentBusy = useBusy(); // 讨论评论
  const discussionActionBusy = useBusy(); // 关闭讨论

  const [selected, setSelected] = useState<Project | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [branch, setBranch] = useState("main");
  const [dir, setDir] = useState("");
  const [items, setItems] = useState<ProjectDirItem[]>([]);

  const [file, setFile] = useState<ProjectFile | null>(null);
  const [draftPath, setDraftPath] = useState("");
  const [content, setContent] = useState("");
  // SVG 文件默认展开预览；用户对单个文件切换后保持到下次打开别的类型。
  const [svgPreviewOn, setSvgPreviewOn] = useState(true);
  const [commitMessage, setCommitMessage] = useState("");
  // 提交面板内的就地反馈：全局 error/notice 在 section 顶部，滚到工作区时看不见。
  const [commitError, setCommitError] = useState("");
  const [commitNotice, setCommitNotice] = useState("");
  // 与编辑器共用同一 localStorage 草稿存储（按 项目 id + 分支 分桶）：
  // 刷新 / 离开后可恢复，提交成功只清本次提交的路径。
  const [changes, setChanges] = useState<ChangeMap>({});

  // 代际守卫：快速打开文件 / 切换分支时递增代际号，响应回来比对，
  // 不一致就丢弃，避免慢响应覆盖新选择。文件与目录树各自独立计数。
  const fileGen = useRef(0);
  const treeGen = useRef(0);
  // 详情（PR / 提交 / 讨论）共用一个代际号：切换项目或打开另一条详情都会
  // 立即作废在途响应，避免慢响应把旧详情盖回新选择上。
  const detailGen = useRef(0);
  // 列表请求的独立代际：提交列表与 PR 列表各自只受自己的新请求影响。
  const commitListGen = useRef(0);
  const prListGen = useRef(0);
  const discussionListGen = useRef(0);
  const compareGen = useRef(0);
  const compareAbort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  // 渲染期同步的最新值，供异步回调判断「发起时的项目是否仍是当前项目」。
  const selectedRef = useRef<Project | null>(null);
  selectedRef.current = selected;
  const branchRef = useRef(branch);
  branchRef.current = branch;

  const [middleTab, setMiddleTab] = useState<MiddleTab>("files");
  const [rightTab, setRightTab] = useState<RightTab>("history");

  const [commits, setCommits] = useState<CommitSummary[]>([]);
  // 提交历史分页：每次拉一页，往下追加。
  const [commitsOffset, setCommitsOffset] = useState(0);
  const [newBranch, setNewBranch] = useState("");
  // 分支下拉是受控的：用户在确认框里点「取消」时 DOM 值已是新分支，
  // 递增这个 key 让 select 重建，值回到真正的当前分支。
  const [branchSelectKey, setBranchSelectKey] = useState(0);
  // 详情重置令牌：切项目 / 切分支时递增，各详情面板据此清空本地详情与就地错误。
  const [detailResetToken, setDetailResetToken] = useState(0);
  // 提交列表令牌：loadCommits 成功后递增，历史面板据此关闭已打开的提交详情。
  const [commitsToken, setCommitsToken] = useState(0);

  // PR 表单字段跨选项卡 / 跨项目保留（与原实现一致）；列表与详情在 PrPanel 内。
  const [prTitle, setPrTitle] = useState("");
  const [prBody, setPrBody] = useState("");
  const [prSource, setPrSource] = useState("");
  const [prTarget, setPrTarget] = useState("");
  const [prComment, setPrComment] = useState("");

  // 分支对比结果与忙闲留在主视图：切项目 / 切分支时要同步清空；来源/目标选择在面板内。
  const [cmpResult, setCmpResult] = useState<BranchCompare | null>(null);
  const [cmpBusy, setCmpBusy] = useState(false);

  const [discussionTitle, setDiscussionTitle] = useState("");
  const [discussionBody, setDiscussionBody] = useState("");
  const [discussionComment, setDiscussionComment] = useState("");
  const pendingCount = Object.keys(changes).length;

  // 草稿随改动节流落盘；桶 key 跟随当前项目 / 分支，切换时不会串写。
  useEffect(() => {
    if (!selected) return;
    persistChanges(draftKey(selected.id, branch), changes);
  }, [selected, branch, changes]);

  // 待提交更改接入全局离开守卫：切顶栏视图先确认，刷新/关页走浏览器原生提示。
  const pendingRef = useRef(0);
  pendingRef.current = pendingCount;
  const { setGuard, setDirty: setGlobalDirty } = useNavigationGuard();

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
    mounted.current = true;
    return () => {
      mounted.current = false;
      // 卸载前把待写草稿立刻落盘，避免节流窗口内的改动丢失。
      flushPersist();
      // 统一作废在途响应；切换项目时各业务代际也会分别递增。
      fileGen.current += 1; treeGen.current += 1; detailGen.current += 1;
      commitListGen.current += 1; prListGen.current += 1; discussionListGen.current += 1;
      compareGen.current += 1;
      compareAbort.current?.abort();
    };
  }, []);

  useEffect(() => {
    void refreshProjects();
    // refreshProjects 每次渲染重建,showArchived 变化时重新拉取列表
  }, [showArchived]);

  async function refreshProjects() {
    setProjectsLoading(true);
    setProjectsFailed(false);
    try {
      const result = await api.projects(showArchived);
      if (mounted.current) {
        setProjects(result.items);
        setProjectsLoading(false);
      }
    } catch (e) {
      if (mounted.current) {
        setError((e as Error).message);
        setProjectsFailed(true);
        setProjectsLoading(false);
      }
    }
  }

  async function selectProject(project: Project) {
    if (
      selected &&
      selected.id !== project.id &&
      pendingCount > 0 &&
      !(
        await confirm("待提交的更改会保留为本机草稿，重新打开这个项目可以继续提交。继续切换？", {
          title: "未提交的更改",
          confirmLabel: "继续切换",
          danger: true,
        })
      )
    ) {
      return;
    }
    setSelected(project);
    setBranch(project.default_branch);
    setDir("");
    // 切换项目作废仍在途的文件、详情与列表请求。
    fileGen.current += 1; detailGen.current += 1;
    commitListGen.current += 1; prListGen.current += 1; discussionListGen.current += 1;
    compareGen.current += 1;
    compareAbort.current?.abort();
    setCmpBusy(false);
    setCmpResult(null);
    // 各详情面板据此清空本地详情；PR/讨论面板随选项卡复位卸载，对比面板按 key 重建。
    setDetailResetToken((value) => value + 1);
    setFile(null); setDraftPath(""); setContent("");
    setCommitMessage("");
    // 先把旧项目的待写草稿落盘，再换到新项目默认分支的草稿桶。
    flushPersist();
    const restored = loadChanges(draftKey(project.id, project.default_branch));
    const restoredCount = Object.keys(restored).length;
    setChanges(restored);
    setError("");
    setNotice(restoredCount > 0 ? `恢复自上次未提交的改动（${restoredCount} 个文件）` : "");
    setCommitError(""); setCommitNotice("");
    setMiddleTab("files"); setRightTab("history");
    setCommits([]); setCommitsOffset(0); setNewBranch("");
    setPrSource(project.default_branch);
    setPrTarget(project.default_branch);
    try {
      const detail = await api.project(project.id);
      // 快速连点两个项目时，先发起的那次响应回来不能再覆盖当前项目的分支列表。
      if (selectedRef.current?.id !== project.id) return;
      setBranches(detail.branches.length > 0 ? detail.branches : [project.default_branch]);
      await loadTree(project, project.default_branch, "");
      void loadCommits(project, project.default_branch).catch((e) =>
        setError((e as Error).message),
      );
    } catch (e) {
      if (selectedRef.current?.id !== project.id) return;
      setError((e as Error).message);
    }
  }

  /**
   * 切换分支的统一入口：两个分支下拉（文件面板 / 提交历史面板）都走这里。
   * 未提交改动先确认、草稿留在原分支并换到新分支的草稿桶、清空所有详情，
   * 再同时刷新文件树与提交历史，
   * 避免出现「切了分支但提交历史还停在旧分支」的半更新状态。
   */
  async function switchBranch(next: string) {
    if (!selected || next === branch) return;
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
    const project = selected;
    // 旧分支的待写草稿先落盘，再加载新分支的草稿桶（草稿留在原分支）。
    flushPersist();
    const restored = loadChanges(draftKey(project.id, next));
    const restoredCount = Object.keys(restored).length;
    setChanges(restored);
    setCommitMessage("");
    setCommitError("");
    setCommitNotice("");
    setBranch(next);
    // 作废仍在途的文件 / 详情 / 列表请求。
    fileGen.current += 1; detailGen.current += 1; compareGen.current += 1;
    compareAbort.current?.abort();
    setCmpBusy(false);
    setCmpResult(null);
    setDetailResetToken((value) => value + 1);
    setFile(null); setDraftPath(""); setContent("");
    setError("");
    setNotice(restoredCount > 0 ? `恢复自上次未提交的改动（${restoredCount} 个文件）` : "");
    void loadTree(project, next, "").catch((err) => setError((err as Error).message));
    void loadCommits(project, next).catch((err) => setError((err as Error).message));
  }

  function switchMiddleTab(next: MiddleTab) {
    setMiddleTab(next);
    setError("");
    setNotice("");
    // 讨论面板挂载时自行加载；工作流面板按 projectId 自行加载，这里只负责切换。
  }

  function switchRightTab(next: RightTab) {
    setRightTab(next);
    setError("");
    setNotice("");
    if (!selected) return;
    // PR 列表由 PrPanel 挂载时加载；其余选项卡刷新提交历史。
    if (next !== "prs") {
      void loadCommits(selected, branch).catch((e) => setError((e as Error).message));
    }
  }

  async function loadCommits(project: Project, ref: string, append = false) {
    const gen = ++commitListGen.current;
    const offset = append ? commitsOffset : 0;
    try {
      const result = await api.commits(project.id, ref, COMMIT_PAGE, offset);
      // 项目/分支已切换，或已有更新的加载发起：丢弃这次陈旧响应。
      if (!mounted.current || gen !== commitListGen.current || selectedRef.current?.id !== project.id) return;
      setCommits((prev) => (append ? [...prev, ...result.items] : result.items));
      setCommitsOffset(offset + result.items.length);
      // 历史面板据此关闭已打开的提交详情（与原 loadCommits 行为一致）。
      setCommitsToken((value) => value + 1);
    } catch (e) {
      if (mounted.current && gen === commitListGen.current && selectedRef.current?.id === project.id) {
        setError((e as Error).message);
      }
    }
  }

  async function loadTree(project: Project, ref: string, path: string) {
    const gen = ++treeGen.current;
    try {
      const result = await api.projectTree(project.id, ref, path);
      // 代际或项目已变：丢弃陈旧响应（含快速切换项目时的慢响应）。
      if (gen !== treeGen.current || selectedRef.current?.id !== project.id) return;
      setItems(result.items);
      setBranches(result.branches.length > 0 ? result.branches : [project.default_branch]);
      setDir(path);
    } catch (e) {
      // 已被更新的加载取代时，陈旧请求的错误也一并丢弃。
      if (gen === treeGen.current && selectedRef.current?.id === project.id) throw e;
    }
  }

  const actions = useProjectActions({
    selected, setSelected, selectedRef, refreshProjects, projectBusy,
    clearWorkspace: () => { setItems([]); setFile(null); },
    setError, setNotice,
  });

  const middleTabItems: TabItem<MiddleTab>[] = [
    { key: "files", label: "文件" },
    { key: "discussions", label: "讨论" },
    ...(isAdmin ? [{ key: "workflows" as const, label: "工作流" }] : []),
  ];
  const rightTabItems: TabItem<RightTab>[] = [
    { key: "history", label: "提交历史" },
    { key: "compare", label: "分支对比" },
    { key: "prs", label: "Pull Requests" },
  ];

  return (
    <section>
      <h2>项目</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      {selected && <ProjectTopbar selected={selected} actions={actions} />}

      <div className="projects-layout">
        <ProjectList
          projects={projects} projectsLoading={projectsLoading} projectsFailed={projectsFailed}
          showArchived={showArchived} setShowArchived={setShowArchived} onRefresh={refreshProjects}
          selected={selected} onSelect={selectProject}
          creating={creating} setCreating={setCreating}
          formBusy={formBusy} setError={setError} setNotice={setNotice}
        />

        {!selected ? (
          <div className="project-empty-shell">
            <div className="project-empty">
              <span className="project-empty-mark">⌘</span>
              <h3>选择一个项目</h3>
              <p>左侧选择已有仓库，或新建一个项目开始。</p>
              <button type="button" onClick={() => setCreating(true)}>新建项目</button>
            </div>
          </div>
        ) : (
          <>
            <div className="project-workbench">
              {/* 就近提示：文件 / 讨论操作出错时不必滚动到页面顶部才能看到。 */}
              <InlineFeedback error={error} notice={notice} />
              <Tabs items={middleTabItems} value={middleTab} onChange={switchMiddleTab} label="项目工作区" />
              {middleTab === "files" && (
                <FileTree
                  selected={selected} branch={branch} branches={branches}
                  branchSelectKey={branchSelectKey} onSwitchBranch={switchBranch}
                  dir={dir} items={items} file={file} draftPath={draftPath} content={content}
                  changes={changes}
                  svgPreviewOn={svgPreviewOn} setSvgPreviewOn={setSvgPreviewOn}
                  setContent={setContent} setFile={setFile} setDraftPath={setDraftPath}
                  setChanges={setChanges}
                  fileGen={fileGen} loadTree={loadTree}
                  setError={setError} setCommitError={setCommitError} setCommitNotice={setCommitNotice}
                />
              )}
              {middleTab === "discussions" && (
                <DiscussionPanel
                  selected={selected}
                  discussionTitle={discussionTitle} setDiscussionTitle={setDiscussionTitle}
                  discussionBody={discussionBody} setDiscussionBody={setDiscussionBody}
                  discussionComment={discussionComment} setDiscussionComment={setDiscussionComment}
                  discussionCreateBusy={discussionCreateBusy} discussionCommentBusy={discussionCommentBusy}
                  discussionActionBusy={discussionActionBusy}
                  detailGen={detailGen} discussionListGen={discussionListGen}
                  selectedRef={selectedRef} detailResetToken={detailResetToken}
                  setError={setError} setNotice={setNotice}
                />
              )}
              {middleTab === "workflows" && isAdmin && (
                <ProjectWorkflowsPanel
                  key={selected.id}
                  projectId={selected.id}
                  projectSlug={selected.slug}
                />
              )}
            </div>
            <div className="project-git">
              <div className="project-git-head">
                <div>
                  <span className="project-git-kicker">Git</span>
                  <strong>工作区</strong>
                </div>
                <span className="project-git-meta">
                  {selected.slug} · {branch}
                </span>
              </div>
              {/* 分支 / 提交 / PR 操作的就近提示，同样用 aria-live 播报。 */}
              <InlineFeedback error={error} notice={notice} />
              <CommitPanel
                selected={selected} selectedRef={selectedRef} branchRef={branchRef} dir={dir}
                changes={changes}
                commitMessage={commitMessage} setCommitMessage={setCommitMessage}
                commitError={commitError} commitNotice={commitNotice}
                setCommitError={setCommitError} setCommitNotice={setCommitNotice}
                commitBusy={commitBusy}
                setChanges={setChanges}
                setFile={setFile} setDraftPath={setDraftPath} setContent={setContent}
                fileGen={fileGen} loadTree={loadTree} loadCommits={loadCommits}
                refreshProjects={refreshProjects} setError={setError} setNotice={setNotice}
              />
              <Tabs items={rightTabItems} value={rightTab} onChange={switchRightTab} label="Git 面板" />

              {rightTab === "history" && (
                <HistoryPanel
                  selected={selected} branch={branch} dir={dir}
                  commits={commits} commitsOffset={commitsOffset}
                  commitsToken={commitsToken} detailResetToken={detailResetToken}
                  loadMoreBusy={loadMoreBusy} revertBusy={revertBusy}
                  detailGen={detailGen} selectedRef={selectedRef} branchRef={branchRef}
                  loadCommits={loadCommits} loadTree={loadTree} refreshProjects={refreshProjects}
                  setError={setError} setNotice={setNotice}
                  branchSlot={
                    <BranchManager
                      selected={selected} branch={branch} branches={branches}
                      branchSelectKey={branchSelectKey}
                      newBranch={newBranch} setNewBranch={setNewBranch}
                      onSwitchBranch={switchBranch} branchBusy={branchBusy}
                      branchRef={branchRef} selectedRef={selectedRef}
                      setBranches={setBranches} setBranch={setBranch}
                      setFile={setFile} setDraftPath={setDraftPath} setContent={setContent}
                      fileGen={fileGen} detailGen={detailGen}
                      loadTree={loadTree} loadCommits={loadCommits}
                      setError={setError} setNotice={setNotice}
                    />
                  }
                />
              )}

              {rightTab === "compare" && (
                <BranchComparePanel
                  key={selected.id}
                  selected={selected} branches={branches}
                  cmpResult={cmpResult} setCmpResult={setCmpResult}
                  cmpBusy={cmpBusy} setCmpBusy={setCmpBusy}
                  compareGen={compareGen} compareAbort={compareAbort}
                  branchRef={branchRef} selectedRef={selectedRef} setError={setError}
                />
              )}

              {rightTab === "prs" && (
                <PrPanel
                  key={selected.id}
                  selected={selected} branches={branches}
                  prTitle={prTitle} setPrTitle={setPrTitle}
                  prBody={prBody} setPrBody={setPrBody}
                  prSource={prSource} setPrSource={setPrSource}
                  prTarget={prTarget} setPrTarget={setPrTarget}
                  prComment={prComment} setPrComment={setPrComment}
                  prCreateBusy={prCreateBusy} prCommentBusy={prCommentBusy} prActionBusy={prActionBusy}
                  detailGen={detailGen} prListGen={prListGen}
                  selectedRef={selectedRef} detailResetToken={detailResetToken}
                  setError={setError} setNotice={setNotice}
                />
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}