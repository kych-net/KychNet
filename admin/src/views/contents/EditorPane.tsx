import { useState } from "react";
import type { ContentFormat } from "../../lib/api";
import { CodeEditor } from "../projects/CodeEditor";
import { Badge, Btn, Ck, Inp, Lbl, Modal, Sel, Txt } from "../../ui/primitives";
import { EDITOR_FONT_SIZES, useEditorFontSize } from "../projects/hooks";
import { rendersHtml } from "./helpers";

type Props = {
  slug: string;
  format: ContentFormat;
  body: string;
  head: string;
  published: boolean;
  message: string;
  busy: boolean;
  dirty: boolean;
  draftError: string;
  saveError: string;
  previewSupported: boolean;
  previewOn: boolean;
  showPreviewToggle: boolean;
  onSlugChange: (value: string) => void;
  onFormatChange: (format: ContentFormat) => void;
  onBodyChange: (value: string) => void;
  onHeadChange: (value: string) => void;
  onPublishedChange: (value: boolean) => void;
  onMessageChange: (value: string) => void;
  onPreviewToggle: () => void;
  onOpenHistory: () => void;
  onReset: () => Promise<boolean>;
  onSave: () => void;
  onCursorLineChange: (line: number) => void;
};

export function EditorPane({
  slug, format, body, head, published, message, busy, dirty, draftError, saveError,
  previewSupported, previewOn, showPreviewToggle, onSlugChange, onFormatChange,
  onBodyChange, onHeadChange, onPublishedChange, onMessageChange, onPreviewToggle,
  onOpenHistory, onReset, onSave, onCursorLineChange,
}: Props) {
  const { fontSize, changeFontSize } = useEditorFontSize();
  const [settings, setSettings] = useState(false);
  return (
    <>
      <form className="ws-pane cnt-edit-form" onSubmit={event => { event.preventDefault(); onSave(); }}>
        <div className="cnt-titlebar">
          <h1>内容</h1>
          <Inp value={slug} onChange={event => onSlugChange(event.target.value)}
            placeholder="/路径/index.md" aria-label="内容路径" required />
          {showPreviewToggle && previewSupported && (
            <Btn onClick={onPreviewToggle} aria-expanded={previewOn}>{previewOn ? "隐藏预览" : "预览"}</Btn>
          )}
          <Btn onClick={() => setSettings(true)} aria-haspopup="dialog">更多</Btn>
        </div>
        <div className="cnt-editor">
          <CodeEditor value={body} format={format} onChange={onBodyChange}
            onCursorLineChange={onCursorLineChange} fontSize={fontSize} />
        </div>
        {(saveError || draftError) && (
          <div className="cnt-feedback" role="alert">
            {saveError && <div>保存失败：{saveError}</div>}
            {draftError && <div>{draftError}</div>}
          </div>
        )}
        <div className="cnt-savebar">
          <div className="cnt-save-status" role="status">
            <Badge tone={published ? "ok" : undefined}>{published ? (dirty ? "待发布" : "已发布") : "草稿"}</Badge>
            {dirty && <span className="cnt-unsaved">未保存</span>}
          </div>
          <Btn variant="primary" type="submit" disabled={busy}>
            {busy ? "保存中…" : published ? "保存并发布" : "保存草稿"}
          </Btn>
        </div>
      </form>
      <Modal open={settings} onClose={() => setSettings(false)} label="内容设置">
        <h2 className="modal-title">内容设置</h2>
        <div className="cnt-settings">
          <Lbl label="内容格式">
            <Sel value={format} onChange={event => onFormatChange(event.target.value as ContentFormat)}>
              <option value="markdown">Markdown</option>
              <option value="html">HTML</option>
              <option value="typst">Typst</option>
              <option value="wikidot">Wikidot</option>
              <option value="css">CSS</option>
              <option value="svg">SVG</option>
            </Sel>
          </Lbl>
          <Lbl label="编辑器字号">
            <Sel value={fontSize} onChange={event => changeFontSize(Number(event.target.value))}>
              {EDITOR_FONT_SIZES.map(size => <option key={size} value={size}>{size}px</option>)}
            </Sel>
          </Lbl>
          <Lbl label="版本说明（可选）">
            <Inp value={message} onChange={event => onMessageChange(event.target.value)} />
          </Lbl>
          <Ck label="保存时发布" checked={published} onChange={event => onPublishedChange(event.target.checked)} />
          {rendersHtml(format) && (
            <Lbl label="页面 <head> 自定义" hint="标签将插入当前页的 </head> 之前。">
              <Txt value={head} spellCheck={false} placeholder={'<meta name="robots" content="noindex" />'}
                onChange={event => onHeadChange(event.target.value)} />
            </Lbl>
          )}
          <details className="cnt-hint">
            <summary>路径与格式规则</summary>
            <p className="hint">
              目录主页使用 <code>/eoe/index</code>，普通页面使用 <code>/reff/93df/l.html</code>。
              <code>.html/.md/.typ/.wj</code> 均输出为 <code>.html</code>，同一输出路径只保留一条内容。
              <code>/api</code> 是保留路径，<code>/index.html</code> 主页可以编辑。
              SVG 使用 <code>/media/xxx.svg</code>，CSS 使用 <code>/css/xxx</code>。
              在页面的 front matter 中填写 <code>css: /css/xxx.css</code> 即可加载对应样式。
            </p>
          </details>
          <div className="cnt-settings-actions">
            <Btn onClick={() => { setSettings(false); onOpenHistory(); }}>版本历史</Btn>
            <Btn onClick={async () => { if (await onReset()) setSettings(false); }} disabled={busy}>新建内容</Btn>
            <Btn variant="primary" onClick={() => setSettings(false)}>完成</Btn>
          </div>
        </div>
      </Modal>
    </>
  );
}
