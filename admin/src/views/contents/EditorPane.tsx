import type { EditorView } from "@codemirror/view";
import type { ReactNode } from "react";
import type { ContentFormat } from "../../lib/api";
import { CodeEditor } from "../projects/CodeEditor";
import { Badge, Btn, Ck, Inp, Sel, Txt } from "../../ui/primitives";
import { EDITOR_FONT_SIZES, useEditorFontSize } from "../contentsSession";
import { formatLabel, rendersHtml } from "./helpers";

type Props = {
  slug: string;
  format: ContentFormat;
  body: string;
  head: string;
  published: boolean;
  message: string;
  contentLoading: boolean;
  busy: boolean;
  dirty: boolean;
  previewSupported: boolean;
  previewOn: boolean;
  /** 窄屏用选项卡切预览，不显示开关按钮。 */
  showPreviewToggle: boolean;
  onSlugChange: (value: string) => void;
  onFormatChange: (format: ContentFormat) => void;
  onBodyChange: (value: string) => void;
  onHeadChange: (value: string) => void;
  onPublishedChange: (value: boolean) => void;
  onMessageChange: (value: string) => void;
  onPreviewToggle: () => void;
  onOpenHistory: () => void;
  onReset: () => void;
  onSave: () => void;
  onViewReady: (view: EditorView | null) => void;
  /** 合入顶部元数据行右侧的扩展节点（窄屏时放内容树/编辑/预览选项卡）。 */
  headerExtra?: ReactNode;
};

/**
 * 中栏编辑 pane（编辑器最大化布局）：
 * 顶部一行元数据（路径/格式/新建 + 工具行），中部 CodeEditor 撑满剩余高度，
 * 保存条固定在 pane 底部并一行收纳版本说明 / 状态 / 发布 / 保存。
 */
export function EditorPane({
  slug,
  format,
  body,
  head,
  published,
  message,
  contentLoading,
  busy,
  dirty,
  previewSupported,
  previewOn,
  showPreviewToggle,
  onSlugChange,
  onFormatChange,
  onBodyChange,
  onHeadChange,
  onPublishedChange,
  onMessageChange,
  onPreviewToggle,
  onOpenHistory,
  onReset,
  onSave,
  onViewReady,
  headerExtra,
}: Props) {
  const { fontSize, changeFontSize } = useEditorFontSize();
  return (
    <form
      className="ws-pane"
      style={{ gap: 0, background: "var(--panel)", border: "1px solid var(--border)", borderRadius: "var(--r2)", overflow: "hidden" }}
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      {/* 元数据收成一行：路径撑满剩余宽度，label 全部隐藏（aria-label 代替）。 */}
      <div className="ws-bar" style={{ padding: "10px 12px", borderBottom: "1px solid var(--border)" }}>
        <Inp
          style={{ flex: 1, minWidth: 120 }}
          value={slug}
          onChange={(event) => onSlugChange(event.target.value)}
          placeholder="/xef/index 或 /reff/93df/l.html"
          aria-label="内容路径"
          required
        />
        <Sel
          value={format}
          onChange={(event) => onFormatChange(event.target.value as ContentFormat)}
          aria-label="内容格式"
          title="内容格式"
          style={{ width: "auto", flex: "none" }}
        >
          <option value="markdown">Markdown</option>
          <option value="html">HTML</option>
          <option value="typst">Typst</option>
          <option value="wikidot">Wikidot</option>
          <option value="css">CSS</option>
          <option value="svg">SVG</option>
        </Sel>
        <Btn onClick={onReset} disabled={busy} title="清空表单，新建内容">
          新建
        </Btn>
        <Sel
          value={fontSize}
          onChange={(event) => changeFontSize(Number(event.target.value))}
          aria-label="编辑器字号"
          title="编辑器字号"
          style={{ width: "auto", flex: "none" }}
        >
          {EDITOR_FONT_SIZES.map((size) => (
            <option key={size} value={size}>{size}px</option>
          ))}
        </Sel>
        <Btn size="sm" variant="ghost" onClick={onOpenHistory} title="版本历史">
          历史
        </Btn>
        {previewSupported && showPreviewToggle && (
          <Btn size="sm" variant="ghost" onClick={onPreviewToggle}>
            {previewOn ? "隐藏预览" : "实时预览"}
          </Btn>
        )}
        {headerExtra}
      </div>

      {/* 编辑区自动填满剩余高度；hint / head 折叠默认，展开过高时独立内滚。 */}
      <div className="ws-scroll" style={{ display: "flex", flexDirection: "column" }}>
        <details className="cnt-hint">
          <summary>路径与格式规则</summary>
          <p className="hint">
            目录主页必须写 <code>/eoe/index</code>，不再接受 <code>/eoe/</code>；普通页面用{" "}
            <code>/reff/93df/l.html</code>。<code>.html/.md/.typ/.wj</code> 最终都输出同一个{" "}
            <code>.html</code>，同一路径只保留一条内容。<code>/api</code> 是保留路径；
            <code>/index.html</code> 是主页，只能编辑不能删除。SVG 文件使用{" "}
            <code>/media/xxx.svg</code> 路径和 SVG 格式，原样输出，不套页面模板。CSS 文件必须使用{" "}
            <code>/css/xxx</code> 路径和 CSS 格式；页面正文最前面写 <code>---</code>、
            <code>css: /css/xxx.css</code>、<code>---</code> 才会加载它。
          </p>
        </details>

        <div className="cnt-editor">
          <CodeEditor
            value={body}
            format={format}
            onChange={onBodyChange}
            onViewReady={onViewReady}
            fontSize={fontSize}
            readOnly={contentLoading}
          />
        </div>

        {rendersHtml(format) && (
          <details className="cnt-hint">
            <summary>
              页面 &lt;head&gt; 自定义{" "}
              <span style={{ color: "var(--faint)", fontSize: 12 }}>
                {head.trim() ? `已设置 ${head.trim().length} 字符` : "未设置"}
              </span>
            </summary>
            <p className="hint">
              原样注入到 &lt;/head&gt; 之前，可写 meta、link、script 等标签；只影响当前这一页。
              css / svg 类内容没有页面结构，不提供此项。
            </p>
            <Txt
              value={head}
              spellCheck={false}
              placeholder={'<meta name="robots" content="noindex" />'}
              onChange={(event) => onHeadChange(event.target.value)}
            />
          </details>
        )}
      </div>

      {/* 保存条固定在 pane 底部并收成一行：版本说明 / 状态徽章 / 发布 / 保存。 */}
      <div className="ws-save">
        <Inp
          value={message}
          onChange={(event) => onMessageChange(event.target.value)}
          placeholder="版本说明（可选）"
          aria-label="版本说明"
        />
        <span className="row-tight">
          {dirty && <Badge tone="warn">未保存</Badge>}
          {contentLoading && <Badge tone="accent">加载正文…</Badge>}
          <span className="hint" style={{ flex: "none" }}>
            {formatLabel(format)} · {body.length} 字符
          </span>
        </span>
        <span className="row-tight" style={{ flex: "none" }}>
          <Ck
            label="发布"
            checked={published}
            onChange={(event) => onPublishedChange(event.target.checked)}
          />
          <Btn variant="primary" type="submit" disabled={busy || contentLoading}>
            {busy ? "保存中…" : "保存"}
          </Btn>
        </span>
      </div>
    </form>
  );
}
