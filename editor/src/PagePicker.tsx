import { useMemo, useState } from "react";
import type { Content, ContentFormat } from "@admin/api";
import { Button, Field, Input, Select } from "@shared/ui/controls";
import { Badge, Card } from "@shared/ui/surfaces";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { Dialog } from "@shared/ui/Dialog";
import { ErrorState } from "@shared/ui/States";

const FORMATS: ContentFormat[] = ["markdown", "html", "typst", "wikidot", "css", "svg"];

/** 页面选择器：搜索 Field + DataTable 列表 + 新建。行点击直达编辑器。 */
export function PagePicker({
  pages,
  loading,
  error,
  onRetry,
  onOpen,
  onNew,
}: {
  pages: Content[];
  loading: boolean;
  /** 加载失败信息：与「没有页面」区分开，失败时给重试按钮。 */
  error?: string;
  onRetry?: () => void;
  onOpen: (id: string) => void;
  onNew: () => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...pages].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    if (!q) return sorted;
    return sorted.filter((p) => p.slug.toLowerCase().includes(q));
  }, [pages, query]);

  const columns: Column<Content>[] = [
    {
      key: "format",
      head: "格式",
      width: "84px",
      render: (p) => <Badge tone="accent">{p.format}</Badge>,
    },
    {
      key: "slug",
      head: "路径",
      render: (p) => <code className="k-mono">{p.slug}</code>,
    },
    {
      key: "status",
      head: "状态",
      width: "84px",
      render: (p) =>
        p.published ? <Badge tone="ok">已发布</Badge> : <Badge tone="warn">草稿</Badge>,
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
        <h2>页面</h2>
        <Button variant="primary" onClick={onNew}>＋ 新建</Button>
      </div>
      <Field label="搜索">
        <Input
          type="search"
          inputMode="search"
          placeholder="搜索路径…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="搜索页面"
        />
      </Field>
      {error && !loading ? (
        <ErrorState message={`加载页面失败：${error}`} onRetry={onRetry} />
      ) : (
        <DataTable
          columns={columns}
          rows={filtered}
          rowKey={(p) => p.id}
          loading={loading}
          empty={
            pages.length === 0
              ? "还没有页面，点击「新建」开始创作。"
              : "没有匹配的页面，试试其他关键词。"
          }
          onRowClick={(p) => onOpen(p.id)}
        />
      )}
    </Card>
  );
}

/** 新建页面：路径 + 格式，创建后直达编辑器（未保存前只是本地草稿）。 */
export function NewPageDialog({
  open,
  onCreate,
  onClose,
}: {
  open: boolean;
  onCreate: (slug: string, format: ContentFormat) => void;
  onClose: () => void;
}) {
  const [slug, setSlug] = useState("");
  const [format, setFormat] = useState<ContentFormat>("markdown");
  const valid = slug.trim().length > 0;
  return (
    <Dialog open={open} onClose={onClose} label="新建页面" initialFocus="input">
      <form
        className="k-stack"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) onCreate(slug.trim(), format);
        }}
      >
        <h3 className="k-dialog-title">新建页面</h3>
        <Field label="路径">
          <Input
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder="如 notes/hello.md"
            required
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </Field>
        <Field label="格式">
          <Select value={format} onChange={(e) => setFormat(e.target.value as ContentFormat)}>
            {FORMATS.map((f) => (
              <option key={f} value={f}>{f}</option>
            ))}
          </Select>
        </Field>
        <div className="k-dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" type="submit" disabled={!valid}>创建</Button>
        </div>
      </form>
    </Dialog>
  );
}