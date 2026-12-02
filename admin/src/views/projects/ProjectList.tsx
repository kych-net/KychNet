import { useState, type FormEvent } from "react";
import { api, type Project } from "../../api";
import type { Resource } from "@shared/hooks/useResource";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { useToast } from "@shared/ui/Toast";
import { Button, Checkbox, Field, Input, Select, Textarea } from "@shared/ui/controls";
import { Badge, Card, EmptyState } from "@shared/ui/surfaces";
import { ErrorState } from "@shared/ui/States";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { formatTime, type BusyLock } from "./common";

/** 从仓库地址里推断项目名：取最后一段路径，去掉 .git 后缀。 */
function slugFromUrl(value: string): string {
  const cleaned = value.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const name = cleaned.split(/[/:]/).filter(Boolean).pop() ?? "";
  return name.replace(/[^\p{L}\p{N}\-_]/gu, "-").slice(0, 60);
}

export interface ProjectListProps {
  resource: Resource<Project[]>;
  showArchived: boolean;
  setShowArchived: (value: boolean) => void;
  onSelect: (project: Project) => void;
  formBusy: BusyLock;
}

/** 项目列表页：DataTable＋新建 / 导入 Card；窄屏单列堆叠。 */
export function ProjectList({
  resource,
  showArchived,
  setShowArchived,
  onSelect,
  formBusy,
}: ProjectListProps) {
  const toast = useToast();
  const narrow = useMediaQuery("(max-width: 960px)");
  // 隐藏项目在管理端始终可见，这个开关只是按隐藏状态过滤列表，方便聚焦。
  const [showHidden, setShowHidden] = useState(true);
  const [mode, setMode] = useState<"none" | "create" | "import">("none");
  const [newSlug, setNewSlug] = useState("");
  const [newDescription, setNewDescription] = useState("");
  // 站内模板项目 slug；空串表示空白项目。
  const [templateSlug, setTemplateSlug] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importBranch, setImportBranch] = useState("");

  const projects = resource.data ?? [];
  const filtered = projects.filter((project) => showHidden || !project.hidden);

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

  const columns: Column<Project>[] = [
    {
      key: "slug",
      head: "项目",
      render: (row) => (
        <div className="k-stack" style={{ gap: 0 }}>
          <strong>{row.slug}</strong>
          {row.description && <span className="k-muted k-small k-truncate">{row.description}</span>}
        </div>
      ),
    },
    {
      key: "branch",
      head: "默认分支",
      width: "120px",
      render: (row) => <Badge tone="accent">{row.default_branch}</Badge>,
    },
    {
      key: "status",
      head: "状态",
      width: "140px",
      render: (row) => (
        <span className="k-row-tight">
          {row.hidden && <Badge tone="warn">隐藏</Badge>}
          {row.archived_at && <Badge tone="danger">已归档</Badge>}
          {!row.hidden && !row.archived_at && <Badge tone="ok">正常</Badge>}
        </span>
      ),
    },
    {
      key: "updated",
      head: "更新时间",
      width: "170px",
      render: (row) => <span className="k-muted k-small">{formatTime(row.updated_at)}</span>,
    },
  ];

  const formCard = mode !== "none" && (
    <Card>
      <strong>{mode === "create" ? "新建项目" : "从 Git 导入"}</strong>
      <form className="k-stack" style={{ gap: "var(--k-space-3)" }} onSubmit={mode === "create" ? createProject : importProject}>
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
        <div className="k-row">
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
          <Button onClick={resetForm}>取消</Button>
          {mode === "create" && (
            <span className="k-muted k-small">
              项目会出现在 <code>/项目/{newSlug || "<项目名>"}/</code>，仓库地址为 <code>/git/</code>。
            </span>
          )}
        </div>
      </form>
    </Card>
  );

  const tableCard = (
    <Card>
      <div className="k-row">
        <Checkbox label="显示已归档" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
        <Checkbox label="显示已隐藏" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
        <span className="k-muted k-small">{filtered.length} 个项目</span>
      </div>
      {resource.error && <ErrorState message={resource.error} onRetry={resource.retry} />}
      <DataTable
        columns={columns}
        rows={filtered}
        rowKey={(row) => row.id}
        loading={resource.loading}
        onRowClick={onSelect}
        empty={<EmptyState title="还没有项目" hint="新建一个项目，或从外部 Git 仓库导入。" />}
      />
    </Card>
  );

  return (
    <div className="k-stack">
      <div className="k-spread">
        <div>
          <h2>项目</h2>
          <p className="k-muted k-small">管理站内 Git 项目仓库；点击一行进入工作区。</p>
        </div>
        <div className="k-row-tight">
          <Button
            variant={mode === "create" ? "primary" : "outline"}
            onClick={() => setMode((value) => (value === "create" ? "none" : "create"))}
          >
            + 新建项目
          </Button>
          <Button
            variant={mode === "import" ? "primary" : "outline"}
            onClick={() => setMode((value) => (value === "import" ? "none" : "import"))}
          >
            ⇣ 从 Git 导入
          </Button>
        </div>
      </div>
      {narrow ? (
        <>
          {formCard}
          {tableCard}
        </>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 2fr) minmax(280px, 1fr)", gap: "var(--k-space-4)", alignItems: "start" }}>
          {tableCard}
          <div className="k-stack">
            {formCard || (
              <Card>
                <EmptyState
                  title="开始一个项目"
                  hint="点击右上角「新建项目」或「从 Git 导入」，表单会出现在这里。"
                />
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}