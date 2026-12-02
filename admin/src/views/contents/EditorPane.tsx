import type { EditorView } from "@codemirror/view";
import type { ContentFormat } from "../../api";
import { CodeEditor } from "../../components/CodeEditor";
import { Badge } from "@shared/ui/surfaces";
import { Button, Checkbox, Field, Input, Select, Textarea } from "@shared/ui/controls";
import { EDITOR_FONT_SIZES, useEditorFontSize } from "../../hooks/useEditorFontSize";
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
};

/**
 * 中栏编辑 pane：顶部固定路径/格式/新建与版本说明行，
 * 中部内滚（CodeEditor 占满剩余高度 + hint/head 折叠），
 * 保存条固定在 pane 底部——任何滚动位置都可见。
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
}: Props) {
  const { fontSize, changeFontSize } = useEditorFontSize();
  return (
    <form
      className="k-pane kc-pane-card kc-fill"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <div className="k-pane-bar" style={{ alignItems: "flex-end" }}>
        <div className="k-grow" style={{ minWidth: 160 }}>
          <Field label="路径">
            <Input
              value={slug}
              onChange={(event) => onSlugChange(event.target.value)}
              placeholder="/xef/index 或 /reff/93df/l.html"
              required
            />
          </Field>
        </div>
        <Field label="格式">
          <Select
            value={format}
            onChange={(event) => onFormatChange(event.target.value as ContentFormat)}
          >
            <option value="markdown">Markdown</option>
            <option value="html">HTML</option>
            <option value="typst">Typst</option>
            <option value="wikidot">Wikidot</option>
            <option value="css">CSS</option>
            <option value="svg">SVG</option>
          </Select>
        </Field>
        <Button onClick={onReset} disabled={busy}>
          新建内容
        </Button>
      </div>
      <div className="k-pane-bar" style={{ alignItems: "flex-end" }}>
        <div className="k-grow" style={{ minWidth: 160 }}>
          <Field label="版本说明" hint="可选，保存时记入版本历史">
            <Input
              value={message}
              onChange={(event) => onMessageChange(event.target.value)}
              placeholder="描述本次修改"
            />
          </Field>
        </div>
        <Button size="sm" variant="ghost" onClick={onOpenHistory}>
          版本历史
        </Button>
      </div>

      <div className="k-scroll k-scroll-y kc-edit-body">
        <details className="kc-hint">
          <summary>路径与格式规则</summary>
          <p className="k-small k-muted">
            目录主页必须写 <code>/eoe/index</code>，不再接受 <code>/eoe/</code>；普通页面用{" "}
            <code>/reff/93df/l.html</code>。<code>.html/.md/.typ/.wj</code> 最终都输出同一个{" "}
            <code>.html</code>，同一路径只保留一条内容。<code>/api</code> 是保留路径；
            <code>/index.html</code> 是主页，只能编辑不能删除。SVG 文件使用{" "}
            <code>/media/xxx.svg</code> 路径和 SVG 格式，原样输出，不套页面模板。CSS 文件必须使用{" "}
            <code>/css/xxx</code> 路径和 CSS 格式；页面正文最前面写 <code>---</code>、
            <code>css: /css/xxx.css</code>、<code>---</code> 才会加载它。
          </p>
        </details>

        <div className="kc-editor">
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
          <details className="kc-head" open={head.trim() !== ""}>
            <summary>
              页面 &lt;head&gt; 自定义{" "}
              <span className="k-xs k-faint">
                {head.trim() ? `已设置 ${head.trim().length} 字符` : "未设置"}
              </span>
            </summary>
            <p className="k-small k-muted">
              原样注入到 &lt;/head&gt; 之前，可写 meta、link、script 等标签；只影响当前这一页。
              css / svg 类内容没有页面结构，不提供此项。
            </p>
            <Textarea
              value={head}
              spellCheck={false}
              placeholder={'<meta name="robots" content="noindex" />'}
              onChange={(event) => onHeadChange(event.target.value)}
            />
          </details>
        )}
      </div>

      {/* 保存条固定在 pane 底部：任何宽度、任何滚动位置都不把保存入口藏起来。 */}
      <div className="k-pane-bar kc-savebar k-spread">
        <div className="k-row-tight">
          {dirty && <Badge tone="warn">未保存</Badge>}
          {contentLoading && <Badge tone="accent">加载正文…</Badge>}
          <span className="k-xs k-faint">
            {formatLabel(format)} · {body.length} 字符
          </span>
        </div>
        <div className="k-row-tight">
          <Select
            value={fontSize}
            onChange={(event) => changeFontSize(Number(event.target.value))}
            aria-label="编辑器字号"
            title="编辑器字号"
            style={{ width: "auto", padding: "4px 6px", fontSize: "var(--k-font-sm)" }}
          >
            {EDITOR_FONT_SIZES.map((size) => (
              <option key={size} value={size}>{size}px</option>
            ))}
          </Select>
          <Checkbox
            label="发布"
            checked={published}
            onChange={(event) => onPublishedChange(event.target.checked)}
          />
          {previewSupported && showPreviewToggle && (
            <Button size="sm" variant="ghost" onClick={onPreviewToggle}>
              {previewOn ? "隐藏预览" : "实时预览"}
            </Button>
          )}
          <Button variant="primary" type="submit" disabled={busy || contentLoading}>
            {busy ? "保存中…" : "保存"}
          </Button>
        </div>
      </div>
    </form>
  );
}