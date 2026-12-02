import { useState, type FormEvent } from "react";
import { api, type Project } from "../../api";
import type { Resource } from "@shared/hooks/useResource";
import { useToast } from "@shared/ui/Toast";
import { Button, Checkbox, Field, Input, Select, Textarea } from "@shared/ui/controls";
import { Badge, EmptyState, Skeleton } from "@shared/ui/surfaces";
import { ErrorState } from "@shared/ui/States";
import { Dialog } from "@shared/ui/Dialog";
import { Menu } from "@shared/ui/Menu";
import { formatTime, type BusyLock } from "./common";

/** 从仓库地址里推断项目名：取最后一段路径，去掉 .git 后缀。 */
function slugFromUrl(value: string): string {
  const cleaned = value.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const name = cleaned.split(/[/:]/).filter(Boolean).pop() ?? "";
  return name.replace(/[^\p{L}\p{N}\-_]/gu, "-").slice(0, 60);
}

type FormMode = "none" | "create" | "import";

/**
 * 新建 / 导入表单（Dialog 内滚，不占栏宽）：
 * 左栏与窄屏导航条共用一份逻辑，创建成功后直接选中新项目。
 */
function useProjectForms(
  resource: Resource<Project[]>,
  formBusy: BusyLock,
  onSelect: (project: Project) => void,
) {
  const toast = useToast();
  const [mode, setMode] = useState<FormMode>("none");
  const [newSlug, setNewSlug] = useState("");
  const [newDescription, setNewDescription] = useState("");
  // 站内模板项目 slug；空串表示空白项目。
  const [templateSlug, setTemplateSlug] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importBranch, setImportBranch] = useState("");

  const projects = resource.data ?? [];

  function resetForm() {
    setMode("none");
    setNewSlug("");
    setNewDescription("");
    setTemplateSlug("");
    setImportUrl("");
    setImportBranch("");
  }

  async function createProject(event: FormEvent) {
    event.preventDefault();
    await formBusy.run(async () => {
      try {
        const result = await api.createProject({
          slug: newSlug,
          description: newDescription,
          template: templateSlug || undefined,
        });
        resetForm();
        toast(
          result.template
            ? `项目「${result.item.slug}」已从模板「${result.template}」浅克隆创建`
            : `项目「${result.item.slug}」已创建`,
          "ok",
        );
        resource.refresh();
        onSelect(result.item);
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  async function importProject(event: FormEvent) {
    event.preventDefault();
    await formBusy.run(async () => {
      try {
        const result = await api.importProject({
          slug: newSlug.trim(),
          description: newDescription,
          url: importUrl.trim(),
          branch: importBranch.trim() || undefined,
        });
        resetForm();
        toast(
          `项目「${result.item.slug}」已导入：${result.branches.length} 个分支、` +
            `${result.commits} 个提交、${result.objects} 个对象`,
          "ok",
        );
        resource.refresh();
        onSelect(result.item);
      } catch (e) {
        toast((e as Error).message, "danger");
      }
    });
  }

  const dialog = (
    <Dialog
      open={mode !== "none"}
      onClose={resetForm}
      label={mode === "create" ? "新建项目" : "从 Git 导入"}
    >
      <form className="k-stack" style={{ gap: "var(--k-space-3)" }} onSubmit={mode === "create" ? createProject : importProject}>
        <h3 className="k-dialog-title">{mode === "create" ? "新建项目" : "从 Git 导入"}</h3>
        {mode === "import" && (
          <Field label="仓库地址" hint="只支持 http/https 公开仓库，且历史里不能包含二进制文件（站内 Git 仅存 UTF-8 文本）。">
            <Input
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
          </Field>
        )}
        <Field label="项目名">
          <Input
            value={newSlug}
            onChange={(e) => setNewSlug(e.target.value)}
            placeholder={mode === "create" ? "kych-net 或 我的项目" : "repo"}
            required
          />
        </Field>
        <Field label="描述">
          <Textarea value={newDescription} onChange={(e) => setNewDescription(e.target.value)} rows={2} />
        </Field>
        {mode === "create" ? (
          <Field label="模板（可选）" hint={templateSlug ? `将以浅克隆方式复制模板「${templateSlug}」默认分支的最新文件快照，不带模板的提交历史。` : undefined}>
            <Select value={templateSlug} onChange={(e) => setTemplateSlug(e.target.value)}>
              <option value="">空白项目</option>
              {projects
                .filter((project) => !project.archived_at)
                .map((project) => (
                  <option key={project.id} value={project.slug}>
                    {project.slug}
                    {project.description ? ` — ${project.description}` : ""}
                  </option>
                ))}
            </Select>
          </Field>
        ) : (
          <Field label="分支（可选）" hint="服务端会克隆该公开仓库的分支与完整提交历史，导入后可直接用站内 Git 地址继续推送。">
            <Input
              value={importBranch}
              onChange={(e) => setImportBranch(e.target.value)}
              placeholder="留空导入全部分支"
            />
          </Field>
        )}
        {mode === "create" && (
          <span className="k-muted k-small">
            项目会出现在 <code>/项目/{newSlug || "<项目名>"}/</code>，仓库地址为 <code>/git/</code>。
          </span>
        )}
        <div className="k-dialog-actions">
          <Button onClick={resetForm}>取消</Button>
          <Button
            variant="primary"
            type="submit"
            disabled={
              formBusy.busy ||
              !newSlug.trim() ||
              (mode === "import" && !importUrl.trim())
            }
          >
            {formBusy.busy ? (mode === "create" ? "创建中…" : "克隆中…") : mode === "create" ? "创建" : "开始导入"}
          </Button>
        </div>
      </form>
    </Dialog>
  );

  return {
    dialog,
    openCreate: () => setMode("create"),
    openImport: () => setMode("import"),
  };
}

/** 列表项：项目名＋默认分支 Badge；描述与状态徽章截断在第二行；选中项高亮（光谱竖线）。 */
function ProjectRow({
  project,
  active,
  onSelect,
}: {
  project: Project;
  active: boolean;
  onSelect: (project: Project) => void;
}) {
  const title =
    `${project.slug} · 默认分支 ${project.default_branch}` +
    (project.description ? `\n${project.description}` : "") +
    `\n更新于 ${formatTime(project.updated_at)}`;
  return (
    <button
      type="button"
      className={active ? "k-nav-item k-nav-item-active" : "k-nav-item"}
      title={title}
      aria-current={active ? "true" : undefined}
      onClick={() => onSelect(project)}
    >
      <span style={{ minWidth: 0, flex: 1, display: "grid", gap: 2 }}>
        <span className="k-row-tight" style={{ minWidth: 0 }}>
          <span className="k-truncate" style={{ fontWeight: 600, minWidth: 0 }}>
            {project.slug}
          </span>
          {/* 全局 CSS：.k-nav-item .k-badge { margin-left: auto } 把徽章推到行尾。 */}
          <Badge tone="accent">
            <span className="k-truncate" style={{ maxWidth: 92, display: "inline-block" }}>
              {project.default_branch}
            </span>
          </Badge>
        </span>
        {(project.description || project.hidden || project.archived_at) && (
          <span className="k-row-tight" style={{ minWidth: 0 }}>
            {project.description && (
              <span className="k-muted k-small k-truncate" style={{ minWidth: 0 }}>
                {project.description}
              </span>
            )}
            {(project.hidden || project.archived_at) && (
              <span className="k-row-tight" style={{ flex: "none", marginLeft: "auto" }}>
                {project.hidden && <Badge tone="warn">隐藏</Badge>}
                {project.archived_at && <Badge tone="danger">归档</Badge>}
              </span>
            )}
          </span>
        )}
      </span>
    </button>
  );
}

export interface ProjectSidebarProps {
  resource: Resource<Project[]>;
  showArchived: boolean;
  setShowArchived: (value: boolean) => void;
  /** 当前选中项目 id：列表项高亮用；未选中为 null。 */
  selectedId: string | null;
  onSelect: (project: Project) => void;
  formBusy: BusyLock;
}

/**
 * 左侧项目列表栏（邮箱式常驻）：顶部搜索行折叠新建 / 导入入口，
 * 归档 / 隐藏过滤与计数，列表内滚、选中项即时切换右侧工作区。
 */
export function ProjectSidebar({
  resource,
  showArchived,
  setShowArchived,
  selectedId,
  onSelect,
  formBusy,
}: ProjectSidebarProps) {
  // 隐藏项目在管理端始终可见，这个开关只是按隐藏状态过滤列表，方便聚焦。
  const [showHidden, setShowHidden] = useState(true);
  const [query, setQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const forms = useProjectForms(resource, formBusy, onSelect);

  const projects = resource.data ?? [];
  const keyword = query.trim().toLowerCase();
  const filtered = projects.filter(
    (project) =>
      (showHidden || !project.hidden) &&
      (!keyword ||
        project.slug.toLowerCase().includes(keyword) ||
        project.description.toLowerCase().includes(keyword)),
  );

  return (
    <section className="k-pane" aria-label="项目列表">
      {/* 顶部搜索行：新建 / 导入折叠进菜单，不占列表高度。 */}
      <div className="k-pane-bar">
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setQuery("");
            }
          }}
          placeholder="搜索项目名 / 描述"
          aria-label="搜索项目"
          style={{ flex: 1, minWidth: 0 }}
        />
        <div style={{ position: "relative", flex: "none" }}>
          <Button
            size="sm"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label="新建或导入项目"
            onClick={() => setMenuOpen((value) => !value)}
          >
            ＋ 新建 ▾
          </Button>
          <Menu open={menuOpen} onClose={() => setMenuOpen(false)} label="新建或导入项目">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                forms.openCreate();
              }}
            >
              新建项目
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                forms.openImport();
              }}
            >
              从 Git 导入
            </button>
          </Menu>
        </div>
      </div>
      <div className="k-pane-bar">
        <Checkbox label="归档" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
        <Checkbox label="隐藏" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
        <span className="k-xs k-faint" style={{ marginLeft: "auto", flex: "none" }}>
          {filtered.length} 个项目
        </span>
      </div>
      <div className="k-scroll k-scroll-y">
        {resource.loading && projects.length === 0 ? (
          <Skeleton rows={6} />
        ) : resource.error && projects.length === 0 ? (
          <ErrorState message={resource.error} onRetry={resource.retry} />
        ) : (
          <>
            {resource.error && <ErrorState message={resource.error} onRetry={resource.retry} />}
            {filtered.length === 0 ? (
              <EmptyState
                title={keyword ? "没有匹配的项目" : "还没有项目"}
                hint={keyword ? "换个关键词试试，或新建 / 导入项目。" : "新建一个项目，或从外部 Git 仓库导入。"}
              />
            ) : (
              <div className="k-stack" style={{ gap: 2 }}>
                {filtered.map((project) => (
                  <ProjectRow
                    key={project.id}
                    project={project}
                    active={project.id === selectedId}
                    onSelect={onSelect}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </div>
      {forms.dialog}
    </section>
  );
}

export interface ProjectNavProps {
  resource: Resource<Project[]>;
  selectedId: string | null;
  onSelect: (project: Project) => void;
  formBusy: BusyLock;
}

/**
 * 窄屏（≤860px）顶部导航条：项目选择用「项目 ▾」大触控按钮＋向上弹出的菜单
 * （当前项高亮、列表内滚），新建 / 导入折叠进「＋」菜单；按钮文案直接跟随
 * 真实选中项，守卫拒绝切换后无需重挂即自动回到当前项目。
 */
export function ProjectNav({
  resource,
  selectedId,
  onSelect,
  formBusy,
}: ProjectNavProps) {
  const forms = useProjectForms(resource, formBusy, onSelect);
  const [projectOpen, setProjectOpen] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  // 与左栏「显示已隐藏」口径一致：管理端菜单里默认保留隐藏项目。
  const projects = resource.data ?? [];
  const selected = projects.find((project) => project.id === selectedId) ?? null;
  const buttonLabel = selected
    ? `${selected.slug}${selected.hidden ? "（已隐藏）" : ""}${selected.archived_at ? "（已归档）" : ""}`
    : resource.loading
      ? "加载项目…"
      : "选择项目";

  return (
    <div className="k-view-bar">
      <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
        <Button
          aria-haspopup="menu"
          aria-expanded={projectOpen}
          onClick={() => setProjectOpen((value) => !value)}
          title={selected ? `切换项目（当前：${selected.slug}）` : "选择项目"}
          style={{ width: "100%", justifyContent: "space-between", gap: 8 }}
        >
          <span className="k-truncate" style={{ minWidth: 0 }}>{buttonLabel}</span>
          <span aria-hidden="true">▾</span>
        </Button>
        <Menu open={projectOpen} onClose={() => setProjectOpen(false)} label="选择项目">
          {projects.length === 0 ? (
            <button type="button" role="menuitem" disabled>
              {resource.loading ? "加载项目…" : "还没有项目，点右侧 ＋ 新建"}
            </button>
          ) : (
            projects.map((project) => (
              <button
                key={project.id}
                type="button"
                role="menuitem"
                className={project.id === selectedId ? "k-menu-current" : undefined}
                aria-current={project.id === selectedId ? "true" : undefined}
                title={
                  `${project.slug} · 默认分支 ${project.default_branch}` +
                  (project.description ? `\n${project.description}` : "") +
                  `\n更新于 ${formatTime(project.updated_at)}`
                }
                onClick={() => {
                  setProjectOpen(false);
                  onSelect(project);
                }}
              >
                {project.slug}
                {project.hidden && "（已隐藏）"}
                {project.archived_at && "（已归档）"}
              </button>
            ))
          )}
        </Menu>
      </div>
      <div style={{ position: "relative", flex: "none" }}>
        <Button
          aria-haspopup="menu"
          aria-expanded={plusOpen}
          aria-label="新建或导入项目"
          title="新建或导入项目"
          onClick={() => setPlusOpen((value) => !value)}
        >
          ＋
        </Button>
        <Menu open={plusOpen} onClose={() => setPlusOpen(false)} label="新建或导入项目">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setPlusOpen(false);
              forms.openCreate();
            }}
          >
            新建项目
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setPlusOpen(false);
              forms.openImport();
            }}
          >
            从 Git 导入
          </button>
        </Menu>
      </div>
      {forms.dialog}
    </div>
  );
}
