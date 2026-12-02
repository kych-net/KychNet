import type { Dispatch, SetStateAction } from "react";
import {
  api,
  type ContentFormat,
  type Project,
  type ProjectDirItem,
  type ProjectFile,
} from "../../api";
import { CodeEditor } from "../../components/CodeEditor";
import { useConfirm, usePrompt } from "@shared/ui/ConfirmProvider";
import { normalizeChange, type ChangeMap, type LocalChange } from "@shared/lib/drafts";
import type { GenRef, SetMessage } from "./common";

function formatForPath(path: string): ContentFormat {
  const extension = path.split(".").pop()?.toLowerCase();
  switch (extension) {
    case "md":
    case "markdown":
      return "markdown";
    case "html":
    case "htm":
    case "xml":
      return "html";
    case "svg":
      return "svg";
    case "css":
      return "css";
    case "typ":
      return "typst";
    case "wj":
      return "wikidot";
    default:
      return "markdown";
  }
}

/** 项目内 SVG 预览：沙箱 iframe 里白底居中展示，禁用脚本，避免仓库里的 SVG 执行代码。 */
function svgPreviewDocument(svg: string): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; padding: 0; min-height: 100%; }
  body { display: grid; place-items: center; min-height: 100vh; padding: 1rem;
    background-color: #fff;
    background-image:
      linear-gradient(45deg, #eee 25%, transparent 25%),
      linear-gradient(-45deg, #eee 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #eee 75%),
      linear-gradient(-45deg, transparent 75%, #eee 75%);
    background-size: 16px 16px;
    background-position: 0 0, 0 8px, 8px -8px, -8px 0; }
  svg { max-width: 100%; max-height: 85vh; width: auto; height: auto; }
</style></head><body>${svg}</body></html>`;
}

function joinPath(dir: string, name: string): string {
  const clean = name.trim().replace(/^\/+/, "");
  return dir ? `${dir}/${clean}` : clean;
}

export interface FileTreeProps {
  selected: Project;
  branch: string;
  branches: string[];
  branchSelectKey: number;
  onSwitchBranch: (next: string) => Promise<void>;
  dir: string;
  items: ProjectDirItem[];
  file: ProjectFile | null;
  draftPath: string;
  content: string;
  changes: ChangeMap;
  svgPreviewOn: boolean;
  setSvgPreviewOn: Dispatch<SetStateAction<boolean>>;
  setContent: (value: string) => void;
  setFile: Dispatch<SetStateAction<ProjectFile | null>>;
  setDraftPath: (value: string) => void;
  setChanges: Dispatch<SetStateAction<ChangeMap>>;
  fileGen: GenRef;
  loadTree: (project: Project, ref: string, path: string) => Promise<void>;
  setError: SetMessage;
  setCommitError: SetMessage;
  setCommitNotice: SetMessage;
}

/** 目录树 / 面包屑 / 文件打开与编辑器；草稿与删除标记由主视图持有。 */
export function FileTree({
  selected,
  branch,
  branches,
  branchSelectKey,
  onSwitchBranch,
  dir,
  items,
  file,
  draftPath,
  content,
  changes,
  svgPreviewOn,
  setSvgPreviewOn,
  setContent,
  setFile,
  setDraftPath,
  setChanges,
  fileGen,
  loadTree,
  setError,
  setCommitError,
  setCommitNotice,
}: FileTreeProps) {
  const confirm = useConfirm();
  const promptText = usePrompt();

  async function openDir(path: string) {
    try {
      setFile(null);
      await loadTree(selected, branch, path);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function openFile(path: string) {
    const gen = ++fileGen.current;
    try {
      const result = await api.projectFile(selected.id, branch, path);
      if (gen !== fileGen.current) return;
      if (!result.item) {
        setError("文件不存在");
        return;
      }
      const item = result.item;
      setFile(item);
      setDraftPath(item.path);
      const existing = changes[item.path];
      setContent(existing && existing.kind !== "delete" ? existing.content : item.content);
      // 重新打开文件即取消其删除标记（与原实现一致）；其余草稿保持不动，
      // base / baseOid 已在草稿里记录，编辑时兜底取本次读到的文件内容与 oid。
      if (existing?.kind === "delete") {
        setChanges((current) => {
          const rest = { ...current };
          delete rest[item.path];
          return rest;
        });
      }
      setError("");
    } catch (e) {
      if (gen !== fileGen.current) return;
      setError((e as Error).message);
    }
  }

  async function newFile() {
    const name = await promptText("新建文件（路径相对于当前目录）", {
      title: "新建文件",
      label: "文件路径",
      initial: "untitled.md",
      confirmLabel: "创建",
      validate: (value) => (value.trim() ? null : "请填写文件路径"),
    });
    if (name === null) return;
    const path = joinPath(dir, name);
    fileGen.current += 1;
    setFile(null);
    setDraftPath(path);
    const existing = changes[path];
    setContent(existing && existing.kind !== "delete" ? existing.content : "");
    // 取消该路径可能存在的删除标记；空的新建文件先不留痕，
    // 写入内容后由 normalizeChange 以 kind=add 记入草稿。
    if (existing?.kind === "delete") {
      setChanges((current) => {
        const rest = { ...current };
        delete rest[path];
        return rest;
      });
    }
    setError("");
  }

  async function removeFile() {
    if (!file) return;
    if (
      !(await confirm(`将 ${file.path} 标记为删除？提交项目时生效。`, {
        title: "删除文件",
        confirmLabel: "标记删除",
        danger: true,
      }))
    ) return;
    fileGen.current += 1;
    setChanges((current) => ({
      ...current,
      [file.path]: {
        path: file.path,
        kind: "delete",
        base: file.content,
        baseOid: file.oid,
        content: "",
      },
    }));
    setFile(null);
    setDraftPath("");
    setContent("");
    setCommitError("");
    setCommitNotice("文件已标记删除，等待项目提交");
  }

  async function renameFile() {
    if (!file) return;
    const source = file.path;
    const target = await promptText("重命名文件", {
      title: "重命名文件",
      label: "新路径",
      initial: source,
      confirmLabel: "重命名",
      validate: (value) => {
        const next = value.trim();
        if (!next) return "请填写新路径";
        if (next === source) return "路径没有变化";
        // 目标已存在于待提交草稿或当前目录的文件列表时，不能覆盖。
        if (changes[next]?.kind === "delete") return `目标路径已被标记删除：${next}`;
        if (Object.prototype.hasOwnProperty.call(changes, next)) {
          return `已存在待提交的文件：${next}`;
        }
        if (items.some((item) => !item.is_dir && item.path === next)) {
          return `目标路径已存在：${next}`;
        }
        return null;
      },
    });
    if (target === null) return;
    const next = target.trim();
    if (next === source) return;
    fileGen.current += 1;
    // 重命名 = 目标路径新增当前内容 + 源路径标记删除（与原实现语义一致）。
    setChanges((current) => ({
      ...current,
      [next]: { path: next, kind: "add", base: "", baseOid: "", content },
      [source]: {
        path: source,
        kind: "delete",
        base: file.content,
        baseOid: file.oid,
        content: "",
      },
    }));
    setFile(null);
    setDraftPath(next);
    setContent(content);
    setCommitError("");
    setCommitNotice("重命名已加入待提交，提交项目时生效");
  }

  const crumbs = dir ? dir.split("/") : [];
  const currentFormat = draftPath ? formatForPath(draftPath) : null;
  const isSvg = currentFormat === "svg";
  const workbenchClasses = `project-editor-workbench${isSvg && svgPreviewOn ? " with-preview" : ""}`;

  return (
    <div className="project-files-panel">
      <div className="row align file-toolbar">
        <label>
          分支
          <select
            key={`files-branch-${branchSelectKey}`}
            value={branch}
            onChange={(e) => void onSwitchBranch(e.target.value)}
          >
            {branches.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => void newFile()}>
          新建文件
        </button>
      </div>

      <div className="project-browser">
        <div className="project-files">
          <div className="project-crumbs">
            <button type="button" onClick={() => void openDir("")}>
              根目录
            </button>
            {crumbs.map((crumb, index) => {
              const path = crumbs.slice(0, index + 1).join("/");
              return (
                <button key={path} type="button" onClick={() => void openDir(path)}>
                  / {crumb}
                </button>
              );
            })}
          </div>
          <ul>
            {items.map((item) => (
              <li key={item.path}>
                <button
                  type="button"
                  className={file?.path === item.path ? "active" : ""}
                  onClick={() =>
                    item.is_dir ? void openDir(item.path) : void openFile(item.path)
                  }
                >
                  <span className={`project-file-name ${item.is_dir ? "is-dir" : "is-file"}`}>
                    <span className="file-glyph" aria-hidden="true">
                      {item.is_dir ? "▸" : "·"}
                    </span>
                    {item.name}
                  </span>
                  {!item.is_dir && <small>{item.size} B</small>}
                </button>
              </li>
            ))}
          </ul>
          {items.length === 0 && <p className="hint">空目录</p>}
        </div>

        <div className="project-editor">
          {draftPath ? (
            <div>
              <div className="editor-toolbar">
                <span className="mono">{draftPath}</span>
                <span className="editor-toolbar-right">
                  {Object.prototype.hasOwnProperty.call(changes, draftPath) && (
                    <span className="staged-badge">待提交</span>
                  )}
                  {currentFormat} · {content.length} 字符
                  {isSvg && (
                    <button
                      type="button"
                      className="preview-toggle"
                      onClick={() => setSvgPreviewOn((value) => !value)}
                    >
                      {svgPreviewOn ? "隐藏预览" : "预览"}
                    </button>
                  )}
                </span>
              </div>
              <div className={workbenchClasses}>
                <div className="project-editor-code">
                  <CodeEditor
                    value={content}
                    format={currentFormat ?? "markdown"}
                    onChange={(value) => {
                      setContent(value);
                      setChanges((current) => {
                        // 与编辑器同一套 normalizeChange 语义：改回服务端原文
                        // 就把草稿删掉，空的新建文件也不留痕。
                        // file 为 null 表示新建的还没落盘的文件（kind=add）。
                        const existing = current[draftPath];
                        const candidate: LocalChange = {
                          path: draftPath,
                          kind: existing?.kind ?? (file ? "modify" : "add"),
                          base: existing?.base ?? file?.content ?? "",
                          baseOid: existing?.baseOid ?? file?.oid ?? "",
                          content: value,
                        };
                        const normalized = normalizeChange(candidate);
                        const rest = { ...current };
                        if (normalized) rest[draftPath] = normalized;
                        else delete rest[draftPath];
                        return rest;
                      });
                    }}
                  />
                </div>
                {isSvg && svgPreviewOn && (
                  <div className="preview-pane svg-preview-pane">
                    <div className="preview-head">
                      <span>SVG 预览</span>
                    </div>
                    <iframe
                      className="preview-frame"
                      title="SVG 预览"
                      sandbox=""
                      srcDoc={svgPreviewDocument(content)}
                    />
                  </div>
                )}
              </div>
              <div className="row align editor-actions">
                {file && (
                  <>
                    <button type="button" onClick={() => void renameFile()}>
                      重命名
                    </button>
                    <button type="button" onClick={removeFile}>
                      标记删除
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => {
                    fileGen.current += 1;
                    setFile(null);
                    setDraftPath("");
                    setContent("");
                  }}
                >
                  关闭
                </button>
                <span className="hint">
                  文件修改不会立即提交；在右侧「项目提交」统一提交。
                </span>
              </div>
            </div>
          ) : (
            <div className="editor-empty">
              <span className="editor-empty-mark">⌁</span>
              <h4>选择一个文件</h4>
              <p>从左侧文件树打开文件，或新建一个文件开始编辑。</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}