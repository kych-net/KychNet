import { useMemo, useState, type ReactNode } from "react";
import { editorPath, sourcePath, type ContentSummary } from "../../lib/api";
import { Badge, Btn, EmptyState, ErrorState, Inp, Skeleton } from "../../ui/primitives";

type FileNode = { name: string; content: ContentSummary };
type Node = { dirs: Record<string, Node>; files: FileNode[] };

function buildTree(items: ContentSummary[]): Node {
  const root: Node = { dirs: {}, files: [] };
  for (const item of items) {
    const parts = item.slug.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      node.dirs[part] ??= { dirs: {}, files: [] };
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

/** 按完整源路径匹配：搜目录名也能命中其下所有文件。 */
function fileMatches(file: FileNode, query: string): boolean {
  return sourcePath(file.content).toLowerCase().includes(query);
}

function subtreeMatches(node: Node, query: string): boolean {
  if (!query) return false;
  if (node.files.some((file) => fileMatches(file, query))) return true;
  return Object.values(node.dirs).some((child) => subtreeMatches(child, query));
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
  const matched = ctx.searching && subtreeMatches(node, ctx.query);
  const expanded = ctx.searching ? matched : open;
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
            .filter((child) => !ctx.searching || subtreeMatches(node.dirs[child], ctx.query))
            .map((child) => (
              <DirNode key={child} name={child} node={node.dirs[child]} ctx={ctx} />
            ))}
          {node.files
            .slice()
            .sort((a, b) => a.name.localeCompare(b.name))
            .filter((file) => !ctx.searching || fileMatches(file, ctx.query))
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
  activeId: string | null;
  onEdit: (item: ContentSummary) => void;
  /** 打开全站清单 Dialog。 */
  onOpenList: () => void;
};

/** 左栏内容树 pane：搜索行固定 + 树列表内滚；加载/失败/空三态。 */
export function TreePane({ items, loading, error, onRetry, activeId, onEdit, onOpenList }: Props) {
  const [rawQuery, setRawQuery] = useState("");
  const query = rawQuery.trim().toLowerCase();
  const searching = query.length > 0;
  const root = useMemo(() => buildTree(items), [items]);
  // 命中数量与树的过滤口径一致（都按完整源路径匹配）。
  const matchCount = useMemo(() => {
    if (!searching) return items.length;
    return items.filter((item) => sourcePath(item).toLowerCase().includes(query)).length;
  }, [items, query, searching]);
  const ctx: TreeCtx = { query, searching, activeId, onEdit };

  return (
    <section className="ws-pane" aria-label="内容树">
      <div className="ws-bar">
        <span className="row-tight">
          <strong>内容树</strong>
          <Badge>{items.length}</Badge>
        </span>
        <Btn size="sm" variant="ghost" onClick={onOpenList} style={{ marginLeft: "auto" }}>
          清单
        </Btn>
      </div>
      <div className="ws-bar">
        <Inp
          type="search"
          value={rawQuery}
          placeholder="搜索文件名或路径…"
          aria-label="搜索内容树"
          style={{ flex: 1, minWidth: 0 }}
          onChange={(event) => setRawQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setRawQuery("");
            }
          }}
        />
      </div>
      <div className="ws-scroll">
        {loading && items.length === 0 ? (
          <Skeleton rows={6} />
        ) : error && items.length === 0 ? (
          <ErrorState message={error} onRetry={onRetry} />
        ) : items.length === 0 ? (
          <EmptyState title="暂无内容" hint="在编辑器里填写路径与正文，保存后出现在这里。" />
        ) : (
          <>
            {searching && (
              <p className="hint" role="status">
                {matchCount > 0 ? `找到 ${matchCount} 项` : "没有匹配的内容"}
              </p>
            )}
            {searching && matchCount === 0 ? (
              <p className="hint">换个关键词试试，例如目录名或 index.md。</p>
            ) : (
              <ul className="tree">
                {Object.keys(root.dirs)
                  .sort()
                  .filter((name) => !searching || subtreeMatches(root.dirs[name], query))
                  .map((name) => (
                    <DirNode key={name} name={name} node={root.dirs[name]} ctx={ctx} />
                  ))}
                {root.files
                  .slice()
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .filter((file) => !searching || fileMatches(file, query))
                  .map((file) => (
                    <FileItem key={file.content.id} file={file} ctx={ctx} />
                  ))}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}
