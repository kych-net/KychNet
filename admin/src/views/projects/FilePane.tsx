import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { CodeEditor, type EditorFormat } from "./CodeEditor";
import { Badge, Btn, EmptyState, Inp, Modal, Sel, Skeleton, Tabs, useConfirm, usePrompt, useToast } from "../../ui/primitives";
import { EDITOR_FONT_SIZES, useEditorFontSize, useMediaQuery, useSaveShortcut } from "./hooks";
import { normalizeChange, type LocalChange } from "../../lib/drafts";
import { useCommitProject } from "./CommitPanel";
import type { BusyLock, Workspace } from "./common";

function formatForPath(path: string): EditorFormat {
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
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
    case "ts":
    case "tsx":
      return "javascript";
    case "json":
    case "jsonc":
      return "json";
    case "rs":
      return "rust";
    case "yaml":
    case "yml":
      return "yaml";
    default:
      return "plain";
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

/** 文件页：左树内滚＋右编辑内滚；提交条固定在编辑 pane 底部。 */
export function FilePane({ ws, commitBusy }: { ws: Workspace; commitBusy: BusyLock }) {
  const confirm = useConfirm();
  const promptText = usePrompt();
  const toast = useToast();
  // 窄屏不并排 SVG 预览。
  const narrow = useMediaQuery("(max-width: 860px)");
  const [mobilePane, setMobilePane] = useState<"tree" | "editor">(ws.draftPath ? "editor" : "tree");
  const [fileOptions, setFileOptions] = useState(false);
  const [mobilePreview, setMobilePreview] = useState(false);
  const { commitProject } = useCommitProject(ws, commitBusy);
  const { file, draftPath, content, changes } = ws;
  useEffect(() => {
    if (draftPath) setMobilePane("editor");
  }, [draftPath]);
  const pendingCount = Object.keys(changes).length;
  const { fontSize, changeFontSize } = useEditorFontSize();

  // Ctrl/Cmd+S 提交待提交更改；提交中 / 无更改时忽略（仍拦下浏览器默认行为）。
  useSaveShortcut(() => void commitProject(), commitBusy.busy || pendingCount === 0);

  async function newFile() {
    const name = await promptText("新建文件（路径相对于当前目录）", {
      title: "新建文件",
      label: "文件路径",
      initial: "untitled.md",
      okLabel: "创建",
      validate: (value) => (value.trim() ? null : "请填写文件路径"),
    });
    if (name === null) return;
    const path = joinPath(ws.dir, name);
    ws.fileGen.current += 1;
    ws.setFile(null);
    ws.setDraftPath(path);
    const existing = changes[path];
    ws.setContent(existing && existing.kind !== "delete" ? existing.content : "");
    setMobilePane("editor");
    // 取消该路径可能存在的删除标记；空的新建文件先不留痕，
    // 写入内容后由 normalizeChange 以 kind=add 记入草稿。
    if (existing?.kind === "delete") {
      ws.setChanges((current) => {
        const rest = { ...current };
        delete rest[path];
        return rest;
      });
    }
  }

  async function removeFile() {
    if (!file) return;
    if (
      !(await confirm(`将 ${file.path} 标记为删除？提交项目时生效。`, {
        title: "删除文件",
        okLabel: "标记删除",
        danger: true,
      }))
    ) {
      return;
    }
    ws.fileGen.current += 1;
    ws.setChanges((current) => ({
      ...current,
      [file.path]: {
        path: file.path,
        kind: "delete",
        base: file.content,
        baseOid: file.oid,
        content: "",
      },
    }));
    ws.closeEditor();
    toast("文件已标记删除，等待项目提交", "info");
  }

  async function renameFile() {
    if (!file) return;
    const source = file.path;
    const target = await promptText("重命名文件", {
      title: "重命名文件",
      label: "新路径",
      initial: source,
      okLabel: "重命名",
      validate: (value) => {
        const next = value.trim();
        if (!next) return "请填写新路径";
        if (next === source) return "路径没有变化";
        // 目标已存在于待提交草稿或当前目录的文件列表时，不能覆盖。
        if (changes[next]?.kind === "delete") return `目标路径已被标记删除：${next}`;
        if (Object.prototype.hasOwnProperty.call(changes, next)) {
          return `已存在待提交的文件：${next}`;
        }
        if (ws.items.some((item) => !item.is_dir && item.path === next)) {
          return `目标路径已存在：${next}`;
        }
        return null;
      },
    });
    if (target === null) return;
    const next = target.trim();
    if (next === source) return;
    ws.fileGen.current += 1;
    // 重命名 = 目标路径新增当前内容 + 源路径标记删除。
    ws.setChanges((current) => ({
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
    ws.setFile(null);
    ws.setDraftPath(next);
    ws.setContent(content);
    toast("重命名已加入待提交，提交项目时生效", "info");
  }

  function closeCurrentEditor() {
    ws.closeEditor();
    setMobilePane("tree");
  }

  function onEdit(value: string) {
    ws.setContent(value);
    ws.setChanges((current) => {
      // 与编辑器同一套 normalizeChange 语义：改回服务端原文就把草稿删掉，
      // 空的新建文件也不留痕。file 为 null 表示新建的还没落盘的文件（kind=add）。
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
  }

  const crumbs = ws.dir ? ws.dir.split("/") : [];
  const currentFormat = draftPath ? formatForPath(draftPath) : null;
  const isSvg = currentFormat === "svg";
  const showPreview = isSvg && ws.svgPreviewOn && !narrow;

  const fileTools = (
    <>
      <Sel value={fontSize} onChange={event => changeFontSize(Number(event.target.value))}
        aria-label="编辑器字号" style={{ width: "auto" }}>
        {EDITOR_FONT_SIZES.map(size => <option key={size} value={size}>{size}px</option>)}
      </Sel>
      {isSvg && <Btn size="sm" variant="ghost" onClick={() => {
        if (narrow) {
          setFileOptions(false);
          setMobilePreview(true);
        } else {
          ws.setSvgPreviewOn(value => !value);
        }
      }}>
        {showPreview ? "隐藏预览" : "预览 SVG"}
      </Btn>}
      {file && <>
        <Btn size="sm" variant="ghost" onClick={() => { setFileOptions(false); void renameFile(); }}>重命名</Btn>
        <Btn size="sm" variant="danger" onClick={() => { setFileOptions(false); void removeFile(); }}>标记删除</Btn>
      </>}
      <Btn size="sm" onClick={() => { setFileOptions(false); closeCurrentEditor(); }}>关闭文件</Btn>
    </>
  );

  return (
    <div className="ws-split project-files" style={{ flex: 1, minHeight: 0 }}>
      {narrow && (
        <div style={{ gridColumn: "1 / -1" }}>
          <Tabs
            items={[{ key: "tree", label: "目录" }, { key: "editor", label: "编辑" }]}
            value={mobilePane}
            onChange={setMobilePane}
            label="文件工作区"
          />
        </div>
      )}
      {/* 左树：导航固定，文件列表内滚。 */}
      {(!narrow || mobilePane === "tree") && <div className="ws-pane">
        <div className="ws-bar">
          <strong>目录</strong>
          <Btn size="sm" style={{ marginLeft: "auto" }} onClick={() => void newFile()}>
            新建文件
          </Btn>
        </div>
        <div className="ws-bar">
          <Btn size="sm" variant="ghost" onClick={() => void ws.loadTree(ws.project, ws.branch, "")}>
            根目录
          </Btn>
          {crumbs.map((crumb, index) => {
            const path = crumbs.slice(0, index + 1).join("/");
            return (
              <Btn key={path} size="sm" variant="ghost" onClick={() => void ws.loadTree(ws.project, ws.branch, path)}>
                / {crumb}
              </Btn>
            );
          })}
        </div>
        <div className="ws-scroll">
          {ws.treeLoading && ws.items.length === 0 ? (
            <Skeleton rows={5} />
          ) : (
            <ul className="tree">
              {ws.items.map((item) => (
                <li key={item.path}>
                  <button
                    type="button"
                    className={`tree-item${file?.path === item.path ? " on" : ""}`}
                    onClick={() => {
                      if (item.is_dir) void ws.loadTree(ws.project, ws.branch, item.path);
                      else {
                        setMobilePane("editor");
                        void ws.openFile(item.path);
                      }
                    }}
                  >
                    <span aria-hidden="true" className="tree-arrow">{item.is_dir ? "▸" : "·"}</span>
                    <span className="tree-label">{item.name}</span>
                    {!item.is_dir && (
                      <small className="hint" style={{ marginLeft: "auto", flex: "none" }}>
                        {item.size} B
                      </small>
                    )}
                  </button>
                </li>
              ))}
              {ws.items.length === 0 && <p className="hint">空目录</p>}
            </ul>
          )}
        </div>
      </div>}

      {/* 右编辑：文件路径 / 操作固定顶部，编辑区内滚，提交条固定底部。 */}
      {(!narrow || mobilePane === "editor") && <div className="ws-pane">
        {draftPath ? (
          <>
            <div className="ws-bar">
              <span className="row-tight" style={{ minWidth: 0 }}>
                <code style={{ fontFamily: "var(--font-mono)", fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{draftPath}</code>
                {Object.prototype.hasOwnProperty.call(changes, draftPath) && (
                  <Badge tone="warn">待提交</Badge>
                )}
              </span>
              {narrow ? <Btn className="project-file-more" onClick={() => setFileOptions(true)} aria-haspopup="dialog">文件选项</Btn>
                : <span className="row-tight" style={{ marginLeft: "auto", flex: "none" }}>{fileTools}</span>}
            </div>
            {narrow && <>
              <Modal open={fileOptions} onClose={() => setFileOptions(false)} label="文件选项">
                <h2 className="modal-title">文件选项</h2>
                <p className="hint">{currentFormat} · {content.length} 字符</p>
                <div className="cnt-settings-actions">{fileTools}</div>
              </Modal>
              <Modal open={mobilePreview && isSvg} onClose={() => setMobilePreview(false)} label="SVG 预览">
                <iframe className="project-mobile-preview" title="SVG 预览" sandbox="" srcDoc={svgPreviewDocument(content)} />
                <div className="modal-acts"><Btn onClick={() => setMobilePreview(false)}>关闭</Btn></div>
              </Modal>
            </>}
            {showPreview ? (
              <div
                className="editor-split"
              >
                <div style={{ minWidth: 0, minHeight: 0, display: "grid" }}>
                  <CodeEditor value={content} format={currentFormat ?? "markdown"} onChange={onEdit} fontSize={fontSize} />
                </div>
                <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                  <div className="hint" style={{ fontSize: 12 }}>SVG 预览</div>
                  <iframe
                    title="SVG 预览"
                    sandbox=""
                    srcDoc={svgPreviewDocument(content)}
                    style={{
                      flex: 1,
                      minHeight: 320,
                      width: "100%",
                      border: "1px solid var(--border)",
                      borderRadius: "var(--r)",
                      background: "#fff",
                    }}
                  />
                </div>
              </div>
            ) : (
              <div className="editor-surface">
                <CodeEditor value={content} format={currentFormat ?? "markdown"} onChange={onEdit} fontSize={fontSize} />
              </div>
            )}
          </>
        ) : (
          <div className="editor-empty">
            <EmptyState
              title="选择一个文件"
              hint="从目录树打开文件，或新建一个文件开始编辑。"
              action={
                <Btn size="sm" onClick={() => void newFile()}>
                  新建文件
                </Btn>
              }
            />
          </div>
        )}
        {/* 固定 pane 底部的提交条：dirty Badge＋提交信息＋提交按钮，滚动长文件时始终可见。 */}
        <div className="ws-save" style={{ border: "1px solid var(--border)", borderRadius: "var(--r2)" }}>
          {pendingCount > 0 ? (
            <Badge tone="warn">{pendingCount} 个文件待提交</Badge>
          ) : (
            <Badge>没有待提交的更改</Badge>
          )}
          <span className="hint" style={{ flex: "none" }}>
            提交到 <code style={{ fontFamily: "var(--font-mono)" }}>{ws.branch}</code>
          </span>
          <Inp
            value={ws.commitMessage}
            onChange={(e) => ws.setCommitMessage(e.target.value)}
            placeholder="提交信息（可选，留空自动生成）"
            aria-label="提交信息"
            title="修改会存入本机草稿，在「更改」页或这里统一提交。"
          />
          {pendingCount > 0 && (
            <Btn size="sm" variant="ghost" onClick={() => ws.gotoTab("changes")}>
              更改明细
            </Btn>
          )}
          <Btn
            size="sm"
            variant="primary"
            onClick={() => void commitProject()}
            disabled={commitBusy.busy || pendingCount === 0}
          >
            {commitBusy.busy ? "提交中…" : `提交 ${pendingCount > 0 ? `${pendingCount} 个文件` : ""}`}
          </Btn>
        </div>
      </div>}
    </div>
  );
}
