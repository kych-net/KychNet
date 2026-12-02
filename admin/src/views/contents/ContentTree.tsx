import type { ContentSummary } from "../../api";
import { DirTree } from "../../components/DirTree";

type Props = {
  items: ContentSummary[];
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  onEdit: (item: ContentSummary) => void;
};

/** 左栏内容树：目录加载三态 + DirTree。列表 fetch 留在主文件（失败要同步全局 error）。 */
export function ContentTree({ items, loading, failed, onRetry, onEdit }: Props) {
  return (
    <aside
      className="contents-tree"
      id="contents-panel-tree"
      role="tabpanel"
      aria-labelledby="contents-tab-tree"
      tabIndex={0}
    >
      <div className="contents-tree-head">
        <div>
          <span className="contents-tree-kicker">URL</span>
          <strong>内容树</strong>
        </div>
        <span className="contents-tree-count">{items.length}</span>
      </div>
      {loading && <p className="hint">加载目录…</p>}
      {failed && !loading && (
        <p className="error" role="alert">
          目录加载失败。
          <button type="button" onClick={onRetry}>重试</button>
        </p>
      )}
      {!loading && !failed && <DirTree items={items} onEdit={onEdit} />}
    </aside>
  );
}