import { Buffer } from "node:buffer";

const origin = new URL(process.argv[2] || "https://kych.net").origin;
const stylesheet = new URL("/fonts/lxgw-wenkai-screen/lxgwwenkaiscreen.css", origin);
const failed = [];

async function get(url) {
  if (url.origin !== origin) throw new Error(`字体资源必须与站点同源：${url}`);
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`${response.status} ${url.pathname}`);
  return response;
}

try {
  const response = await get(stylesheet);
  if (!response.headers.get("content-type")?.startsWith("text/css")) {
    throw new Error(`字体样式的 Content-Type 有误：${stylesheet.pathname}`);
  }
  const css = await response.text();
  const sources = [...new Set(Array.from(css.matchAll(/url\(\s*["']?([^"'\s)]+)["']?\s*\)/g), match => match[1]))];
  if (!css.includes("@font-face") || !sources.length) throw new Error("字体样式缺少 @font-face 或字体文件");
  for (let offset = 0; offset < sources.length; offset += 8) {
    await Promise.all(sources.slice(offset, offset + 8).map(async source => {
      try {
        const asset = await get(new URL(source, stylesheet));
        const signature = Buffer.from(await asset.arrayBuffer()).subarray(0, 4).toString();
        if (signature !== "wOFF" && signature !== "wOF2") throw new Error(`字体文件格式无效：${source}`);
      } catch (error) {
        failed.push(error.message);
      }
    }));
  }
  if (failed.length) throw new Error(failed.join("\n"));
  console.log(`字体样式及 ${sources.length} 个 Web 字体文件通过检查`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
