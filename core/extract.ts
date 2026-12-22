// core/extract.ts — 从工具事件提取编辑信息（纯函数，无 IO）。

/** 单条 diff / content 的长度上限 */
export const MAX_DIFF = 200_000;

/** 记录为编辑的工具名（原始大小写集合，对外导出） */
export const EDIT_TOOLS: ReadonlySet<string> = new Set([
  "edit", "write", "batchWrite", "apply_patch", "patch", "create", "update",
  "write_file", "replace",
]);

const EDIT_TOOLS_LOWER: ReadonlySet<string> = new Set(
  Array.from(EDIT_TOOLS, (t) => t.toLowerCase()),
);

/** 工具名兼容大小写判断是否编辑工具 */
export function isEditTool(tool: unknown): boolean {
  return typeof tool === "string" && EDIT_TOOLS_LOWER.has(tool.toLowerCase());
}

/**
 * 从工具结果提取文件列表与 unified diff。
 * 元数据可能位于 result.content[].metadata、result.metadata 或 event.metadata 三处。
 * diff 超过 MAX_DIFF 截断。
 */
export function extractFromEvent(event: any): { files: string[]; diff: string | null } {
  const files: string[] = [];
  let diff = "";
  const collect = (meta: any) => {
    const fs = meta?.files;
    if (!Array.isArray(fs)) return;
    for (const f of fs) {
      if (!f) continue;
      if (typeof f.file === "string" && f.file) files.push(f.file);
      if (typeof f.patch === "string" && f.patch) diff += (diff ? "\n\n" : "") + f.patch;
    }
  };
  const contents = event?.result?.content;
  if (Array.isArray(contents)) {
    for (const c of contents) collect(c?.metadata);
  }
  collect(event?.result?.metadata);
  collect(event?.metadata);
  if (diff.length > MAX_DIFF) diff = diff.slice(0, MAX_DIFF) + "\n… [diff truncated]";
  return { files, diff: diff ? diff : null };
}

/** 兜底：结果没有元数据时从工具入参提取路径，最多 12 个 */
export function inputPaths(input: unknown): string[] {
  const out: string[] = [];
  if (!input || typeof input !== "object") return out;
  const obj = input as Record<string, any>;
  for (const k of ["filePath", "file_path", "path"]) {
    if (typeof obj[k] === "string" && obj[k]) out.push(obj[k]);
  }
  if (Array.isArray(obj.operations)) {
    for (const op of obj.operations) {
      if (!op || typeof op !== "object") continue;
      for (const k of ["filePath", "file_path", "path"]) {
        if (typeof op[k] === "string" && op[k]) out.push(op[k]);
      }
    }
  }
  return out.slice(0, 12);
}

/**
 * 删除捕获：OpenCode 无独立删除工具，AI 删文件走 bash rm/del 系命令。
 * 从命令行启发式抽取路径参数（覆盖多路径、引号、旗标跳过、重定向终止）。
 */
export function extractDeletedPaths(command: string): string[] {
  const out: string[] = [];
  if (typeof command !== "string" || !command) return out;
  // 多行命令按行拆开参与分段
  for (const seg of command.split(/&&|\|\||;|\||\n/)) {
    const m = seg.match(/^\s*(?:sudo\s+)?(rm|rmdir|del|erase|Remove-Item|ri|unlink)\s/i);
    if (!m) continue;
    const rest = seg.slice(m.index! + m[0].length);
    const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
    // PowerShell 参数取值：-ErrorAction SilentlyContinue 这类参数值不是被删路径
    const PS_VALUE_FLAGS = /^-(?:erroraction|ea|warningaction|wa|informationaction|infa|erroractionpreference|include|exclude|filter|credential|encoding|stream|errorvariable|ev|warningvariable|wv|outvariable|ov|outbuffer|ob|pipelinevariable|pv)$/i;
    let skipNext = false;
    let t: RegExpExecArray | null;
    while ((t = tokenRe.exec(rest)) !== null) {
      const tok = t[1] ?? t[2] ?? t[3];
      if (!tok) continue;
      if (tok.startsWith("-")) { // unix / PowerShell 旗标（-f -rf -ErrorAction）
        skipNext = PS_VALUE_FLAGS.test(tok);
        continue;
      }
      if (skipNext) { skipNext = false; continue; }
      if (/^\/\w{1,2}$/i.test(tok)) continue; // windows 式旗标（/f /q）
      // 环境变量与通配符占位（rm -rf $TMPDIR/x、%TEMP%/x、rm *.tmp）不是可定位的真实路径，不入 journal
      if (/[$*?]/.test(tok) || /%[^%]+%/.test(tok)) continue;
      // 重定向起（2>/dev/null、>log、&>x）之后不再视为路径
      if (/^\d*[<>]/.test(tok) || tok.startsWith("&>")) break;
      if (/^(\/dev\/null|nul)$/i.test(tok)) continue;
      out.push(tok);
      if (out.length >= 12) return out;
    }
  }
  return out;
}

/**
 * 取会话父 ID：兼容 parentID / parentId / metadata.openchamber.parentID。
 * 空串不短路，继续落到下一处兜底。
 */
export function pickParent(s: any): string | null {
  for (const v of [s?.parentID, s?.parentId, s?.metadata?.openchamber?.parentID]) {
    if (typeof v === "string" && v) return v;
  }
  return null;
}
