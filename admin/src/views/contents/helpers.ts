import type { ContentFormat } from "../../lib/api";

/** 把标题文本规范化，用于源码标题与预览标题的匹配。 */
export function normalizeHeading(text: string): string {
  return text
    .replace(/^#{1,6}\s+/, "")
    .replace(/[`*_~]/g, "")
    .trim();
}

export function formatLabel(format: ContentFormat): string {
  switch (format) {
    case "markdown":
      return "Markdown";
    case "html":
      return "HTML";
    case "typst":
      return "Typst";
    case "wikidot":
      return "Wikidot";
    case "css":
      return "CSS";
    case "svg":
      return "SVG";
  }
}

/// 会产出 HTML 页面的格式才支持自定义 <head>；css / svg 是静态资源，没有页面结构。
export function rendersHtml(format: ContentFormat): boolean {
  return (
    format === "markdown" || format === "html" || format === "wikidot" || format === "typst"
  );
}

/// 支持实时预览的格式；Typst / CSS 需保存后查看正式页面。
export function supportsPreview(format: ContentFormat): boolean {
  return (
    format === "markdown" || format === "html" || format === "wikidot" || format === "svg"
  );
}

export function stripPreviewHeader(body: string): string {
  const match = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match || !/^\s*(css|styles)\s*:/im.test(match[1])) {
    return body;
  }
  return body.slice(match[0].length);
}

export function previewDocument(html: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<!--
  预览 iframe 必须保留 allow-same-origin 才能由父页读 contentDocument 做滚动同步，
  因此改由 CSP 在文档内部封死注入面：默认拒绝一切资源与脚本，只放行预览所需的
  内联样式与图片。内容站正文里的 <script>、事件属性、外链 iframe/object 均不生效。
-->
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob: https: http:; media-src data: blob: https:; font-src data:;" />
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 1rem; color: #1a1a1a; background: #fff; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.7; }
  .preview-content { overflow-wrap: anywhere; }
  .preview-content img { max-width: 100%; height: auto; }
  .preview-content table { width: 100%; border-collapse: collapse; }
  .preview-content th, .preview-content td { border: 1px solid #ddd; padding: .4rem .55rem; text-align: left; }
  .preview-content pre { overflow-x: auto; padding: .8rem; background: #f6f7f9; border: 1px solid #e1e4e8; border-radius: 6px; }
  .preview-content blockquote { margin-left: 0; padding-left: .8rem; border-left: 3px solid #ddd; color: #555; }
  .preview-content .wiki-note { padding: .75rem 1rem; border-left: 4px solid #2f7d5c; background: #eef7f1; border-radius: 6px; }
  .preview-content .wj-code { display: block; margin: 1rem 0; border: 1px solid #ddd; border-radius: 6px; overflow: hidden; }
  .preview-content .wj-code-panel { display: flex; justify-content: space-between; padding: .3rem .65rem; background: #f6f7f9; border-bottom: 1px solid #ddd; font-size: .8rem; }
  .preview-content .wj-code pre { margin: 0; border: 0; border-radius: 0; }
  .preview-content .wj-collapsible { margin: 1rem 0; border: 1px solid #ddd; border-radius: 6px; }
  .preview-content .wj-collapsible-button { padding: .5rem .7rem; background: #f6f7f9; cursor: pointer; }
  .preview-content .wj-collapsible-content { padding: .65rem .8rem; }
  .preview-content .wj-footnote-ref-marker, .preview-content .wj-footnote-list-item-marker { color: #1f6feb; }
  .preview-content .wj-footnote-list { margin-top: 1.5rem; padding-top: .75rem; border-top: 1px solid #ddd; font-size: .9rem; }
  .preview-content .wj-math-ml { display: inline-block; }
  .preview-content math { font-family: inherit; font-size: 1.06em; }
  .preview-content math[display="block"] { display: block; margin: 1.3em 0; overflow-x: auto; text-align: center; }
</style>
</head>
<body><article class="preview-content">${html}</article></body>
</html>`;
}
