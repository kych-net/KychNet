import { useEffect, useRef, useState } from "react";
import { marked } from "marked";
import { api, type ContentFormat } from "../../lib/api";
import { Badge, Btn, EmptyState, ErrorState } from "../../ui/primitives";
import { formatLabel, normalizeHeading, previewDocument, stripPreviewHeader, supportsPreview } from "./helpers";

type Props = {
  body: string;
  active?: boolean;
  format: ContentFormat;
  /** 源码光标所在行；预览只在该行变化时跟随，不接管用户手动滚动。 */
  cursorLine: number;
  /** 预览作为第三栏 / Dialog 时提供关闭入口；窄屏选项卡不需要。 */
  onClose?: () => void;
};

/** 实时预览 pane：防抖渲染 + 按源码光标位置同步预览。只在需要时挂载。 */
export function PreviewPane({ body, format, cursorLine, onClose, active = true }: Props) {
  const [previewHtml, setPreviewHtml] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const previewSupported = supportsPreview(format);

  const rendered = useRef<{ body: string; format: ContentFormat }>();
  useEffect(() => {
    if (!active || !previewSupported || (rendered.current?.body === body && rendered.current.format === format)) return;
    rendered.current = undefined;
    // SVG 直接交给 iframe；Markdown 和 HTML 用浏览器端渲染，不走 API。
    if (format === "svg") {
      rendered.current = { body, format };
      setPreviewHtml(body);
      setPreviewError("");
      setPreviewLoading(false);
      return;
    }
    if (format === "html" || format === "markdown") {
      // 长文档逐字符解析会拖慢输入：延迟一小段时间再渲染，期间继续打字就取消上一次。
      let cancelled = false;
      const timer = window.setTimeout(async () => {
        if (cancelled) return;
        try {
          const source = stripPreviewHeader(body);
          let html: string;
          if (format === "html") {
            html = source;
          } else if (/\$|\\\(|\\\[/.test(source)) {
            // 只有正文出现公式标记时才加载 Temml（约 200 KB），结果仍是 MathML，与线上一致。
            const { embedLatexMath } = await import("../../lib/markdownMath");
            if (cancelled) return;
            html = marked.parse(embedLatexMath(source), { async: false, gfm: true, breaks: false }) as string;
          } else {
            html = marked.parse(source, { async: false, gfm: true, breaks: false }) as string;
          }
          if (cancelled) return;
          rendered.current = { body, format };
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
            rendered.current = { body, format };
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
  }, [active, body, format, previewSupported]);

  // 源码光标行 → 预览纵坐标。只监听光标行与预览内容变化，不监听编辑器滚动，
  // 因此用户可以自由浏览预览，不会被源码滚动位置抢走。
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    let raf = 0;
    let observer: ResizeObserver | null = null;
    let lineMap: { lines: number[]; ys: number[] } | null = null;
    const sourceLines = body.split(/\r?\n/);

    const sourceHeading = (text: string): string | null => {
      let value: string | null = null;
      if (format === "markdown") {
        const match = text.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
        value = match?.[1] ?? null;
      } else if (format === "html") {
        const match = text.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i);
        value = match?.[1] ?? null;
      } else if (format === "wikidot") {
        const match = text.match(/^\+{1,6}\s+(.+)$/);
        value = match?.[1] ?? null;
      }
      if (value === null) return null;
      return normalizeHeading(
        value
          .replace(/<[^>]+>/g, "")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'"),
      );
    };

    const buildLineMap = (doc: Document) => {
      const nodes = Array.from(doc.querySelectorAll("h1,h2,h3,h4,h5,h6"));
      if (!nodes.length) return null;
      const scrollTop = doc.documentElement.scrollTop;
      const lines: number[] = [];
      const ys: number[] = [];
      let cursor = 0;
      for (let index = 0; index < sourceLines.length; index++) {
        const label = sourceHeading(sourceLines[index]);
        if (!label) continue;
        for (let i = cursor; i < nodes.length; i++) {
          if (normalizeHeading(nodes[i].textContent ?? "") === label) {
            lines.push(index + 1);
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
        const total = Math.max(1, sourceLines.length - lines[last]);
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
      const doc = frame.contentDocument;
      if (!doc?.body) return;
      const line = Math.min(sourceLines.length, Math.max(1, cursorLine));
      const map = lineMap ?? buildLineMap(doc);
      if (map) {
        lineMap = map;
        frame.contentWindow?.scrollTo(0, Math.round(previewYForLine(doc, map, line)));
        return;
      }
      // 没有标题时按光标在源码中的位置比例定位，而不是按编辑器滚动比例。
      const ratio = sourceLines.length <= 1 ? 0 : (line - 1) / (sourceLines.length - 1);
      const root = doc.documentElement;
      const previewMax = Math.max(0, root.scrollHeight - root.clientHeight);
      frame.contentWindow?.scrollTo(0, Math.round(ratio * previewMax));
    };

    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        applyPreviewScroll();
      });
    };

    const onLoad = () => {
      lineMap = null;
      observer?.disconnect();
      const doc = frame.contentDocument;
      if (doc?.body && typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(schedule);
        observer.observe(doc.body);
      }
      schedule();
    };

    frame.addEventListener("load", onLoad);
    if (frame.contentDocument?.body) onLoad();
    return () => {
      frame.removeEventListener("load", onLoad);
      observer?.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [cursorLine, body, format, previewHtml]);

  if (!previewSupported) {
    return (
      <section className="ws-pane" aria-label="预览">
        <div className="ws-bar">
          <strong>预览</strong>
          {onClose && (
            <Btn size="sm" variant="ghost" onClick={onClose} style={{ marginLeft: "auto" }}>关闭</Btn>
          )}
        </div>
        <EmptyState
          title="该格式暂不支持实时预览"
          hint="Markdown、HTML、Wikidot、SVG 可实时预览；Typst / CSS 请保存后查看正式页面。"
        />
      </section>
    );
  }
  return (
    <section className="ws-pane" aria-label="预览">
      <div className="ws-bar">
        <span className="row-tight">
          <strong>预览</strong>
          {previewLoading ? <Badge tone="accent">渲染中…</Badge> : <Badge>{formatLabel(format)}</Badge>}
        </span>
        {onClose && (
          <Btn size="sm" variant="ghost" onClick={onClose} style={{ marginLeft: "auto" }}>关闭</Btn>
        )}
      </div>
      {previewError ? (
        <div className="ws-scroll">
          <ErrorState message={previewError} />
        </div>
      ) : (
        <iframe
          ref={frameRef}
          className="cnt-preview-frame"
          title="内容预览"
          sandbox="allow-same-origin"
          srcDoc={previewDocument(previewHtml)}
        />
      )}
    </section>
  );
}
