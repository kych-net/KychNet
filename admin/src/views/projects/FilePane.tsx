import { api, type ContentFormat } from "../../api";
import { CodeEditor } from "../../components/CodeEditor";
import { useConfirm, usePrompt } from "@shared/ui/ConfirmProvider";
import { useToast } from "@shared/ui/Toast";
import { useMediaQuery } from "@shared/hooks/useMediaQuery";
import { normalizeChange, type LocalChange } from "@shared/lib/drafts";
import { Button, Input, Select } from "@shared/ui/controls";
import { Badge, EmptyState, Skeleton } from "@shared/ui/surfaces";
import { EDITOR_FONT_SIZES, useEditorFontSize } from "../../hooks/useEditorFontSize";
import { useSaveShortcut } from "../../hooks/useSaveShortcut";
import { useCommitProject } from "./CommitPanel";
import type { BusyLock, Workspace } from "./common";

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

/** 文件页：k-split 左树内滚＋右编辑内滚；提交条固定在编辑 pane 底部。 */
export function FilePane({ ws, commitBusy }: { ws: Workspace; commitBusy: BusyLock }) {
  const confirm = useConfirm();
  const promptText = usePrompt();
  const toast = useToast();
  // 与 k-split 的单列断点一致：窄屏不并排 SVG 预览。
  const narrow = useMediaQuery("(max-width: 860px)");
  const { commitProject } = useCommitProject(ws, commitBusy);
  const { file, draftPath, content, changes } = ws;
  const pendingCount = Object.keys(changes).length;
  const { fontSize, changeFontSize } = useEditorFontSize();

  // Ctrl/Cmd+S 提交待提交更改；提交中 / 无更改时忽略（仍拦下浏览器默认行为）。
  useSaveShortcut(() => void commitProject(), commitBusy.busy || pendingCount === 0);

  async function newFile() {
    const name = await promptText("新建文件（路径相对于当前目录）", {
      title: "新建文件",
      label: "文件路径",
      initial: "untitled.md",
      confirmLabel: "创建",
      validate: (value) => (value.trim() ? null : "请填写文件路径"),
    });
    if (name === null) return;
    const path = joinPath(ws.dir, name);
    ws.fileGen.current += 1;
    ws.setFile(null);
    ws.setDraftPath(path);
    const existing = changes[path];
    ws.setContent(existing && existing.kind !== "delete" ? existing.content : "");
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
        confirmLabel: "标记删除",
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

  return (
    <div className="k-split">
      {/* 左树：导航固定，文件列表内滚。 */}
      <div className="k-pane">
        <div className="k-pane-bar">
          <strong>目录</strong>
          <span className="k-grow" />
          <Button size="sm" onClick={() => void newFile()}>
            新建文件
          </Button>
        </div>
        <div className="k-pane-bar">
          <Button size="sm" variant="ghost" onClick={() => void ws.loadTree(ws.project, ws.branch, "")}>
            根目录
          </Button>
          {crumbs.map((crumb, index) => {
            const path = crumbs.slice(0, index + 1).join("/");
            return (
              <Button key={path} size="sm" variant="ghost" onClick={() => void ws.loadTree(ws.project, ws.branch, path)}>
                / {crumb}
              </Button>
            );
          })}
        </div>
        <div className="k-scroll k-scroll-y">
          {ws.treeLoading && ws.items.length === 0 ? (
            <Skeleton rows={5} />
          ) : (
            <div className="k-stack" style={{ gap: 2 }}>
              {ws.items.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  className={`k-nav-item${file?.path === item.path ? " k-nav-item-active" : ""}`}
                  onClick={() =>
                    item.is_dir ? void ws.loadTree(ws.project, ws.branch, item.path) : void ws.openFile(item.path)
                  }
                >
                  <span aria-hidden="true">{item.is_dir ? "▸" : "·"}</span>
                  <span className="k-truncate">{item.name}</span>
                  {!item.is_dir && (
                    <small className="k-faint k-xs" style={{ marginLeft: "auto" }}>
                      {item.size} B
                    </small>
                  )}
                </button>
              ))}
              {ws.items.length === 0 && <p className="k-muted k-small">空目录</p>}
            </div>
          )}
        </div>
      </div>

      {/* 右编辑：文件路径 / 操作固定顶部，编辑区内滚，提交条固定底部。 */}
      <div className="k-pane">
        {draftPath ? (
          <>
            <div className="k-pane-bar">
              <span className="k-row-tight" style={{ minWidth: 0 }}>
                <code className="k-small k-truncate">{draftPath}</code>
                {Object.prototype.hasOwnProperty.call(changes, draftPath) && (
                  <Badge tone="warn">待提交</Badge>
                )}
              </span>
              <span className="k-grow" />
              <span className="k-row-tight k-xs k-muted">
                {currentFormat} · {content.length} 字符
                <Select
                  value={fontSize}
                  onChange={(event) => changeFontSize(Number(event.target.value))}
                  aria-label="编辑器字号"
                  title="编辑器字号"
                  style={{ width: "auto", padding: "2px 6px", fontSize: "var(--k-font-sm)" }}
                >
                  {EDITOR_FONT_SIZES.map((size) => (
                    <option key={size} value={size}>{size}px</option>
                  ))}
                </Select>
                {isSvg && (
                  <Button size="sm" variant="ghost" onClick={() => ws.setSvgPreviewOn((value) => !value)}>
                    {ws.svgPreviewOn ? "隐藏预览" : "预览"}
                  </Button>
                )}
                {file && (
                  <>
                    <Button size="sm" variant="ghost" onClick={() => void renameFile()}>
                      重命名
                    </Button>
                    <Button size="sm" variant="ghost" className="k-danger-text" onClick={() => void removeFile()}>
                      标记删除
                    </Button>
                  </>
                )}
                <Button size="sm" variant="ghost" onClick={ws.closeEditor}>
                  关闭
                </Button>
              </span>
            </div>
            <div className="k-scroll">
              {showPreview ? (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
                    gap: "var(--k-space-3)",
                    height: "100%",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <CodeEditor value={content} format={currentFormat ?? "markdown"} onChange={onEdit} fontSize={fontSize} />
                  </div>
                  <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                    <div className="k-xs k-muted">SVG 预览</div>
                    <iframe
                      title="SVG 预览"
                      sandbox=""
                      srcDoc={svgPreviewDocument(content)}
                      style={{
                        flex: 1,
                        minHeight: 320,
                        width: "100%",
                        border: "1px solid var(--k-border)",
                        borderRadius: "var(--k-r-md)",
                        background: "#fff",
                      }}
                    />
                  </div>
                </div>
              ) : (
                <CodeEditor value={content} format={currentFormat ?? "markdown"} onChange={onEdit} fontSize={fontSize} />
              )}
            </div>
          </>
        ) : (
          <div className="k-scroll">
            <EmptyState
              title="选择一个文件"
              hint="从目录树打开文件，或新建一个文件开始编辑。"
              action={
                <Button size="sm" onClick={() => void newFile()}>
                  新建文件
                </Button>
              }
            />
          </div>
        )}
        {/* 固定 pane 底部的提交条：dirty Badge＋提交信息＋提交按钮，滚动长文件时始终可见。 */}
        <div
          className="k-pane-bar"
          style={{ borderTop: "1px solid var(--k-border)", paddingTop: "var(--k-space-2)" }}
        >
          {pendingCount > 0 ? (
            <Badge tone="warn">{pendingCount} 个文件待提交</Badge>
          ) : (
            <Badge>没有待提交的更改</Badge>
          )}
          <span className="k-muted k-small">
            提交到 <code>{ws.branch}</code>
          </span>
          <Input
            value={ws.commitMessage}
            onChange={(e) => ws.setCommitMessage(e.target.value)}
            placeholder="提交信息（可选，留空自动生成）"
            aria-label="提交信息"
            title="修改会存入本机草稿，在「更改」页或这里统一提交。"
            style={{ flex: 1, minWidth: 140 }}
          />
          {pendingCount > 0 && (
            <Button size="sm" variant="ghost" onClick={() => ws.gotoTab("changes")}>
              更改明细
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            onClick={() => void commitProject()}
            disabled={commitBusy.busy || pendingCount === 0}
          >
            {commitBusy.busy ? "提交中…" : `提交 ${pendingCount > 0 ? `${pendingCount} 个文件` : ""}`}
          </Button>
        </div>
      </div>
    </div>
  );
}