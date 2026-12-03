import { useMemo, useState, type ReactNode } from "react";
import { editorPath, sourcePath, type ContentSummary } from "../../lib/api";
import { Badge, Btn, EmptyState, ErrorState, Inp, Skeleton } from "../../ui/primitives";

type FileNode = { name: string; content: ContentSummary };
type Node = { dirs: Record<string, Node>; files: FileNode[] };

function buildTree(items: ContentSummary[]): Node {
  const root: Node = { dirs: Object.create(null), files: [] };
  for (const item of items) {
    const parts = item.slug.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      node.dirs[part] ??= { dirs: Object.create(null), files: [] };
      node = node.dirs[part];
    }
    const path = sourcePath(item);
    node.files.push({ name: path.slice(path.lastIndexOf("/") + 1), content: item });
  }
  return root;
}

/** 把命中的片段用 <mark> 包起来；query 为空时原样返回文本。 */
function highlight(text: string, query: string): ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  let at = lower.indexOf(query, from);
  while (at !== -1) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at}>{text.slice(at, at + query.length)}</mark>);
    from = at + query.length;
    at = lower.indexOf(query, from);
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

type TreeCtx = {
  query: string;
  searching: boolean;
  activeId: string | null;
  onEdit: (item: ContentSummary) => void;
};

function FileItem({ file, ctx }: { file: FileNode; ctx: TreeCtx }) {
  const active = ctx.activeId === file.content.id;
  return (
    <li>
      <button
        type="button"
        className={`tree-item${active ? " on" : ""}`}
        title={editorPath(file.content)}
        aria-current={active ? "true" : undefined}
        onClick={() => ctx.onEdit(file.content)}
      >
        <span className="tree-label">{highlight(file.name, ctx.query)}</span>
        {!file.content.published && <Badge tone="warn">草稿</Badge>}
      </button>
    </li>
  );
}

function DirNode({ name, node, ctx }: { name: string; node: Node; ctx: TreeCtx }) {
  const [open, setOpen] = useState(false);
  const expanded = ctx.searching || open;
  return (
    <li>
      <button
        type="button"
        className="tree-item tree-dir"
        aria-expanded={expanded}
        // 搜索中展开状态由匹配结果决定，禁用手动折叠，免得给出错误暗示。
        disabled={ctx.searching}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true" className="tree-arrow">{expanded ? "▾" : "▸"}</span>
        {highlight(name, ctx.query)}
      </button>
      {expanded && (
        <ul className="tree tree-child">
          {Object.keys(node.dirs)
            .sort()
            .map((child) => (
              <DirNode key={child} name={child} node={node.dirs[child]} ctx={ctx} />
            ))}
          {node.files
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((file) => (
              <FileItem key={file.content.id} file={file} ctx={ctx} />
            ))}
        </ul>
      )}
    </li>
  );
}

type Props = {
  items: ContentSummary[];
  loading: boolean;
  error: string;
  onRetry: () => void;
  total: number;
  query: string;
  onQueryChange: (query: string) => void;
  pagination: ReactNode;
  activeId: string | null;
  onEdit: (item: ContentSummary) => void;
  /** 打开全站清单 Dialog。 */
  onOpenList: () => void;
};

/** 左栏内容树 pane：搜索行固定 + 树列表内滚；加载/失败/空三态。 */
export function TreePane({ items, total, query: rawQuery, onQueryChange, pagination, loading, error, onRetry, activeId, onEdit, onOpenList }: Props) {
  const query = rawQuery.trim().toLowerCase();
  const searching = query.length > 0;
  const root = useMemo(() => buildTree(items), [items]);
  const ctx: TreeCtx = { query, searching, activeId, onEdit };

  return (
    <section className="ws-pane" aria-label="内容树">
      <div className="ws-bar">
        <span className="row-tight">
          <strong>目录</strong>
          <Badge>{total}</Badge>
        </span>
        <Btn size="sm" variant="ghost" onClick={onOpenList} style={{ marginLeft: "auto" }}>
          清单
        </Btn>
      </div>
      <div className="ws-bar">
        <Inp
          type="search"
          maxLength={200}
          value={rawQuery}
          placeholder="搜索文件名或路径…"
          aria-label="搜索内容树"
          style={{ flex: 1, minWidth: 0 }}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onQueryChange("");
            }
          }}
        />
      </div>
      <div className="ws-scroll">
        {loading ? (
          <Skeleton rows={6} />
        ) : error ? (
          <ErrorState message={error} onRetry={onRetry} />
        ) : items.length === 0 ? (
          searching
            ? <EmptyState title="没有匹配的内容" hint="试试其他文件名或路径。" />
            : <EmptyState title="暂无内容" hint="在编辑器里填写路径与正文，保存后出现在这里。" />
        ) : (
          <ul className="tree">
            {Object.keys(root.dirs).sort().map(name => (
              <DirNode key={name} name={name} node={root.dirs[name]} ctx={ctx} />
            ))}
            {root.files.slice().sort((a, b) => a.name.localeCompare(b.name)).map(file => (
              <FileItem key={file.content.id} file={file} ctx={ctx} />
            ))}
          </ul>
        )}
      </div>
      {pagination}
    </section>
  );
}
