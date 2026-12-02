import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, gitUrl, sshGitUrl } from "@admin/api";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { useResource } from "@shared/hooks/useResource";
import { useNavigationGuard } from "@shared/hooks/useLeaveGuard";
import { Button, Field, Input, Select } from "@shared/ui/controls";
import { Badge, Card, EmptyState } from "@shared/ui/surfaces";
import { Dialog } from "@shared/ui/Dialog";
import { Menu } from "@shared/ui/Menu";
import { Tabs } from "@shared/ui/Tabs";
import { ErrorState, Loading } from "@shared/ui/States";
import { useConfirm } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { flushPersist } from "@shared/lib/drafts";
import { FileTree } from "./FileTree";
import { FileEditor } from "./FileEditor";
import { ChangesView } from "./ChangesView";
import { HistoryView } from "./HistoryView";
import { BranchesView } from "./BranchesView";
import { TagsView } from "./TagsView";
import { PrsView } from "./PrsView";
import { DiscussionsView } from "./DiscussionsView";
import { useProjectFiles } from "./useProjectFiles";
import { useAction } from "../hooks";
import type { Project, ProjectRefs } from "./types";
import { copyText, errText, joinPath, parentPath, shortOid } from "./types";

type Tab = "files" | "changes" | "history" | "branches" | "prs" | "discussions";

const TAB_KEYS: Tab[] = ["files", "changes", "history", "branches", "prs", "discussions"];
const TAB_LABEL: Record<Tab, string> = {
  files: "文件",
  changes: "更改",
  history: "历史",
  branches: "分支",
  prs: "PR",
  discussions: "讨论",
};

/** 项目工作区：顶栏 Card + 功能 Tabs + 文件树 / 编辑器 / Git 面板。 */
export function ProjectShell({
  project,
  initialRef,
  initialFile,
  onBack,
}: {
  project: Project;
  initialRef?: string;
  initialFile?: string;
  onBack: () => void;
}) {
  const isDesktop = useMediaQuery("(min-width: 900px)");
  const toast = useToast();
  const ask = useConfirm();
  const { setGuard, setDirty, canLeave } = useNavigationGuard();
  const [refName, setRefName] = useState(initialRef || project.default_branch);
  const refNameRef = useRef(refName);
  refNameRef.current = refName;
  // 引用概览三态交给 useResource（内建代际守卫）：慢响应回来时代际已变则丢弃。
  const refsRes = useResource<ProjectRefs>(
    () => api.projectRefs(project.id, refName),
    [project.id, refName],
  );
  const refs = refsRes.data;
  const [tab, setTab] = useState<Tab>(() => {
    const value = new URLSearchParams(window.location.search).get("tab");
    return TAB_KEYS.includes(value as Tab) ? (value as Tab) : "files";
  });
  const [newOpen, setNewOpen] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [dir, setDir] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const { busy, act } = useAction();

  const isBranch = refs?.branches.includes(refName) ?? refName === project.default_branch;
  const readOnly = !isBranch;
  const fontSize = isDesktop ? 14 : 16;

  const files = useProjectFiles({
    projectId: project.id,
    refName,
    refNameRef,
    readOnly,
    refreshRefs: refsRes.refresh,
  });
  const { changes, openPath, openFile, refreshKey } = files;
  const pendingCount = Object.keys(changes).length;

  const openAt = useCallback(
    (path: string, targetRef?: string) => {
      setTab("files");
      void files.openFileAt(path, targetRef);
    },
    [files.openFileAt],
  );

  useEffect(() => {
    if (initialFile) openAt(initialFile);
    // 只在首次挂载时处理深链文件。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 深链同步到地址栏，方便把某个分支 / 文件直接发给别人。
  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("project", project.id);
    if (refName !== project.default_branch) url.searchParams.set("ref", refName);
    else url.searchParams.delete("ref");
    if (openPath) url.searchParams.set("file", openPath);
    else url.searchParams.delete("file");
    if (tab !== "files") url.searchParams.set("tab", tab);
    else url.searchParams.delete("tab");
    url.searchParams.delete("page");
    window.history.replaceState(null, "", url);
  }, [project.id, project.default_branch, refName, openPath, tab]);

  // 有未提交改动时，关闭 / 刷新页面先让浏览器确认，并把待写草稿立刻落盘。
  useEffect(() => {
    if (pendingCount === 0) return;
    const handler = (event: BeforeUnloadEvent) => {
      flushPersist();
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [pendingCount]);

  // 导航守卫：模式切换 / 打开别的项目前由壳询问；未提交时弹确认。
  const pendingRef = useRef(pendingCount);
  pendingRef.current = pendingCount;
  useEffect(() => {
    setDirty(pendingCount > 0);
  }, [pendingCount, setDirty]);
  useEffect(() => {
    setGuard(() => {
      if (pendingRef.current === 0) return true;
      return ask(
        `还有 ${pendingRef.current} 个未提交的本地变更。草稿会保留在本机，重新打开项目后还能继续提交。`,
        { title: "离开项目工作区？", confirmLabel: "离开" },
      );
    });
    return () => setGuard(null);
  }, [setGuard, ask]);

  const switchRef = useCallback(
    async (next: string, path?: string) => {
      if (next === refName) {
        if (path) openAt(path, next);
        return;
      }
      if (pendingCount > 0) {
        const ok = await ask(
          `当前引用下还有 ${pendingCount} 个未提交的本地变更。切换后这些草稿会留在原分支，稍后切回来可以继续提交。`,
          { title: "切换引用？", confirmLabel: "切换" },
        );
        if (!ok) return;
        flushPersist();
      }
      refNameRef.current = next;
      setRefName(next);
      files.closeFile();
      setTab("files");
      if (pendingCount > 0) {
        toast(`草稿已保留在 ${refName}，切回即可继续提交`, "info");
      }
      if (path) openAt(path, next);
    },
    [refName, pendingCount, ask, toast, openAt, files.closeFile],
  );

  const requestBack = useCallback(async () => {
    if (!(await canLeave())) return;
    flushPersist();
    onBack();
  }, [canLeave, onBack]);

  const createFile = () =>
    act(async () => {
      const path = joinPath(dir, newPath.trim());
      if (!path) return;
      const res = await api.projectFile(project.id, refName, path);
      if (res.item) {
        toast("该路径已存在，请直接打开编辑", "danger");
        return;
      }
      setNewOpen(false);
      setNewPath("");
      files.openNewFile(path);
      setTab("files");
    });

  const draft = useMemo(() => {
    if (!openFile) return "";
    return changes[openFile.path]?.content ?? openFile.content;
  }, [openFile, changes]);

  const copy = (value: string) => {
    setMenuOpen(false);
    void copyText(value)
      .then(() => toast("已复制到剪贴板", "ok"))
      .catch((e) => toast(errText(e), "danger"));
  };

  const needsRefs = tab === "history" || tab === "branches" || tab === "prs";

  return (
    <div className="ed-proj">
      <Card className="ed-proj-head">
        <div className="k-row">
          <Button size="sm" variant="ghost" onClick={() => void requestBack()}>‹ 返回</Button>
          <strong className="k-truncate ed-proj-slug">{project.slug}</strong>
          <Select
            className="ed-ref-select"
            value={refName}
            onChange={(e) => void switchRef(e.target.value)}
            aria-label="切换分支或标签"
          >
            {refs && !refs.branches.includes(refName) && !refs.tags.some((t) => t.name === refName) && (
              <option value={refName}>提交 · {shortOid(refName)}</option>
            )}
            {refs?.branches.map((name) => (
              <option key={name} value={name}>分支 · {name}</option>
            ))}
            {refs?.tags.map((tag) => (
              <option key={tag.name} value={tag.name}>标签 · {tag.name}</option>
            ))}
            {!refs && <option value={refName}>{refName}</option>}
          </Select>
          <Button size="sm" variant={pendingCount ? "primary" : "outline"} onClick={() => setTab("changes")}>
            {pendingCount ? `${pendingCount} 项待提交` : "工作区干净"}
          </Button>
          <span className="k-grow" />
          <div className="ed-menu-wrap">
            <Button size="sm" variant="ghost" onClick={() => setMenuOpen((v) => !v)}>操作 ▾</Button>
            <Menu open={menuOpen} onClose={() => setMenuOpen(false)} label="项目操作">
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); void files.refresh(); }}>刷新</button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); setNewOpen(true); }}>新建文件</button>
              <button type="button" role="menuitem" onClick={() => copy(gitUrl(project.slug))}>复制 HTTPS 克隆地址</button>
              <button type="button" role="menuitem" onClick={() => copy(sshGitUrl(project.slug))}>复制 SSH 克隆地址</button>
            </Menu>
          </div>
        </div>
        {refsRes.error && (
          <ErrorState message={`加载引用失败：${refsRes.error}`} onRetry={() => void files.refresh()} />
        )}
      </Card>

      <Tabs
        items={TAB_KEYS.map((key) => ({
          key,
          label: key === "changes" && pendingCount > 0
            ? <span className="k-row-tight">{TAB_LABEL[key]} <Badge tone="warn">{pendingCount}</Badge></span>
            : TAB_LABEL[key],
        }))}
        value={tab}
        onChange={setTab}
        label="项目功能"
      />

      <main className="ed-proj-main">
        {tab === "files" && (
          <div className={`ed-files${openPath ? " ed-files-open" : ""}`}>
            <aside className="ed-tree-col">
              <div className="k-row-tight">
                <Button size="sm" variant="ghost" onClick={() => setNewOpen(true)}>＋ 新建文件</Button>
                <Button size="sm" variant="ghost" onClick={() => void files.refresh()}>刷新</Button>
              </div>
              {readOnly && <p className="k-small k-muted">当前引用只读；切到分支即可编辑。</p>}
              <FileTree
                projectId={project.id}
                refName={refName}
                refreshKey={refreshKey}
                activePath={openPath}
                changes={changes}
                onOpen={(path) => {
                  setDir(parentPath(path));
                  openAt(path);
                }}
              />
            </aside>
            <section className="ed-file-col">
              {openPath ? (
                <>
                  <Button size="sm" variant="ghost" className="ed-tree-back" onClick={files.closeFile}>
                    ‹ 文件树
                  </Button>
                  <FileEditor
                    projectId={project.id}
                    refName={refName}
                    file={openFile}
                    draft={draft}
                    readOnly={readOnly}
                    fontSize={fontSize}
                    onDraft={files.onDraft}
                    onDiscard={() => files.discard([openPath])}
                    onQuickCommit={files.quickCommit}
                    onRename={files.renameFile}
                    onDelete={files.deleteFile}
                    onOpenRef={(targetRef, path) => void switchRef(targetRef, path)}
                  />
                </>
              ) : (
                <EmptyState
                  title="选择文件"
                  hint="从左侧文件树打开一个文件，或新建一个文件开始编辑。"
                />
              )}
            </section>
          </div>
        )}

        {tab === "changes" && (
          <ChangesView
            changes={changes}
            readOnly={readOnly}
            onCommit={files.commit}
            onDiscard={files.discard}
            onOpen={(path) => openAt(path)}
          />
        )}

        {needsRefs && !refs && refsRes.loading && <Loading text="加载引用…" />}
        {needsRefs && !refs && refsRes.error && (
          <ErrorState message={`加载引用失败：${refsRes.error}`} onRetry={() => void files.refresh()} />
        )}

        {refs && tab === "history" && (
          <HistoryView
            projectId={project.id}
            refName={refName}
            refreshKey={refreshKey}
            readOnly={readOnly}
            onOpenRef={(targetRef) => void switchRef(targetRef)}
            onChanged={() => void files.refresh()}
          />
        )}

        {refs && tab === "branches" && (
          <div className="k-stack">
            <BranchesView
              project={project}
              refs={refs}
              currentRef={refName}
              onSwitch={(targetRef) => void switchRef(targetRef)}
              onChanged={() => void files.refresh()}
            />
            <TagsView
              projectId={project.id}
              refs={refs}
              currentRef={refName}
              onSwitch={(targetRef) => void switchRef(targetRef)}
              onChanged={() => void files.refresh()}
            />
          </div>
        )}

        {refs && tab === "prs" && (
          <PrsView
            projectId={project.id}
            refs={refs}
            refreshKey={refreshKey}
            onChanged={() => void files.refresh()}
          />
        )}

        {tab === "discussions" && (
          <DiscussionsView
            projectId={project.id}
            refreshKey={refreshKey}
            onChanged={() => void files.refresh()}
          />
        )}
      </main>

      <Dialog open={newOpen} onClose={() => setNewOpen(false)} label="新建文件" initialFocus="input">
        <h3 className="k-dialog-title">新建文件</h3>
        <Field label="路径" hint={dir ? `当前目录：${dir}` : undefined}>
          <Input
            value={newPath}
            onChange={(e) => setNewPath(e.target.value)}
            placeholder={dir ? `${dir}/文件名` : "路径，如 docs/readme.md"}
            autoCapitalize="off"
            spellCheck={false}
          />
        </Field>
        <div className="k-dialog-actions">
          <Button onClick={() => setNewOpen(false)}>取消</Button>
          <Button variant="primary" disabled={busy || !newPath.trim()} onClick={() => void createFile()}>创建</Button>
        </div>
      </Dialog>
    </div>
  );
}