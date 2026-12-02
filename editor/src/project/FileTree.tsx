import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "@admin/api";
import type { ChangeMap } from "@shared/lib/drafts";
import { Badge, Skeleton } from "@shared/ui/surfaces";
import { ErrorState } from "@shared/ui/States";
import type { ProjectDirItem } from "./types";
import { errText } from "./types";

/** 单层懒加载的仓库文件树；目录展开时才请求 /tree。 */
export function FileTree({
  projectId,
  refName,
  refreshKey,
  activePath,
  changes,
  onOpen,
}: {
  projectId: string;
  /** 不要用 `ref`：React 会把它当成组件引用而不传进 props。 */
  refName: string;
  refreshKey: number;
  activePath: string | null;
  changes: ChangeMap;
  onOpen: (path: string) => void;
}) {
  const [items, setItems] = useState<Record<string, ProjectDirItem[]>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({ "": true });
  const [error, setError] = useState("");
  const [rootLoading, setRootLoading] = useState(true);
  const epoch = useRef(0);

  const loadDir = useCallback(
    async (dir: string, token: number) => {
      if (dir === "") setRootLoading(true);
      try {
        const res = await api.projectTree(projectId, refName, dir);
        if (epoch.current !== token) return;
        setItems((prev) => ({ ...prev, [dir]: res.items }));
      } catch (e) {
        if (epoch.current === token) setError(errText(e));
      } finally {
        if (epoch.current === token && dir === "") setRootLoading(false);
      }
    },
    [projectId, refName],
  );

  const reloadRoot = useCallback(() => {
    const token = ++epoch.current;
    setItems({});
    setOpen({ "": true });
    setError("");
    void loadDir("", token);
  }, [loadDir]);

  useEffect(() => {
    reloadRoot();
  }, [reloadRoot, refreshKey]);

  const toggle = (dir: string) => {
    const next = !open[dir];
    setOpen((prev) => ({ ...prev, [dir]: next }));
    if (next && !items[dir]) void loadDir(dir, epoch.current);
  };

  const changedCount = (prefix: string) =>
    Object.keys(changes).filter((path) => !prefix || path.startsWith(`${prefix}/`)).length;

  const renderDir = (dir: string, depth: number): ReactNode => {
    const list = items[dir];
    if (!list) {
      return <Skeleton rows={2} />;
    }
    if (list.length === 0 && depth === 0) {
      return <p className="k-small k-muted">仓库是空的，新建一个文件开始吧。</p>;
    }
    return (
      <ul>
        {[...list]
          .sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name))
          .map((item) => {
            if (item.is_dir) {
              const count = changedCount(item.path);
              return (
                <li key={item.path}>
                  <button
                    type="button"
                    className="ed-tree-row"
                    onClick={() => toggle(item.path)}
                    aria-expanded={!!open[item.path]}
                  >
                    <span className="ed-tree-caret" aria-hidden="true">{open[item.path] ? "▾" : "▸"}</span>
                    <span aria-hidden="true">📁</span>
                    <span className="ed-tree-name">{item.name}</span>
                    {count > 0 && <Badge tone="warn">{count}</Badge>}
                  </button>
                  {open[item.path] && renderDir(item.path, depth + 1)}
                </li>
              );
            }
            const change = changes[item.path];
            return (
              <li key={item.path}>
                <button
                  type="button"
                  className={`ed-tree-row${activePath === item.path ? " ed-tree-active" : ""}`}
                  onClick={() => onOpen(item.path)}
                >
                  <span className="ed-tree-caret" aria-hidden="true" />
                  <span aria-hidden="true">📄</span>
                  <span className="ed-tree-name">{item.name}</span>
                  {change && (
                    <Badge tone={change.kind === "add" ? "ok" : change.kind === "delete" ? "danger" : "accent"}>
                      {change.kind === "add" ? "A" : change.kind === "delete" ? "D" : "M"}
                    </Badge>
                  )}
                </button>
              </li>
            );
          })}
      </ul>
    );
  };

  return (
    <div className="ed-tree">
      {error && <ErrorState message={error} onRetry={reloadRoot} />}
      {rootLoading ? <Skeleton rows={4} /> : renderDir("", 0)}
    </div>
  );
}