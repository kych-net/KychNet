import { useEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { marked } from "marked";
import { api, type ContentFormat } from "../../api";
import { normalizeHeading, previewDocument, stripPreviewHeader, supportsPreview } from "./helpers";

type Props = {
  body: string;
  format: ContentFormat;
  previewOn: boolean;
  editorView: EditorView | null;
};

/** 实时预览面板：防抖渲染 + 编辑器→预览滚动同步。始终挂载，previewOn 只控制呈现。 */
export function PreviewPane({ body, format, previewOn, editorView }: Props) {
  const [previewHtml, setPreviewHtml] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewFrameRef = useRef<HTMLIFrameElement | null>(null);
  const previewSupported = supportsPreview(format);

  useEffect(() => {
    if (!previewOn || !previewSupported) {
      setPreviewHtml("");
      setPreviewError("");
      setPreviewLoading(false);
      return;
    }
    // SVG 直接交给 iframe；Markdown 和 HTML 用浏览器端渲染，不走 API。
    if (format === "svg") {
      setPreviewHtml(body);
      setPreviewError("");
      setPreviewLoading(false);
      return;
    }
    if (format === "html" || format === "markdown") {
      // 长文档逐字符解析会拖慢输入：延迟一小段时间再渲染，
      // 期间用户继续打字就取消上一次。
      let cancelled = false;
      const timer = window.setTimeout(async () => {
        if (cancelled) return;
        try {
          const source = stripPreviewHeader(body);
          let html: string;
          if (format === "html") {
            html = source;
          } else if (/\$|\\\(|\\\[/.test(source)) {
            // 只有正文里出现公式标记时才加载 Temml：转换器约 200 KB，
            // 不写公式的用户不必为它买单。转换结果仍是 MathML，与线上一致。
            const { embedLatexMath } = await import("../../components/markdownMath");
            if (cancelled) return;
            html = marked.parse(embedLatexMath(source), {
              async: false,
              gfm: true,
              breaks: false,
            }) as string;
          } else {
            html = marked.parse(source, {
              async: false,
              gfm: true,
              breaks: false,
            }) as string;
          }
          if (cancelled) return;
          setPreviewHtml(html);
          setPreviewError("");
        } catch (e) {
          if (cancelled) return;
          setPreviewHtml("");
          setPreviewError((e as Error).message);
        }
        if (!cancelled) setPreviewLoading(false);
      }, 200);
      setPreviewLoading(true);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }

    // Wikidot 需要 ftml，走服务端预览，并做防抖。
    let cancelled = false;
    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      api
        .previewContent(format, body)
        .then((result) => {
          if (!cancelled) {
            setPreviewHtml(result.html);
            setPreviewError("");
          }
        })
        .catch((e) => {
          if (!cancelled) {
            setPreviewHtml("");
            setPreviewError((e as Error).message);
          }
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [body, format, previewOn, previewSupported]);

  // 编辑器 → 预览的滚动同步：按滚动比例映射（两侧排版高度不同，按比例误差最小）。
  // 预览 iframe 每次重新渲染都会重新加载，load 时按当前编辑器位置再对齐一次。
  useEffect(() => {
    if (!previewOn || !editorView) return;
    const view = editorView;
    const scroller = view.scrollDOM;
    const frame = previewFrameRef.current;
    let raf = 0;

    // 源码行与渲染后高度不成比例，纯比例滚动在长文里会偏；只取最近两个标题
    // 插值又会在跨节时跳一下。这里用「全部标题」建一张 行号 → 预览纵坐标 的
    // 分段线性映射：映射在节点处连续，滚动时预览不会跳。
    let lineMap: { lines: number[]; ys: number[] } | null = null;

    const buildLineMap = (doc: Document) => {
      const nodes = Array.from(doc.querySelectorAll("h1,h2,h3,h4,h5,h6"));
      if (!nodes.length) return null;
      const src = view.state.doc;
      const scrollTop = doc.documentElement.scrollTop;
      const lines: number[] = [];
      const ys: number[] = [];
      let cursor = 0;
      for (let n = 1; n <= src.lines; n++) {
        const text = src.line(n).text;
        if (!/^#{1,6}\s+\S/.test(text)) continue;
        const label = normalizeHeading(text);
        // 按顺序匹配，重复标题也不会错位
        for (let i = cursor; i < nodes.length; i++) {
          if (normalizeHeading(nodes[i].textContent ?? "") === label) {
            lines.push(n);
            ys.push(nodes[i].getBoundingClientRect().top + scrollTop);
            cursor = i + 1;
            break;
          }
        }
      }
      return lines.length >= 2 ? { lines, ys } : null;
    };

    const previewYForLine = (doc: Document, map: { lines: number[]; ys: number[] }, line: number): number => {
      const { lines, ys } = map;
      const last = lines.length - 1;
      const root = doc.documentElement;
      const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight);
      if (line <= lines[0]) {
        const t = lines[0] > 1 ? (line - 1) / (lines[0] - 1) : 0;
        return Math.max(0, ys[0]) * Math.min(1, Math.max(0, t));
      }
      if (line >= lines[last]) {
        const total = Math.max(1, view.state.doc.lines - lines[last]);
        const t = Math.min(1, Math.max(0, (line - lines[last]) / total));
        const endY = Math.max(maxScroll, ys[last]);
        return ys[last] + (endY - ys[last]) * t;
      }
      for (let i = 0; i < last; i++) {
        if (line >= lines[i] && line <= lines[i + 1]) {
          const t = (line - lines[i]) / (lines[i + 1] - lines[i]);
          return ys[i] + (ys[i + 1] - ys[i]) * t;
        }
      }
      return ys[0];
    };

    const applyPreviewScroll = () => {
      const doc = frame?.contentDocument;
      if (!doc) return;
      const editorMax = scroller.scrollHeight - scroller.clientHeight;
      if (editorMax <= 0) return;

      const topLine = view.state.doc.lineAt(view.viewport.from).number;
      const map = lineMap ?? buildLineMap(doc);
      if (map) {
        lineMap = map;
        frame?.contentWindow?.scrollTo(0, Math.round(previewYForLine(doc, map, topLine)));
        return;
      }

      // 没有标题可用时退回整体比例
      const ratio = Math.min(1, Math.max(0, scroller.scrollTop / editorMax));
      const root = doc.documentElement;
      const previewMax = root.scrollHeight - root.clientHeight;
      if (previewMax <= 0) return;
      frame?.contentWindow?.scrollTo(0, Math.round(ratio * previewMax));
    };


    const onScroll = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        applyPreviewScroll();
      });
    };

    scroller.addEventListener("scroll", onScroll, { passive: true });
    const onLoad = () => {
      lineMap = null;
      applyPreviewScroll();
    };
    frame?.addEventListener("load", onLoad);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      frame?.removeEventListener("load", onLoad);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [previewOn, editorView, previewHtml]);

  if (!previewOn) return null;
  if (!previewSupported) {
    return (
      <div className="preview-empty">
        实时预览目前支持 Markdown、HTML 和 Wikidot；Typst / CSS 请保存后查看正式页面。
      </div>
    );
  }
  return (
    <div className="preview-pane">
      <div className="preview-head">
        <span>预览</span>
        {previewLoading && <span>渲染中…</span>}
      </div>
      {previewError ? (
        <p className="error preview-error">{previewError}</p>
      ) : (
        <iframe
          ref={previewFrameRef}
          className="preview-frame"
          title="内容预览"
          sandbox="allow-same-origin"
          srcDoc={previewDocument(previewHtml)}
        />
      )}
    </div>
  );
}