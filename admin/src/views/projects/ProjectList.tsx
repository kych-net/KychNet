import { useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { api, type Project } from "../../api";
import { ErrorState } from "@shared/ui/States";
import type { BusyLock, SetMessage } from "./common";

/** 从仓库地址里推断项目名：取最后一段路径，去掉 .git 后缀。 */
function slugFromUrl(value: string): string {
  const cleaned = value.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const name = cleaned.split(/[/:]/).filter(Boolean).pop() ?? "";
  return name.replace(/[^\p{L}\p{N}\-_]/gu, "-").slice(0, 60);
}

export interface ProjectListProps {
  projects: Project[];
  projectsLoading: boolean;
  projectsFailed: boolean;
  showArchived: boolean;
  setShowArchived: (value: boolean) => void;
  onRefresh: () => Promise<void>;
  selected: Project | null;
  onSelect: (project: Project) => Promise<void>;
  creating: boolean;
  setCreating: Dispatch<SetStateAction<boolean>>;
  formBusy: BusyLock;
  setError: SetMessage;
  setNotice: SetMessage;
}

/** 左侧项目列表＋新建/导入表单。列表数据与刷新由主视图持有。 */
export function ProjectList({
  projects,
  projectsLoading,
  projectsFailed,
  showArchived,
  setShowArchived,
  onRefresh,
  selected,
  onSelect,
  creating,
  setCreating,
  formBusy,
  setError,
  setNotice,
}: ProjectListProps) {
  // 隐藏项目在管理端始终可见（其它照旧），这个开关只是按隐藏状态过滤列表，方便聚焦。
  const [showHidden, setShowHidden] = useState(true);
  const [newSlug, setNewSlug] = useState("");
  const [newDescription, setNewDescription] = useState("");
  // 站内模板项目 slug；空串表示空白项目。
  const [templateSlug, setTemplateSlug] = useState("");
  // 从外部 Git 仓库导入（克隆）项目。
  const [importing, setImporting] = useState(false);
  const [importUrl, setImportUrl] = useState("");
  const [importBranch, setImportBranch] = useState("");

  async function createProject(event: FormEvent) {
    event.preventDefault();
    await formBusy.run(async () => {
      setError("");
      try {
        const result = await api.createProject({
          slug: newSlug,
          description: newDescription,
          template: templateSlug || undefined,
        });
        setCreating(false);
        setNewSlug("");
        setNewDescription("");
        setTemplateSlug("");
        setNotice(
          result.template
            ? `项目「${result.item.slug}」已从模板「${result.template}」浅克隆创建`
            : `项目「${result.item.slug}」已创建`,
        );
        await onRefresh();
        await onSelect(result.item);
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  async function importProject(event: FormEvent) {
    event.preventDefault();
    await formBusy.run(async () => {
      setError("");
      setNotice("");
      try {
        const result = await api.importProject({
          slug: newSlug.trim(),
          description: newDescription,
          url: importUrl.trim(),
          branch: importBranch.trim() || undefined,
        });
        setImporting(false);
        setImportUrl("");
        setImportBranch("");
        setNewSlug("");
        setNewDescription("");
        setNotice(
          `项目「${result.item.slug}」已导入：${result.branches.length} 个分支、` +
            `${result.commits} 个提交、${result.objects} 个对象`,
        );
        await onRefresh();
        await onSelect(result.item);
      } catch (e) {
        setError((e as Error).message);
      }
    });
  }

  return (
    <aside className="project-sidebar">
      <div className="project-sidebar-head">
        <div>
          <span className="project-sidebar-kicker">Workspace</span>
          <strong>项目仓库</strong>
        </div>
        <span className="project-count">{projects.length}</span>
      </div>
      <label className="project-archive-toggle">
        <input
          type="checkbox"
          checked={showArchived}
          onChange={(e) => setShowArchived(e.target.checked)}
        />
        显示已归档项目
      </label>
      <label className="project-archive-toggle">
        <input
          type="checkbox"
          checked={showHidden}
          onChange={(e) => setShowHidden(e.target.checked)}
        />
        显示已隐藏项目
      </label>
      <div className="project-new-row">
        <button
          type="button"
          className="project-new-button"
          onClick={() => {
            setCreating((value) => !value);
            setImporting(false);
          }}
        >
          {creating ? "取消新建" : "+ 新建项目"}
        </button>
        <button
          type="button"
          className="project-new-button"
          onClick={() => {
            setImporting((value) => !value);
            setCreating(false);
          }}
        >
          {importing ? "取消导入" : "⇣ 从 Git 导入"}
        </button>
      </div>
      {importing && (
        <form className="project-create" onSubmit={importProject}>
          <label>
            仓库地址
            <input
              value={importUrl}
              onChange={(e) => {
                const value = e.target.value;
                setImportUrl(value);
                // 项目名还空着时按仓库地址自动填一个，用户可以再改。
                if (!newSlug.trim()) setNewSlug(slugFromUrl(value));
              }}
              placeholder="https://github.com/owner/repo.git"
              required
            />
          </label>
          <label>
            项目名
            <input
              value={newSlug}
              onChange={(e) => setNewSlug(e.target.value)}
              placeholder="repo"
              required
            />
          </label>
          <label>
            描述
            <textarea
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
              rows={2}
            />
          </label>
          <label>
            分支（可选）
            <input
              value={importBranch}
              onChange={(e) => setImportBranch(e.target.value)}
              placeholder="留空导入全部分支"
            />
          </label>
          <p className="hint">
            服务端会克隆该公开仓库的分支与完整提交历史，导入后可直接用站内 Git 地址继续推送。
            只支持 http/https 公开仓库，且历史里不能包含二进制文件（站内 Git 仅存 UTF-8 文本）。
          </p>
          <button
            type="submit"
            disabled={formBusy.busy || !importUrl.trim() || !newSlug.trim()}
          >
            {formBusy.busy ? "克隆中…" : "开始导入"}
          </button>
        </form>
      )}
      {creating && (
        <form className="project-create" onSubmit={createProject}>
          <label>
            项目名
            <input
              value={newSlug}
              onChange={(e) => setNewSlug(e.target.value)}
              placeholder="kych-net 或 我的项目"
              required
            />
          </label>
          <label>
            描述
            <textarea
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
              rows={3}
            />
          </label>
          <label>
            模板（可选）
            <select
              value={templateSlug}
              onChange={(e) => setTemplateSlug(e.target.value)}
            >
              <option value="">空白项目</option>
              {projects
                .filter((project) => !project.archived_at)
                .map((project) => (
                  <option key={project.id} value={project.slug}>
                    {project.slug}
                    {project.description ? ` — ${project.description}` : ""}
                  </option>
                ))}
            </select>
          </label>
          <p className="hint">
            项目会出现在 <code>/项目/{newSlug || "<项目名>"}/</code>，仓库地址为 <code>/git/</code>。
            源码请使用 UTF-8 文本，二进制文件请通过 Git LFS 推送。
          </p>
          {templateSlug && (
            <p className="hint">
              将以浅克隆方式复制模板「{templateSlug}」默认分支的最新文件快照，
              不带模板的提交历史；新项目的第一次提交记录为「从模板创建」。
            </p>
          )}
          <button type="submit" disabled={formBusy.busy}>
            {formBusy.busy ? "创建中…" : "创建"}
          </button>
        </form>
      )}

      {projectsLoading && <p className="hint">加载项目…</p>}
      {projectsFailed && !projectsLoading && (
        <ErrorState message="项目列表加载失败。" onRetry={() => void onRefresh()} />
      )}
      <ul className="project-list">
        {projects
          .filter((project) => showHidden || !project.hidden)
          .map((project) => (
            <li key={project.id}>
              <button
                type="button"
                className={selected?.id === project.id ? "active" : ""}
                onClick={() => void onSelect(project)}
              >
                <span className="project-avatar">{project.slug.slice(0, 1).toUpperCase()}</span>
                <span className="project-list-copy">
                  <strong>{project.slug}</strong>
                  {project.description && <small>{project.description}</small>}
                </span>
                {project.hidden && <span className="pill pill-hidden">隐藏</span>}
                {project.archived_at && <span className="pill pill-archived">已归档</span>}
                <span className="project-chevron" aria-hidden="true">›</span>
              </button>
            </li>
          ))}
      </ul>
    </aside>
  );
}