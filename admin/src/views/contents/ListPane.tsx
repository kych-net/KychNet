import type { ReactNode } from "react";
import { editorPath, type ContentSummary } from "../../lib/api";
import { Badge, Btn, ErrorState } from "../../ui/primitives";
import { Table, type Column } from "../common";
import { formatLabel } from "./helpers";

type Props = {
  items: ContentSummary[];
  loading: boolean;
  total: number;
  pagination: ReactNode;
  error: string;
  onRetry: () => void;
  onEdit: (item: ContentSummary) => void;
  onRemove: (id: string, label: string) => void;
  onClose: () => void;
};

/** 全站内容清单（Dialog 内满高 pane）：Table 内滚 + sticky 表头；主页不可删除。 */
export function ListPane({ items, total, pagination, loading, error, onRetry, onEdit, onRemove, onClose }: Props) {
  const columns: Column<ContentSummary>[] = [
    {
      key: "path",
      head: "路径",
      render: (item) => <code style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>{editorPath(item)}</code>,
    },
    {
      key: "format",
      head: "格式",
      width: "96px",
      render: (item) => <Badge>{formatLabel(item.format)}</Badge>,
    },
    {
      key: "state",
      head: "状态",
      width: "88px",
      render: (item) =>
        item.published ? <Badge tone="ok">已发布</Badge> : <Badge tone="warn">草稿</Badge>,
    },
    {
      key: "actions",
      head: "操作",
      width: "170px",
      render: (item) => (
        <div className="row-tight">
          <Btn size="sm" onClick={() => onEdit(item)}>
            编辑
          </Btn>
          {item.slug === "index.html" ? (
            <span className="hint" style={{ fontSize: 12 }}>主页不可删除</span>
          ) : (
            <Btn size="sm" variant="danger" onClick={() => onRemove(item.id, editorPath(item))}>
              删除
            </Btn>
          )}
        </div>
      ),
    },
  ];

  return (
    <section className="ws-pane" aria-label="全部内容">
      <div className="ws-bar">
        <strong>内容清单（{total}）</strong>
        <div className="row-tight" style={{ marginLeft: "auto" }}>
          {error && items.length > 0 && (
            <Btn size="sm" onClick={onRetry}>
              刷新
            </Btn>
          )}
          <Btn size="sm" variant="ghost" onClick={onClose}>
            关闭
          </Btn>
        </div>
      </div>
      {error ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : (
        <div className="ws-scroll">
          <Table
            columns={columns}
            rows={loading ? [] : items}
            rowKey={(item) => item.id}
            loading={loading}
            empty="还没有内容：在编辑器填写路径与正文即可创建第一篇。"
          />
        </div>
      )}
      {pagination}
    </section>
  );
}
