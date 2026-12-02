import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { Annotation, Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { HighlightStyle, StreamLanguage, syntaxHighlighting, type StreamParser } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { indentWithTab } from "@codemirror/commands";
import { completeAnyWord, completeFromList, snippetCompletion, type CompletionSource } from "@codemirror/autocomplete";
import type { ContentFormat } from "../../lib/api";

export type EditorFormat = ContentFormat | "javascript" | "json" | "rust" | "yaml" | "plain";

type Props = {
  value: string;
  format: EditorFormat;
  onChange: (value: string) => void;
  /** 正文字号（px）；持久化在外层 hook。 */
  fontSize: number;
  /** 只读（内容加载期间锁编辑，防止「新路径+旧正文」窗口内输入）。 */
  readOnly?: boolean;
  /** 编辑器实例回调：兼容需要直接访问 CodeMirror 的面板。 */
  onViewReady?: (view: EditorView | null) => void;
  /** 光标所在行：预览按源码光标位置同步，而不是按滚动比例。 */
  onCursorLineChange?: (line: number) => void;
};

// 标记「由外部 setValue 引起的文档变更」。
// 这类变更必须同步进编辑器，但不能回头触发 onChange——否则打开文件
// 本身就会被当成一次编辑，把文件标成「待提交」。
const ExternalSync = Annotation.define<boolean>();

const highlightStyle = HighlightStyle.define([
  { tag: t.heading, color: "var(--accent)", fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.monospace, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", background: "var(--panel2)" },
  { tag: [t.link, t.url], color: "var(--accent)", textDecoration: "underline" },
  { tag: t.keyword, color: "#7c3aed" },
  { tag: t.string, color: "#0f766e" },
  { tag: t.number, color: "#b45309" },
  { tag: t.comment, color: "var(--muted)", fontStyle: "italic" },
  { tag: [t.bracket, t.brace], color: "var(--muted)" },
  { tag: [t.tagName, t.attributeName], color: "#b91c1c" },
  { tag: t.quote, color: "var(--muted)" },
  { tag: t.list, color: "var(--accent)" },
  { tag: t.invalid, color: "var(--danger)" },
]);

const tokenTable = {
  heading: t.heading,
  strong: t.strong,
  emphasis: t.emphasis,
  monospace: t.monospace,
  link: t.link,
  url: t.url,
  keyword: t.keyword,
  string: t.string,
  number: t.number,
  comment: t.comment,
  bracket: t.bracket,
  brace: t.brace,
  quote: t.quote,
  list: t.list,
};

type EmptyState = Record<string, never>;

const wikidotParser: StreamParser<EmptyState> = {
  startState: () => ({}),
  token(stream) {
    if (stream.sol()) {
      if (stream.match(/^\+{1,6}\s/)) return "heading";
      if (stream.match(/^[*#]\s/)) return "list";
      if (stream.match(/^>\s?/)) return "quote";
    }
    if (stream.match(/^\[\[\/?[a-zA-Z0-9_-]+/)) return "keyword";
    if (stream.match(/^\[\[|\]\]/)) return "bracket";
    if (stream.match(/^\*\*|^__/)) return "strong";
    if (stream.match(/^\/\//)) return "emphasis";
    if (stream.match(/^--/)) return "comment";
    if (stream.match(/^\{\{/)) return "monospace";
    if (stream.match(/^\[https?:\/\/[^\]\s]+/)) return "link";
    if (stream.match(/^https?:\/\/\S+/)) return "url";
    if (stream.match(/^[{}]/)) return "brace";
    stream.next();
    return null;
  },
  tokenTable,
};

const typstParser: StreamParser<EmptyState> = {
  startState: () => ({}),
  token(stream) {
    if (stream.sol() && stream.match(/^=+\s/)) return "heading";
    if (stream.match(/^\/\/.*/)) return "comment";
    if (stream.match(/^"[^"]*"/)) return "string";
    if (stream.match(/^#[\w-]+/)) return "keyword";
    if (stream.match(/^\d+(?:\.\d+)?/)) return "number";
    if (stream.match(/^[\[\]{}()]/)) return "bracket";
    if (stream.match(/^\$[^$]*\$/)) return "monospace";
    stream.next();
    return null;
  },
  tokenTable,
};

const markdownCompletions = [
  snippetCompletion("# ${1:标题}", { label: "标题", detail: "一级标题", type: "heading" }),
  snippetCompletion("## ${1:标题}", { label: "二级标题", detail: "章节标题", type: "heading" }),
  snippetCompletion("**${1:粗体}**", { label: "粗体", detail: "强调文本", type: "keyword" }),
  snippetCompletion("*${1:斜体}*", { label: "斜体", detail: "次要强调", type: "keyword" }),
  snippetCompletion("[${1:标签}](${2:https://example.com})", { label: "链接", detail: "Markdown 链接", type: "link" }),
  snippetCompletion("![${1:说明}](${2:图片地址})", { label: "图片", detail: "Markdown 图片", type: "link" }),
  snippetCompletion("`${1:代码}`", { label: "行内代码", detail: "等宽代码", type: "monospace" }),
  snippetCompletion("```${1:language}\n${2:代码}\n```", { label: "代码块", detail: "围栏代码块", type: "monospace" }),
  snippetCompletion("> ${1:引用}", { label: "引用", detail: "块引用", type: "quote" }),
  snippetCompletion("- [ ] ${1:待办事项}", { label: "待办", detail: "任务列表", type: "list" }),
  snippetCompletion("| ${1:列一} | ${2:列二} |\n| --- | --- |\n| ${3:内容} | ${4:内容} |", { label: "表格", detail: "Markdown 表格", type: "list" }),
];

const typstCompletions = [
  snippetCompletion("= ${1:标题}", { label: "标题", detail: "章节标题", type: "heading" }),
  snippetCompletion("#text(${1:内容})", { label: "文本", detail: "正文", type: "function" }),
  snippetCompletion("#strong[${1:粗体}]", { label: "粗体", detail: "强调", type: "function" }),
  snippetCompletion("#emph[${1:斜体}]", { label: "斜体", detail: "强调", type: "function" }),
  snippetCompletion("#link(\"${1:https://example.com}\")[${2:标签}]", { label: "链接", detail: "超链接", type: "link" }),
  snippetCompletion("#raw(\"${1:language}\", \"${2:代码}\")", { label: "代码块", detail: "原始文本", type: "monospace" }),
  snippetCompletion("$ ${1:公式} $", { label: "行内公式", detail: "数学公式", type: "keyword" }),
  snippetCompletion("$ ${1:公式} $", { label: "块公式", detail: "独立公式", type: "keyword", boost: -1 }),
  snippetCompletion("#figure(\n  image(\"${1:image.png}\"),\n  caption: [${2:图注}],\n)", { label: "图片", detail: "插图与图注", type: "function" }),
  snippetCompletion("#table(\n  columns: ${1:2},\n  [${2:内容}],\n)", { label: "表格", detail: "表格", type: "function" }),
];

const wikidotCompletions = [
  snippetCompletion("+ ${1:标题}", { label: "标题", detail: "一级标题", type: "heading" }),
  snippetCompletion("**${1:粗体}**", { label: "粗体", detail: "强调文本", type: "keyword" }),
  snippetCompletion("//${1:斜体}//", { label: "斜体", detail: "次要强调", type: "keyword" }),
  snippetCompletion("[[[${1:https://example.com}|${2:标签}]]]", { label: "链接", detail: "Wikidot 链接", type: "link" }),
  snippetCompletion("[[image ${1:图片地址}]]", { label: "图片", detail: "图片", type: "link" }),
  snippetCompletion("[[code type=\"${1:language}\"]]\n${2:代码}\n[[/code]]", { label: "代码块", detail: "代码块", type: "monospace" }),
  snippetCompletion("[[module ListPages]]\n[[/module]]", { label: "模块", detail: "Wikidot 模块", type: "function" }),
  snippetCompletion("[[toc]]", { label: "目录", detail: "页内目录", type: "list" }),
];

const rustCompletions = completeFromList([
  "fn", "let", "mut", "pub", "use", "mod", "struct", "enum", "impl", "trait", "match", "if", "else", "loop", "while", "for", "in", "return", "async", "await", "move", "ref", "Self", "self", "super", "crate", "const", "static", "type", "where", "unsafe", "extern",
].map((label) => ({ label, type: "keyword" })));

const jsonCompletions = completeFromList([
  { label: "true", type: "constant" }, { label: "false", type: "constant" }, { label: "null", type: "constant" },
]);

function completionExtension(format: EditorFormat): Extension {
  if (format === "html" || format === "svg" || format === "css" || format === "javascript") return [];
  let source: CompletionSource | null = null;
  if (format === "markdown") source = completeFromList(markdownCompletions);
  else if (format === "typst") source = completeFromList(typstCompletions);
  else if (format === "wikidot") source = completeFromList(wikidotCompletions);
  else if (format === "rust") source = rustCompletions;
  else if (format === "json") source = jsonCompletions;
  const providers = [
    ...(source ? [{ autocomplete: source }] : []),
    { autocomplete: completeAnyWord },
  ];
  return EditorState.languageData.of(() => providers);
}

// 语言包按需动态 import，单独分包，不进编辑器主 chunk。
async function loadLanguage(format: EditorFormat): Promise<Extension> {
  let language: Extension;
  switch (format) {
    case "markdown": {
      const { markdown } = await import("@codemirror/lang-markdown");
      language = markdown();
      break;
    }
    case "html":
    case "svg": {
      const { html } = await import("@codemirror/lang-html");
      language = html();
      break;
    }
    case "css": {
      const { css } = await import("@codemirror/lang-css");
      language = css();
      break;
    }
    case "javascript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      language = javascript({ typescript: true, jsx: true });
      break;
    }
    case "json": {
      const { json } = await import("@codemirror/lang-json");
      language = json();
      break;
    }
    case "rust": {
      const { rust } = await import("@codemirror/lang-rust");
      language = rust();
      break;
    }
    case "yaml": {
      const { yaml } = await import("@codemirror/lang-yaml");
      language = yaml();
      break;
    }
    case "wikidot":
      language = StreamLanguage.define(wikidotParser);
      break;
    case "typst":
      language = StreamLanguage.define(typstParser);
      break;
    case "plain":
      language = [];
      break;
  }
  return [language, completionExtension(format)];
}

// 满高布局：编辑器填满 pane，内部自滚（旧版 maxHeight 58vh 属于滚动页面时代）。
const editorTheme = EditorView.theme(
  {
    "&": {
      color: "var(--text)",
      backgroundColor: "var(--panel)",
      fontSize: "0.9rem",
      height: "100%",
    },
    ".cm-content": {
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      padding: "12px 0",
      minHeight: "100%",
      caretColor: "var(--accent)",
    },
    ".cm-scroller": {
      overflow: "auto",
      lineHeight: "1.7",
    },
    ".cm-gutters": {
      backgroundColor: "var(--panel2)",
      color: "var(--muted)",
      border: "none",
      borderRight: "1px solid var(--border)",
      paddingRight: "0.3rem",
    },
    ".cm-activeLine": {
      backgroundColor: "color-mix(in srgb, var(--accent) 7%, transparent)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "color-mix(in srgb, var(--accent) 10%, transparent)",
      color: "var(--text)",
    },
    ".cm-selectionBackground, ::selection": {
      backgroundColor: "color-mix(in srgb, var(--accent) 22%, transparent)",
    },
    "&.cm-focused": {
      outline: "none",
    },
    // drawSelection 用 .cm-cursor 元素画光标，@codemirror/view 的 baseTheme
    // 把它固定成黑色——深色主题下几乎看不见。这里改成跟随主题强调色。
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--accent)",
      borderLeftWidth: "2px",
    },
    ".cm-panels": {
      backgroundColor: "var(--panel2)",
      color: "var(--text)",
    },
  },
  { dark: false },
);

function fontTheme(fontSize: number) {
  return EditorView.theme({
    "&": { fontSize: `${fontSize}px` },
    ".cm-content": { fontSize: `${fontSize}px` },
  });
}

/** CodeMirror 6 文件编辑器：语法高亮 / 行号 / Tab 缩进 / 外部同步不触发 onChange。 */
export function CodeEditor({ value, format, onChange, fontSize = 14, readOnly = false, onViewReady, onCursorLineChange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onViewReadyRef = useRef(onViewReady);
  const onCursorLineChangeRef = useRef(onCursorLineChange);
  const languageCompartment = useRef(new Compartment()).current;
  const fontCompartment = useRef(new Compartment()).current;
  const readOnlyCompartment = useRef(new Compartment()).current;
  // 语言包加载的代际守卫：快速切换格式时丢弃过期的加载结果。
  const languageGen = useRef(0);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onViewReadyRef.current = onViewReady;
  }, [onViewReady]);

  useEffect(() => {
    onCursorLineChangeRef.current = onCursorLineChange;
  }, [onCursorLineChange]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        keymap.of([indentWithTab]),
        languageCompartment.of([]),
        fontCompartment.of(fontTheme(fontSize)),
        readOnlyCompartment.of(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
        syntaxHighlighting(highlightStyle),
        editorTheme,
        EditorView.lineWrapping,
        // 移动端代码编辑：关闭自动大写/纠错/拼写检查，避免系统改写代码。
        EditorView.contentAttributes.of({
          autocapitalize: "off",
          autocomplete: "off",
          autocorrect: "off",
          spellcheck: "false",
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            // 外部同步进来的内容不算用户编辑。
            const external = update.transactions.some((tr) => tr.annotation(ExternalSync));
            if (!external) onChangeRef.current(update.state.doc.toString());
          }
          if (update.docChanged || update.selectionSet) {
            const line = update.state.doc.lineAt(update.state.selection.main.head).number;
            onCursorLineChangeRef.current?.(line);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    onViewReadyRef.current?.(view);
    const initialLine = view.state.doc.lineAt(view.state.selection.main.head).number;
    onCursorLineChangeRef.current?.(initialLine);
    return () => {
      onViewReadyRef.current?.(null);
      view.destroy();
      viewRef.current = null;
    };
    // 编辑器只创建一次；value / format / fontSize 通过下面的 effect 更新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        annotations: ExternalSync.of(true),
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const gen = ++languageGen.current;
    // 先切回纯文本，避免上一格式的高亮残留；语言包加载完成后再启用。
    view.dispatch({ effects: languageCompartment.reconfigure([]) });
    void loadLanguage(format)
      .then((language) => {
        // 格式已再次切换或编辑器已销毁时，丢弃这次加载结果。
        if (gen !== languageGen.current || viewRef.current !== view) return;
        view.dispatch({ effects: languageCompartment.reconfigure(language) });
      })
      .catch(() => {
        // 语言包加载失败（如离线）时保持纯文本，编辑不受影响。
      });
  }, [format, languageCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: fontCompartment.reconfigure(fontTheme(fontSize)) });
  }, [fontSize, fontCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(
        readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [],
      ),
    });
  }, [readOnly, readOnlyCompartment]);

  return <div ref={hostRef} style={{ height: "100%", minHeight: 0 }} />;
}
