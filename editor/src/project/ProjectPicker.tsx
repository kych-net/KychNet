import { useMemo, useState } from "react";
import { Button, Field, Input } from "@shared/ui/controls";
import { Badge, Card } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Dialog } from "@shared/ui/Dialog";
import { ErrorState } from "@shared/ui/States";
import { useAction } from "../hooks";
import type { Project } from "./types";

/** 项目选择器：搜索 + DataTable 列表 + 新建 / 从外部仓库导入。 */
export function ProjectPicker({
  projects,
  loading,
  error,
  onRetry,
  onOpen,
  onCreate,
  onImport,
}: {
  projects: Project[];
  loading: boolean;
  /** 加载失败信息：与「没有项目」区分开，失败时给重试按钮。 */
  error?: string;
  onRetry?: () => void;
  onOpen: (id: string) => void;
  onCreate: (slug: string, description: string) => Promise<void>;
  onImport: (url: string, slug: string, description: string, branch: string) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"create" | "import" | null>(null);
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  const { busy, act } = useAction();

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...projects].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return q
      ? sorted.filter((p) => p.slug.toLowerCase().includes(q) || p.description.toLowerCase().includes(q))
      : sorted;
  }, [projects, query]);

  const submit = () =>
    act(async () => {
      if (mode === "create") {
        await onCreate(slug.trim(), description.trim());
      } else if (mode === "import") {
        const guessed =
          slug.trim() ||
          url.trim().replace(/\/+$/, "").replace(/\.git$/i, "").split(/[/:]/).filter(Boolean).pop() ||
          "";
        await onImport(url.trim(), guessed, description.trim(), branch.trim());
      }
      setMode(null);
      setSlug("");
      setDescription("");
      setUrl("");
      setBranch("");
    });

  const columns: Column<Project>[] = [
    {
      key: "slug",
      head: "项目",
      render: (p) => (
        <span className="k-row-tight">
          <Badge tone="accent">GIT</Badge>
          <code className="k-mono">{p.slug}</code>
        </span>
      ),
    },
    {
      key: "desc",
      head: "描述",
      render: (p) => <span className="k-small k-muted k-truncate">{p.description || "—"}</span>,
    },
    {
      key: "status",
      head: "状态",
      width: "130px",
      render: (p) => (
        <span className="k-row-tight">
          {p.archived_at && <Badge tone="warn">已归档</Badge>}
          {p.hidden && <Badge>已隐藏</Badge>}
        </span>
      ),
    },
    {
      key: "updated",
      head: "更新",
      width: "110px",
      render: (p) => <span className="k-small k-muted">{p.updated_at.slice(0, 10)}</span>,
    },
  ];

  return (
    <Card>
      <div className="k-section-head">
        <h2>项目</h2>
        <div className="k-row-tight">
          <Button onClick={() => setMode("import")}>导入</Button>
          <Button variant="primary" onClick={() => setMode("create")}>＋ 新建</Button>
        </div>
      </div>
      <Field label="搜索">
        <Input
          type="search"
          inputMode="search"
          placeholder="搜索项目…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="搜索项目"
        />
      </Field>
      {error && !loading ? (
        <ErrorState message={`加载项目失败：${error}`} onRetry={onRetry} />
      ) : (
        <DataTable
          columns={columns}
          rows={filtered}
          rowKey={(p) => p.id}
          loading={loading}
          empty={projects.length === 0 ? "还没有项目，点击「新建」或「导入」开始。" : "没有匹配的项目"}
          onRowClick={(p) => onOpen(p.id)}
        />
      )}

      <Dialog
        open={mode !== null}
        onClose={() => setMode(null)}
        label={mode === "import" ? "导入外部仓库" : "新建项目"}
        initialFocus="input"
      >
        <h3 className="k-dialog-title">{mode === "import" ? "导入外部仓库" : "新建项目"}</h3>
        {mode === "import" && (
          <Field label="仓库地址">
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/user/repo.git" autoCapitalize="off" spellCheck={false} />
          </Field>
        )}
        <Field label={mode === "import" ? "项目名（留空自动推断）" : "项目名"}>
          <Input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="如 notes" autoCapitalize="off" spellCheck={false} />
        </Field>
        <Field label="描述">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="一句话说明" />
        </Field>
        {mode === "import" && (
          <Field label="只导入指定分支（可留空）">
            <Input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" autoCapitalize="off" spellCheck={false} />
          </Field>
        )}
        <div className="k-dialog-actions">
          <Button onClick={() => setMode(null)}>取消</Button>
          <Button
            variant="primary"
            disabled={busy || (mode === "create" ? !slug.trim() : !url.trim())}
            onClick={() => void submit()}
          >
            {busy ? "处理中…" : "确定"}
          </Button>
        </div>
      </Dialog>
    </Card>
  );
}