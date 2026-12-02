import { editorPath, type ContentSummary } from "../../api";
import { Badge } from "@shared/ui/surfaces";
import { Button } from "@shared/ui/controls";
import { DataTable, type Column } from "@shared/ui/DataTable";
import { ErrorState } from "@shared/ui/States";
import { formatLabel } from "./helpers";

type Props = {
  items: ContentSummary[];
  loading: boolean;
  error: string;
  onRetry: () => void;
  onEdit: (item: ContentSummary) => void;
  onRemove: (id: string, label: string) => void;
  onClose: () => void;
};

/** 全站内容清单（Dialog 内满高 pane）：DataTable 内滚 + sticky 表头；主页不可删除。 */
export function ListPane({ items, loading, error, onRetry, onEdit, onRemove, onClose }: Props) {
  const columns: Column<ContentSummary>[] = [
    {
      key: "path",
      head: "路径",
      render: (item) => <span className="k-mono k-small">{editorPath(item)}</span>,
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
        <div className="k-row-tight">
          <Button size="sm" onClick={() => onEdit(item)}>
            编辑
          </Button>
          {item.slug === "index.html" ? (
            <span className="k-xs k-faint">主页不可删除</span>
          ) : (
            <Button size="sm" variant="danger" onClick={() => onRemove(item.id, editorPath(item))}>
              删除
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <section className="k-pane kc-fill">
      <div className="k-pane-bar k-spread">
        <strong>全部内容（{items.length}）</strong>
        <div className="k-row-tight">
          {error && items.length > 0 && (
            <Button size="sm" onClick={onRetry}>
              刷新
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
      {error && items.length === 0 ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : (
        <DataTable
          columns={columns}
          rows={items}
          rowKey={(item) => item.id}
          loading={loading}
          empty="还没有内容：在编辑器填写路径与正文即可创建第一篇。"
        />
      )}
    </section>
  );
}