import { useState, type Dispatch, type MutableRefObject, type ReactNode, type SetStateAction } from "react";
import { api, gitUrl, sshGitUrl, type Project } from "../../api";
import { useConfirm, usePrompt } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { Button, Select } from "@shared/ui/controls";
import { Badge } from "@shared/ui/surfaces";
import { Menu } from "@shared/ui/Menu";
import type { BusyLock, Workspace } from "./common";

export interface ProjectActions {
  editProject: () => Promise<void>;
  copyCloneUrl: (kind: "https" | "ssh") => Promise<void>;
  archiveProject: () => Promise<void>;
  unarchiveProject: () => Promise<void>;
  hideProject: (hidden: boolean) => Promise<void>;
  deleteProject: () => Promise<void>;
}

interface ProjectActionsDeps {
  selected: Project | null;
  setSelected: Dispatch<SetStateAction<Project | null>>;
  selectedRef: MutableRefObject<Project | null>;
  refreshProjects: () => void;
  projectBusy: BusyLock;
  /** 归档 / 删除后清空工作区（草稿先落盘，再清内存态）。 */
  clearWorkspace: () => void;
}

/** 项目信息编辑 / 归档 / 隐藏 / 删除动作；保留输名二次确认与 busy 防连点。 */
export function useProjectActions({
  selected,
  setSelected,
  selectedRef,
  refreshProjects,
  projectBusy,
  clearWorkspace,
}: ProjectActionsDeps): ProjectActions {
  const confirm = useConfirm();
  const promptText = usePrompt();
  const toast = useToast();

  async function editProject() {
    if (!selected) return;
    const project = selected;
    await projectBusy.run(async () => {
      const description = await promptText("修改项目描述", {
        title: "编辑项目信息",
        label: "项目描述",
        initial: project.description,
        placeholder: "留空表示没有描述",
        confirmLabel: "保存",
      });
      if (description === null) return;
      try {
        const result = await api.updateProject(project.id, { description });
        if (selectedRef.current?.id === project.id) setSelected(result.item);
        toast("项目信息已更新", "ok");
        refreshProjects();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function copyCloneUrl(kind: "https" | "ssh") {
    if (!selected) return;
    const url = kind === "https" ? gitUrl(selected.slug) : sshGitUrl(selected.slug);
    try {
      await navigator.clipboard.writeText(url);
      toast(`${kind.toUpperCase()} 仓库地址已复制`, "ok");
    } catch {
      toast(`无法访问剪贴板，请手动复制 ${kind.toUpperCase()} 地址`, "danger");
    }
  }

  async function archiveProject() {
    if (!selected) return;
    const project = selected;
    await projectBusy.run(async () => {
      if (
        !(await confirm(`归档项目「${project.slug}」？归档后不再出现在列表和站点中。`, {
          title: "归档项目",
          confirmLabel: "归档",
        }))
      ) {
        return;
      }
      try {
        await api.updateProject(project.id, { archived: true });
        if (selectedRef.current?.id === project.id) {
          setSelected(null);
          clearWorkspace();
        }
        toast("项目已归档", "ok");
        refreshProjects();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function unarchiveProject() {
    if (!selected) return;
    const project = selected;
    await projectBusy.run(async () => {
      try {
        const result = await api.updateProject(project.id, { archived: false });
        if (selectedRef.current?.id === project.id) setSelected(result.item);
        toast("已取消归档，项目重新出现在站点中", "ok");
        refreshProjects();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function hideProject(hidden: boolean) {
    if (!selected) return;
    const project = selected;
    await projectBusy.run(async () => {
      if (hidden) {
        const ok = await confirm(
          `隐藏项目「${project.slug}」？隐藏后仅从公开站点移除，Git / MCP / 编辑等照旧。`,
          { title: "隐藏项目", confirmLabel: "隐藏" },
        );
        if (!ok) return;
      }
      try {
        const result = await api.updateProject(project.id, { hidden });
        if (selectedRef.current?.id === project.id) setSelected(result.item);
        toast(hidden ? "项目已隐藏，不再出现在内容端" : "项目已取消隐藏，重新出现在内容端", "ok");
        refreshProjects();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function deleteProject() {
    if (!selected) return;
    const project = selected;
    const slug = project.slug;
    await projectBusy.run(async () => {
      const typed = await promptText(
        `永久删除项目「${slug}」？全部提交、文件、PR 与 LFS 对象都会被删除，且不可恢复。请输入项目名 ${slug} 确认：`,
        {
          title: "删除项目",
          label: "项目名",
          placeholder: slug,
          confirmLabel: "永久删除",
        },
      );
      if (typed === null) return;
      if (typed.trim() !== slug) {
        toast(`项目名不匹配：需要输入「${slug}」才能删除，本次未执行任何操作。`, "danger");
        return;
      }
      try {
        await api.deleteProject(project.id);
        if (selectedRef.current?.id === project.id) {
          setSelected(null);
          clearWorkspace();
        }
        toast(`项目「${slug}」已删除`, "ok");
        refreshProjects();
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  return { editProject, copyCloneUrl, archiveProject, unarchiveProject, hideProject, deleteProject };
}

/**
 * 工作区头部（邮箱式，无独立 view-bar）：项目名 / 分支 Select / 隐藏与归档 Badge /
 * 操作 Menu 与 Tabs 合入同一 k-row，直接铺满右栏、不返回列表。
 */
export function ProjectWorkspaceHeader({
  ws,
  actions,
  busy,
  tabs,
}: {
  ws: Workspace;
  actions: ProjectActions;
  busy: BusyLock;
  /** 工作区选项卡（文件 / 更改 / 历史 / 分支 / PR / 讨论…）。 */
  tabs: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const selected = ws.project;

  function run(action: () => Promise<void> | void) {
    setMenuOpen(false);
    void action();
  }

  return (
    <div className="k-row" style={{ flex: "none" }}>
      <h2
        className="k-truncate"
        style={{ fontSize: "var(--k-font-lg)" }}
        title={selected.description || selected.slug}
      >
        {selected.slug}
      </h2>
      {selected.hidden && <Badge tone="warn">已隐藏</Badge>}
      {selected.archived_at && <Badge tone="danger">已归档</Badge>}
      <Select
        key={`topbar-branch-${ws.branchSelectKey}`}
        value={ws.branch}
        onChange={(e) => void ws.switchBranch(e.target.value)}
        aria-label="分支"
        title="切换分支"
        style={{ width: "auto", minWidth: 140 }}
      >
        {ws.branches.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </Select>
      <span
        className="k-grow k-xs k-muted k-mono k-truncate"
        title={`${gitUrl(selected.slug)}\n${sshGitUrl(selected.slug)}`}
      >
        <code>{gitUrl(selected.slug)}</code>
      </span>
      <div style={{ position: "relative", flex: "none" }}>
        <Button
          size="sm"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={busy.busy}
          onClick={() => setMenuOpen((value) => !value)}
        >
          {busy.busy ? "处理中…" : "操作 ▾"}
        </Button>
        <Menu open={menuOpen} onClose={() => setMenuOpen(false)} label="项目操作">
          <button type="button" role="menuitem" onClick={() => run(actions.editProject)}>
            编辑信息
          </button>
          <button type="button" role="menuitem" onClick={() => run(() => actions.copyCloneUrl("https"))}>
            复制 HTTPS 地址
          </button>
          <button type="button" role="menuitem" onClick={() => run(() => actions.copyCloneUrl("ssh"))}>
            复制 SSH 地址
          </button>
          <button type="button" role="menuitem" onClick={() => run(() => actions.hideProject(!selected.hidden))}>
            {selected.hidden ? "取消隐藏" : "隐藏项目"}
          </button>
          {selected.archived_at ? (
            <>
              <button type="button" role="menuitem" onClick={() => run(actions.unarchiveProject)}>
                取消归档
              </button>
              <button
                type="button"
                role="menuitem"
                className="k-danger-text"
                onClick={() => run(actions.deleteProject)}
              >
                永久删除…
              </button>
            </>
          ) : (
            <button type="button" role="menuitem" onClick={() => run(actions.archiveProject)}>
              归档项目…
            </button>
          )}
        </Menu>
      </div>
      {tabs}
    </div>
  );
}