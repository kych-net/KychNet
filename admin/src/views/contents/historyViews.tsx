import { Button } from "@shared/ui/controls";
import { downloadSnapshot, type Blame, type Snapshot } from "./history";
import type { ContentRevision } from "../../api";

/** 把 unified diff 按行染色。后端用 similar 输出标准 unified diff。 */
export function DiffView({ diff }: { diff: string }) {
  if (!diff) return <p className="k-small k-muted">两个版本内容相同。</p>;
  const lines = diff.split("\n");
  return (
    <pre className="kc-pre">
      {lines.map((line, index) => {
        const cls = line.startsWith("+")
          ? "kc-diff-add"
          : line.startsWith("-")
            ? "kc-diff-del"
            : line.startsWith("@@")
              ? "kc-diff-hunk"
              : line.startsWith("---") || line.startsWith("+++")
                ? "kc-diff-head"
                : "";
        return (
          <span key={index} className={cls}>
            {line || " "}
            {"\n"}
          </span>
        );
      })}
    </pre>
  );
}

/** git show：版本快照（只读全文 + 复制 / 下载）。 */
export function SnapshotView({
  snapshot,
  items,
  onCopy,
}: {
  snapshot: Snapshot;
  items: ContentRevision[];
  onCopy: (text: string, label: string) => void;
}) {
  return (
    <div className="k-stack">
      <div className="k-spread">
        <span className="k-mono k-small k-muted">
          v{snapshot.seq} · {snapshot.format} · 只读
        </span>
        <div className="k-row-tight">
          <Button size="sm" onClick={() => onCopy(snapshot.body, "快照")}>
            复制全文
          </Button>
          <Button size="sm" onClick={() => downloadSnapshot(snapshot, items)}>
            下载快照
          </Button>
        </div>
      </div>
      <pre className="kc-pre">{snapshot.body}</pre>
    </div>
  );
}

/** git blame：逐行追溯，每行标注最后修改它的版本。 */
export function BlameView({ blame, seq }: { blame: Blame; seq: number }) {
  return (
    <div className="k-stack">
      <p className="k-small k-muted">
        v{seq} 每行最后由哪个版本修改
        {blame.truncated ? `（版本较多，仅追溯最近 30 个，自 v${blame.from} 起）` : ""}
      </p>
      <div className="k-table-wrap" style={{ maxHeight: 420, overflowY: "auto" }}>
        <table className="k-table">
          <tbody>
            {blame.lines.map((line, index) => (
              <tr key={index}>
                <td className="k-mono k-small" style={{ width: 64 }}>v{blame.origins[index]}</td>
                <td className="k-mono k-small k-faint" style={{ width: 56 }}>{index + 1}</td>
                <td className="k-mono k-small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                  {line || " "}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}