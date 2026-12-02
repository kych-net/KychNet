import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { api, gitUrl, sshGitUrl, type Project } from "../../api";
import { useConfirm, usePrompt } from "@shared/ui/ConfirmProvider";
import type { BusyLock, SetMessage } from "./common";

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
  refreshProjects: () => Promise<void>;
  projectBusy: BusyLock;
  /** 删除项目后清空工作区（目录树与打开的文件）。 */
  clearWorkspace: () => void;
  setError: SetMessage;
  setNotice: SetMessage;
}

/** 项目信息编辑 / 归档 / 隐藏 / 删除动作；保留输名二次确认与 busy 防连点。 */
export function useProjectActions({
  selected,
  setSelected,
  selectedRef,
  refreshProjects,
  projectBusy,
  clearWorkspace,
  setError,
  setNotice,
}: ProjectActionsDeps): ProjectActions {
  const confirm = useConfirm();
  const promptText = usePrompt();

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
        setNotice("项目信息已更新");
        await refreshProjects();
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  async function copyCloneUrl(kind: "https" | "ssh") {
    if (!selected) return;
    const url = kind === "https" ? gitUrl(selected.slug) : sshGitUrl(selected.slug);
    try {
      await navigator.clipboard.writeText(url);
      setNotice(`${kind.toUpperCase()} 仓库地址已复制`);
    } catch {
      setError(`无法访问剪贴板，请手动复制 ${kind.toUpperCase()} 地址`);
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
      ) return;
      try {
        await api.updateProject(project.id, { archived: true });
        if (selectedRef.current?.id === project.id) setSelected(null);
        setNotice("项目已归档");
        await refreshProjects();
      } catch (e) {
        setError((e as Error).message);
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
        setNotice("已取消归档，项目重新出现在站点中");
        await refreshProjects();
      } catch (e) {
        setError((e as Error).message);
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
        setNotice(hidden ? "项目已隐藏，不再出现在内容端" : "项目已取消隐藏，重新出现在内容端");
        await refreshProjects();
      } catch (e) {
        setError((e as Error).message);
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
        setError(`项目名不匹配：需要输入「${slug}」才能删除，本次未执行任何操作。`);
        return;
      }
      try {
        await api.deleteProject(project.id);
        if (selectedRef.current?.id === project.id) {
          setSelected(null);
          clearWorkspace();
        }
        setNotice(`项目「${slug}」已删除`);
        await refreshProjects();
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  return { editProject, copyCloneUrl, archiveProject, unarchiveProject, hideProject, deleteProject };
}

/** 选中项目的顶栏：克隆地址、复制与编辑/隐藏/归档/删除入口。 */
export function ProjectTopbar({
  selected,
  actions,
}: {
  selected: Project;
  actions: ProjectActions;
}) {
  return (
    <div className="project-topbar">
      <div className="project-topbar-main">
        <div className="project-topbar-title">
          <h3 title={selected.slug}>{selected.slug}</h3>
          <span className="pill pill-branch">{selected.default_branch}</span>
          {selected.hidden && <span className="pill pill-hidden">已隐藏</span>}
          <code className="project-topbar-path">/项目/{selected.slug}/</code>
        </div>
        {selected.description && (
          <p className="project-topbar-desc" title={selected.description}>{selected.description}</p>
        )}
        <div className="project-clone-row">
          <span className="clone-label">HTTPS</span>
          <code title={gitUrl(selected.slug)}>{gitUrl(selected.slug)}</code>
          <span className="clone-label clone-label-ssh">SSH</span>
          <code title={sshGitUrl(selected.slug)}>{sshGitUrl(selected.slug)}</code>
        </div>
      </div>
      <div className="project-head-actions">
        <button type="button" onClick={() => void actions.copyCloneUrl("https")}>
          复制 HTTPS
        </button>
        <button type="button" onClick={() => void actions.copyCloneUrl("ssh")}>
          复制 SSH
        </button>
        <button type="button" onClick={() => void actions.editProject()}>
          编辑信息
        </button>
        <button type="button" onClick={() => void actions.hideProject(!selected.hidden)}>
          {selected.hidden ? "取消隐藏" : "隐藏"}
        </button>
        {selected.archived_at ? (
          <>
            <button type="button" onClick={() => void actions.unarchiveProject()}>
              取消归档
            </button>
            <button type="button" className="danger-text" onClick={() => void actions.deleteProject()}>
              删除
            </button>
          </>
        ) : (
          <button type="button" className="danger-text" onClick={() => void actions.archiveProject()}>
            归档
          </button>
        )}
      </div>
    </div>
  );
}