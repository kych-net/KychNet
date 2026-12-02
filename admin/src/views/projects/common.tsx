import type { MutableRefObject } from "react";
import type { PrDetail, PullRequest } from "../../api";
import type { useBusy } from "@shared/hooks/useBusy";

/** useBusy 返回的锁：busy 供按钮禁用，run 防连点。 */
export type BusyLock = ReturnType<typeof useBusy>;
/** 代际守卫 ref：异步响应回来比对，不一致就丢弃。 */
export type GenRef = MutableRefObject<number>;
export type SetMessage = (message: string) => void;

/** 提交历史每次加载的页大小。 */
export const COMMIT_PAGE = 100;

export const PR_STATUS_LABEL: Record<PullRequest["status"], string> = {
  open: "开放",
  merged: "已合并",
  closed: "已关闭",
};

const DIFF_STATUS_LABEL: Record<"add" | "modify" | "delete", string> = {
  add: "新增",
  modify: "修改",
  delete: "删除",
};

export function formatTime(value: string): string {
  return new Date(value).toLocaleString();
}

export function firstLine(value: string): string {
  return value.split("\n")[0] || "(无提交信息)";
}

/** 工作区 / Git 列的就近提示：操作出错时不必滚动到页面顶部才能看到。 */
export function InlineFeedback({ error, notice }: { error: string; notice: string }) {
  return (
    <div className="project-inline-feedback" aria-live="polite">
      {error && <p className="project-commit-feedback error">{error}</p>}
      {notice && <p className="project-commit-feedback notice">{notice}</p>}
    </div>
  );
}

/** PR 与提交详情共用的行级差异展示。 */
export function DiffList({ files }: { files: PrDetail["files"] }) {
  if (files.length === 0) {
    return <p className="hint">没有文件差异。</p>;
  }
  return (
    <ul className="diff-list">
      {files.map((file) => (
        <li key={file.path} className="diff-file">
          <div className="diff-file-head">
            <span className={`diff-status diff-${file.status}`}>
              {DIFF_STATUS_LABEL[file.status]}
            </span>
            <code>{file.path}</code>
            <span className="diff-stat">
              <span className="diff-plus">+{file.additions}</span>
              <span className="diff-minus">-{file.deletions}</span>
            </span>
          </div>
          {file.truncated ? (
            <p className="hint">文件过大或不是文本，未显示行级差异。</p>
          ) : file.hunks.length === 0 ? (
            <p className="hint">没有可见的行级变化。</p>
          ) : (
            file.hunks.map((hunk, hunkIndex) => (
              <div className="diff-hunk" key={hunkIndex}>
                <div className="diff-hunk-head">{hunk.header}</div>
                <table className="diff-table">
                  <tbody>
                    {hunk.lines.map((line, lineIndex) => (
                      <tr key={lineIndex} className={`diff-row diff-${line.kind}`}>
                        <td className="diff-no">{line.old_line ?? ""}</td>
                        <td className="diff-no">{line.new_line ?? ""}</td>
                        <td className="diff-sign">
                          {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                        </td>
                        <td className="diff-text">
                          <code>{line.text || " "}</code>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))
          )}
        </li>
      ))}
    </ul>
  );
}