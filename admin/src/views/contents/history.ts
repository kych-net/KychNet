import { api, type ContentRevision } from "../../lib/api";

export type Snapshot = { seq: number; format: string; body: string };
export type Blame = {
  lines: string[];
  origins: number[];
  truncated: boolean;
  from: number;
};

/** 版本快照下载时按格式还原源文件扩展名。 */
const EXT: Record<string, string> = {
  markdown: "md",
  html: "html",
  typst: "typ",
  wikidot: "wj",
  css: "css",
  svg: "svg",
};

/** 只按 \n 切行，去掉末尾空行，避免展示时多出一行空白。 */
function splitBody(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * 行级 LCS：返回新文本每一行来自旧文本的行号，-1 表示这一行是新增。
 * 用于前端逐行追溯（blame），无需后端参与。
 */
function lineOrigins(oldLines: string[], newLines: string[]): number[] {
  const n = oldLines.length;
  const m = newLines.length;
  if ((n + 1) * (m + 1) > 4_000_001) {
    throw new Error("版本行数过多，无法逐行追溯");
  }
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  const at = (i: number, j: number) => i * width + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[at(i, j)] =
        oldLines[i] === newLines[j]
          ? dp[at(i + 1, j + 1)] + 1
          : Math.max(dp[at(i + 1, j)], dp[at(i, j + 1)]);
    }
  }
  const origins = new Array<number>(m).fill(-1);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      origins[j] = i;
      i++;
      j++;
    } else if (dp[at(i + 1, j)] >= dp[at(i, j + 1)]) {
      i++;
    } else {
      j++;
    }
  }
  return origins;
}

/** 逐版本回放，标注目标版本每行最后由哪个版本引入（git blame 等价物）。 */
export async function buildBlame(
  contentId: string,
  items: ContentRevision[],
  target: number,
  signal?: AbortSignal,
): Promise<Blame> {
  const chain = items.filter((item) => item.seq <= target).sort((a, b) => a.seq - b.seq);
  const window = chain.slice(-30);
  const bodies = await Promise.all(
    window.map((item) =>
      api.revisionBody(contentId, item.seq, signal).then((result) => result.body),
    ),
  );
  let lines: string[] = [];
  let origins: number[] = [];
  window.forEach((item, index) => {
    const next = splitBody(bodies[index]);
    if (index === 0) {
      lines = next;
      origins = next.map(() => item.seq);
    } else {
      const map = lineOrigins(lines, next);
      origins = map.map((oldIndex) => (oldIndex < 0 ? item.seq : (origins[oldIndex] ?? item.seq)));
      lines = next;
    }
  });
  return {
    lines,
    origins,
    truncated: chain.length > window.length,
    from: window[0]?.seq ?? target,
  };
}

/** 把版本快照按源文件扩展名下载到本地。 */
export function downloadSnapshot(snapshot: Snapshot, items: ContentRevision[]) {
  const item = items.find((entry) => entry.seq === snapshot.seq);
  const name = (item?.slug ?? "content").split("/").pop() ?? "content";
  const stem = name.replace(/\.[^.]+$/, "");
  const blob = new Blob([snapshot.body], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${stem}-v${snapshot.seq}.${EXT[snapshot.format] ?? "txt"}`;
  anchor.click();
  URL.revokeObjectURL(url);
}
