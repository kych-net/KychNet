import { Badge } from "@shared/ui/surfaces";
import type { PrFileDiff } from "./types";
import type { DiffRow, LocalDiff } from "./diff";

const STATUS_LABEL: Record<string, string> = {
  add: "新增",
  modify: "修改",
  delete: "删除",
};

const STATUS_TONE: Record<string, "ok" | "accent" | "danger"> = {
  add: "ok",
  modify: "accent",
  delete: "danger",
};

function DiffTable({ rows }: { rows: DiffRow[] }) {
  return (
    <table className="ed-diff-table">
      <tbody>
        {rows.map((row, index) => (
          <tr key={index} className={`ed-diff-row ed-diff-${row.kind}`}>
            <td className="ed-diff-no">{row.oldLine ?? ""}</td>
            <td className="ed-diff-no">{row.newLine ?? ""}</td>
            <td className="ed-diff-sign">
              {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
            </td>
            <td className="ed-diff-text"><code>{row.text || " "}</code></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 本地草稿差异（浏览器端算）。 */
export function LocalDiffView({ diff, empty }: { diff: LocalDiff; empty?: string }) {
  if (diff.truncated) {
    return <p className="k-small k-muted">文件过大，未生成行级差异。</p>;
  }
  if (diff.hunks.length === 0) {
    return <p className="k-small k-muted">{empty ?? "没有可见的行级变化。"}</p>;
  }
  return (
    <div className="ed-diff">
      {diff.hunks.map((hunk, index) => (
        <div className="ed-diff-hunk" key={index}>
          <div className="ed-diff-head">{hunk.header}</div>
          <DiffTable rows={hunk.rows} />
        </div>
      ))}
    </div>
  );
}

/** 服务端返回的提交 / 分支对比差异。 */
export function ServerDiffView({ files }: { files: PrFileDiff[] }) {
  if (files.length === 0) return <p className="k-small k-muted">没有文件差异。</p>;
  return (
    <div className="ed-file-diffs">
      {files.map((file) => (
        <section className="ed-file-diff" key={file.path}>
          <div className="ed-file-diff-head">
            <Badge tone={STATUS_TONE[file.status] ?? "neutral"}>
              {STATUS_LABEL[file.status] ?? file.status}
            </Badge>
            <code className="k-mono k-truncate">{file.path}</code>
            <span className="ed-diff-stat">
              <span className="ed-plus">+{file.additions}</span>
              <span className="ed-minus">-{file.deletions}</span>
            </span>
          </div>
          {file.truncated ? (
            <p className="k-small k-muted ed-diff-note">文件过大或不是文本，未显示行级差异。</p>
          ) : file.hunks.length === 0 ? (
            <p className="k-small k-muted ed-diff-note">没有可见的行级变化。</p>
          ) : (
            file.hunks.map((hunk, index) => {
              const rows: DiffRow[] = hunk.lines.map((line) => ({
                kind: line.kind,
                oldLine: line.old_line,
                newLine: line.new_line,
                text: line.text,
              }));
              return (
                <div className="ed-diff-hunk" key={index}>
                  <div className="ed-diff-head">{hunk.header}</div>
                  <DiffTable rows={rows} />
                </div>
              );
            })
          )}
        </section>
      ))}
    </div>
  );
}