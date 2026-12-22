// panel/main.ts — AI 修改记录面板（AI Edit Replay）：头部 + 左清单（搜索、分组、
// 类型/日期/位置筛选、复制路径）+ 右详情（并排/统一 diff、换行、Markdown 预览、
// ↑/↓ 导航）。只回放当前会话（含子代理）写入本地 journal 的 AI 文件改动，
// 按需经服务 /edit-bodies 拉取正文；不直接读取磁盘文件、不检索全局文件。
import { connectHost } from "@openchamber/sdk";
import { applyHostReady } from "@openchamber/sdk/ui";
// 成熟渲染组件替代手搓高亮/Markdown：hljs 按需注册语言控体积；md-it 关闭 raw HTML 防注入
import hljs from "highlight.js/lib/core";
import MarkdownIt from "markdown-it";
import { structuredPatch } from "diff";
import hljsTypescript from "highlight.js/lib/languages/typescript";
import hljsJavascript from "highlight.js/lib/languages/javascript";
import hljsJson from "highlight.js/lib/languages/json";
import hljsJava from "highlight.js/lib/languages/java";
import hljsXml from "highlight.js/lib/languages/xml";
import hljsSql from "highlight.js/lib/languages/sql";
import hljsCss from "highlight.js/lib/languages/css";
import hljsPython from "highlight.js/lib/languages/python";
import hljsBash from "highlight.js/lib/languages/bash";
import hljsYaml from "highlight.js/lib/languages/yaml";
import hljsMarkdown from "highlight.js/lib/languages/markdown";
import hljsProperties from "highlight.js/lib/languages/properties";
import hljsIni from "highlight.js/lib/languages/ini";
import hljsC from "highlight.js/lib/languages/c";
import hljsCpp from "highlight.js/lib/languages/cpp";
import hljsCsharp from "highlight.js/lib/languages/csharp";
import hljsGo from "highlight.js/lib/languages/go";
import hljsPhp from "highlight.js/lib/languages/php";

hljs.registerLanguage("typescript", hljsTypescript);
hljs.registerLanguage("javascript", hljsJavascript);
hljs.registerLanguage("json", hljsJson);
hljs.registerLanguage("java", hljsJava);
hljs.registerLanguage("xml", hljsXml);
hljs.registerLanguage("sql", hljsSql);
hljs.registerLanguage("css", hljsCss);
hljs.registerLanguage("python", hljsPython);
hljs.registerLanguage("bash", hljsBash);
hljs.registerLanguage("yaml", hljsYaml);
hljs.registerLanguage("markdown", hljsMarkdown);
hljs.registerLanguage("properties", hljsProperties);
hljs.registerLanguage("ini", hljsIni);
hljs.registerLanguage("c", hljsC);
hljs.registerLanguage("cpp", hljsCpp);
hljs.registerLanguage("csharp", hljsCsharp);
hljs.registerLanguage("go", hljsGo);
hljs.registerLanguage("php", hljsPhp);
// Markdown 渲染：html:false=源内 raw HTML 一律转义（本地文件内容也不放行注入）；
// highlight 回调给围栏代码块接 hljs，返回空串走 markdown-it 默认转义
const md = new MarkdownIt({
  html: false,
  linkify: false,
  breaks: false,
  highlight(code: string, lang: string) {
    const l = lang && hljs.getLanguage(lang) ? lang : "";
    if (!l) return "";
    try { return hljs.highlight(code, { language: l, ignoreIllegals: true }).value; } catch { return ""; }
  },
});
// 远程图片一律不渲染（只出 alt 文本）：本地 md 预览不应向网络发起任何图片请求
md.renderer.rules.image = (tokens, idx) => md.utils.escapeHtml(tokens[idx].content ?? "");
// 给所有块级 token 注入源码 0-based 行区间 data-sl / data-el，供 Markdown 预览叠加红绿 diff 高亮与变更块定位
md.core.ruler.push("srcmap", (state: any) => {
  for (const tok of state.tokens) {
    if (tok.map && (tok.nesting === 1 || tok.type === "fence" || tok.type === "code_block" || tok.type === "hr")) {
      tok.attrSet("data-sl", String(tok.map[0]));
      tok.attrSet("data-el", String(tok.map[1]));
    }
  }
});

type AnyRecord = Record<string, any>;
type Line = { t: string; s: string };
type Hunk = { header: string; oldStart: number; oldCount: number; newStart: number; newCount: number; lines: Line[] };
type File = { path: string; kind: "text" | "binary" | "props" | "raw" | "deleted"; hunks: Hunk[]; raw?: string[] };
type SnapRef = { path: string; hash: string; size: number; gzSize: number };
type SnapContent = { content: string | null; missing: boolean; error?: string };
type VersionItem = { idx: number; entryKey: string; callId: string; ts: number; tool: string; ref: SnapRef; v: number };

const host = connectHost();
// 安全提示：某些作用域（如 buildSettingsInto(el)）用 host 作 DOM 容器参数名，避免误调用元素上的 toast
function showToast(kind: "success" | "error" | "info", message: string) {
  try {
    const h = host as unknown as { toast?: (opts: { kind: string; message: string }) => unknown };
    if (typeof h?.toast === "function") void h.toast({ kind, message });
  } catch {}
}
const root = document.querySelector<HTMLElement>("#root")!;

// ---------- tiny DOM builder ----------
function h(tag: string, attrs?: AnyRecord | null, ...children: Array<Node | string | null | undefined>): HTMLElement {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = String(v);
      else if (k === "style") el.style.cssText = String(v);
      else if (k === "title") el.title = String(v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else if (k === "disabled") (el as HTMLButtonElement).disabled = true;
      else if (k.startsWith("data-") || k.startsWith("aria-") || k === "role") el.setAttribute(k, String(v));
      else (el as any)[k] = v;
    }
  }
  for (const c of children) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}
function clear(el: HTMLElement) { el.innerHTML = ""; }

// ---------- service + diagnostics ----------
async function svc<T = AnyRecord>(path: string, body: unknown): Promise<T> {
  const r = await host.serviceRequest({ method: "POST", path, body: JSON.stringify(body) });
  if (typeof r.body !== "string") return r.body as T;
  try { return JSON.parse(r.body) as T; } catch { throw new Error("服务返回无法解析"); }
}
// 诊断日志：面板只调用 /session-edits、/edit-bodies、/pref、/info 四个服务路由，
// 不再向服务打诊断请求；保留空实现便于调用点不散落 console。
function dbg(_event: string, _extra?: AnyRecord) {}
// 请求超时包装：挂起的请求不该把 editsLoading 卡成永久 true（轮询全停）
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("请求超时")), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
// 把宿主/服务的错误码翻译成用户能行动的中文提示（NO_SERVICE 等多来自 HostRequestError.message）
function serviceErrorText(msg: string): string {
  const raw = String(msg ?? "").trim() || "未知错误";
  if (/NO_SERVICE|NOT_GRANTED|not granted|disabled/i.test(raw)) return `${raw}（请到 Settings → Extensions 启用本扩展并批准本地服务权限）`;
  if (/fetch failed|Failed to fetch|ECONNREFUSED|无法连接/i.test(raw)) return `${raw}（无法连接扩展服务：请到 Settings → Extensions 启用本扩展并批准本地服务权限后重试）`;
  if (/SERVICE_FAILED/i.test(raw)) return `${raw}（扩展服务未能启动，请查看 OpenChamber 日志后重试）`;
  if (/RESPONSE_TOO_LARGE/i.test(raw)) return `${raw}（记录数据超过宿主单次响应上限）`;
  if (/超时|timeout|HOST_TIMEOUT/i.test(raw)) return `${raw}（扩展服务无响应，请稍后重试）`;
  return raw;
}

// ---------- formatting ----------
function pad2(n: number) { return n < 10 ? "0" + n : String(n); }
function sameDay(a: Date, b: Date) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }
function dayKey(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return "今天";
  if (sameDay(d, y)) return "昨天";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function smartWhen(ts: number): string {
  const d = new Date(ts);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const today = new Date();
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return hm;
  if (sameDay(d, y)) return "昨天 " + hm;
  if (d.getFullYear() === today.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
// 秒级版 smartWhen：轮次卡片用（同分钟多轮需分辨先后，跨天需带日期）
function smartWhenSec(ts: number): string {
  const d = new Date(ts);
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const today = new Date();
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return hms;
  if (sameDay(d, y)) return "昨天 " + hms;
  if (d.getFullYear() === today.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
}
function fullTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
// "…/a/b/file.ts" → { name: "file.ts", parent: "…/a/b" } (parent keeps at most two segments)
function splitPath(p: string): { name: string; parent: string } {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  const name = parts.pop() || p;
  let parent = parts.join("/");
  if (parts.length > 2) parent = "…/" + parts.slice(-2).join("/");
  return { name, parent };
}

// ---------- unified diff parsing ----------
// 支持 `diff --git a/<old> b/<new>`（git 风格，多文件各自成段）、`Index: <path>`（SVN/部分 patch 工具）
// 与 `--- / +++` 文件头（无 Index 的标准 unified diff，多文件亦可）；只有 hunk 没有文件头时归入“(未知文件)”，
// 完全没有可识别结构时降级为“(原始 diff)”。hunk 内以 ---/+++ 开头的增删行不会被误判为文件头（按 hunk 行数计数判断边界）。
function stripDiffPath(raw: string): string {
  let p = raw.trim();
  // 去掉行尾制表符时间戳（--- a.txt\t(revision 1) / +++ b.txt\t2024-...）
  const tab = p.indexOf("\t");
  if (tab >= 0) p = p.slice(0, tab).trim();
  // git 对含空格/特殊字符的路径会加双引号
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  if (p === "/dev/null") return p;
  // 只剥一层 git a/、b/ 前缀
  return p.replace(/^[ab]\//, "");
}
function parseGitDiffHeader(line: string): string | null {
  // diff --git a/src/foo.ts b/src/foo.ts（含引号形式："a/with space.txt" "b/with space.txt"）
  const rest = line.slice("diff --git ".length);
  const m = rest.match(/^(?:"a\/(.+?)"|a\/(\S+)|\S+)\s+(?:"b\/(.+?)"|b\/(\S+)|\S+)$/);
  if (!m) return null;
  const p = m[3] ?? m[4] ?? "";
  return p || null;
}
function parseUnifiedDiff(text: string): File[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const files: File[] = [];
  let current: File | undefined;
  let explicitIndex = false; // 当前文件头来自 Index:（路径以它为准）
  let oldRem = 0, newRem = 0; // 当前 hunk 尚未消费的旧/新侧行数，用于判断文件头边界
  const inHunk = () => oldRem > 0 || newRem > 0;
  const flush = () => { if (current) { files.push(current); current = undefined; } explicitIndex = false; oldRem = 0; newRem = 0; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      flush();
      current = { path: parseGitDiffHeader(line) || "(未知文件)", kind: "text", hunks: [] };
      continue;
    }
    const idx = line.match(/^Index: (.+)$/);
    if (idx) { flush(); current = { path: idx[1].trim(), kind: "text", hunks: [] }; explicitIndex = true; continue; }
    const prop = line.match(/^Property changes on: (.+)$/);
    if (prop) { flush(); current = { path: prop[1].trim(), kind: "props", hunks: [], raw: [] }; continue; }
    if (current && current.kind === "props") { if ((current.raw?.length ?? 0) < 80) current.raw!.push(line); continue; }
    if (/^Binary files .* differ$/.test(line)) { if (current) current.kind = "binary"; continue; }
    // 文件头 `--- X` + `+++ Y`：仅在不处于 hunk 内时识别（hunk 内 ---/+++ 是增删行内容）
    if (!inHunk() && line.startsWith("--- ") && i + 1 < lines.length && lines[i + 1].startsWith("+++ ")) {
      const oldPath = stripDiffPath(line.slice(4));
      const newPath = stripDiffPath(lines[i + 1].slice(4));
      i++; // 同时消费 +++ 行
      // 上一个文件已有 hunk（或不是文本段）则收尾；由 diff --git / Index 刚建立且尚无 hunk 的文件头保留
      if (current && (current.kind !== "text" || current.hunks.length > 0)) flush();
      const chosen = newPath && newPath !== "/dev/null" ? newPath : oldPath && oldPath !== "/dev/null" ? oldPath : "";
      if (!current) current = { path: chosen || "(未知文件)", kind: "text", hunks: [] };
      else if (!explicitIndex && chosen) current.path = chosen;
      continue;
    }
    const hm = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hm) {
      if (!current) current = { path: "(未知文件)", kind: "text", hunks: [] };
      const oldCount = hm[2] === undefined ? 1 : Number(hm[2]);
      const newCount = hm[4] === undefined ? 1 : Number(hm[4]);
      current.hunks.push({
        header: line,
        oldStart: Number(hm[1]), oldCount,
        newStart: Number(hm[3]), newCount,
        lines: [],
      });
      oldRem = oldCount; newRem = newCount;
      continue;
    }
    if (current && current.kind === "text" && current.hunks.length > 0) {
      const hunk = current.hunks[current.hunks.length - 1];
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.length === 0) {
        const t0 = line.length === 0 ? " " : line[0];
        if (hunk.lines.length < 3000) hunk.lines.push({ t: t0, s: line.slice(1) });
        // 行数计数只用于判断 hunk 边界（对计数不规范的 diff 保持宽容，不丢内容）
        if (t0 === "+") newRem = Math.max(0, newRem - 1);
        else if (t0 === "-") oldRem = Math.max(0, oldRem - 1);
        else { oldRem = Math.max(0, oldRem - 1); newRem = Math.max(0, newRem - 1); }
      }
    }
  }
  flush();
  if (files.length === 0 && text.trim()) {
    files.push({ path: "(原始 diff)", kind: "raw", hunks: [], raw: text.replace(/\r\n/g, "\n").split("\n") });
  }
  return files;
}
function countChanges(file: File): { added: number; deleted: number } {
  let added = 0, deleted = 0;
  for (const hk of file.hunks) for (const l of hk.lines) { if (l.t === "+") added++; else if (l.t === "-") deleted++; }
  return { added, deleted };
}
function statsOf(files: File[]): { added: number; deleted: number } {
  let added = 0, deleted = 0;
  for (const f of files) { const s = countChanges(f); added += s.added; deleted += s.deleted; }
  return { added, deleted };
}
// 两个完整的版本内容 → 与现有 diff 渲染兼容的 File 结构（统一走 renderFileDiff）
function makeTextFile(path: string, oldText: string, newText: string): File {
  const p: any = structuredPatch(path, path, oldText, newText, "", "", { context: 3 });
  const hunks: Hunk[] = [];
  for (const hk of p.hunks || []) {
    const lines: Line[] = [];
    for (const raw of hk.lines || []) {
      if (typeof raw !== "string" || raw.startsWith("\\")) continue;
      const t0 = raw.length ? raw[0] : " ";
      const t = t0 === "+" ? "+" : t0 === "-" ? "-" : " ";
      lines.push({ t, s: raw.slice(1) });
    }
    hunks.push({
      header: `@@ -${hk.oldStart},${hk.oldLines} +${hk.newStart},${hk.newLines} @@`,
      oldStart: Number(hk.oldStart), oldCount: Number(hk.oldLines),
      newStart: Number(hk.newStart), newCount: Number(hk.newLines),
      lines,
    });
  }
  return { path, kind: "text", hunks };
}
type Cell = { no: number; mark: string; text: string; kind: "del" | "add" | "ctx" };
function pairHunk(hunk: Hunk): Array<{ l: Cell | null; r: Cell | null }> {
  const rows: Array<{ l: Cell | null; r: Cell | null }> = [];
  const pendingDels: Cell[] = [];
  let oldNo = hunk.oldStart, newNo = hunk.newStart;
  const flushDels = () => { for (const d of pendingDels) rows.push({ l: d, r: null }); pendingDels.length = 0; };
  for (const line of hunk.lines) {
    if (line.t === "-") pendingDels.push({ no: oldNo++, mark: "-", text: line.s, kind: "del" });
    else if (line.t === "+") {
      const right: Cell = { no: newNo++, mark: "+", text: line.s, kind: "add" };
      const left = pendingDels.shift();
      rows.push(left !== undefined ? { l: left, r: right } : { l: null, r: right });
    } else {
      flushDels();
      rows.push({ l: { no: oldNo++, mark: " ", text: line.s, kind: "ctx" }, r: { no: newNo++, mark: " ", text: line.s, kind: "ctx" } });
    }
  }
  flushDels();
  return rows;
}
// ---------- syntax highlighting (lightweight, per-line) ----------
// 语言识别：返回 hljs 语言名（未识别返回空串走纯文本）
function langOf(path: string): string {
  const ext = (path.split(".").pop() || "").toLowerCase();
  if (["ts", "tsx", "mts", "cts"].includes(ext)) return "typescript";
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) return "javascript";
  if (ext === "json") return "json";
  if (ext === "java") return "java";
  if (["xml", "html", "htm", "svg", "tld", "vm"].includes(ext)) return "xml";
  if (ext === "sql" || ext === "prc") return "sql";
  if (ext === "css" || ext === "scss" || ext === "less") return "css";
  if (ext === "py") return "python";
  if (["sh", "bash"].includes(ext)) return "bash";
  if (["yml", "yaml"].includes(ext)) return "yaml";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (["properties", "conf"].includes(ext)) return "properties";
  if (ext === "ini" || ext === "cfg") return "ini";
  if (ext === "c" || ext === "h") return "c";
  if (["cpp", "hpp", "cc", "cxx"].includes(ext)) return "cpp";
  if (ext === "cs") return "csharp";
  if (ext === "go") return "go";
  if (ext === "php") return "php";
  return "";
}
function highlightInto(target: HTMLElement, text: string, lang: string) {
  if (!lang || !text) { target.textContent = text; return; }
  try {
    // hljs 输出对文本本体已做 HTML 转义、token 仅为 span 标签，innerHTML 安全
    target.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  } catch {
    target.textContent = text;
  }
}

function lineNo(line: Cell | null) {
  const cls = "svc-no" + (line?.kind === "del" ? " svc-no-del" : line?.kind === "add" ? " svc-no-add" : "");
  return h("span", { class: cls }, line ? String(line.no) : "");
}
function codeCell(line: Cell | null, wrap: boolean, lang: string) {
  if (line === null) return h("span", { class: "svc-code svc-code-pad" });
  const cls = "svc-code" + (line.kind === "del" ? " svc-code-del" : line.kind === "add" ? " svc-code-add" : "");
  const mcls = "svc-mark svc-mark-" + (line.kind === "del" ? "del" : line.kind === "add" ? "add" : "ctx");
  const text = h("span", { class: "svc-code-text" });
  highlightInto(text, line.text, lang);
  return h("span", { class: cls }, h("span", { class: mcls }, line.mark === " " ? "" : line.mark), text);
}
function ctxRow(count: number): HTMLElement {
  return h("div", { class: "svc-ctx", title: "未变更的上下文行（已折叠）" }, `${count} unmodified lines`);
}
function codeText(text: string, lang: string): HTMLElement {
  const el = h("span", { class: "svc-code-text" });
  highlightInto(el, text, lang);
  return el;
}

// ---------- Markdown 渲染：markdown-it（html:false 防 raw HTML 注入） ----------
// 整篇渲染走 md.render；「变更预览」模式按 hunk 片段调本函数（片段即小文档）。
// 链接仅展示不放行跳转；代码块经 highlight 回调接 hljs。
function renderMarkdown(target: HTMLElement, text: string) {
  target.innerHTML = md.render(text ?? "");
  for (const a of Array.from(target.querySelectorAll("a"))) {
    a.addEventListener("click", (e) => e.preventDefault());
    a.addEventListener("auxclick", (e) => e.preventDefault()); // 中键新标签页跳转同样拦截
  }
}
type MdDeletion = { beforeLine: number; lines: string[] };
// 从行序列（newText 的 0-based 行 + 标记）渲染带红绿块级 diff 高亮的 Markdown，返回变更块跳转锚点
function renderMarkdownDiff(target: HTMLElement, newLines: string[], addedLines: Set<number>, deletions: MdDeletion[]): HTMLElement[] {
  renderMarkdown(target, newLines.join("\n"));
  // fence/code_block 的 data-sl 落在内部 <code> 上，提升到父级 <pre> 统一按块级元素处理
  for (const code of Array.from(target.querySelectorAll("pre > code[data-sl]"))) {
    const pre = code.parentElement;
    if (pre) {
      pre.setAttribute("data-sl", code.getAttribute("data-sl")!);
      pre.setAttribute("data-el", code.getAttribute("data-el")!);
    }
    code.removeAttribute("data-sl");
    code.removeAttribute("data-el");
  }
  // 非代码块跳过尾部空行：markdown-it 常把块后空行算入 el，收缩后既不误染前块，也不让删块错插到前块上方
  const effectiveEnd = (sl: number, el: number, isCode: boolean): number => {
    let end = el;
    if (!isCode) {
      while (end > sl + 1 && !(newLines[end - 1] ?? "").trim()) end--;
    }
    return end;
  };
  const hasAddedInRange = (sl: number, el: number, isCode: boolean): boolean => {
    const end = effectiveEnd(sl, el, isCode);
    for (let ln = sl; ln < end; ln++) {
      if (addedLines.has(ln)) return true;
    }
    return false;
  };
  // 1) 收集块级行号槽位（按文档顺序，天然按源码行号递增）：
  //    - 普通叶子块（不含子 [data-sl]），松散列表单一 li > p 归并到父 li
  //    - 紧缩嵌套列表父 li（markdown-it 对紧缩列表隐藏父项 <p>，其自有文本在 [liSl, firstChildSl) 内）
  type BlockSlot = { el: HTMLElement; sl: number; end: number; tightParentLi?: boolean };
  const allMapped = Array.from(target.querySelectorAll<HTMLElement>("[data-sl]"));
  const slots: BlockSlot[] = [];
  for (const el of allMapped) {
    const sl = Number(el.getAttribute("data-sl"));
    const rawEnd = Number(el.getAttribute("data-el"));
    if (!Number.isFinite(sl) || !Number.isFinite(rawEnd)) continue;
    const firstChildMapped = el.querySelector<HTMLElement>("[data-sl]");
    if (!firstChildMapped) {
      const markEl = (el.tagName === "P" && el.parentElement?.tagName === "LI" && el.parentElement.children.length === 1) ? el.parentElement : el;
      slots.push({ el: markEl, sl, end: effectiveEnd(sl, rawEnd, markEl.tagName === "PRE") });
    } else if (el.tagName === "LI") {
      const childSl = Number(firstChildMapped.getAttribute("data-sl"));
      if (Number.isFinite(childSl) && sl < childSl) {
        slots.push({ el, sl, end: effectiveEnd(sl, childSl, false), tightParentLi: true });
      }
    }
  }
  const BLOCK_TAGS = new Set(["UL", "OL", "PRE", "BLOCKQUOTE", "TABLE", "P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "HR"]);
  // 2) 标绿：按槽位区间判断是否命中新增行
  for (const slot of slots) {
    if (!hasAddedInRange(slot.sl, slot.end, slot.el.tagName === "PRE")) continue;
    if (slot.tightParentLi) {
      // 紧缩嵌套列表父项：仅把首个块级子元素前的行内节点包进 span 高亮，不连累未改的子列表
      const inlineNodes: ChildNode[] = [];
      let curNode = slot.el.firstChild;
      while (curNode && !(curNode.nodeType === 1 && BLOCK_TAGS.has((curNode as HTMLElement).tagName))) {
        inlineNodes.push(curNode);
        curNode = curNode.nextSibling;
      }
      if (inlineNodes.length > 0) {
        const span = h("span", { class: "svc-md-add svc-md-add-inline", "data-md-change": "1" });
        slot.el.insertBefore(span, inlineNodes[0]);
        for (const n of inlineNodes) span.appendChild(n);
      }
    } else {
      slot.el.classList.add("svc-md-add");
      slot.el.dataset.mdChange = "1";
    }
  }
  // 3) 插红：每个非空删除组按 beforeLine 原地插入到对应新侧块之前
  const nonEmptyDels = deletions.filter((d) => d.lines.some((s) => s.trim().length > 0));
  if (nonEmptyDels.length > 0) {
    const findSlot = (beforeLine: number): BlockSlot | null => {
      for (const s of slots) {
        if (s.sl >= beforeLine || (s.sl < beforeLine && beforeLine < s.end)) return s;
      }
      return null;
    };
    const isSameKindChild = (tag: string, firstLine: string): boolean => {
      if (tag === "TABLE" || tag === "THEAD" || tag === "TBODY") return firstLine.includes("|");
      if (tag === "UL" || tag === "OL") return /^\s*([-*+]|\d+[.)])\s+/.test(firstLine);
      if (tag === "BLOCKQUOTE") return /^\s*>/.test(firstLine);
      return false;
    };
    const CONTAINERS = new Set(["TABLE", "THEAD", "TBODY", "UL", "OL", "BLOCKQUOTE"]);
    for (const del of nonEmptyDels) {
      const delText = del.lines.join("\n");
      const firstLine = del.lines.find((s) => s.trim().length > 0) ?? "";
      const hit = findSlot(del.beforeLine);
      let anchor: HTMLElement | null = hit ? hit.el : null;
      // 若删除落在表格/列表/引用块正上方且内容非同类子项（如删了标题或段落），
      // 将锚点向上提升到最外层同起始行容器，避免把普通删除块错塞进 <thead>/<ul>/<blockquote> 内部
      if (anchor && hit && del.beforeLine <= hit.sl) {
        while (anchor.parentElement && anchor.parentElement !== target && CONTAINERS.has(anchor.parentElement.tagName)) {
          const p = anchor.parentElement;
          const pSl = Number(p.getAttribute("data-sl"));
          const sameStart = Number.isFinite(pSl) && pSl === hit.sl;
          if (!sameStart) break;
          if (isSameKindChild(p.tagName, firstLine)) break;
          anchor = p;
          // THEAD/TBODY 不能作为 div 兄弟插在 TABLE 内，连带提升到 TABLE
          if ((anchor.tagName === "THEAD" || anchor.tagName === "TBODY") && anchor.parentElement?.tagName === "TABLE") {
            anchor = anchor.parentElement;
          }
        }
      }
      if (anchor && anchor.tagName === "LI" && anchor.parentElement) {
        const li = h("li", { class: "svc-md-del svc-md-del-li", "data-md-change": "1" });
        renderMarkdown(li, delText);
        if (li.firstElementChild && (li.firstElementChild.tagName === "UL" || li.firstElementChild.tagName === "OL")) {
          li.classList.add("svc-md-del-haslist");
        }
        anchor.parentElement.insertBefore(li, anchor);
      } else if (anchor && anchor.tagName === "TR" && anchor.parentElement) {
        const cols = Math.max(1, anchor.children.length);
        const tr = h("tr", { class: "svc-md-del-tr", "data-md-change": "1" });
        const td = document.createElement("td");
        td.colSpan = cols;
        const inner = h("div", { class: "svc-md-del" });
        renderMarkdown(inner, delText);
        td.appendChild(inner);
        tr.appendChild(td);
        anchor.parentElement.insertBefore(tr, anchor);
      } else {
        const box = h("div", { class: "svc-md-del", "data-md-change": "1" });
        renderMarkdown(box, delText);
        if (anchor && anchor.parentElement) anchor.parentElement.insertBefore(box, anchor);
        else target.appendChild(box);
      }
    }
  }
  // 3) 收集变更块跳转锚点：按文档顺序，连续相邻的变更节点归为一个变更块
  const marked = Array.from(target.querySelectorAll<HTMLElement>("[data-md-change='1']"));
  const changeEls: HTMLElement[] = [];
  for (let i = 0; i < marked.length; i++) {
    const cur = marked[i];
    const prev = i > 0 ? marked[i - 1] : null;
    const adjacent = !!(prev && prev.parentElement === cur.parentElement && prev.nextElementSibling === cur);
    if (!adjacent) changeEls.push(cur);
  }
  return changeEls;
}
// md 变更预览：取一轮 diff 每个 hunk 的新侧内容并叠加红绿块级 diff 高亮
function renderMdPreview(container: HTMLElement, file: File) {
  const holder = h("div", { class: "svc-md" + (file.hunks.length > 1 ? " svc-md-multi" : "") });
  file.hunks.forEach((hunk, hi) => {
    const block = h("div", { class: "svc-md-block" });
    if (file.hunks.length > 1) block.appendChild(h("div", { class: "svc-md-sep" }, `变更片段 ${hi + 1} / ${file.hunks.length}`));
    const body = h("div");
    const newLines: string[] = [];
    const addedLines = new Set<number>();
    const deletions: MdDeletion[] = [];
    let pendingDel: MdDeletion | null = null;
    for (const l of hunk.lines) {
      if (l.t === "-") {
        if (!pendingDel) { pendingDel = { beforeLine: newLines.length, lines: [] }; deletions.push(pendingDel); }
        pendingDel.lines.push(l.s);
      } else {
        pendingDel = null;
        if (l.t === "+") addedLines.add(newLines.length);
        newLines.push(l.s);
      }
    }
    renderMarkdownDiff(body, newLines, addedLines, deletions);
    block.appendChild(body);
    holder.appendChild(block);
  });
  container.appendChild(holder);
}

// ---------- resizable left/right splitter ----------
let leftWidth = 440; // px, persisted through the service (/pref)
const LEFT_MIN = 220;
// 变更详情布局：side=左右分栏 / bottom=详情在底部（左列表在上），
// 模式与 bottom 高度均持久化
let editsLayout: "side" | "bottom" = "side";
const BOTTOM_MIN = 160;
let editsBottomH = 340;
let editsLayoutSeg: HTMLElement | null = null;
let editsSplitterEl: HTMLElement | null = null;

function applyPaneLayout(leftEl: HTMLElement, sp: HTMLElement | null) {
  const bodyEl = leftEl.parentElement as HTMLElement | null;
  if (bodyEl) bodyEl.classList.toggle("svc-body-vert", editsLayout === "bottom");
  // 分隔条直接持引用 + 内联样式钉死尺寸（横向模式基础样式无高度，类切换一旦失效即 0 高隐形不可交互）
  if (sp) {
    sp.classList.toggle("svc-splitter-h", editsLayout === "bottom");
    if (editsLayout === "bottom") {
      sp.style.width = "100%";
      sp.style.height = "14px";
      sp.style.flex = "0 0 14px";
    } else {
      sp.style.width = "9px";
      sp.style.height = "";
      sp.style.flex = "";
    }
  }
  if (editsLayout === "side") {
    leftEl.style.width = leftWidth + "px";
    leftEl.style.height = "";
  } else {
    leftEl.style.width = "";
    leftEl.style.height = editsBottomH + "px";
  }
}

function applyWidths() {
  if (!editsLeft) return;
  applyPaneLayout(editsLeft, editsSplitterEl);
  if (editsLayoutSeg) {
    for (const btn of Array.from(editsLayoutSeg.children) as HTMLElement[]) {
      btn.classList.toggle("svc-on", btn.dataset.mode === editsLayout);
    }
  }
}
function saveEditsLayoutPref() {
  void svc("/pref", { key: "editsLayout", value: editsLayout }).catch(() => {});
}
function makeSplitter(body: HTMLElement, mode?: () => "side" | "bottom"): HTMLElement {
  const sp = h("div", { class: "svc-splitter", title: "拖动调整分栏大小" });
  // pointer 事件（非 mouse）：setPointerCapture 需要 pointerId，mouse 事件没有该字段
  sp.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const vertical = !!(mode && mode() === "bottom");
    document.body.classList.add(vertical ? "svc-resizing-vert" : "svc-resizing");
    // 拖动可能滑出 iframe 边界（竖直拖尤其容易从底边出去，事件丢失即"卡死"）——
    // pointer capture 把后续事件锁在分隔条上；try 包裹兼容不支持的环境
    try { sp.setPointerCapture((e as PointerEvent).pointerId); } catch {}
    const zoom = parseFloat(document.body.style.zoom || "1") || 1; // 缩放下 clientX/Y 是视觉坐标，宽度值是内容坐标
    const onMove = (ev: PointerEvent) => {
      if (vertical) {
        const bodyH = body.getBoundingClientRect().height / zoom;
        editsBottomH = Math.max(BOTTOM_MIN, Math.min(bodyH - 220 / zoom, startH + (ev.clientY - startY) / zoom));
      } else {
        const bodyW = body.getBoundingClientRect().width / zoom;
        leftWidth = Math.max(LEFT_MIN, Math.min(bodyW - 320 / zoom, startW + (ev.clientX - startX) / zoom));
      }
      applyWidths();
    };
    const onUp = (ev: PointerEvent) => {
      sp.removeEventListener("pointermove", onMove);
      sp.removeEventListener("pointerup", onUp);
      sp.removeEventListener("pointercancel", onUp);
      document.body.classList.remove(vertical ? "svc-resizing-vert" : "svc-resizing");
      try { sp.releasePointerCapture(ev.pointerId); } catch {}
      void svc("/pref", { key: vertical ? "editsBottomH" : "leftWidth", value: vertical ? editsBottomH : leftWidth }).catch(() => {});
    };
    const startY = (e as PointerEvent).clientY;
    const startX = (e as PointerEvent).clientX;
    const startH = editsBottomH;
    const startW = leftWidth;
    sp.addEventListener("pointermove", onMove);
    sp.addEventListener("pointerup", onUp);
    sp.addEventListener("pointercancel", onUp);
  });
  sp.addEventListener("dblclick", () => {
    // 双击复位：上下模式复位列表高度，左右模式复位左栏宽度
    if (mode && mode() === "bottom") { editsBottomH = 340; void svc("/pref", { key: "editsBottomH", value: editsBottomH }).catch(() => {}); }
    else { leftWidth = 440; void svc("/pref", { key: "leftWidth", value: leftWidth }).catch(() => {}); }
    applyWidths();
  });
  return sp;
}
async function loadPrefs() {
  for (const key of ["leftWidth", "editsLayout", "editsBottomH", "defaultDiffView", "defaultWrap", "defaultMdPreview", "uiZoom", "showAllRounds", "snapshotsEnabled"] as const) {
    try {
      const r = await svc<{ value?: unknown }>("/pref", { key });
      if (key === "leftWidth" && typeof r.value === "number" && r.value >= LEFT_MIN) leftWidth = r.value;
      if (key === "editsLayout" && (r.value === "side" || r.value === "bottom")) editsLayout = r.value;
      if (key === "editsBottomH" && typeof r.value === "number" && r.value >= BOTTOM_MIN) editsBottomH = r.value;
      if (key === "defaultDiffView" && (r.value === "side" || r.value === "unified")) {
        prefs.split = r.value !== "unified";
      }
      if (key === "defaultWrap" && typeof r.value === "boolean") prefs.wrap = r.value;
      if (key === "defaultMdPreview" && typeof r.value === "boolean") prefs.mdPreview = r.value;
      if (key === "uiZoom" && typeof r.value === "number" && r.value >= 80 && r.value <= 150) uiZoom = r.value;
      if (key === "showAllRounds" && typeof r.value === "boolean") showAllRounds = r.value;
      if (key === "snapshotsEnabled" && typeof r.value === "boolean") snapshotsEnabled = r.value;
    } catch {}
  }
  applyFonts();
  applyZoom();
  applyWidths();
  if (mounted && activeView === "edits") { paintEditsLeft(); paintEditsRight(); }
}
function renderFileDiff(container: HTMLElement, file: File, opts: { split: boolean; wrap: boolean; bare?: boolean; onChip?: (path: string) => void; mdPreview?: boolean }) {
  const stats = countChanges(file);
  const section = h("section", { class: "svc-file" });
  if (!opts.bare) {
    section.appendChild(h("div", { class: "svc-file-head" },
      h("span", { class: "svc-path", title: file.path }, file.path),
      file.kind === "text" && (stats.added || stats.deleted)
        ? h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + stats.added), h("span", { class: "svc-stat-del" }, "−" + stats.deleted))
        : null,
      file.kind === "binary" ? h("span", { class: "svc-note" }, "二进制文件") : null,
      file.kind === "props" ? h("span", { class: "svc-note" }, "属性变更") : null,
    ));
  }
  const wrapCls = opts.wrap ? " svc-wrap" : "";
  if (file.kind === "deleted") {
    section.appendChild(h("div", { class: "svc-empty" },
      h("div", { class: "svc-empty-box" },
        emptyIcon(),
        h("div", { class: "svc-empty-title" }, "文件已删除"),
        h("div", { class: "svc-empty-note" }, "该文件在本轮已被删除，无 diff 可显示。"))));
  } else if (file.kind === "binary") section.appendChild(h("div", { class: "svc-file-note" }, "二进制文件，不显示内容对照。"));
  else if (file.kind === "props") section.appendChild(h("pre", { class: "svc-file-note", style: "white-space:pre-wrap;margin:0;font-family:var(--svc-mono)" }, (file.raw ?? []).join("\n")));
  else if (file.kind === "raw") section.appendChild(h("pre", { class: "svc-file-note" + wrapCls, style: "white-space:pre;margin:0;font-family:var(--svc-mono)" }, (file.raw ?? []).join("\n")));
  else if (file.hunks.length === 0) section.appendChild(h("div", { class: "svc-file-note" }, "该文件没有可显示的文本差异。"));
  else if (opts.mdPreview && /\.(md|markdown)$/i.test(file.path)) {
    // Markdown 预览：每轮 diff 按 hunk 新侧内容（上下文 + 新增）渲染成排版后的文档片段
    renderMdPreview(section, file);
    container.appendChild(section);
    return;
  }
  else {
    const lang = langOf(file.path);
    const body = h("div", { class: "svc-fileview-body" + wrapCls });
    const leftPanes: HTMLElement[] = [];
    const rightPanes: HTMLElement[] = [];
    let prevEndNew = 0;
    for (const hunk of file.hunks) {
      // Collapsed context between hunks (like the built-in chat diff):
      // "N unmodified lines" derived from the hunk headers' new-file ranges.
      const gap = hunk.newStart - prevEndNew - 1;
      if (gap > 0) body.appendChild(ctxRow(gap));
      if (opts.split && opts.wrap) {
        for (const row of pairHunk(hunk)) body.appendChild(h("div", { class: "svc-splitrow", title: hunk.header }, lineNo(row.l), codeCell(row.l, true, lang), lineNo(row.r), codeCell(row.r, true, lang)));
      } else if (opts.split) {
        // split + no-wrap: two synchronized panes with a fixed center gutter.
        body.classList.add("svc-split-nowrap");
        const panes = h("div", { class: "svc-split-panes" });
        const pl = h("div", { class: "svc-pane svc-pane-l" });
        const pr = h("div", { class: "svc-pane svc-pane-r" });
        for (const row of pairHunk(hunk)) {
          pl.appendChild(h("div", { class: "svc-splitrow", title: hunk.header }, lineNo(row.l), codeCell(row.l, false, lang)));
          pr.appendChild(h("div", { class: "svc-splitrow", title: hunk.header }, lineNo(row.r), codeCell(row.r, false, lang)));
        }
        panes.appendChild(pl); panes.appendChild(pr);
        body.appendChild(panes);
        leftPanes.push(pl); rightPanes.push(pr);
      } else {
        let oldNo = hunk.oldStart, newNo = hunk.newStart;
        for (const line of hunk.lines) {
          const kind: Cell["kind"] = line.t === "+" ? "add" : line.t === "-" ? "del" : "ctx";
          const shownNo = kind === "del" ? oldNo : newNo;
          body.appendChild(h("div", { class: "svc-urow", title: hunk.header },
            h("span", { class: "svc-no" + (kind === "del" ? " svc-no-del" : kind === "add" ? " svc-no-add" : "") }, String(shownNo)),
            h("span", { class: "svc-code svc-u-code" + (kind === "del" ? " svc-code-del" : kind === "add" ? " svc-code-add" : "") },
              h("span", { class: "svc-mark svc-mark-" + (kind === "del" ? "del" : kind === "add" ? "add" : "ctx") }, line.t === " " ? "" : line.t),
              codeText(line.s, lang))));
          if (kind !== "add") oldNo++;
          if (kind !== "del") newNo++;
        }
      }
      prevEndNew = Math.max(prevEndNew, hunk.newStart + hunk.newCount - 1);
    }
    if (leftPanes.length > 0) {
      // Synchronize horizontal scrolling across every pane of this file:
      // the left pane owns the visible scrollbar, the right pane follows.
      const all = [...leftPanes, ...rightPanes];
      let syncing = false;
      for (const p of all) {
        p.addEventListener("scroll", () => {
          if (syncing) return;
          syncing = true;
          for (const q of all) if (q !== p) q.scrollLeft = p.scrollLeft;
          syncing = false;
        });
      }
      for (const p of rightPanes) {
        p.addEventListener("wheel", (e) => {
          const we = e as WheelEvent;
          if (Math.abs(we.deltaX) > Math.abs(we.deltaY)) { e.preventDefault(); leftPanes[0].scrollLeft += we.deltaX; }
        }, { passive: false });
      }
    }
    section.appendChild(body);
  }
  container.appendChild(section);
}

// 可搜索下拉选择器（显示值不可编辑）：点击弹出过滤面板，输入关键字过滤，点选回调 onPick
// items: { label 显示行, stats 右侧统计(可省), value 选中值, title 悬停完整文本(可省) }；cur 当前显示项（同结构）
// 全局单例：同一时刻只开一个弹层，右栏重绘或打开新弹层前先关旧弹层（清外点监听器）
function makeSearchSelect(cur: { label: string; stats?: string; title?: string; value: number }, items: Array<{ label: string; stats?: string; value: number; title?: string }>, onPick: (value: number) => void): HTMLElement {
  const wrap = h("div", { class: "svc-roundsel" });
  const pop = h("div", { class: "svc-popsel", style: "display:none" });
  const filter = h("input", { class: "svc-popsel-filter", placeholder: "输入关键字过滤…" });
  const listEl = h("div", { class: "svc-popsel-list" });
  pop.appendChild(filter); pop.appendChild(listEl);
  const close = () => {
    pop.style.display = "none";
    document.removeEventListener("click", onDoc, true);
    if (closeOpenSelect === close) closeOpenSelect = null;
  };
  const onDoc = (ev: MouseEvent) => { if (!wrap.contains(ev.target as Node)) close(); };
  const renderList = () => {
    clear(listEl);
    const q = (filter as HTMLInputElement).value.trim().toLowerCase();
    let hit = 0;
    items.forEach((L) => {
      // 关键字同时匹配显示行与悬停完整文本（如同名不同目录的文件可按目录搜）
      if (q && !L.label.toLowerCase().includes(q) && !((L.title ?? "")).toLowerCase().includes(q)) return;
      hit++;
      listEl.appendChild(h("button", { class: "svc-popsel-item" + (L.value === cur.value ? " svc-cur" : ""), type: "button", title: L.title ?? L.label, onClick: () => { close(); if (L.value !== cur.value) onPick(L.value); } },
        h("span", { class: "svc-label" }, L.label),
        L.stats ? h("span", { class: "svc-popsel-stats" }, L.stats) : null));
    });
    if (hit === 0) listEl.appendChild(h("div", { class: "svc-popsel-empty" }, "没有匹配的项"));
  };
  wrap.appendChild(h("button", { class: "svc-roundsel-btn", type: "button", title: cur.title ?? cur.label, onClick: () => {
    if (pop.style.display !== "none") { close(); return; }
    closeOpenSelect?.();
    pop.style.display = "";
    (filter as HTMLInputElement).value = "";
    renderList();
    document.addEventListener("click", onDoc, true);
    closeOpenSelect = close;
    (filter as HTMLInputElement).focus();
  } },
    h("span", { class: "svc-label" }, cur.label),
    cur.stats ? h("span", { class: "svc-popsel-stats" }, cur.stats) : null,
    h("span", { class: "svc-chev" }, "▾")));
  wrap.appendChild(pop);
  filter.addEventListener("input", renderList);
  wrap.addEventListener("keydown", (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.stopPropagation(); close(); } });
  return wrap;
}

// ---------- detail pane ----------
// 当前打开的下拉弹层的关闭函数：右栏重绘/新弹层打开前先关，避免外点监听器与脱离 DOM 的弹层残留
let closeOpenSelect: (() => void) | null = null;
// 文件选择项：同文件多条按时间正序编号（最老=第 1 次，最新=第 N 次），与轮次编号方向一致
function fileSelectItems(files: File[]): Array<{ label: string; stats?: string; value: number; title?: string }> {
  const seqByPos = new Map<number, number>();
  const pathTotal = new Map<string, number>();
  for (let i = files.length - 1; i >= 0; i--) {
    const p = files[i].path;
    const n = (pathTotal.get(p) ?? 0) + 1;
    pathTotal.set(p, n);
    seqByPos.set(i, n);
  }
  return files.map((f, i) => {
    const st = countChanges(f);
    const bsp = splitPath(f.path);
    const dup = (pathTotal.get(f.path) ?? 1) > 1;
    return { value: i, label: dup ? `${bsp.name} · 第 ${seqByPos.get(i) ?? 1} 次` : bsp.name, stats: f.kind === "deleted" ? "已删除" : (st.added || st.deleted) ? `+${st.added} −${st.deleted}` : "", title: f.path };
  });
}
type DetailModel = {
  title: string;          // selection heading (file path or entry title)
  when?: string;         // 行1 标题后的时间（三种分组模式统一：标题 · 时间）
  tip?: string;          // 行1 标题的悬停补充（如回合的类型摘要与起止时间）
  files: File[];
  activeFile: number;
  split: boolean;
  wrap: boolean;
  note?: string;          // shown when files is empty
  emptyFiles?: string[];  // 空态附带的文件路径清单（如删除记录展示被删文件）
};
let detailNav: ((delta: number) => void) | null = null; // keyboard hook for the current detail

function seg(container: HTMLElement, items: Array<{ label: string; on: boolean; onClick: () => void }>) {
  const seg = h("div", { class: "svc-seg", role: "group" });
  for (const it of items) seg.appendChild(h("button", { class: "svc-btn" + (it.on ? " svc-on" : ""), type: "button", "aria-pressed": it.on ? "true" : "false", onClick: it.onClick }, it.label));
  container.appendChild(seg);
}

function paintDetail(host: HTMLElement, model: DetailModel, repaint: () => void, onNav?: (idx: number) => void) {
  detailNav = null;
  // 右栏统一结构（三种分组模式同构）：
  //   行1 上下文（标题+统计）/ 行2 工具栏（子项选择器+视图控件+预览/换行）/ 行3 细路径 / 内容区（唯一滚动）
  const { head, body } = rightPanel(host);
  body.classList.add("svc-fit");
  if (model.files.length === 0) {
    head.style.display = "none";
    const listEl = model.emptyFiles && model.emptyFiles.length
      ? h("div", { class: "svc-empty-files" }, ...model.emptyFiles.map((p) => h("div", { class: "svc-empty-file", title: p }, p)))
      : null;
    body.appendChild(h("div", { class: "svc-empty" },
      h("div", { class: "svc-empty-box" },
        emptyIcon(),
        h("div", { class: "svc-empty-title" }, model.title + (model.when ? ` · ${model.when}` : "")),
        h("div", { class: "svc-empty-note" }, model.note ?? "没有可显示的差异。"),
        listEl)));
    return;
  }
  const line1 = h("div", { class: "svc-row", style: "min-width:0" });
  head.appendChild(line1);
  const stats = statsOf(model.files);
  const total = model.files.length;
  const idx = Math.max(0, Math.min(model.activeFile, total - 1));
  const multi = total > 1;

  line1.appendChild(h("span", { class: "svc-head-path", title: model.tip ?? model.title }, model.title + (model.when ? ` · ${model.when}` : "")));
  if (stats.added || stats.deleted) line1.appendChild(h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + stats.added), h("span", { class: "svc-stat-del" }, "−" + stats.deleted)));
  // 工具栏：子项选择器（多文件时）+ 视图控件 + 换行/预览
  const bar = h("div", { class: "svc-toolbar" });
  if (multi) {
    const items = fileSelectItems(model.files);
    bar.appendChild(makeSearchSelect(items[idx], items, (i) => onNav?.(i)));
  }
  const cur = model.files[idx];
  const inMdPreview = prefs.mdPreview && /\.(md|markdown)$/i.test(cur.path);
  seg(bar, [
    { label: "并排", on: model.split, onClick: () => { prefs.split = true; repaint(); } },
    { label: "统一", on: !model.split, onClick: () => { prefs.split = false; repaint(); } },
  ]);
  bar.appendChild(h("button", { class: "svc-btn svc-chiptgl" + (model.wrap && !inMdPreview ? " svc-on" : ""), type: "button", disabled: inMdPreview, title: inMdPreview ? "Markdown 渲染预览下自动换行" : undefined, "aria-pressed": model.wrap ? "true" : "false", onClick: () => { const sc = host.querySelector(".svc-detail") as HTMLElement | null; if (sc && sc.scrollTop > 0) pendingRightScroll = sc.scrollTop; prefs.wrap = !prefs.wrap; repaint(); } }, "换行"));
  if (model.files.some((f) => /\.(md|markdown)$/i.test(f.path))) {
    bar.appendChild(h("button", { class: "svc-btn svc-chiptgl" + (prefs.mdPreview ? " svc-on" : ""), type: "button", title: "Markdown 以渲染预览显示（按变更片段展示，并叠加红绿块级 diff 高亮）", "aria-pressed": prefs.mdPreview ? "true" : "false", onClick: () => { prefs.mdPreview = !prefs.mdPreview; repaint(); } }, "预览"));
  }
  head.appendChild(bar);
  // 行3：当前文件全路径（随选择器切换）
  head.appendChild(h("div", { class: "svc-head-sub", title: cur.path }, cur.path));

  // 内容区：唯一滚动容器（body 是 svc-fit 纵向 flex，直接承载内容）
  const content = h("div", { class: "svc-detail", style: "flex:1;min-height:0" });
  body.appendChild(content);

  renderFileDiff(content, cur, { split: model.split, wrap: model.wrap, bare: true, mdPreview: prefs.mdPreview });
  if (multi && onNav) {
    detailNav = (delta) => { const next = Math.max(0, Math.min(total - 1, idx + delta)); if (next !== idx) onNav(next); };
  }
  if (pendingRightScroll != null) {
    const t = pendingRightScroll;
    pendingRightScroll = null;
    requestAnimationFrame(() => { content.scrollTop = t; });
  }
}

document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
  // 导航只属于 edits 详情；设置页不劫持方向键（否则设置页下拉、滑块被拦）
  if (activeView !== "edits") return;
  if (!detailNav) return;
  if (e.key === "ArrowDown") { e.preventDefault(); detailNav(1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); detailNav(-1); }
});

// ---------- global state ----------
let dir: string | null = null;
let sessionId: string | null = null;
let mounted = false;
let editsWrap!: HTMLElement;
let settingsWrap!: HTMLElement, settingsBody!: HTMLElement;
let editsLeft!: HTMLElement, editsRight!: HTMLElement;
let activeView: "edits" | "settings" = "edits";
let prefs = { split: true, wrap: true, mdPreview: false };
let showAllRounds = true;      // 开关一：按文件视图直接列出全部修改轮次（默认开；仅界面）
let snapshotsEnabled = false;  // 开关二：是否采集完整文件版本快照（默认关；插件读 ui-prefs.json）

// edits state
let editsEntries: AnyRecord[] | null = null;
let editsLoading = false;
let editsFetchError: string | null = null; // 最近一次拉取失败原因（服务未批准/崩溃/超时等），避免误显示成“暂无改动”

// 子会话标签：主会话条目返回空串；子代理条目拼「子会话 · {派发描述}（agent 类型）」
function childSuffix(e: AnyRecord): string {
  if (!(e.sessionId && sessionId && String(e.sessionId) !== sessionId)) return "";
  let label = " · 子会话";
  const t = typeof e.sessionTitle === "string" && e.sessionTitle ? String(e.sessionTitle) : "";
  if (t) label += " · " + (t.length > 24 ? t.slice(0, 24) + "…" : t);
  const a = typeof e.agent === "string" && e.agent ? String(e.agent) : "";
  if (a) label += `（${a}）`;
  return label;
}
// 子会话胶囊：文本=子代理名称（agent 字段，缺省"子代理"），悬停=完整描述。
// 空串=主会话条目（无胶囊）
function childTagEl(e: AnyRecord): HTMLElement | null {
  const full = childSuffix(e);
  if (!full) return null;
  const name = typeof e.agent === "string" && e.agent ? e.agent : "子代理";
  return h("span", { class: "svc-childtag", title: full.replace(/^ · /, "") }, name);
}
function childAgentName(e: AnyRecord): string | null {
  if (!(e.sessionId && sessionId && String(e.sessionId) !== sessionId)) return null;
  return typeof e.agent === "string" && e.agent ? e.agent : "子代理";
}
let editsSeq = 0;
let editsSelected: number | null = null;
let editsFilter = "";
let editsGroupBy: "time" | "type" | "file" | "turn" = "time";
let editsTypeFilter: "all" | "edit" | "add" | "other" | "del" = "all";
let editsDateFilter: "all" | "today" | "yesterday" | "older" = "all";
let editsScopeFilter: "all" | "inproject" = "all";
let fileSelKey: string | null = null; // 按文件分组模式下当前选中的文件（解析后的绝对路径）
let turnSelKey: string | null = null; // 按轮次分组模式下当前选中的回合
let editsPollTimer: ReturnType<typeof setInterval> | null = null;
// 会话间视图状态快照：内存保留最近 12 个会话（iframe 存活期内快速切换秒恢复），
// 同时整包持久化到 /pref（键带会话号）——宿主会按需回收/重建面板 iframe，重建后内存 Map 清空，
// 只靠内存会导致"切走再切回状态全丢"（实测复现）；持久化层让重建后的首次 onReady 也能恢复原样。
// 恢复优先级：内存快照（最新，含未及落盘的滚动位置）> /pref 持久化 > 默认值
type EditViewState = {
  filter: string;
  groupBy: "time" | "type" | "file" | "turn";
  typeFilter: "all" | "edit" | "add" | "del" | "other";
  dateFilter: "all" | "today" | "yesterday" | "older";
  scopeFilter: "all" | "inproject";
  selected: number | null;        // 记录模式选中的索引（数据重载后按 selectedCallId 重新锚定）
  selectedCallId: string | null;
  fileKey: string | null;         // 文件模式选中的文件
  fileRoundCallId: string | null; // 文件模式选中的轮次（callId 锚定，六审 R3）
  turnKey: string | null;         // 轮次模式选中的回合
  leftScroll: number;
  rightScroll: number;
};
const editViewStates = new Map<string, EditViewState>();
const EDIT_VIEW_STATES_MAX = 12;
let pendingLeftScroll: number | null = null;   // 会话恢复时待消费的滚动位置
let pendingRightScroll: number | null = null;
let pendingSelectedCallId: string | null = null;
let editsActiveFile = 0;
let editsParsed = new Map<number, File[]>(); // 随会话缓存整体切换（sessionEditsCache.parsed）
// 按会话缓存 journal 拉取结果（指纹命中即复用，切换会话秒开）
const sessionEditsCache = new Map<string, { fp: string; edits: AnyRecord[]; parsed: Map<number, File[]> }>();
// 按需拉取的改动正文缓存（键 = `${sid}:${entryKey}`，LRU 上限 300 条）：
// /session-edits 全量返回轻量元数据（不截断历史），右栏打开某条/某轮时再通过 /edit-bodies 按需拉正文
type EditBody = { diff: string | null; content: string | null };
const editBodyCache = new Map<string, EditBody>();
const editBodyErrors = new Map<string, string>();
const editBodyInflight = new Map<string, Promise<void>>();
const EDIT_BODY_CACHE_MAX = 300;
const EDIT_TURN_BODY_CAP = 500; // 单轮正文加载上限：防止极端大轮（如旧记录按 180s 聚类出数百条）撑爆内存或缓存抖动
let editBodySeq = 0; // 右栏正文加载代号：切换选中/切会话/切模式递增，过期回调只落缓存不重绘
// 按文件视图的二级页签与版本选择（仅内存态；切文件重置）
let fileDetailTab: "diff" | "versions" = "diff";
let versionSel: { fileKey: string; baseHash: string | null; targetHash: string | null; full: boolean } | null = null;
// 版本快照正文缓存（按 hash，LRU 12 条；单条最大 512 KB）
const snapshotContentCache = new Map<string, SnapContent>();
const snapshotInflight = new Map<string, Promise<void>>();
const SNAPSHOT_CACHE_MAX = 12;

// 相对路径显示：按时间分组卡片展示相对工程目录的路径
function relTo(p: string, base: string | null): string {
  if (!base) return p;
  const norm = p.replace(/\//g, "\\"), b = base.replace(/\//g, "\\").replace(/\\$/, "") + "\\";
  return norm.toLowerCase().startsWith(b.toLowerCase()) ? norm.slice(b.length) : p;
}

// ---------- list helpers ----------
// 空态图标：文件 + 变更符号（弱化呈现，配 svc-empty-box）
function emptyIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const el = document.createElementNS(ns, "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("width", "26");
  el.setAttribute("height", "26");
  el.setAttribute("fill", "none");
  el.setAttribute("stroke", "currentColor");
  el.setAttribute("stroke-width", "1.5");
  el.setAttribute("stroke-linecap", "round");
  el.setAttribute("stroke-linejoin", "round");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z M14 3v5h5 M9.5 15h5 M12 12.5v5");
  el.appendChild(p);
  return el;
}
function searchIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "14"); svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const c = document.createElementNS(ns, "circle"); c.setAttribute("cx", "11"); c.setAttribute("cy", "11"); c.setAttribute("r", "7");
  const l = document.createElementNS(ns, "line"); l.setAttribute("x1", "21"); l.setAttribute("y1", "21"); l.setAttribute("x2", "16.65"); l.setAttribute("y2", "16.65");
  svg.appendChild(c); svg.appendChild(l);
  return svg;
}
function searchBox(value: string, placeholder: string, onInput: (v: string) => void, grow = true): HTMLElement {
  const input = h("input", { placeholder, value, onInput: (e: Event) => onInput((e.target as HTMLInputElement).value) });
  return h("div", { class: "svc-search-wrap", style: grow ? "" : "flex:none;margin:6px 6px 2px" }, searchIcon(), input);
}
// 信息图标（ⓘ）：承载当前视图的范围说明（悬停显示）
function infoIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "14"); svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const c = document.createElementNS(ns, "circle"); c.setAttribute("cx", "12"); c.setAttribute("cy", "12"); c.setAttribute("r", "10");
  const l = document.createElementNS(ns, "line"); l.setAttribute("x1", "12"); l.setAttribute("y1", "16"); l.setAttribute("x2", "12"); l.setAttribute("y2", "12");
  const d = document.createElementNS(ns, "line"); d.setAttribute("x1", "12"); d.setAttribute("y1", "8"); d.setAttribute("x2", "12.01"); d.setAttribute("y2", "8");
  svg.appendChild(c); svg.appendChild(l); svg.appendChild(d);
  return svg;
}
// 刷新图标（rotate-cw）
function refreshIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const poly = document.createElementNS(ns, "polyline"); poly.setAttribute("points", "23 4 23 10 17 10");
  const p = document.createElementNS(ns, "path"); p.setAttribute("d", "M20.49 15a9 9 0 1 1-2.12-9.36L23 10");
  svg.appendChild(poly); svg.appendChild(p);
  return svg;
}
function isAbsPath(p: string): boolean {
  return typeof p === "string" && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\"));
}
// 相对路径按基座目录解析成绝对路径（journal 里的工程内文件是相对形态）；解析不出返回空
function resolvePath(p: string, base: string | null): string {
  if (!p) return "";
  if (isAbsPath(p)) return p;
  if (!base) return "";
  return base.replace(/[\\/]+$/, "") + "\\" + p.replace(/\//g, "\\").replace(/^[\\/]+/, "");
}
// A bordered panel with a head strip (search/controls) and a scrolling body.
// Keeps the body's scroll position across repaints (filter typing, refresh).
function leftPanel(left: HTMLElement): { head: HTMLElement; body: HTMLElement } {
  const prev = left.querySelector(".svc-panel-body") as HTMLElement | null;
  const keep = prev ? prev.scrollTop : 0;
  clear(left);
  left.classList.add("svc-panel");
  const head = h("div", { class: "svc-panel-head" });
  const body = h("div", { class: "svc-panel-body" });
  // 旧滚动位置随 dataset 携带到新 body（消费一次即删）：body 绘画函数里的 rAF 注册晚于
  // 这里的 rAF，直接 rAF 恢复会被后注册的 `scrollTop = keep(新 body 实为 0)` 覆盖归零
  if (keep > 0) body.dataset.keep = String(keep);
  left.appendChild(head); left.appendChild(body);
  return { head, body };
}
function rightPanel(right: HTMLElement): { head: HTMLElement; body: HTMLElement } {
  closeOpenSelect?.(); // 右栏即将重建：先关掉挂在其内的下拉弹层（清外点监听器）
  clear(right);
  right.classList.add("svc-panel");
  const head = h("div", { class: "svc-panel-head svc-col" });
  const body = h("div", { class: "svc-panel-body svc-fit" });
  right.appendChild(head); right.appendChild(body);
  return { head, body };
}
// 复制图标（路径清单一键复制）
function copyIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const rect = document.createElementNS(ns, "rect");
  rect.setAttribute("x", "9"); rect.setAttribute("y", "9"); rect.setAttribute("width", "13"); rect.setAttribute("height", "13"); rect.setAttribute("rx", "2");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1");
  svg.appendChild(rect); svg.appendChild(p);
  return svg;
}
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

// 分组折叠：组头可点击展开/收起（历史组一击可达，不必长滚动）。
// 默认首组无条件展开（最新内容直接可见），其余收起；defaultExpandAll=true 时未手动点过的组默认全展；用户点过的组记住显式状态
const groupCollapsedState = new Map<string, boolean>();
function groupedCards(container: HTMLElement, scope: string, groups: Array<{ key: string; title: string; cards: HTMLElement[]; badge?: HTMLElement | null }>, onToggle: () => void, expandAll = false, defaultExpandAll = false) {
  let first = true;
  for (const g of groups) {
    if (g.cards.length === 0) continue;
    const k = scope + ":" + g.key;
    // 搜索时强制展开全部命中组（匹配项不能藏在折叠组里）；否则按记忆状态，无记忆时按 defaultExpandAll / 首组展开
    const collapsed = expandAll ? false : (groupCollapsedState.get(k) ?? (defaultExpandAll ? false : !first));
    container.appendChild(h("div", { class: "svc-dayhead svc-dayhead-tgl", role: "button", title: collapsed ? "展开这一组" : "收起这一组", onClick: () => { groupCollapsedState.set(k, !collapsed); onToggle(); } },
      h("span", { class: "svc-chev" + (collapsed ? " svc-chev-off" : "") }, "▾"),
      h("span", { class: "svc-dayhead-title" }, g.title),
      g.badge ?? null,
      h("span", { class: "svc-dayhead-cnt" }, String(g.cards.length))));
    if (!collapsed) for (const c of g.cards) container.appendChild(c);
    first = false;
  }
}
// body 的滚动保持值：优先 dataset.keep（leftPanel 重建时携带的旧位置，消费一次即删）
function takeBodyKeep(body: HTMLElement): number {
  const v = body.dataset.keep;
  if (v != null) { delete body.dataset.keep; const n = Number(v); return Number.isFinite(n) ? n : 0; }
  return body.scrollTop;
}
function statSpan(added: number, deleted: number) {
  return (added || deleted) ? h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + added), h("span", { class: "svc-stat-del" }, "−" + deleted)) : null;
}

// ---------- edits view ----------
function entryKeyOf(e: AnyRecord): string {
  if (typeof e.key === "string" && e.key) return e.key;
  if (typeof e.callId === "string" && e.callId) return "c:" + e.callId;
  return "";
}
function bodyCacheKey(sid: string, key: string): string {
  return `${sid}:${key}`;
}
function putEditBody(sid: string, key: string, body: EditBody, minCap = EDIT_BODY_CACHE_MAX) {
  const ck = bodyCacheKey(sid, key);
  editBodyCache.delete(ck); // 刷新 LRU 顺序
  editBodyCache.set(ck, body);
  const cap = Math.max(EDIT_BODY_CACHE_MAX, minCap);
  while (editBodyCache.size > cap) {
    const oldest = editBodyCache.keys().next().value;
    if (oldest === undefined) break;
    editBodyCache.delete(oldest);
  }
}
function hasInlineBody(e: AnyRecord): boolean {
  return e.diff !== undefined || e.content !== undefined;
}
function needsEditBody(e: AnyRecord, sid: string | null): boolean {
  if (!sid || hasInlineBody(e)) return false;
  if (e.hasDiff !== true && e.hasContent !== true) return false;
  const k = entryKeyOf(e);
  if (!k) return false;
  return !editBodyCache.has(bodyCacheKey(sid, k));
}
function getEditBody(e: AnyRecord): EditBody {
  if (hasInlineBody(e)) {
    return {
      diff: typeof e.diff === "string" ? e.diff : null,
      content: typeof e.content === "string" ? e.content : null,
    };
  }
  const k = entryKeyOf(e);
  if (sessionId && k) {
    const ck = bodyCacheKey(sessionId, k);
    const hit = editBodyCache.get(ck);
    if (hit) {
      // 命中时刷新 LRU 顺序，避免正在查看的条目先被淘汰
      editBodyCache.delete(ck);
      editBodyCache.set(ck, hit);
      return hit;
    }
  }
  return { diff: null, content: null };
}
// 优先读服务端预计算的轻量增删行数，零 diff 解析开销；旧 service 未返回时回退前端解析
function entryStats(e: AnyRecord, idx?: number): { added: number; deleted: number } {
  if (typeof e.statAdd === "number") return { added: e.statAdd, deleted: Number(e.statDel ?? 0) };
  return idx != null ? statsOf(filesOfEdit(idx)) : { added: 0, deleted: 0 };
}
function missingBodyKeys(idxs: number[]): string[] {
  const sid = sessionId;
  const edits = editsEntries;
  if (!sid || !edits) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const i of idxs) {
    const e = edits[i];
    if (!e) continue;
    const k = entryKeyOf(e);
    if (!k) continue;
    const ck = bodyCacheKey(sid, k);
    // 已命中的键刷新 LRU 位置，防止大轮次分片拉取剩余条目时先把同轮已缓存条目挤出（四审 RISK-2）
    const hit = editBodyCache.get(ck);
    if (hit) { editBodyCache.delete(ck); editBodyCache.set(ck, hit); continue; }
    if (!needsEditBody(e, sid) || seen.has(k) || editBodyErrors.has(ck)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}
function firstBodyError(idxs: number[]): string | null {
  const sid = sessionId;
  const edits = editsEntries;
  if (!sid || !edits) return null;
  for (const i of idxs) {
    const e = edits[i];
    if (!e) continue;
    const k = entryKeyOf(e);
    if (!k) continue;
    const err = editBodyErrors.get(bodyCacheKey(sid, k));
    if (err) return err;
  }
  return null;
}
function loadEditBodies(keys: string[], seq: number, onReady: () => void, minCap = EDIT_BODY_CACHE_MAX) {
  const sid = sessionId;
  if (!sid || keys.length === 0) return;
  // 动态容量至少盖住本批全部键，防止单轮超默认缓存上限时后片淘汰前片导致无限重拉（三审 BUG-2）
  const effCap = Math.max(EDIT_BODY_CACHE_MAX, minCap, keys.length + 20);
  const waits: Array<Promise<void>> = [];
  const toFetch: string[] = [];
  for (const k of keys) {
    const ck = bodyCacheKey(sid, k);
    const inflight = editBodyInflight.get(ck);
    if (inflight) waits.push(inflight);
    else toFetch.push(k);
  }
  // 单次最多批量拉 200 条（匹配服务端上限，超大回合自动分片）
  const CHUNK = 200;
  for (let off = 0; off < toFetch.length; off += CHUNK) {
    const chunk = toFetch.slice(off, off + CHUNK);
    const p = withTimeout(svc<{ ok?: boolean; bodies?: Record<string, EditBody>; error?: string }>("/edit-bodies", { sessionId: sid, keys: chunk }), 15000).then((r) => {
      if (r.error) {
        for (const k of chunk) editBodyErrors.set(bodyCacheKey(sid, k), String(r.error));
        return;
      }
      const bodies = r.bodies ?? ({} as Record<string, EditBody>);
      for (const k of chunk) {
        editBodyErrors.delete(bodyCacheKey(sid, k));
        // 服务端确实未找到该条时也写入空体，防止重绘时死循环重发请求
        putEditBody(sid, k, bodies[k] ?? { diff: null, content: null }, effCap);
      }
    }, (e) => {
      const msg = String((e as Error)?.message ?? e);
      for (const k of chunk) editBodyErrors.set(bodyCacheKey(sid, k), msg);
    }).finally(() => {
      for (const k of chunk) editBodyInflight.delete(bodyCacheKey(sid, k));
    });
    for (const k of chunk) editBodyInflight.set(bodyCacheKey(sid, k), p);
    waits.push(p);
  }
  void Promise.all(waits).then(() => {
    if (seq !== editBodySeq || sessionId !== sid) return;
    onReady();
  });
}
function renderBodyPending(host: HTMLElement, err: string | null, onRetry: () => void) {
  if (err) {
    host.appendChild(h("div", { class: "svc-empty" },
      h("div", { class: "svc-empty-box" },
        h("div", { class: "svc-error", style: "width:100%;box-sizing:border-box" }, "加载改动正文失败：" + err),
        h("button", { class: "svc-btn", type: "button", onClick: onRetry }, "重试"))));
  } else {
    host.appendChild(h("div", { class: "svc-empty" }, "正在加载改动详情…"));
  }
}

function filesOfEdit(i: number): File[] {
  const e = editsEntries![i];
  // 正文尚未按需拉回时不缓存空壳，拉回后再解析写入 editsParsed
  if (needsEditBody(e, sessionId)) return [];
  let files = editsParsed.get(i);
  if (!files) {
    const body = getEditBody(e);
    files = body.diff ? parseUnifiedDiff(body.diff) : [];
    // diff 没有文件头（只有 hunk）时，用记录自身的 files 回填占位路径（条目文件列表与解析段数一致时按序对应）
    const recFiles = Array.isArray(e.files) ? e.files.map(String) : [];
    const isPlaceholderPath = (p: string) => p === "(未知文件)" || p === "(原始 diff)";
    if (files.length > 0 && recFiles.length > 0) {
      if (files.length === recFiles.length) {
        files = files.map((f, k) => (isPlaceholderPath(f.path) ? { ...f, path: recFiles[k] } : f));
      } else if (files.length === 1 && isPlaceholderPath(files[0].path)) {
        files = [{ ...files[0], path: recFiles.join(", ") || files[0].path }];
      }
    }
    // `write` entries carry the written content instead of a patch: show it
    // as an all-additions diff so new files are reviewable too.
    if (files.length === 0 && body.content && Array.isArray(e.files) && e.files.length) {
      const lines = body.content.replace(/\r\n/g, "\n").split("\n");
      files = e.files.map((p: any) => ({
        path: String(p), kind: "text",
        hunks: [{ header: "@@ -0,0 +1," + lines.length + " @@ (新建/整体写入)", oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length, lines: lines.map((s) => ({ t: "+", s })) }],
      }));
    }
    // 删除条目不造 raw 文件壳（空壳会让 paintDetail 走文件渲染而不显示删除说明）
    if (!e.deleted && files.length === 0 && Array.isArray(e.files) && e.files.length) files = e.files.map((p: any) => ({ path: String(p), kind: "raw", hunks: [], raw: [] }));
    editsParsed.set(i, files);
  }
  return files;
}

// Select a record without rebuilding the list (keeps the left scroll position).
function selectEdit(i: number) {
  editsSelected = i; editsActiveFile = 0;
  pendingSelectedCallId = null; // 手动选中即作废会话恢复锚点（否则下次刷新跳回离开时的旧记录）
  editsLeft.querySelectorAll(".svc-card.svc-on").forEach((n) => n.classList.remove("svc-on"));
  editsLeft.querySelector(`.svc-card[data-i="${i}"]`)?.classList.add("svc-on");
  paintEditsRight();
  trackViewStateChange(sessionId, true); // 选中变化立即落盘（防止 iframe 被回收时丢选中）
}
// ---------- 会话间视图状态（切走保存、切回恢复） ----------
// 会话视图状态的 /pref 持久化（键 = `viewState:<sid>`）；与内存 Map 双写双读。
// 关键：保存时机不能只靠 switchSessionContext——宿主可能在任何时刻回收 iframe（面板关闭/应用退出），
// 没有任何回调机会。因此持续追踪"当前会话的可保存状态"（captureLiveViewState），在
// ①会话切换 ②过滤/选中/分组变化 ③滚动（节流）时刷新内存快照并 debounce 落盘，
// 保证任意时刻磁盘上都有一份尽量新的快照，iframe 被杀也能恢复。
const viewStatePersistTimers = new Map<string, ReturnType<typeof setTimeout>>();
function persistViewState(sid: string | null) {
  if (!sid) return;
  const st = editViewStates.get(sid);
  if (!st) return;
  const t = viewStatePersistTimers.get(sid);
  if (t) clearTimeout(t);
  viewStatePersistTimers.set(sid, setTimeout(() => {
    viewStatePersistTimers.delete(sid);
    void svc("/pref", { key: `viewState:${sid}`, value: JSON.stringify(st) }).catch(() => {});
  }, 600));
}
// 采集当前活跃会话的即时视图状态（DOM 滚动位置 + 模块级过滤/选中），不落 DOM 重绘。
// 设置页打开时 edits 容器 display:none，scrollTop 读出来恒为 0——继承内存快照旧值，避免覆盖已保存滚动位置
function captureLiveViewState(sid: string | null): EditViewState | null {
  if (!sid) return null;
  const prev = editViewStates.get(sid);
  const body = editsLeft.querySelector(".svc-panel-body") as HTMLElement | null;
  const detail = editsRight.querySelector(".svc-detail") as HTMLElement | null;
  const visible = activeView === "edits";
  return {
    filter: editsFilter,
    groupBy: editsGroupBy,
    typeFilter: editsTypeFilter,
    dateFilter: editsDateFilter,
    scopeFilter: editsScopeFilter,
    selected: editsSelected,
    selectedCallId: editsSelected != null && editsEntries?.[editsSelected] ? String(editsEntries[editsSelected].callId ?? "") : null,
    fileKey: fileSelKey,
    fileRoundCallId,
    turnKey: turnSelKey,
    leftScroll: visible && body ? body.scrollTop : (prev?.leftScroll ?? pendingLeftScroll ?? 0),
    rightScroll: visible && detail ? detail.scrollTop : (prev?.rightScroll ?? pendingRightScroll ?? 0),
  };
}
// 更新内存快照 + debounce 落盘（可选仅滚动节流：滚动高频触发时跳过重绘相关字段无影响，字段本就全量采集）
function trackViewStateChange(sid: string | null, immediate = false) {
  if (!sid || activeView === "settings") return;
  const st = captureLiveViewState(sid);
  if (!st) return;
  editViewStates.set(sid, st);
  if (editViewStates.size > EDIT_VIEW_STATES_MAX) {
    const oldest = editViewStates.keys().next().value;
    if (oldest !== undefined && oldest !== sid) { editViewStates.delete(oldest); void svc("/pref", { key: `viewState:${oldest}`, value: null }).catch(() => {}); }
  }
  // 离散变更（过滤/选中/切会话）立即 flush——宿主回收 iframe 不挑时机，600ms debounce 内被杀即丢（六审 R7）；
  // 仅滚动保留 600ms debounce（高频合并，最多丢最后一段滚动）
  if (immediate) {
    if (viewStateRestoring.has(sid)) return; // 同 R2：恢复在途不落盘
    const t = viewStatePersistTimers.get(sid);
    if (t) { clearTimeout(t); viewStatePersistTimers.delete(sid); }
    void svc("/pref", { key: `viewState:${sid}`, value: JSON.stringify(st) }).catch(() => {});
    return;
  }
  persistViewState(sid);
}
function sanitizeViewState(raw: unknown): EditViewState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as AnyRecord;
  const groupBys = ["time", "type", "file", "turn"];
  const editTypes = ["all", "edit", "add", "del", "other"];
  const dates = ["all", "today", "yesterday", "older"];
  const scopes = ["all", "inproject"];
  const num = (v: unknown, fallback = 0) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback);
  const sOrNull = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    filter: typeof o.filter === "string" ? o.filter : "",
    groupBy: pickStr(o.groupBy, groupBys, "time"),
    typeFilter: pickStr(o.typeFilter, editTypes, "all"),
    dateFilter: pickStr(o.dateFilter, dates, "all"),
    scopeFilter: pickStr(o.scopeFilter, scopes, "all"),
    selected: typeof o.selected === "number" && Number.isFinite(o.selected) && o.selected >= 0 ? o.selected : null,
    selectedCallId: sOrNull(o.selectedCallId),
    fileKey: sOrNull(o.fileKey),
    fileRoundCallId: sOrNull(o.fileRoundCallId),
    turnKey: sOrNull(o.turnKey),
    leftScroll: num(o.leftScroll),
    rightScroll: num(o.rightScroll),
  };
}
function pickStr<T extends string>(v: unknown, allowed: string[], fallback: T): T {
  return typeof v === "string" && (allowed as string[]).includes(v) ? v as T : fallback;
}

// ---------- 持续追踪当前会话的视图状态（挂接在各状态变更点 + 滚动节流） ----------
let viewStateTrackTimer: ReturnType<typeof setTimeout> | null = null;
function trackViewStateThrottled() { trackViewStateChange(sessionId); }
function trackViewStateScroll() {
  // 滚动高频：500ms 节流，一次定时器覆盖连续滚动
  if (viewStateTrackTimer) return;
  viewStateTrackTimer = setTimeout(() => { viewStateTrackTimer = null; trackViewStateChange(sessionId); }, 500);
}
// 在每个会话内的状态变更点调用：过滤/分组/筛选、选中、滚动、diff 打开等
function hookViewStateTracking() {
  const hook = (rootEl: HTMLElement) => {
    rootEl.addEventListener("scroll", (e) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.classList?.contains("svc-panel-body") || t.classList?.contains("svc-detail"))) trackViewStateScroll();
    }, true); // 捕获阶段：内部滚动容器不冒泡
  };
  hook(editsLeft); hook(editsRight);
}

function saveEditsViewState(sid: string | null) {
  if (!sid) return;
  const st = captureLiveViewState(sid); // 与持续追踪共用同一采集逻辑，保证口径一致
  if (!st) return;
  editViewStates.set(sid, st);
  if (editViewStates.size > EDIT_VIEW_STATES_MAX) {
    const oldest = editViewStates.keys().next().value;
    if (oldest !== undefined && oldest !== sid) { editViewStates.delete(oldest); void svc("/pref", { key: `viewState:${oldest}`, value: null }).catch(() => {}); }
  }
  // 恢复在途的会话：内存快照是默认态，落盘会覆盖磁盘真实快照（六审 R2）——只留内存，跳过 flush
  if (viewStateRestoring.has(sid)) return;
  // 切会话时刻的保存立即 flush：宿主回收 iframe 不挑时机，debounce 内被杀即丢切换前的状态（六审 R7）
  const t = viewStatePersistTimers.get(sid);
  if (t) { clearTimeout(t); viewStatePersistTimers.delete(sid); }
  void svc("/pref", { key: `viewState:${sid}`, value: JSON.stringify(st) }).catch(() => {});
}
// iframe 重建后的兜底恢复：内存 Map 没有（新 iframe 实例）时从 /pref 读回该会话的持久化快照。
// 内存命中走同步快路径；未命中异步读盘。调用方把"恢复完成"与"重绘 + loadEdits"绑定在 Promise 链上，
// 保证异步分支恢复后按真实快照（过滤/分组/选中锚点/滚动位置）重新绘制。
let viewStateRestoreSeq = 0; // 恢复代号：快速连切 A→B→C 时只认最新一次的落地，旧响应不 apply（六审 R1）
// 恢复在途的会话集合：这些会话的内存快照还是默认态，切走时跳过落盘（六审 R2——默认态会覆盖磁盘真实快照）
const viewStateRestoring = new Set<string>();
async function restoreViewStateFromPref(sid: string | null): Promise<void> {
  const seq = ++viewStateRestoreSeq;
  applyEditsViewState(sid); // 内存命中即同步恢复（最新）
  if (!sid || editViewStates.has(sid)) return;
  viewStateRestoring.add(sid); // 标记恢复在途：期间该会话的切走保存跳过落盘（内存快照是默认态，落盘会污染磁盘）
  try {
    const r = await svc<{ value?: unknown }>("/pref", { key: `viewState:${sid}` });
    viewStateRestoring.delete(sid);
    if (seq !== viewStateRestoreSeq || sid !== sessionId) return; // 迟到响应：目标会话已变，放弃落地（六审 R1）
    // /pref 存的是 JSON 字符串：先反序列化再校验（六审 B1——漏 parse 会让磁盘层整体失效）
    let raw = r.value;
    if (typeof raw === "string") {
      try { raw = JSON.parse(raw); } catch { raw = null; }
    }
    const st = sanitizeViewState(raw);
    if (st) {
      editViewStates.set(sid, st);
      applyEditsViewState(sid); // 用持久化快照覆盖默认值（含过滤/选中锚点/滚动位置）
    }
  } catch { viewStateRestoring.delete(sid); }
}
function applyEditsViewState(sid: string | null): void {
  const st = sid ? editViewStates.get(sid) : undefined;
  editsFilter = st?.filter ?? "";
  editsGroupBy = st?.groupBy ?? "time";
  editsTypeFilter = st?.typeFilter ?? "all";
  editsDateFilter = st?.dateFilter ?? "all";
  editsScopeFilter = st?.scopeFilter ?? "all";
  editsSelected = st?.selected ?? null;
  fileSelKey = st?.fileKey ?? null;
  fileRoundCallId = st?.fileRoundCallId ?? null;
  turnSelKey = st?.turnKey ?? null;
  editsActiveFile = 0;
  pendingSelectedCallId = st?.selectedCallId ?? null;
  // 无快照的新会话从顶部开始（0 而不是 null：避免沿用旧会话留在 DOM 里的滚动偏移）
  pendingLeftScroll = st ? st.leftScroll : 0;
  pendingRightScroll = st ? st.rightScroll : 0;
}

function loadEdits() {
  if (!sessionId || editsLoading) return Promise.resolve();
  const sid = sessionId; // 回调只信发起时的会话（防切会话后旧响应写入新会话缓存）
  const seq = ++editsSeq;
  const cached = sessionEditsCache.get(sid);
  // 指纹命中前的乐观渲染：有缓存直接上屏（无 loading 态），没有才进读取态
  if (cached) { editsEntries = cached.edits; editsParsed = cached.parsed; }
  else { editsEntries = null; editsParsed = new Map(); editsLoading = true; paintEditsLeft(); }
  return withTimeout(svc<{ edits: AnyRecord[]; unchanged?: boolean; fingerprint?: string; error?: string }>("/session-edits", { sessionId: sid, fingerprint: cached?.fp, metaOnly: true }), 15000).then((r) => {
    if (seq !== editsSeq) return;
    editsLoading = false;
    // 服务错误体（{error}）不能当成空清单——否则界面谎报"本会话没有改动"
    if ((r as AnyRecord).error) { editsFetchFailed(sid, String((r as AnyRecord).error)); return; }
    const hadFetchError = editsFetchError !== null;
    editsFetchError = null;
    if (r.unchanged && cached) {
      // journal 无变化：完全复用缓存（含解析结果）。只有选中锚点漂移（或刚脱离错误态）时才补重绘——
      // 无条件重绘会把切换会话时恢复的滚动位置清零
      editsEntries = cached.edits; editsParsed = cached.parsed;
      const prevSel = editsSelected;
      reanchorSelected();
      if (editsSelected !== prevSel || hadFetchError) { paintEditsLeft(); paintEditsRight(); }
    } else {
      editsEntries = r.edits ?? [];
      const parsed = new Map<number, File[]>();
      editsParsed = parsed;
      if (r.fingerprint) { sessionEditsCache.set(sid, { fp: r.fingerprint, edits: editsEntries, parsed }); capSessionEditsCache(sid); }
      reanchorSelected();
      paintEditsLeft(); paintEditsRight();
    }
  }, (e) => {
    if (seq !== editsSeq) return;
    editsFetchFailed(sid, String((e as Error)?.message ?? e));
  });
}
// 拉取失败：保留缓存数据照常展示（清空会把界面打回空态且轮询 unchanged 不会重绘恢复）
function editsFetchFailed(sid: string, msg: string) {
  editsLoading = false;
  editsFetchError = msg; // 左栏据此显示错误与处理提示，而不是误报“暂无改动”
  dbg("edits-fetch-error", { error: msg.slice(0, 200) });
  const c = sessionEditsCache.get(sid);
  if (c) { editsEntries = c.edits; editsParsed = c.parsed; }
  else editsEntries = null;
  paintEditsLeft();
}
// 会话恢复/数据重载后的选中重锚定：journal 新记录插头部，索引会漂移，按 callId 校正
function reanchorSelected() {
  if (!editsEntries) return;
  if (pendingSelectedCallId) {
    const k = editsEntries.findIndex((e) => String(e.callId ?? "") === pendingSelectedCallId);
    editsSelected = k >= 0 ? k : null;
    pendingSelectedCallId = null;
  } else if (editsSelected != null && editsSelected >= editsEntries.length) {
    editsSelected = null;
  }
}
// 会话缓存上限：超出时淘汰最旧的会话（防多会话使用后缓存无界增长）
function capSessionEditsCache(keepKey: string) {
  const MAX = 8;
  while (sessionEditsCache.size > MAX) {
    let oldest: string | null = null;
    for (const k of sessionEditsCache.keys()) { if (k !== keepKey) { oldest = k; break; } }
    if (!oldest) break;
    sessionEditsCache.delete(oldest);
  }
}

// 轻量轮询：会话有新改动时自动刷新左清单，免手动点「刷新」。
// 守卫：只看 edits 视图、面板可见、用户没在输入框里打字；数据没变就不重绘。
function pollEdits() {
  if (activeView !== "edits" || !sessionId || editsLoading) return;
  if (document.visibilityState !== "visible") return;
  // 下拉弹层打开期间不重绘右栏（否则打开中的弹层会被刷新销毁）
  if (closeOpenSelect) return;
  const ae = document.activeElement;
  if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA")) return;
  const sid = sessionId;
  const seq = ++editsSeq;
  const cached = sessionEditsCache.get(sid);
  const prev = editsEntries;
  void withTimeout(svc<{ edits: AnyRecord[]; unchanged?: boolean; fingerprint?: string; error?: string }>("/session-edits", { sessionId: sid, fingerprint: cached?.fp, metaOnly: true }), 15000).then((r) => {
    if (seq !== editsSeq) return;
    if ((r as AnyRecord).error) return; // 轮询容忍单次失败，下次轮询重试
    if (r.unchanged && cached) {
      editsEntries = cached.edits; editsParsed = cached.parsed;
      if (editsFetchError) { editsFetchError = null; paintEditsBody(); } // 失败态恢复后清掉错误提示
      if (!prev) { reanchorSelected(); paintEditsBody(); } // 失败态恢复后补一次绘制
      return; // 无变化零成本
    }
    const next = r.edits ?? [];
    editsFetchError = null;
    if (r.fingerprint) {
      const parsed = new Map<number, File[]>(); // 缓存与现场共用同一个 Map（分离会导致缓存永远不填充）
      sessionEditsCache.set(sid, { fp: r.fingerprint, edits: next, parsed });
      capSessionEditsCache(sid);
      editsParsed = parsed;
    }
    const changed = next.length !== prev?.length ||
      (next.length > 0 && prev && prev.length > 0 && (String(next[0].callId ?? "") !== String(prev[0].callId ?? "") || Number(next[0].ts) !== Number(prev[0].ts)));
    if (!changed) { editsEntries = next; if (!r.fingerprint) editsParsed = new Map(); return; }
    // journal 是新记录在前（索引会漂移）：优先用会话恢复锚点，其次按 callId 锚定当前选中记录
    const pendingId = pendingSelectedCallId;
    pendingSelectedCallId = null;
    const selId = pendingId ?? (editsSelected != null && prev && prev[editsSelected] ? String(prev[editsSelected].callId ?? "") : "");
    editsEntries = next;
    if (selId) {
      const k = next.findIndex((e) => String(e.callId ?? "") === selId);
      editsSelected = k >= 0 ? k : null;
    } else if (editsSelected != null && editsSelected >= next.length) {
      editsSelected = null;
    }
    paintEditsBody();
    // 文件模式下选中文件可能新增了轮次，同步刷新右栏回放
    if (editsGroupBy === "file" && fileSelKey) paintEditsFileRight();
    if (editsGroupBy === "turn" && turnSelKey) paintEditsTurnRight();
    // 仅当选中记录因轮转/截断消失时才需要收回右侧详情
    if (selId && editsSelected == null) paintEditsRight();
  }, () => { if (seq === editsSeq) editsLoading = false; });
}

// ---------- edits 视图的过滤/分组判定（模块级：轮次回放与列表共用同一套口径） ----------
function editKind(e: AnyRecord): "edit" | "add" | "del" | "other" {
  if (e.deleted) return "del";
  const tool = String(e.tool ?? "").toLowerCase();
  return tool === "write" || tool === "batchwrite" ? "add" : tool === "edit" ? "edit" : "other";
}
function editInDateRange(ts: number): boolean {
  if (editsDateFilter === "all") return true;
  const now = new Date();
  const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yest0 = today0 - 86400000;
  return editsDateFilter === "today" ? ts >= today0
    : editsDateFilter === "yesterday" ? ts >= yest0 && ts < today0
    : ts < yest0;
}
function editInProject(e: AnyRecord): boolean {
  if (!dir) return false;
  const base = dir.replace(/[\\/]+$/, "").toLowerCase() + "\\";
  const files = Array.isArray(e.files) ? e.files : [];
  return files.some((f) => {
    const abs = resolvePath(String(f), dir);
    return !!abs && abs.replace(/\//g, "\\").toLowerCase().startsWith(base);
  });
}
function editMatchesFilters(e: AnyRecord): boolean {
  if (!editInDateRange(Number(e.ts))) return false;
  if (editsTypeFilter !== "all" && editKind(e) !== editsTypeFilter) return false;
  if (editsScopeFilter === "inproject" && !editInProject(e)) return false;
  const q = editsFilter.trim().toLowerCase();
  if (q) {
    const files = Array.isArray(e.files) ? e.files.map(String).join(" ") : "";
    if (!(files.toLowerCase().includes(q) || String(e.tool).toLowerCase().includes(q))) return false;
  }
  return true;
}
// 路径比较键：按当前工程目录解析相对路径，统一斜杠/小写（显示仍用原始 key）
function normPathKey(p: string): string {
  const raw = String(p ?? "");
  if (!raw) return "";
  const abs = resolvePath(raw, dir) || raw;
  return abs.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}
// 一条记录涉及的所有文件分组键（多文件补丁会出现在每个涉及文件的卡片下）
function editFileKeys(e: AnyRecord): string[] {
  const files = Array.isArray(e.files) ? e.files.map(String).filter(Boolean) : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const key = resolvePath(f, dir) || f;
    const lk = normPathKey(key);
    if (seen.has(lk)) continue;
    seen.add(lk);
    out.push(key);
  }
  if (out.length === 0) out.push("(未解析到文件路径)");
  return out;
}
function snapshotRefsOf(e: AnyRecord): SnapRef[] {
  const arr = Array.isArray(e?.snapshots) ? e.snapshots : [];
  const out: SnapRef[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const r = item as AnyRecord;
    if (typeof r.hash !== "string" || !/^[a-f0-9]{64}$/.test(r.hash)) continue;
    out.push({
      path: String(r.path ?? ""),
      hash: r.hash,
      size: Number.isFinite(Number(r.size)) ? Number(r.size) : 0,
      gzSize: Number.isFinite(Number(r.gzSize)) ? Number(r.gzSize) : 0,
    });
  }
  return out;
}
function snapshotRefForFile(e: AnyRecord, fileKey: string): SnapRef | null {
  const target = normPathKey(fileKey);
  if (!target) return null;
  for (const r of snapshotRefsOf(e)) {
    if (normPathKey(r.path) === target) return r;
  }
  return null;
}
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return Math.round(n) + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}
function snapCacheKey(sid: string, hash: string): string { return `${sid}:${hash}`; }
function putSnapshotContent(sid: string, hash: string, val: SnapContent): void {
  const k = snapCacheKey(sid, hash);
  snapshotContentCache.delete(k);
  snapshotContentCache.set(k, val);
  while (snapshotContentCache.size > SNAPSHOT_CACHE_MAX) {
    const oldest = snapshotContentCache.keys().next().value;
    if (oldest === undefined) break;
    snapshotContentCache.delete(oldest);
  }
}
function peekSnapshotContent(hash: string): SnapContent | undefined {
  if (!sessionId) return { content: null, missing: true };
  const k = snapCacheKey(sessionId, hash);
  const hit = snapshotContentCache.get(k);
  if (!hit) return undefined;
  snapshotContentCache.delete(k);
  snapshotContentCache.set(k, hit);
  return hit;
}
function dropSnapshotContent(hash: string): void {
  if (!sessionId) return;
  snapshotContentCache.delete(snapCacheKey(sessionId, hash));
}
// 按记录 key 向 service 请求快照正文；完成后回调 onDone（由调用方判断当前视图是否仍有效）
function requestSnapshotContent(entryKey: string, hash: string, onDone: () => void): void {
  const sid = sessionId;
  if (!sid || !entryKey || !hash) return;
  const k = snapCacheKey(sid, hash);
  if (snapshotContentCache.has(k)) { onDone(); return; }
  let p = snapshotInflight.get(k);
  if (!p) {
    p = withTimeout(svc<AnyRecord>("/snapshots", { sessionId: sid, keys: [entryKey] }), 15000)
      .then((r) => {
        if (!r || r.error) {
          putSnapshotContent(sid, hash, { content: null, missing: false, error: String(r?.error ?? "读取快照失败") });
          return;
        }
        const arr = Array.isArray(r.snapshots?.[entryKey]) ? r.snapshots[entryKey] : [];
        const item = arr.find((x: AnyRecord) => x && x.hash === hash);
        if (!item || item.missing === true || typeof item.content !== "string") {
          putSnapshotContent(sid, hash, { content: null, missing: true });
        } else {
          putSnapshotContent(sid, hash, { content: item.content, missing: false });
        }
      }, (e) => {
        putSnapshotContent(sid, hash, { content: null, missing: false, error: String((e as Error)?.message ?? e) });
      })
      .finally(() => { snapshotInflight.delete(k); });
    snapshotInflight.set(k, p);
  }
  void p.then(() => {
    if (sessionId === sid && editsGroupBy === "file" && fileDetailTab === "versions" && activeView === "edits") onDone();
  });
}

// ---------- 路径复制（AI 修改记录清单） ----------
// 单文件路径文本：工程内取相对路径（正斜杠），工程外取原路径；Map 去重（小写键防大小写形态重复，保留首现形态），换行分隔。
// 跳过 $ 占位（删除捕获抽出的未解析环境变量路径，如 $TEMP/[tmp]/x）与含 glob 通配的 rm 参数残留
function filePathsText(files: string[]): string {
  const base = dir ? dir.replace(/[\\/]+$/, "").toLowerCase() + "\\" : "";
  const out = new Map<string, string>();
  for (const f of files) {
    if (!f || f.includes("$") || /[*?]/.test(f)) continue;
    const abs = resolvePath(f, dir) || f;
    const norm = abs.replace(/\//g, "\\");
    const lk = norm.toLowerCase();
    if (base && norm.toLowerCase().startsWith(base)) out.set(lk, norm.slice(base.length).replace(/\\/g, "/"));
    else out.set(lk, abs);
  }
  return Array.from(out.values()).join("\n");
}
// 条目级复制 chip：span 承载（卡片本身是 button，避免 button 嵌套 button 的解析/焦点怪癖），
// stopPropagation 防止触发卡片打开 diff；文本为空时点击无操作
function copyChipEl(getText: () => string, title: string): HTMLElement {
  return h("span", { class: "svc-copychip", title, onClick: (ev: Event) => {
    ev.stopPropagation();
    const text = getText();
    if (!text) return;
    void copyTextToClipboard(text).then((ok) => {
      void host.toast({ kind: ok ? "success" : "error", message: ok ? "已复制文件路径" : "复制失败（剪贴板不可用）" });
    });
  } }, copyIcon());
}
// 工具栏批量复制：遍历当前过滤条件下的全部条目（随“全部位置/仅工程内”范围与其他筛选联动），路径去重换行分隔。
// 只输出工程内文件：跳过删除条目（2026-12-15 用户定案）、删除捕获抽出的 $ 环境变量占位路径、工程外/临时目录文件——
// 输出目标是任务单或提交清单，混入临时与不存在路径只会添乱
function copyEditsListPaths(style: "rel" | "abs") {
  const edits = editsEntries ?? [];
  if (!edits.length) return;
  const base = dir ? dir.replace(/[\\/]+$/, "").toLowerCase() + "\\" : "";
  const out = new Map<string, string>();
  for (const e of edits) {
    if (!editMatchesFilters(e) || e.deleted) continue;
    const files = Array.isArray(e.files) ? e.files.map(String) : [];
    for (const f of files) {
      if (f.includes("$") || /[*?]/.test(f)) continue; // 删除捕获抽出的未解析环境变量占位 / rm glob 残留
      const abs = resolvePath(f, dir) || f;
      const norm = abs.replace(/\//g, "\\");
      if (!(base && norm.toLowerCase().startsWith(base))) continue; // 仅工程内文件
      const lk = norm.toLowerCase();
      if (style === "rel") out.set(lk, norm.slice(base.length).replace(/\\/g, "/"));
      else out.set(lk, norm);
    }
  }
  if (out.size === 0) {
    void host.toast({ kind: "error", message: "当前清单没有可复制的工程内文件路径" });
    return;
  }
  void copyTextToClipboard(Array.from(out.values()).join("\n")).then((ok) => {
    void host.toast({ kind: ok ? "success" : "error", message: ok ? `已复制 ${out.size} 条工程内文件路径` : "复制失败（剪贴板不可用）" });
  });
}

function paintEditsLeft() {
  const { head } = leftPanel(editsLeft);
  head.appendChild(searchBox(editsFilter, "搜索文件 / 工具…", (v) => { editsFilter = v; paintEditsBody(); if (editsGroupBy === "file") paintEditsFileRight(); else if (editsGroupBy === "turn") paintEditsTurnRight(); }));
  head.appendChild(h("span", { class: "svc-pos", title: "记录数", "data-edits-count": "1" }, String((editsEntries ?? []).length)));
  // 批量复制当前清单的文件路径（随全部位置/仅工程内范围与各筛选联动；相对=工程内相对正斜杠）
  head.appendChild(h("button", { class: "svc-btn svc-openbtn svc-actbtn", type: "button", title: "复制当前清单的工程内文件相对路径（换行分隔，随当前筛选与范围；不含临时目录与已删除）", onClick: () => copyEditsListPaths("rel") }, copyIcon(), h("span", null, "相对")));
  head.appendChild(h("button", { class: "svc-btn svc-openbtn svc-actbtn", type: "button", title: "复制当前清单的工程内文件绝对路径（换行分隔，随当前筛选与范围；不含临时目录与已删除）", onClick: () => copyEditsListPaths("abs") }, copyIcon(), h("span", null, "绝对")));
  // 过滤/分组工具行：分组方式（时间/类型/文件）+ 类型过滤 + 日期过滤 + 位置过滤
  const bar = h("div", { style: "flex:1 1 100%;display:flex;gap:4px;flex-wrap:wrap;align-items:center;min-width:0" });
  // 重新分组后右栏也要跟着切换视图；改过滤条件时按文件模式的轮次回放要同步刷新
  const refilter = (apply: () => void) => { apply(); paintEditsLeft(); if (editsGroupBy === "file") paintEditsFileRight(); else if (editsGroupBy === "turn") paintEditsTurnRight(); trackViewStateChange(sessionId, true); };
  seg(bar, [
    { label: "按时间", on: editsGroupBy === "time", onClick: () => { editsGroupBy = "time"; paintEditsLeft(); paintEditsRight(); trackViewStateChange(sessionId, true); } },
    { label: "按类型", on: editsGroupBy === "type", onClick: () => { editsGroupBy = "type"; paintEditsLeft(); paintEditsRight(); trackViewStateChange(sessionId, true); } },
    { label: "按文件", on: editsGroupBy === "file", onClick: () => { editsGroupBy = "file"; paintEditsLeft(); paintEditsRight(); trackViewStateChange(sessionId, true); } },
    { label: "按轮次", on: editsGroupBy === "turn", onClick: () => { editsGroupBy = "turn"; paintEditsLeft(); paintEditsRight(); trackViewStateChange(sessionId, true); } },
  ]);
  seg(bar, [
    { label: "全部类型", on: editsTypeFilter === "all", onClick: () => refilter(() => { editsTypeFilter = "all"; }) },
    { label: "修改", on: editsTypeFilter === "edit", onClick: () => refilter(() => { editsTypeFilter = "edit"; }) },
    { label: "新增", on: editsTypeFilter === "add", onClick: () => refilter(() => { editsTypeFilter = "add"; }) },
    { label: "其他", on: editsTypeFilter === "other", onClick: () => refilter(() => { editsTypeFilter = "other"; }) },
    { label: "删除", on: editsTypeFilter === "del", onClick: () => refilter(() => { editsTypeFilter = "del"; }) },
  ]);
  seg(bar, [
    { label: "全部时间", on: editsDateFilter === "all", onClick: () => refilter(() => { editsDateFilter = "all"; }) },
    { label: "今天", on: editsDateFilter === "today", onClick: () => refilter(() => { editsDateFilter = "today"; }) },
    { label: "昨天", on: editsDateFilter === "yesterday", onClick: () => refilter(() => { editsDateFilter = "yesterday"; }) },
    { label: "更早", on: editsDateFilter === "older", onClick: () => refilter(() => { editsDateFilter = "older"; }) },
  ]);
  seg(bar, [
    { label: "全部位置", on: editsScopeFilter === "all", onClick: () => refilter(() => { editsScopeFilter = "all"; }) },
    { label: "仅工程内", on: editsScopeFilter === "inproject", onClick: () => refilter(() => { editsScopeFilter = "inproject"; }) },
  ]);
  head.appendChild(bar);
  paintEditsBody();
}

// 搜索输入时只重绘列表主体：搜索框留在头部不重建，避免每次按键丢失输入焦点。
function paintEditsBody() {
  const body = editsLeft.querySelector(".svc-panel-body") as HTMLElement | null;
  if (!body) { paintEditsLeft(); return; }
  const keep = takeBodyKeep(body);
  clear(body);
  const edits = editsEntries ?? [];
  const shown: number[] = [];
  edits.forEach((e, i) => { if (editMatchesFilters(e)) shown.push(i); });
  // 头部计数：有过滤条件时显示 已选/总数
  const filtered = editsFilter.trim() || editsTypeFilter !== "all" || editsDateFilter !== "all" || editsScopeFilter !== "all";
  const cnt = editsLeft.querySelector("[data-edits-count]") as HTMLElement | null;
  if (cnt) cnt.textContent = filtered ? `${shown.length}/${edits.length}` : String(edits.length);
  if (editsLoading) { body.appendChild(h("div", { class: "svc-note" }, "正在读取改动记录…")); return; }
  if (!sessionId) { body.appendChild(h("div", { class: "svc-empty" }, "没有会话上下文：在一个会话里打开此面板即可回放该会话的 AI 改动。")); return; }
  if (editsFetchError) {
    body.appendChild(h("div", { class: "svc-error", style: "margin:0 0 8px" }, "读取记录失败：" + serviceErrorText(editsFetchError)));
    if (shown.length === 0) return; // 无缓存可展示时只显示错误与处理提示
  }
  if (shown.length === 0) { body.appendChild(h("div", { class: "svc-empty" }, edits.length === 0 ? "本会话还没有 AI 文件改动" : "没有匹配的记录")); return; }
  const makeCard = (i: number): HTMLElement => {
    const e = edits[i];
    const files = Array.isArray(e.files) && e.files.length ? e.files.map(String) : [];
    const sp = files.length ? splitPath(relTo(files[0], dir)) : { name: "（未解析到文件路径）", parent: "" };
    const nameText = files.length > 1 ? `${sp.name}  +${files.length - 1}` : sp.name;
    const toolLower = String(e.tool ?? "").toLowerCase();
    const badge = e.deleted ? { letter: "D", cls: "D" } : toolLower === "write" || toolLower === "batchwrite" ? { letter: "A", cls: "A" } : toolLower === "edit" ? { letter: "M", cls: "M" } : { letter: "R", cls: "R" };
    const st = entryStats(e, i);
    // 单行卡：徽标 + 文件名 + 子会话标记 + 统计 + 时间；工具名/目录退到悬停提示
    return h("button", { class: "svc-card" + (editsSelected === i ? " svc-on" : ""), type: "button", "data-i": String(i), title: `${e.tool} · ${fullTime(Number(e.ts))}${files.length > 1 ? ` · 共 ${files.length} 个文件` : ""}${sp.parent ? ` · ${sp.parent}` : ""}`, onClick: () => selectEdit(i) },
      h("div", { class: "svc-card-meta" },
        h("span", { class: "svc-act svc-act-" + badge.cls }, badge.letter),
        h("span", { class: "svc-card-path", title: files[0] ?? "" }, nameText),
        files.length && !e.deleted ? copyChipEl(() => filePathsText(files), "复制此条目的文件路径（工程内相对 / 工程外绝对，多文件换行分隔）") : null,
        childTagEl(e),
        (st.added || st.deleted) ? statSpan(st.added, st.deleted) : (e.deleted ? h("span", { class: "svc-note", style: "padding:0" }, "已删除") : null),
        h("span", { class: "svc-when", title: fullTime(Number(e.ts)) }, smartWhen(Number(e.ts)))));
  };
  if (editsGroupBy === "file") {
    // 按文件分组：一个文件一张卡片（跨轮次合并，显示轮数与累计统计），点击右侧按轮次/版本回放。
    // 多文件补丁按记录的全部 files 归组：A、B 同改时，两张文件卡片下都能看到这条记录。
    const order: string[] = [];
    const byFile = new Map<string, number[]>();
    const orderByLower = new Map<string, string>();
    for (const i of shown) {
      for (const rawKey of editFileKeys(edits[i])) {
        const lk = normPathKey(rawKey);
        let k = orderByLower.get(lk);
        if (k === undefined) {
          k = rawKey;
          orderByLower.set(lk, k);
          order.push(k);
          byFile.set(k, []);
        }
        byFile.get(k)!.push(i);
      }
    }
    for (const key of order) {
      const idxs = byFile.get(key)!;
      let added = 0, deleted = 0;
      for (const i of idxs) {
        const s = entryStats(edits[i], i);
        added += s.added; deleted += s.deleted;
      }
      const sp = splitPath(key);
      const first = edits[idxs[0]];
      const kind0 = editKind(first);
      const act = kind0 === "add" ? { cls: "A", letter: "A" } : kind0 === "del" ? { cls: "D", letter: "D" } : { cls: "M", letter: "M" };
      const agents = Array.from(new Set(idxs.map((i) => childAgentName(edits[i])).filter((x) => !!x))) as string[];
      const selected = !!fileSelKey && normPathKey(fileSelKey) === normPathKey(key);
      body.appendChild(h("button", { class: "svc-card" + (selected ? " svc-on" : ""), type: "button", "data-f": key, title: `${fullTime(Number(first.ts))} 起 · 共 ${idxs.length} 轮修改${sp.parent ? ` · ${sp.parent}` : ""}`, onClick: () => {
        const changed = !fileSelKey || normPathKey(fileSelKey) !== normPathKey(key);
        fileSelKey = key;
        editsSelected = null;
        if (changed) { fileDetailTab = "diff"; versionSel = null; }
        paintEditsBody(); paintEditsFileRight(); trackViewStateChange(sessionId, true);
      } },
        h("div", { class: "svc-card-meta" },
          h("span", { class: "svc-act svc-act-" + act.cls }, act.letter),
          h("span", { class: "svc-card-path", title: key }, sp.name),
          key.startsWith("(") ? null : copyChipEl(() => filePathsText([key]), "复制此文件的路径（工程内相对 / 工程外绝对）"),
          agents.length ? h("span", { class: "svc-childtag", title: "子会话参与：" + agents.join("、") }, agents.join("、")) : null,
          h("span", { class: "svc-pos" }, idxs.length + " 轮"),
          (added || deleted) ? statSpan(added, deleted) : null,
          h("span", { class: "svc-dir", title: sp.parent }, sp.parent))));
    }
  } else if (editsGroupBy === "type") {
    // 按修改类型分组：修改（edit）→ 新增（write）→ 其他
    const kindLabel: Record<string, string> = { edit: "修改", add: "新增", del: "删除", other: "其他" };
    const groups: Array<{ key: string; title: string; cards: HTMLElement[] }> = [];
    for (const k of ["edit", "add", "del", "other"]) {
      const idx = shown.filter((i) => editKind(edits[i]) === k);
      if (idx.length === 0) continue;
      groups.push({ key: k, title: kindLabel[k], cards: idx.map(makeCard) });
    }
    groupedCards(body, "type", groups, paintEditsBody, !!editsFilter.trim());
  } else if (editsGroupBy === "turn") {
    // 按轮次分组：一个回合一张卡片（第N轮 + 条数 + 类型摘要 + 统计），点击右侧整体回放；
    // 回合按"天"归入折叠分组——长会话百余轮时历史天一击可达
    const turns = buildEditsTurns(edits, shown);
    const nums = buildTurnNumbers(edits);
    const dayGroups: Array<{ key: string; title: string; cards: HTMLElement[]; badge?: HTMLElement | null }> = [];
    const dayIndex = new Map<string, { key: string; title: string; cards: HTMLElement[]; badge?: HTMLElement | null }>();
    const dayAgentSets = new Map<string, Set<string>>();
    for (const t of turns) {
      const idxs = t.idxs;
      const first = edits[idxs[0]], last = edits[idxs[idxs.length - 1]];
      const num = nums.get(t.key) ?? 0;
      const files = idxs.flatMap((i) => (Array.isArray(edits[i].files) ? edits[i].files.map(String) : []));
      const fileCount = new Set(files).size;
      const kinds = { edit: 0, add: 0, del: 0, other: 0 };
      for (const i of idxs) kinds[editKind(edits[i]) as "edit" | "add" | "del" | "other"] += 1;
      const kindText = [["修改", kinds.edit], ["新增", kinds.add], ["删除", kinds.del], ["其他", kinds.other]].filter((x) => x[1] as number > 0).map((x) => x[0] + " " + x[1]).join(" · ");
      let added = 0, deleted = 0;
      for (const i of idxs) { const s = entryStats(edits[i], i); added += s.added; deleted += s.deleted; }
      const timeRange = fullTime(Number(last.ts)).slice(11, 16) !== fullTime(Number(first.ts)).slice(11, 16)
        ? `${smartWhen(Number(last.ts))} – ${fullTime(Number(first.ts)).slice(11, 16)}`
        : smartWhen(Number(first.ts));
      const child = childSuffix(first); // 子代理回合带上派发描述与代理类型
      const card = h("button", { class: "svc-card" + (turnSelKey === t.key ? " svc-on" : ""), type: "button", "data-t": t.key, title: `第 ${num} 轮 · ${fullTime(Number(last.ts))} – ${fullTime(Number(first.ts))}${kindText ? ` · ${kindText}` : ""}${child}`, onClick: () => { turnSelKey = t.key; editsSelected = null; editsActiveFile = 0; paintEditsBody(); paintEditsTurnRight(); trackViewStateChange(sessionId, true); } },
        h("div", { class: "svc-card-meta" },
          h("span", { class: "svc-card-path", title: kindText }, `第 ${num} 轮 · ${idxs.length} 条 · ${fileCount} 文件`),
          copyChipEl(() => filePathsText(files), "复制此轮次的全部文件路径（工程内相对 / 工程外绝对，换行分隔）"),
          childTagEl(first),
          (added || deleted) ? statSpan(added, deleted) : null,
          h("span", { class: "svc-when", title: timeRange }, smartWhenSec(Number(first.ts)))));
      const d = new Date(Number(first.ts));
      const dk = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      let g = dayIndex.get(dk);
      if (!g) { g = { key: dk, title: dayKey(Number(first.ts)), cards: [], badge: null }; dayIndex.set(dk, g); dayGroups.push(g); }
      g.cards.push(card);
      const ag = childAgentName(first);
      if (ag) { let set = dayAgentSets.get(dk); if (!set) { set = new Set(); dayAgentSets.set(dk, set); } set.add(ag); }
    }
    // 天级组头胶囊：聚合全天参与的子代理名称（逐轮覆写会丢较新的子代理且误导）
    for (const g of dayGroups) {
      const set = dayAgentSets.get(g.key);
      if (set && set.size > 0) { const list = Array.from(set); g.badge = h("span", { class: "svc-childtag", title: "含子会话回合：" + list.join("、") }, list.join("、")); }
    }
    groupedCards(body, "turn", dayGroups, paintEditsBody, !!editsFilter.trim());
  } else {
    // group by day, newest first (journal is already newest-first)；键用日历日（跨午夜折叠态不错位）
    const groups: Array<{ key: string; title: string; cards: HTMLElement[] }> = [];
    for (const i of shown) {
      const d = new Date(Number(edits[i].ts));
      const dk = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      let g = groups.find((x) => x.key === dk);
      if (!g) { g = { key: dk, title: dayKey(Number(edits[i].ts)), cards: [] }; groups.push(g); }
      g.cards.push(makeCard(i));
    }
    groupedCards(body, "time", groups, paintEditsBody, !!editsFilter.trim());
  }
  if (pendingLeftScroll != null) {
    const t = pendingLeftScroll;
    pendingLeftScroll = null;
    requestAnimationFrame(() => { body.scrollTop = t; });
  } else {
    requestAnimationFrame(() => { body.scrollTop = keep; });
  }
}

// 按轮次分组：优先按 journal 的 turnId（= opencode messageID，一条助手消息即一个回合）；
// 旧记录无 turnId 时按时间间隙聚类（间隔 >180s 或跨会话即切分）。返回按时间倒序的回合列表。
function buildEditsTurns(edits: AnyRecord[], shown: number[]): Array<{ key: string; idxs: number[] }> {
  // 先对全会话条目聚类一次，再把筛选子集映射进去——在筛选后的子集上聚类会让簇键
  // 随筛选变化（簇首被筛掉 → 键变 → 编号表查不到 → 显示"第 0 轮"）
  const shownSet = new Set(shown);
  const out: Array<{ key: string; idxs: number[] }> = [];
  for (const t of clusterEditsTurns(edits, edits.map((_, i) => i))) {
    const idxs = t.idxs.filter((i) => shownSet.has(i));
    if (idxs.length > 0) out.push({ key: t.key, idxs });
  }
  return out;
}
// 全量聚类（编号表与列表共用同一口径）；簇键 = 簇内最旧条目的 callId/ts——
// 新记录只会加入簇头或开新簇，已有簇的键保持稳定（turnSelKey 选中不丢）
function clusterEditsTurns(edits: AnyRecord[], idxs: number[]): Array<{ key: string; idxs: number[] }> {
  const byId = new Map<string, number[]>();
  const noId: number[] = [];
  for (const i of idxs) {
    const t = edits[i].turnId;
    if (typeof t === "string" && t) {
      let a = byId.get(t);
      if (!a) { a = []; byId.set(t, a); }
      a.push(i);
    } else {
      noId.push(i);
    }
  }
  const turns: Array<{ key: string; idxs: number[] }> = [];
  for (const [t, a] of byId) turns.push({ key: "id:" + t, idxs: a });
  let cur: number[] | null = null;
  let curTs = 0;
  let curSid = "";
  for (const i of noId) {
    const ts = Number(edits[i].ts);
    const sid = String(edits[i].sessionId ?? "");
    if (!cur || curTs - ts > 180_000 || sid !== curSid) {
      cur = [];
      curTs = ts; curSid = sid;
      turns.push({ key: "", idxs: cur }); // 闭簇后补键
    }
    cur.push(i); curTs = ts;
  }
  for (const t of turns) {
    if (!t.key) {
      const oldest = t.idxs[t.idxs.length - 1];
      t.key = "gap:" + String(edits[oldest].callId ?? edits[oldest].ts) + ":" + String(edits[oldest].sessionId ?? "");
    }
  }
  turns.sort((a, b) => Number(edits[b.idxs[0]].ts) - Number(edits[a.idxs[0]].ts));
  return turns;
}
// 轮次编号：对全会话条目（含被筛掉的）按时间正序编第 N 轮——编号稳定，不随筛选变化
function buildTurnNumbers(edits: AnyRecord[]): Map<string, number> {
  const turns = clusterEditsTurns(edits, edits.map((_, i) => i)).slice().sort((a, b) => Number(edits[a.idxs[0]].ts) - Number(edits[b.idxs[0]].ts));
  const map = new Map<string, number>();
  turns.forEach((t, i) => map.set(t.key, i + 1));
  return map;
}
// 按轮次模式的右栏：选中回合的全部文件合并为一个 paintDetail（多文件可搜索选择器/预览等复用）
function paintEditsTurnRight() {
  if (editsGroupBy !== "turn") return; // 过期回调守卫：已切到其他分组时不覆写右栏
  const seq = ++editBodySeq;
  detailNav = null;
  const edits = editsEntries ?? [];
  const shown: number[] = [];
  edits.forEach((e, i) => { if (editMatchesFilters(e)) shown.push(i); });
  const turns = buildEditsTurns(edits, shown);
  const nums = buildTurnNumbers(edits);
  const t = turns.find((x) => x.key === turnSelKey);
  if (!t) {
    const { body } = rightPanel(editsRight);
    body.appendChild(h("div", { class: "svc-empty" }, (editsLayout === "bottom" || document.body.classList.contains("svc-narrow") ? "在上方" : "在左侧") + "选择一个轮次，这里回放该次变更的全部文件与 diff"));
    return;
  }
  const idxs = t.idxs;
  const num = nums.get(t.key) ?? 0;
  const fileCount = new Set(idxs.flatMap((i) => (Array.isArray(edits[i].files) ? edits[i].files.map(String) : []))).size;
  const kinds = { edit: 0, add: 0, del: 0, other: 0 };
  for (const i of idxs) kinds[editKind(edits[i]) as "edit" | "add" | "del" | "other"] += 1;
  const kindText = [["修改", kinds.edit], ["新增", kinds.add], ["删除", kinds.del], ["其他", kinds.other]].filter((x) => x[1] as number > 0).map((x) => x[0] + " " + x[1]).join(" · ");
  const first = edits[idxs[0]], last = edits[idxs[idxs.length - 1]];
  const titleText = `第 ${num} 轮 · ${idxs.length} 条改动 · ${fileCount} 文件`;
  const whenText = fullTime(Number(first.ts));
  const err = firstBodyError(idxs);
  const need = missingBodyKeys(idxs);
  if (idxs.length > EDIT_TURN_BODY_CAP && (need.length > 0 || err)) {
    const { head, body } = rightPanel(editsRight);
    body.classList.add("svc-fit");
    const line1 = h("div", { class: "svc-row", style: "min-width:0" });
    line1.appendChild(h("span", { class: "svc-head-path" }, `${titleText} · ${whenText}`));
    head.appendChild(line1);
    body.appendChild(h("div", { class: "svc-empty" },
      h("div", { class: "svc-empty-box" },
        emptyIcon(),
        h("div", { class: "svc-empty-title" }, `该轮改动过多（共 ${idxs.length} 条）`),
        h("div", { class: "svc-empty-note" }, "单轮条数超过按需展示上限，请切到「按文件」或「按时间」逐条查看。"))));
    return;
  }
  if (err || need.length > 0) {
    const { head, body } = rightPanel(editsRight);
    body.classList.add("svc-fit");
    const line1 = h("div", { class: "svc-row", style: "min-width:0" });
    line1.appendChild(h("span", { class: "svc-head-path" }, `${titleText} · ${whenText}`));
    let added = 0, deleted = 0;
    for (const i of idxs) { const s = entryStats(edits[i]); added += s.added; deleted += s.deleted; }
    if (added || deleted) line1.appendChild(statSpan(added, deleted));
    head.appendChild(line1);
    renderBodyPending(body, err, () => { editBodyErrors.clear(); paintEditsTurnRight(); });
    if (!err && need.length > 0) loadEditBodies(need, seq, () => paintEditsTurnRight(), idxs.length + 20);
    return;
  }
  const deletedFiles = Array.from(new Set(idxs.filter((i) => !!edits[i].deleted).flatMap((i) => (Array.isArray(edits[i].files) ? edits[i].files.map(String) : []))));
  const allDeleted = idxs.length > 0 && idxs.every((i) => !!edits[i].deleted);
  // 混合轮次（既有修改/新增又有删除）：按原序穿插 kind:"deleted" 占位条目，让下拉文件数与标题 "N 文件" 严格一致（四审 RISK-1）；
  // 纯删除轮次仍保持 files=[] 走空态全路径清单展示
  const files: File[] = [];
  for (const i of idxs) {
    if (edits[i].deleted) {
      if (!allDeleted && Array.isArray(edits[i].files)) {
        for (const p of edits[i].files) files.push({ path: String(p), kind: "deleted", hunks: [] });
      }
    } else {
      files.push(...filesOfEdit(i));
    }
  }
  const turnEmptyNote = allDeleted
    ? "该轮次为删除操作，文件已被删除，无 diff 可显示。"
    : deletedFiles.length > 0
      ? "该轮次包含文件删除操作，其余记录无结构化 diff 可显示。"
      : "该轮次没有结构化 diff（通常是新建文件或 shell 命令改的）。";
  paintDetail(editsRight, {
    title: titleText,
    when: whenText,
    tip: `${kindText} · ${fullTime(Number(last.ts))} – ${whenText}`,
    files, activeFile: editsActiveFile, split: prefs.split, wrap: prefs.wrap,
    note: turnEmptyNote,
    emptyFiles: deletedFiles.length ? deletedFiles : undefined,
  }, () => paintEditsTurnRight(), (idx) => { editsActiveFile = idx; paintEditsTurnRight(); });
}

function paintEditsRight() {
  if (!sessionId) {
    detailNav = null;
    const { body } = rightPanel(editsRight);
    body.appendChild(h("div", { class: "svc-empty" }, "没有会话上下文：在一个会话里打开此面板即可回放该会话的 AI 改动。"));
    return;
  }
  if (editsGroupBy === "file") { paintEditsFileRight(); return; }
  if (editsGroupBy === "turn") { paintEditsTurnRight(); return; }
  const seq = ++editBodySeq;
  if (editsSelected == null || !editsEntries || !editsEntries[editsSelected]) {
    detailNav = null;
    const { body } = rightPanel(editsRight);
    body.appendChild(h("div", { class: "svc-empty" }, (editsLayout === "bottom" || document.body.classList.contains("svc-narrow") ? "在上方" : "在左侧") + "选择一条改动记录，这里显示它的 diff"));
    return;
  }
  const i = editsSelected;
  const e = editsEntries[i];
  const files0 = Array.isArray(e.files) && e.files.length ? e.files.map(String) : [];
  const isWriteOnly = e.hasDiff !== undefined ? (!e.hasDiff && !!e.hasContent) : (!e.diff && !!e.content);
  const titleText = `${e.tool}${e.deleted ? " · 删除" : isWriteOnly ? " · 新建/整体写入" : ""}${files0.length > 1 ? ` · 共 ${files0.length} 个文件` : ""}`;
  const whenText = fullTime(Number(e.ts));
  const err = firstBodyError([i]);
  const need = missingBodyKeys([i]);
  if (err || need.length > 0) {
    detailNav = null;
    const { head, body } = rightPanel(editsRight);
    body.classList.add("svc-fit");
    const line1 = h("div", { class: "svc-row", style: "min-width:0" });
    line1.appendChild(h("span", { class: "svc-head-path" }, `${titleText} · ${whenText}`));
    const st = entryStats(e);
    if (st.added || st.deleted) line1.appendChild(statSpan(st.added, st.deleted));
    head.appendChild(line1);
    if (files0[0]) head.appendChild(h("div", { class: "svc-head-sub", title: files0[0] }, files0[0]));
    renderBodyPending(body, err, () => { editBodyErrors.clear(); paintEditsRight(); });
    if (!err && need.length > 0) loadEditBodies(need, seq, () => paintEditsRight());
    return;
  }
  const files = filesOfEdit(i);
  paintDetail(editsRight, {
    // 行1 = 操作类型 · 时间（新建/整体写入附注）；行3 路径由 paintDetail 统一渲染当前文件全路径
    title: titleText,
    when: whenText,
    files, activeFile: editsActiveFile, split: prefs.split, wrap: prefs.wrap,
    note: e.deleted ? "该条为删除操作，文件已被删除，无 diff 可显示。" : "这条改动没有结构化 diff（通常是新建文件或 shell 命令改的）。",
    emptyFiles: e.deleted && files0.length ? files0 : undefined,
  }, () => paintEditsRight(), (idx) => { editsActiveFile = idx; paintEditsRight(); });
}

// 按文件模式的右栏：选中文件的全部修改轮次逐段回放（最新一轮在最上，轮次序号按时间正序）
// 按文件回放：轮次以选择器/时间线挑看（只渲染选中轮次的 diff）——大多时候只看某一轮，
// 全量渲染上百轮不可接受；默认选中最新一轮，选中项按 callId 锚定
let fileRoundsFor: string | null = null;
let fileRoundCallId: string | null = null;

function pickFileForSelection(files: File[], key: string | null): File | undefined {
  if (!files.length) return undefined;
  if (!key) return files[0];
  const target = normPathKey(key);
  return files.find((f) => normPathKey(f.path) === target) || files[0];
}

// 按文件收集有快照的版本（按时间正序编号 v1..vN；无快照的轮次不编号）
function versionsForFile(rounds: number[], fileKey: string): VersionItem[] {
  const edits = editsEntries ?? [];
  const out: VersionItem[] = [];
  for (let p = rounds.length - 1; p >= 0; p--) {
    const i = rounds[p];
    const e = edits[i];
    if (!e || e.deleted) continue;
    const ref = snapshotRefForFile(e, fileKey);
    if (!ref) continue;
    const entryKey = entryKeyOf(e);
    if (!entryKey) continue;
    out.push({
      idx: i, entryKey, callId: String(e.callId ?? ""), ts: Number(e.ts ?? 0),
      tool: String(e.tool ?? "?"), ref, v: out.length + 1,
    });
  }
  return out;
}

// 版本对比/全文页签内容（只有存在快照时才会被调用）
function renderFileVersions(
  content: HTMLElement,
  fileKey: string,
  rounds: number[],
  versions: VersionItem[],
  curEntry: AnyRecord,
  repaint: () => void,
): void {
  clear(content);
  if (versions.length === 0) {
    const msg = snapshotsEnabled
      ? "该文件无快照：修改可能发生在开启“保存完整文件版本快照”之前，或文件被跳过（二进制、超过 512 KB 或读取失败）。"
      : "该文件无快照：当前未开启“保存完整文件版本快照”（可在设置中开启；开启后仅对之后经过插件的文本修改保存版本）。";
    content.appendChild(h("div", { class: "svc-file-note" }, msg));
    return;
  }
  const hashSet = new Set(versions.map((v) => v.ref.hash));
  const curRef = snapshotRefForFile(curEntry, fileKey);
  let vs = versionSel && versionSel.fileKey === fileKey ? versionSel : null;
  if (!vs) {
    const def = (curRef && versions.find((v) => v.ref.hash === curRef.hash)) || versions[versions.length - 1];
    const ti = Math.max(0, versions.findIndex((v) => v.ref.hash === def.ref.hash));
    vs = { fileKey, baseHash: versions[Math.max(0, ti - 1)].ref.hash, targetHash: def.ref.hash, full: false };
    versionSel = vs;
  } else {
    if (!vs.baseHash || !hashSet.has(vs.baseHash)) vs.baseHash = versions[0].ref.hash;
    if (!vs.targetHash || !hashSet.has(vs.targetHash)) vs.targetHash = versions[versions.length - 1].ref.hash;
    versionSel = vs;
  }
  const baseV = versions.find((v) => v.ref.hash === vs!.baseHash) ?? versions[0];
  const targetV = versions.find((v) => v.ref.hash === vs!.targetHash) ?? versions[versions.length - 1];

  const bar = h("div", { class: "svc-toolbar" });
  const buildVersionSelect = (current: string | null, onPick: (hash: string) => void) => {
    const sel = h("select", { class: "svc-verpick", onChange: (ev: Event) => {
      const val = (ev.target as HTMLSelectElement).value;
      if (val) onPick(val);
    } });
    for (const v of versions) {
      const opt = document.createElement("option");
      opt.value = v.ref.hash;
      opt.textContent = `v${v.v} · ${v.tool} · ${fullTime(v.ts).slice(11)}`;
      if (v.ref.hash === current) opt.selected = true;
      sel.appendChild(opt);
    }
    return sel;
  };
  bar.appendChild(h("label", { class: "svc-verlabel" }, h("span", { class: "svc-note" }, "基准"), buildVersionSelect(vs.baseHash, (hash) => { versionSel = { ...vs!, baseHash: hash }; repaint(); })));
  bar.appendChild(h("span", { class: "svc-note" }, "→"));
  bar.appendChild(h("label", { class: "svc-verlabel" }, h("span", { class: "svc-note" }, "目标"), buildVersionSelect(vs.targetHash, (hash) => { versionSel = { ...vs!, targetHash: hash }; repaint(); })));
  seg(bar, [
    { label: "版本 diff", on: !vs.full, onClick: () => { versionSel = { ...vs!, full: false }; repaint(); } },
    { label: "目标版本全文", on: vs.full, onClick: () => { versionSel = { ...vs!, full: true }; repaint(); } },
  ]);
  bar.appendChild(h("button", { class: "svc-btn svc-vercopy", type: "button", title: "复制目标版本完整内容", onClick: () => {
    const st = peekSnapshotContent(targetV.ref.hash);
    if (!st || typeof st.content !== "string") {
      void host.toast({ kind: "error", message: "目标版本内容尚未加载或不可用" });
      return;
    }
    void copyTextToClipboard(st.content).then((ok) => {
      void host.toast({ kind: ok ? "success" : "error", message: ok ? `已复制 v${targetV.v} 完整内容` : "复制失败（剪贴板不可用）" });
    });
  } }, "复制此版本"));
  content.appendChild(bar);

  if (versions.length < rounds.length) {
    content.appendChild(h("div", { class: "svc-file-note" }, `该文件共 ${rounds.length} 轮，其中 ${versions.length} 轮有完整快照；其余轮次无快照（功能开启前或采集被跳过）。`));
  }

  const needItems = new Map<string, VersionItem>();
  for (const it of [baseV, targetV]) needItems.set(it.ref.hash, it);
  let loading = false;
  for (const it of needItems.values()) {
    if (!peekSnapshotContent(it.ref.hash)) {
      loading = true;
      requestSnapshotContent(it.entryKey, it.ref.hash, repaint);
    }
  }
  if (loading) {
    content.appendChild(h("div", { class: "svc-empty" }, "正在读取版本内容…"));
    return;
  }
  const baseState = peekSnapshotContent(baseV.ref.hash);
  const targetState = peekSnapshotContent(targetV.ref.hash);
  const errMsg = baseState?.error || targetState?.error;
  if (errMsg) {
    content.appendChild(h("div", { class: "svc-error", style: "margin:0" }, "读取版本快照失败：" + serviceErrorText(String(errMsg))));
    content.appendChild(h("div", { class: "svc-row", style: "margin-top:6px" }, h("button", { class: "svc-btn", type: "button", onClick: () => {
      for (const it of needItems.values()) dropSnapshotContent(it.ref.hash);
      repaint();
    } }, "重试")));
    return;
  }
  if (!baseState || !targetState || baseState.missing || targetState.missing || typeof baseState.content !== "string" || typeof targetState.content !== "string") {
    content.appendChild(h("div", { class: "svc-file-note" }, "所选版本的快照已缺失或被清除，无法对比；可切换到仍有快照的版本。"));
    return;
  }
  if (vs.full) {
    content.appendChild(h("div", { class: "svc-file-note" }, `v${targetV.v}（${fullTime(targetV.ts)} · ${targetV.tool}）完整内容 · ${formatBytes(targetV.ref.size)}`));
    content.appendChild(h("pre", { class: "svc-versionfull" }, targetState.content));
    return;
  }
  content.appendChild(h("div", { class: "svc-file-note" }, `版本对比：v${baseV.v}（基准） → v${targetV.v}（目标）`));
  if (baseV.ref.hash === targetV.ref.hash) {
    content.appendChild(h("div", { class: "svc-file-note" }, "两个版本内容相同。"));
    return;
  }
  const file = makeTextFile(fileKey, baseState.content, targetState.content);
  renderFileDiff(content, file, { split: prefs.split, wrap: prefs.wrap, bare: true, mdPreview: false });
}

function paintEditsFileRight() {
  detailNav = null;
  if (editsGroupBy !== "file") return; // 过期回调守卫：已切到其他分组时不覆写右栏
  const seq = ++editBodySeq;
  const { head, body } = rightPanel(editsRight);
  body.classList.add("svc-fit"); // 与 paintDetail 一致：body 固定 flex 容器，内层 content.svc-detail 为唯一滚动容器
  if (!fileSelKey) {
    body.appendChild(h("div", { class: "svc-empty" }, (editsLayout === "bottom" || document.body.classList.contains("svc-narrow") ? "在上方" : "在左侧") + "选择一个文件，这里按修改轮次回放它的每次变更"));
    return;
  }
  const edits = editsEntries ?? [];
  const rounds: number[] = [];
  const targetKey = normPathKey(fileSelKey);
  edits.forEach((e, i) => {
    if (editMatchesFilters(e) && editFileKeys(e).some((k) => normPathKey(k) === targetKey)) rounds.push(i);
  });
  if (rounds.length === 0) {
    body.appendChild(h("div", { class: "svc-empty" }, "没有匹配的修改轮次（当前过滤条件下该文件无记录）"));
    return;
  }
  const sp = splitPath(fileSelKey);
  // 切换文件时重置轮次/版本选择（默认选中最新一轮）；选中轮次按 callId 锚定——
  // 轮询插入新轮次时下标会漂移，用位置下标会让右栏静默跳到别的轮次
  if (!fileRoundsFor || normPathKey(fileRoundsFor) !== targetKey) {
    fileRoundsFor = fileSelKey;
    fileRoundCallId = null;
    fileDetailTab = "diff";
    versionSel = null;
  }
  const versions = versionsForFile(rounds, fileSelKey);
  let added = 0, deleted = 0;
  const roundStats = rounds.map((i) => {
    const s = entryStats(edits[i], i);
    added += s.added; deleted += s.deleted;
    return s;
  });
  // 头部（与 paintDetail 同构）：行1 文件名+轮数+累计统计 / 行2 工具栏 / 行3 路径
  const line1 = h("div", { class: "svc-row", style: "min-width:0" });
  line1.appendChild(h("span", { class: "svc-head-path", title: fileSelKey }, `${sp.name} · ${rounds.length} 轮 · ${fullTime(Number(edits[rounds[0]].ts))}`));
  if (added || deleted) line1.appendChild(h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + added), h("span", { class: "svc-stat-del" }, "−" + deleted)));
  head.appendChild(line1);
  const total = rounds.length;
  // 轮次选择：只渲染选中轮次的 diff——大多时候只看某一轮，全量渲染上百轮不可接受
  let selPos = fileRoundCallId ? rounds.findIndex((i) => String(edits[i].callId ?? "") === fileRoundCallId) : 0;
  if (selPos < 0) selPos = 0; // 锚定的轮次已不在清单（轮转/筛选）→ 回到最新一轮
  const curIdx = rounds[selPos];
  const curEntry = edits[curIdx];
  const labels = rounds.map((i, p) => {
    const ee = edits[i]; const s2 = roundStats[p];
    return { value: p, label: `第 ${total - p} 轮 · ${ee.tool}${childSuffix(ee)} · ${fullTime(Number(ee.ts))}`, stats: (s2.added || s2.deleted) ? `+${s2.added} −${s2.deleted}` : "" };
  });
  const curLabel = labels[selPos] ?? { value: selPos, label: "", stats: "" };
  const pickRound = (pos: number) => {
    const ee = edits[rounds[pos]];
    fileRoundCallId = String(ee.callId ?? "");
    if (fileDetailTab === "versions" && fileSelKey) {
      const ref = snapshotRefForFile(ee, fileSelKey);
      if (ref) {
        const ti = versions.findIndex((v) => v.ref.hash === ref.hash);
        if (ti >= 0) {
          versionSel = {
            fileKey: fileSelKey,
            baseHash: versions[Math.max(0, ti - 1)].ref.hash,
            targetHash: ref.hash,
            full: versionSel?.full ?? false,
          };
        }
      }
    }
    paintEditsFileRight();
    trackViewStateChange(sessionId);
  };
  const bar = h("div", { class: "svc-toolbar" });
  // 版本页签始终可见：旧记录/未开启快照时进入后明确提示“无快照”与开启方式
  seg(bar, [
    { label: "本步 diff", on: fileDetailTab === "diff", onClick: () => { fileDetailTab = "diff"; paintEditsFileRight(); } },
    { label: "版本", on: fileDetailTab === "versions", onClick: () => { fileDetailTab = "versions"; paintEditsFileRight(); } },
  ]);
  if (fileDetailTab === "diff" || versions.length > 0) {
    if (!showAllRounds) bar.appendChild(makeSearchSelect({ ...curLabel, title: curLabel.label }, labels, pickRound));
    seg(bar, [
      { label: "并排", on: prefs.split, onClick: () => { prefs.split = true; paintEditsFileRight(); } },
      { label: "统一", on: !prefs.split, onClick: () => { prefs.split = false; paintEditsFileRight(); } },
    ]);
    const isMdFile = /\.(md|markdown)$/i.test(fileSelKey);
    const inMdPreview = fileDetailTab === "diff" && prefs.mdPreview && isMdFile;
    bar.appendChild(h("button", { class: "svc-btn svc-chiptgl" + (prefs.wrap && !inMdPreview ? " svc-on" : ""), type: "button", disabled: inMdPreview, title: inMdPreview ? "Markdown 渲染预览下自动换行" : undefined, "aria-pressed": prefs.wrap ? "true" : "false", onClick: () => { const sc = editsRight.querySelector(".svc-detail") as HTMLElement | null; if (sc && sc.scrollTop > 0) pendingRightScroll = sc.scrollTop; prefs.wrap = !prefs.wrap; paintEditsFileRight(); } }, "换行"));
    if (isMdFile && fileDetailTab === "diff") {
      bar.appendChild(h("button", { class: "svc-btn svc-chiptgl" + (prefs.mdPreview ? " svc-on" : ""), type: "button", title: "Markdown 以渲染预览显示（按变更片段展示，并叠加红绿块级 diff 高亮）", "aria-pressed": prefs.mdPreview ? "true" : "false", onClick: () => { prefs.mdPreview = !prefs.mdPreview; paintEditsFileRight(); } }, "预览"));
    }
  }
  head.appendChild(bar);
  // 开关一开启：全部轮次直接列成时间线（旧→新），点哪个看哪个；关闭时保留原单轮下拉选择器
  if (showAllRounds) {
    const list = h("div", { class: "svc-roundlist", role: "group", title: "全部修改轮次（点击切换）" });
    for (let p = total - 1; p >= 0; p--) {
      const ee = edits[rounds[p]];
      const st = roundStats[p];
      const statsText = (st.added || st.deleted) ? ` +${st.added} −${st.deleted}` : "";
      list.appendChild(h("button", {
        class: "svc-roundchip" + (p === selPos ? " svc-on" : ""),
        type: "button",
        "data-round-callid": String(ee.callId ?? ""),
        "data-round-index": String(p),
        "aria-pressed": p === selPos ? "true" : "false",
        title: `${fullTime(Number(ee.ts))}${statsText}`,
        onClick: () => pickRound(p),
      }, `第 ${total - p} 轮 · ${ee.tool || "?"} · ${smartWhenSec(Number(ee.ts))}`, statsText ? h("span", { class: "svc-roundstats" }, statsText) : null));
    }
    head.appendChild(list);
  }
  head.appendChild(h("div", { class: "svc-head-sub", title: fileSelKey }, fileSelKey));
  // 内容区：唯一滚动容器（不套不可滚的外壳，保证 ".svc-detail" 查找命中的是真正在滚的元素）
  const content = h("div", { class: "svc-detail", style: "flex:1;min-height:0" });
  body.appendChild(content);
  // 键盘 ↑↓ 在轮次间切换（与文件选择器一致，加载中也可连续切换）
  if (total > 1) {
    detailNav = (delta) => { const next = Math.max(0, Math.min(total - 1, selPos + delta)); if (next !== selPos) pickRound(next); };
  }
  // 仅更新内容区（不重建头部与下拉弹层），避免正文异步到达时把用户打开中的轮次下拉强行关掉（三审 RISK-5）
  const paintRoundBody = () => {
    if (!content.isConnected || editsGroupBy !== "file") return;
    clear(content);
    const curKey = entryKeyOf(curEntry);
    const liveIdx = curKey ? (editsEntries ?? []).findIndex((x) => entryKeyOf(x) === curKey) : curIdx;
    if (liveIdx < 0 || !editsEntries?.[liveIdx]) { content.appendChild(h("div", { class: "svc-file-note" }, "该轮记录已更新，请重新选择。")); return; }
    const liveEntry = editsEntries![liveIdx];
    if (fileDetailTab === "versions") {
      const liveVersions = versionsForFile(rounds, fileSelKey!);
      renderFileVersions(content, fileSelKey!, rounds, liveVersions, liveEntry, () => paintEditsFileRight());
      return;
    }
    const err = firstBodyError([liveIdx]);
    const need = missingBodyKeys([liveIdx]);
    if (err || need.length > 0) {
      renderBodyPending(content, err, () => { editBodyErrors.clear(); paintRoundBody(); });
      if (!err && need.length > 0) loadEditBodies(need, seq, paintRoundBody);
      return;
    }
    const parsedFiles = filesOfEdit(liveIdx);
    const f = pickFileForSelection(parsedFiles, fileSelKey);
    if (!f) {
      if (liveEntry.deleted) {
        content.appendChild(h("div", { class: "svc-empty" },
          h("div", { class: "svc-empty-box" },
            emptyIcon(),
            h("div", { class: "svc-empty-title" }, "文件已删除"),
            h("div", { class: "svc-empty-note" }, "该轮为删除操作，文件已被删除，无 diff 可显示。"))));
      } else {
        content.appendChild(h("div", { class: "svc-file-note" }, "该轮没有结构化 diff（通常是新建/整体写入以外的 shell 修改）。"));
      }
      return;
    }
    renderFileDiff(content, f, { split: prefs.split, wrap: prefs.wrap, bare: true, mdPreview: prefs.mdPreview });
    if (pendingRightScroll != null) {
      const t = pendingRightScroll;
      pendingRightScroll = null;
      requestAnimationFrame(() => { content.scrollTop = t; });
    }
  };
  paintRoundBody();
}

// ---------- layout & lifecycle ----------
const SCOPE_TEXT = "「AI 修改记录」仅显示当前会话（含其子代理）的 AI 文件改动，与其他会话完全隔离；记录由 OpenCode 插件写入本地 journal，本面板只通过扩展服务读取。";
let headerDirEl: HTMLElement | null = null;
function syncHeaderDir() {
  if (!headerDirEl) return;
  const val = headerDirEl.querySelector(".svc-header-dir-val") as HTMLElement | null;
  if (val) val.textContent = dir ?? "（无工程目录）";
  headerDirEl.title = dir ?? "";
}
// 设置图标（sliders）
function gearIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  for (const d of [["4", "21", "4", "14"], ["4", "10", "4", "3"], ["12", "21", "12", "12"], ["12", "8", "12", "3"], ["20", "21", "20", "16"], ["20", "12", "20", "3"], ["1", "14", "7", "14"], ["9", "8", "15", "8"], ["17", "16", "23", "16"]]) {
    const l = document.createElementNS(ns, "line");
    l.setAttribute("x1", d[0]); l.setAttribute("y1", d[1]); l.setAttribute("x2", d[2]); l.setAttribute("y2", d[3]);
    svg.appendChild(l);
  }
  return svg;
}
function toggleSettings() {
  if (activeView === "settings") showView("edits");
  else showView("settings");
}
// —— 设置页（缩放/默认偏好/记录位置；全部 /pref 持久化，改动即时生效） ——
function saveSettingsPref(key: string, value: unknown) { void svc("/pref", { key, value }).catch(() => {}); }
type PanelInfo = {
  journalDir?: string;
  prefsFile?: string;
  snapshotsDir?: string;
  snapshotsEnabled?: boolean;
  snapshotsUsage?: { files: number; bytes: number };
  error?: string;
};
let panelInfoCache: PanelInfo | null = null;
function buildSettingsInto(host: HTMLElement) {
  clear(host);
  const wrap = h("div", { style: "max-width:760px" });
  host.appendChild(wrap);
  wrap.appendChild(h("div", { class: "svc-set-title" }, "设置"));
  const block = (label: string) => {
    const b = h("div", { class: "svc-set-block" });
    b.appendChild(h("div", { class: "svc-set-label" }, label));
    wrap.appendChild(b);
    return b;
  };
  const segRow = (b: HTMLElement, items: Array<{ label: string; on: boolean; onClick: () => void }>) => {
    const row = h("div", { class: "svc-set-row" });
    seg(row, items);
    b.appendChild(row);
    return row;
  };
  const rebuild = () => buildSettingsInto(host);

  // —— 界面缩放 ——
  const zoomBlock = block("界面缩放");
  const zoomRow = h("div", { class: "svc-set-row" });
  const zoomVal = h("span", { class: "svc-set-hint", style: "min-width:44px;text-align:right" }, uiZoom + "%");
  const range = h("input", { type: "range", min: 80, max: 150, step: 5, value: String(uiZoom), style: "flex:1;accent-color:var(--svc-accent)", onInput: (e: Event) => { uiZoom = Number((e.target as HTMLInputElement).value); zoomVal.textContent = uiZoom + "%"; saveSettingsPref("uiZoom", uiZoom); applyZoom(); } });
  zoomRow.appendChild(range); zoomRow.appendChild(zoomVal);
  zoomBlock.appendChild(zoomRow);
  zoomBlock.appendChild(h("div", { class: "svc-set-hint" }, "范围 80%–150%，即时生效并记住到本机偏好。"));

  // —— diff 默认视图 ——
  const diffBlock = block("diff 默认视图");
  segRow(diffBlock, [
    { label: "并排", on: prefs.split, onClick: () => { prefs.split = true; saveSettingsPref("defaultDiffView", "side"); rebuild(); } },
    { label: "统一", on: !prefs.split, onClick: () => { prefs.split = false; saveSettingsPref("defaultDiffView", "unified"); rebuild(); } },
  ]);
  segRow(diffBlock, [
    { label: "换行：" + (prefs.wrap ? "开" : "关"), on: false, onClick: () => { prefs.wrap = !prefs.wrap; saveSettingsPref("defaultWrap", prefs.wrap); rebuild(); } },
    { label: "Markdown 预览：" + (prefs.mdPreview ? "开" : "关"), on: false, onClick: () => { prefs.mdPreview = !prefs.mdPreview; saveSettingsPref("defaultMdPreview", prefs.mdPreview); rebuild(); } },
  ]);
  diffBlock.appendChild(h("div", { class: "svc-set-hint" }, "默认值对新打开的详情生效；详情页里的切换按钮只影响当次。"));

  // —— 分栏布局 ——
  const layoutBlock = block("分栏布局");
  segRow(layoutBlock, [
    { label: "详情在右", on: editsLayout === "side", onClick: () => { editsLayout = "side"; saveEditsLayoutPref(); applyWidths(); rebuild(); } },
    { label: "详情在下", on: editsLayout === "bottom", onClick: () => { editsLayout = "bottom"; saveEditsLayoutPref(); applyWidths(); rebuild(); } },
  ]);

  // —— 多轮修改展示（开关一：仅界面偏好，不改变 journal） ——
  const roundsBlock = block("多轮修改展示");
  segRow(roundsBlock, [
    { label: "全部轮次", on: showAllRounds, onClick: () => { showAllRounds = true; saveSettingsPref("showAllRounds", true); rebuild(); } },
    { label: "单轮下拉", on: !showAllRounds, onClick: () => { showAllRounds = false; saveSettingsPref("showAllRounds", false); rebuild(); } },
  ]);
  roundsBlock.appendChild(h("div", { class: "svc-set-hint" }, "开启后，按文件视图右侧会直接列出该文件的全部修改轮次时间线（点击切换，仍只渲染选中轮次的 diff）；关闭后保留单轮下拉选择器。仅影响界面显示。"));

  // —— 完整版本快照（开关二：决定插件是否采集新快照，默认关闭） ——
  // 用“开启 / 关闭”两段式选择（当前项高亮），避免单行“开启：否”看起来像只读文字
  const snapBlock = block("完整文件版本快照");
  segRow(snapBlock, [
    { label: "开启", on: snapshotsEnabled, onClick: () => { if (!snapshotsEnabled) { snapshotsEnabled = true; saveSettingsPref("snapshotsEnabled", true); rebuild(); } } },
    { label: "关闭", on: !snapshotsEnabled, onClick: () => { if (snapshotsEnabled) { snapshotsEnabled = false; saveSettingsPref("snapshotsEnabled", false); rebuild(); } } },
  ]);
  snapBlock.appendChild(h("div", { class: "svc-set-hint" }, "开启后，插件只对之后经过它的文本文件编辑保存每轮修改后的完整内容快照（单文件上限 512 KB、总量配额 200 MB、跳过二进制、按内容去重 gzip 存储），供按文件视图的“版本对比”查看、对比和复制。不会自动写回磁盘或回滚；旧记录与关闭期间的修改没有快照。"));
  const snapInfo = h("div", { class: "svc-set-hint" }, panelInfoCache?.snapshotsUsage
    ? `快照目录：${panelInfoCache.snapshotsDir || "（未知）"} · 已用 ${formatBytes(Number(panelInfoCache.snapshotsUsage.bytes ?? 0))} / 200 MB（${Number(panelInfoCache.snapshotsUsage.files ?? 0)} 个去重版本）`
    : "正在读取快照占用…");
  snapBlock.appendChild(snapInfo);
  const refreshSnapInfo = () => {
    void svc<PanelInfo>("/info", {}).then((r) => {
      if (r && !r.error) panelInfoCache = { ...(panelInfoCache || {}), ...r };
      if (!snapInfo.isConnected) return;
      if (r && r.error) { snapInfo.textContent = "快照占用读取失败：" + serviceErrorText(r.error); return; }
      const u = r?.snapshotsUsage;
      snapInfo.textContent = `快照目录：${r?.snapshotsDir || "（未知）"} · 已用 ${formatBytes(Number(u?.bytes ?? 0))} / 200 MB（${Number(u?.files ?? 0)} 个去重版本）`;
    }, (e) => {
      if (!snapInfo.isConnected) return;
      snapInfo.textContent = "快照占用读取失败：" + serviceErrorText(String((e as Error)?.message ?? e));
    });
  };
  refreshSnapInfo();
  snapBlock.appendChild(h("div", { class: "svc-set-row", style: "margin-top:6px" }, h("button", { class: "svc-btn", type: "button", title: "删除未被任何现存 journal 记录引用的快照文件；仍被记录引用的版本会保留", onClick: (ev: Event) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    void withTimeout(svc<AnyRecord>("/snapshots/clear", { mode: "gc" }), 30000).then((r) => {
      if (r && !r.error) {
        showToast("success", `已清理 ${Number(r.removed ?? 0)} 个未引用快照（释放 ${formatBytes(Number(r.bytes ?? 0))}）`);
      } else {
        showToast("error", "清理失败：" + serviceErrorText(String(r?.error ?? "未知错误")));
      }
    }, (e) => {
      showToast("error", "清理失败：" + serviceErrorText(String((e as Error)?.message ?? e)));
    }).finally(() => { if (btn.isConnected) btn.disabled = false; refreshSnapInfo(); });
  } }, "清理未引用快照")));

  // —— 恢复默认 ——
  wrap.appendChild(h("button", { class: "svc-btn", type: "button", style: "margin-top:14px", onClick: () => {
    uiZoom = 100;
    prefs.split = true; prefs.wrap = true; prefs.mdPreview = false;
    showAllRounds = true; snapshotsEnabled = false;
    saveSettingsPref("uiZoom", 100); saveSettingsPref("defaultDiffView", "side");
    saveSettingsPref("defaultWrap", true); saveSettingsPref("defaultMdPreview", false);
    saveSettingsPref("showAllRounds", true); saveSettingsPref("snapshotsEnabled", false);
    applyZoom(); rebuild();
  } }, "恢复默认"));

  // —— 记录位置信息（POST /info：journalDir / prefsFile） ——
  const infoBlock = block("记录位置");
  const infoRow = (label: string, valueEl: HTMLElement) => h("div", { class: "svc-set-row", style: "align-items:flex-start;gap:6px;margin-top:4px" },
    h("span", { class: "svc-set-hint", style: "margin-top:0;flex:none;min-width:72px" }, label), valueEl);
  const infoValStyle = "margin-top:0;flex:1;min-width:0;word-break:break-all;font-family:var(--svc-mono);color:inherit";
  const journalVal = h("span", { class: "svc-set-hint", style: infoValStyle }, panelInfoCache ? (panelInfoCache.journalDir || "（未知）") : "正在读取…");
  const prefsVal = h("span", { class: "svc-set-hint", style: infoValStyle }, panelInfoCache ? (panelInfoCache.prefsFile || "（未知）") : "正在读取…");
  const snapDirVal = h("span", { class: "svc-set-hint", style: infoValStyle }, panelInfoCache ? (panelInfoCache.snapshotsDir || "（未知）") : "正在读取…");
  infoBlock.appendChild(infoRow("Journal 目录", journalVal));
  infoBlock.appendChild(infoRow("偏好文件", prefsVal));
  infoBlock.appendChild(infoRow("快照目录", snapDirVal));
  infoBlock.appendChild(h("div", { class: "svc-set-hint" }, "journal 由 OpenCode 插件在每次 AI 文件修改后写入；本面板只通过扩展服务（service）读取记录、偏好与快照内容，不直接读取磁盘文件。"));
  if (!panelInfoCache) {
    void svc<PanelInfo>("/info", {}).then((r) => {
      if (r && !r.error && (r.journalDir || r.prefsFile)) panelInfoCache = { ...(panelInfoCache || {}), ...r };
      if (!journalVal.isConnected) return;
      if (r && r.error) {
        journalVal.textContent = "读取失败：" + r.error;
        prefsVal.textContent = "读取失败：" + r.error;
        snapDirVal.textContent = "读取失败：" + r.error;
      } else {
        journalVal.textContent = r?.journalDir || "（未知）";
        prefsVal.textContent = r?.prefsFile || "（未知）";
        snapDirVal.textContent = r?.snapshotsDir || "（未知）";
      }
    }, (e) => {
      if (!journalVal.isConnected) return;
      const msg = String((e as Error)?.message ?? e);
      journalVal.textContent = "读取失败：" + msg;
      prefsVal.textContent = "读取失败：" + msg;
      snapDirVal.textContent = "读取失败：" + msg;
    });
  }
}
let refreshBtnEl: HTMLButtonElement | null = null;
let refreshLabelEl: HTMLElement | null = null;
let refreshRestoreTimer: ReturnType<typeof setTimeout> | null = null;
function refreshActiveView() {
  const btn = refreshBtnEl;
  const label = refreshLabelEl;
  if (!btn || !label) { doRefreshActiveView(); return; }
  if (btn.disabled) return;
  btn.disabled = true;
  label.textContent = "刷新中…";
  doRefreshActiveView().then(() => {
    label.textContent = "✓ 已刷新";
    if (refreshRestoreTimer) clearTimeout(refreshRestoreTimer);
    refreshRestoreTimer = setTimeout(() => { label.textContent = "刷新"; btn.disabled = false; }, 1200);
  }, () => {
    label.textContent = "刷新失败";
    btn.disabled = false;
  });
}
async function doRefreshActiveView() {
  if (activeView !== "edits") return;
  const sid = sessionId;
  const hadBodyErr = editBodyErrors.size > 0;
  const prevCache = sid ? sessionEditsCache.get(sid) : undefined;
  editsSeq++; editsLoading = false; editBodyErrors.clear();
  // 删除本会话指纹缓存：强制服务重读 journal，不再走 unchanged 快路径
  if (sid) sessionEditsCache.delete(sid);
  await loadEdits();
  // 刷新请求失败且缓存已被清掉：回填刷新前缓存，避免界面误显示成“本会话还没有 AI 文件改动”
  if (sid && sid === sessionId && !editsEntries && prevCache && !sessionEditsCache.has(sid)) {
    sessionEditsCache.set(sid, prevCache);
    editsEntries = prevCache.edits;
    editsParsed = prevCache.parsed;
    editsLoading = false;
    paintEditsLeft(); paintEditsRight();
  }
  if (hadBodyErr) paintEditsRight();
}
function buildChrome() {
  root.innerHTML = "";
  // 顶部一行：标题 + ⓘ 范围说明（悬停） + 布局切换 + 工作区路径芯片 + 设置 + 刷新
  const header = h("div", { class: "svc-header" });
  syncResponsiveClass();
  window.addEventListener("resize", syncResponsiveClass);
  header.appendChild(h("span", { class: "svc-header-title" }, "AI 修改记录"));
  header.appendChild(h("span", { class: "svc-header-info", title: SCOPE_TEXT }, infoIcon()));
  // 变更详情布局切换（左右分栏 / 上下分栏）
  editsLayoutSeg = h("div", { class: "svc-seg svc-layoutseg", role: "group", title: "变更详情显示位置" });
  for (const m of [{ id: "side", label: "详情在右" }, { id: "bottom", label: "详情在下" }] as const) {
    editsLayoutSeg.appendChild(h("button", {
      class: "svc-btn" + (editsLayout === m.id ? " svc-on" : ""), type: "button", "data-mode": m.id,
      "aria-pressed": editsLayout === m.id ? "true" : "false",
      onClick: () => { editsLayout = m.id; saveEditsLayoutPref(); applyWidths(); },
    }, m.label));
  }
  header.appendChild(editsLayoutSeg);
  header.appendChild(h("div", { class: "svc-hspace", style: "flex:1" }));
  headerDirEl = h("span", { class: "svc-header-dir", title: dir ?? "" });
  headerDirEl.appendChild(h("span", { class: "svc-header-dir-label" }, "工作区"));
  headerDirEl.appendChild(h("span", { class: "svc-header-dir-val" }, dir ?? "（无工程目录）"));
  header.appendChild(headerDirEl);
  header.appendChild(h("button", { class: "svc-btn svc-actbtn", type: "button", title: "设置（缩放 / 默认视图 / 布局 / 记录位置）", style: "display:inline-flex;align-items:center;gap:5px;padding:4px 10px", onClick: toggleSettings }, gearIcon(), h("span", null, "设置")));
  refreshBtnEl = h("button", { class: "svc-btn svc-actbtn", type: "button", title: "刷新当前视图", style: "display:inline-flex;align-items:center;gap:5px;padding:4px 10px", onClick: () => refreshActiveView() }, refreshIcon(), (refreshLabelEl = h("span", null, "刷新")));
  header.appendChild(refreshBtnEl);
  root.appendChild(header);

  // edits page: left card | splitter | right card（路径与刷新在共享头部）
  // splitter 传布局模式 getter：bottom 模式下分隔条变横向、拖动调左列表高度
  editsWrap = h("div", { class: "svc-page" });
  const eBody = h("div", { class: "svc-body" });
  editsLeft = h("div", { class: "svc-left" }); editsRight = h("div", { class: "svc-right" });
  editsSplitterEl = makeSplitter(eBody, () => editsLayout);
  eBody.appendChild(editsLeft); eBody.appendChild(editsSplitterEl); eBody.appendChild(editsRight);
  editsWrap.appendChild(eBody);

  // settings page: full-width pane（缩放 / 默认偏好 / 记录位置）
  settingsWrap = h("div", { class: "svc-page", style: "display:none" });
  settingsBody = h("div", { class: "svc-settings", style: "flex:1;min-height:0;overflow:auto;padding:4px 2px" });
  settingsWrap.appendChild(settingsBody);

  root.appendChild(editsWrap); root.appendChild(settingsWrap);
  hookViewStateTracking(); // 滚动持续追踪（过滤/选中在各变更点显式调用 trackViewStateChange）
  applyWidths();
  void loadPrefs();
  if (!editsPollTimer) editsPollTimer = setInterval(pollEdits, 5000);
}

function showView(view: "edits" | "settings") {
  const prev = activeView;
  // 离开 edits（打开设置）前先保存当前滚动/选中状态：activeView 切到 settings 后采集会被跳过
  if (prev === "edits" && view !== "edits") trackViewStateChange(sessionId, true);
  activeView = view;
  editsWrap.style.display = view === "edits" ? "" : "none";
  settingsWrap.style.display = view === "settings" ? "" : "none";
  if (editsLayoutSeg) editsLayoutSeg.style.display = view === "edits" ? "" : "none";
  if (view === "settings") { buildSettingsInto(settingsBody); return; }
  // 从设置页回到 edits：恢复离开时记录的滚动位置（display:none 期间 DOM scrollTop 不可信）
  if (prev === "settings" && sessionId) {
    const st = editViewStates.get(sessionId);
    if (st) { pendingLeftScroll = st.leftScroll; pendingRightScroll = st.rightScroll; }
  }
  paintEditsLeft(); paintEditsRight();
  if (editsEntries === null && !editsLoading && sessionId) loadEdits();
}

// ---------- 字体/缩放：默认跟随宿主主题字体（applyHostReady 写入 --oc-* 令牌），缩放可在设置页调整 ----------
let themeSans = "";
let themeMono = "";
let uiZoom = 100;
const CJK_FONT = '"Microsoft YaHei"';

// 字体栈规范化：补泛型族尾 + 在泛型前插入中文字体（栈里已有中文字形字体则不插）
function normalizeFontStack(stack: string, generic: "sans-serif" | "monospace"): string {
  let s = stack.trim().replace(/,\s*$/, "");
  if (!s) return generic;
  if (!/(sans-serif|monospace|system-ui)\s*$/i.test(s)) s += ", " + generic;
  const hasCjk = /YaHei|雅黑|SimHei|SimSun|KaiTi|FangSong|黑体|宋体|楷体|仿宋|Noto Sans SC|Noto Serif SC|Source Han|思源|WenQuanYi|PingFang/i.test(s);
  if (!hasCjk) {
    const m = s.match(/,\s*[^,]*(?:sans-serif|monospace|system-ui)\s*$/i);
    if (m) s = s.slice(0, m.index) + ", " + CJK_FONT + s.slice(m.index);
    else s += ", " + CJK_FONT;
  }
  return s;
}
function applyFonts() {
  const el = document.documentElement;
  const sansBase = themeSans || "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui";
  // Chamber 的等宽栈对非 mac 机器缺少西文回退（JetBrains Mono 未装即漏到泛型），跟随模式补 Cascadia/Consolas
  const monoBase = themeMono ? themeMono.replace(/,\s*monospace\s*$/i, ', "Cascadia Mono", Consolas, monospace') : "Consolas, Menlo";
  const sans = normalizeFontStack(sansBase, "sans-serif");
  el.style.fontFamily = sans;
  // 宿主基础样式表直接给 body 设 font-family（继承链到不了正文），界面字体必须也落在 body 上才生效
  document.body.style.fontFamily = sans;
  const mono = normalizeFontStack(monoBase, "monospace");
  el.style.setProperty("--svc-mono", mono);
}
function applyZoom() { document.body.style.zoom = String(uiZoom / 100); syncResponsiveClass(); }
// 窄栏判定：body.clientWidth 是 zoom 折算后的有效排版宽度（缩放 150% 时 930px 面板 ≈620px），
// 媒体查询量的是 iframe 像素宽、与 zoom 无关——两者脱节导致中间宽度按钮被压成一字一行，故断点走 JS 类
function syncResponsiveClass() {
  const w = document.body.clientWidth;
  document.body.classList.toggle("svc-narrow", w > 0 && w < 640);
}
function applyCjkFontFallback(ctx: AnyRecord) {
  try {
    const t = (ctx.theme as AnyRecord | null)?.tokens as AnyRecord | null;
    themeSans = typeof t?.font === "string" && t.font.trim() ? t.font.trim() : themeSans;
    themeMono = typeof t?.mono === "string" && t.mono.trim() ? t.mono.trim() : themeMono;
    applyFonts();
    applyZoom();
  } catch {}
}

host.onReady((ctx: AnyRecord) => {
  applyHostReady({ theme: ctx.theme, surface: ctx.surface }, document.documentElement);
  applyCjkFontFallback(ctx);
  const newDir = (ctx.directory as string | null) ?? dir;
  // 无活动会话（如刚新建、尚未发消息）时必须清成 null：回落旧值会让面板停留在上一个会话的回放
  const newSid = ((ctx.session as AnyRecord | null)?.id as string | undefined) ?? null;
  const contextChanged = mounted && (newDir !== dir || newSid !== sessionId);
  const prevSid = sessionId; // 切走前保存视图状态用
  dir = newDir; sessionId = newSid;
  syncHeaderDir();
  if (mounted && !contextChanged) return;
  dbg("onReady", { contextChanged, dir, sessionId });

  if (!mounted) {
    buildChrome(); mounted = true;
    // 面板 iframe 可能被宿主回收重建：内存 Map 为空时从 /pref 读回该会话的持久化视图状态；
    // 恢复完成后再绘制并按需拉取当前会话的 edits（无会话时绘制“没有会话上下文…”空态）
    void restoreViewStateFromPref(sessionId).then(() => {
      showView("edits");
      void loadEdits(); // 无会话时立即返回；有会话时拉取（或复用缓存的指纹刷新）edits
    });
    return;
  }
  void switchSessionContext(prevSid).then(() => {
    showView("edits"); // 按恢复出的过滤/分组/选中锚点重绘
    void loadEdits();  // 目标会话缓存已接入：带指纹刷新 journal，无会话时保持“没有会话上下文…”空态
  });
});

// 切会话的公共清理：保存旧会话视图状态 → 恢复新会话视图状态 →
// 清空在途序号 → 加载目标会话缓存并重置按文件的轮次归属锚。
function switchSessionContext(prevSid: string | null): Promise<void> {
  saveEditsViewState(prevSid);       // 切走前保存本会话的视图状态（过滤/选中/滚动）
  const restored = restoreViewStateFromPref(sessionId); // 切回时恢复目标会话的视图状态（内存优先，未命中读 /pref 持久化）
  editsSeq++; // 使旧会话的在途请求失效，防止其落地污染新会话视图
  editBodySeq++; // 同上：旧会话在途的 /edit-bodies 回调只写缓存、不重绘新会话右栏
  const cachedEdits = sessionId ? sessionEditsCache.get(sessionId) : undefined;
  editsEntries = cachedEdits ? cachedEdits.edits : null;
  editsParsed = cachedEdits ? cachedEdits.parsed : new Map();
  editsLoading = false;
  editsFetchError = null; // 新会话重新开始，不沿用上一个会话的拉取错误
  // 轮次选择按会话隔离，但选中轮次本身随快照走：fileRoundCallId 已入 EditViewState 持久化，
  // 这里只重置"快照归属的文件清单"锚（fileRoundsFor），不再清 fileRoundCallId（六审 R3）
  fileRoundsFor = null;
  return restored;
}
