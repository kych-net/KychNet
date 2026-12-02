import { useState, type FormEvent } from "react";
import type { EditorView } from "@codemirror/view";
import { editorPath, type ContentFormat, type ContentSummary } from "../../api";
import { CodeEditor } from "../../components/CodeEditor";
import { formatLabel, rendersHtml, supportsPreview } from "./helpers";
import { PreviewPane } from "./PreviewPane";

type Props = {
  slug: string;
  format: ContentFormat;
  body: string;
  head: string;
  published: boolean;
  contentLoading: boolean;
  busy: boolean;
  dirty: boolean;
  previewOn: boolean;
  items: ContentSummary[];
  onSlugChange: (value: string) => void;
  onFormatChange: (format: ContentFormat) => void;
  onBodyChange: (value: string) => void;
  onHeadChange: (value: string) => void;
  onPublishedChange: (value: boolean) => void;
  onPreviewToggle: () => void;
  onReset: () => void;
  onSave: (event: FormEvent) => void;
  onEdit: (item: ContentSummary) => void;
  onRemove: (id: string, label: string) => void;
};

/** 中栏编辑器：路径/格式表单 + CodeEditor + head 自定义 + 实时预览 + 全部内容清单。 */
export function EditorPane({
  slug,
  format,
  body,
  head,
  published,
  contentLoading,
  busy,
  dirty,
  previewOn,
  items,
  onSlugChange,
  onFormatChange,
  onBodyChange,
  onHeadChange,
  onPublishedChange,
  onPreviewToggle,
  onReset,
  onSave,
  onEdit,
  onRemove,
}: Props) {
  // 预览滚动同步需要 CodeMirror 的滚动容器，视图实例只在本栏内流转。
  const [editorView, setEditorView] = useState<EditorView | null>(null);
  const previewSupported = supportsPreview(format);

  return (
    <>
      <form id="content-editor-form" onSubmit={onSave}>
        <div className="row">
          <label>
            路径
            <input
              value={slug}
              onChange={(e) => onSlugChange(e.target.value)}
              placeholder="/xef/index 或 /reff/93df/l.html"
              required
            />
          </label>
          <label>
            格式
            <select value={format} onChange={(e) => onFormatChange(e.target.value as ContentFormat)}>
              <option value="markdown">Markdown</option>
              <option value="html">HTML</option>
              <option value="typst">Typst</option>
              <option value="wikidot">Wikidot</option>
              <option value="css">CSS</option>
              <option value="svg">SVG</option>
            </select>
          </label>
          <button type="button" onClick={() => onReset()} disabled={busy}>
            新建内容
          </button>
        </div>
        <p className="hint">
          目录主页必须写 <code>/eoe/index</code>，不再接受 <code>/eoe/</code>；普通页面用 <code>/reff/93df/l.html</code>。
          <code>.html/.md/.typ/.wj</code> 最终都输出同一个 <code>.html</code>，同一路径只保留一条内容。
          <code>/api</code> 是保留路径；<code>/index.html</code> 是主页，只能编辑不能删除。
          SVG 文件使用 <code>/media/xxx.svg</code> 路径和 SVG 格式，原样输出，不套页面模板。
          CSS 文件必须使用 <code>/css/xxx</code> 路径和 CSS 格式；页面正文最前面写
          <code>---</code>、<code>css: /css/xxx.css</code>、<code>---</code> 才会加载它。
        </p>
        <div className="editor-shell">
          <div className="editor-toolbar">
            <span>正文</span>
            <span className="editor-toolbar-right">
              {contentLoading && <span className="hint">加载正文…</span>}
              {formatLabel(format)} · {body.length} 字符
              {previewSupported && (
                <button
                  type="button"
                  className="preview-toggle"
                  onClick={onPreviewToggle}
                >
                  {previewOn ? "隐藏预览" : "实时预览"}
                </button>
              )}
              {/* 保存条常驻：任何宽度都不把保存入口藏进选项卡。 */}
              {dirty && <span className="unsaved-badge">未保存</span>}
              <button
                type="submit"
                form="content-editor-form"
                disabled={busy || contentLoading}
              >
                {busy ? "保存中…" : "保存"}
              </button>
            </span>
          </div>
          <div className={`editor-workbench ${previewOn && previewSupported ? "with-preview" : ""}`}>
            <div className="editor-pane">
              <CodeEditor value={body} format={format} onChange={onBodyChange} onViewReady={setEditorView} readOnly={contentLoading} />
              {rendersHtml(format) && (
                <details className="head-editor" open={head.trim() !== ""}>
                  <summary>
                    页面 &lt;head&gt; 自定义
                    <span className="hint">
                      {head.trim() ? `已设置 ${head.trim().length} 字符` : "未设置"}
                    </span>
                  </summary>
                  <p className="hint">
                    原样注入到 &lt;/head&gt; 之前，可写 meta、link、script 等标签；
                    只影响当前这一页。css / svg 类内容没有页面结构，不提供此项。
                  </p>
                  <textarea
                    className="head-editor-input"
                    value={head}
                    spellCheck={false}
                    placeholder={'<meta name="robots" content="noindex" />'}
                    onChange={(event) => onHeadChange(event.target.value)}
                  />
                </details>
              )}
            </div>
            <PreviewPane body={body} format={format} previewOn={previewOn} editorView={editorView} />
          </div>
        </div>
        <div className="row align">
          <label className="checkbox">
            <input
              type="checkbox"
              checked={published}
              onChange={(e) => onPublishedChange(e.target.checked)}
            />
            发布
          </label>
        </div>
      </form>

      {/* 全站清单默认收起：当前文件的版本历史由右栏 Git 区域承担。 */}
      <details className="contents-all">
        <summary>全部内容（{items.length}）· 编辑与删除</summary>
        <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>路径</th>
              <th>格式</th>
              <th>状态</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id}>
                <td className="mono small">{editorPath(item)}</td>
                <td>{item.format}</td>
                <td>{item.published ? "已发布" : "草稿"}</td>
                <td>
                  <button onClick={() => onEdit(item)}>编辑</button>
                  {item.slug === "index.html" ? (
                    <span className="hint"> 主页不可删除</span>
                  ) : (
                    <button onClick={() => onRemove(item.id, editorPath(item))}>删除</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </details>
    </>
  );
}