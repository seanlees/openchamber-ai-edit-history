// core/stats.ts — 单条记录的增删行数统计与元数据投影。

/**
 * 计算单条改动的增删行数。
 * 口径：解析 unified diff 的 hunk 内 +/- 行（跳过 \ 行；每个 hunk 最多计 3000 行）；
 * Index: / Property changes on: / Binary files / `diff --git` 分段处理；多文件 unified diff 的
 * `--- `/`+++ ` 文件头（hunk 行数已消费完时）不计为增删；无 diff 时 content 按行数乘文件数算新增。
 */
export function summarizeEditStats(e: Record<string, unknown>): { statAdd: number; statDel: number } {
  let added = 0;
  let deleted = 0;
  const diff = typeof e.diff === "string" && e.diff ? e.diff : "";
  if (diff) {
    const lines = diff.replace(/\r\n/g, "\n").split("\n");
    let kind: "none" | "text" | "props" | "binary" = "none";
    let inHunk = false;
    let hunkLines = 0;
    let oldRem = 0;
    let newRem = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^Index: .+$/.test(line)) { kind = "text"; inHunk = false; hunkLines = 0; oldRem = 0; newRem = 0; continue; }
      if (/^Property changes on: .+$/.test(line)) { kind = "props"; inHunk = false; hunkLines = 0; oldRem = 0; newRem = 0; continue; }
      if (kind === "props") continue;
      if (/^Binary files .* differ$/.test(line) && kind !== "none") { kind = "binary"; inHunk = false; continue; }
      if (kind === "binary") continue;
      // git 风格文件头：开始新文件段，重置 hunk 状态（避免下一文件的 ---/+++ 头被计入增删）
      if (line.startsWith("diff --git ")) {
        kind = "text"; inHunk = false; hunkLines = 0; oldRem = 0; newRem = 0;
        continue;
      }
      // 无 Index 的多文件 unified diff：当前 hunk 行数已消费完且遇到 --- / +++ 头对时跳过
      if (inHunk && oldRem === 0 && newRem === 0 && line.startsWith("--- ") && i + 1 < lines.length && lines[i + 1].startsWith("+++ ")) {
        i++;
        continue;
      }
      const hm = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (hm) {
        if (kind === "none") kind = "text";
        if (kind === "text") {
          inHunk = true;
          hunkLines = 0;
          oldRem = hm[2] === undefined ? 1 : Number(hm[2]);
          newRem = hm[4] === undefined ? 1 : Number(hm[4]);
        }
        continue;
      }
      if (kind === "text" && inHunk) {
        if (line.startsWith("\\")) continue;
        if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.length === 0) {
          if (hunkLines < 3000) {
            hunkLines++;
            if (line.startsWith("+")) added++;
            else if (line.startsWith("-")) deleted++;
          }
          // 记录剩余行数仅用于识别 hunk 边界；计数仍对行数不规范的 diff 保持宽容
          if (line.startsWith("+")) newRem = Math.max(0, newRem - 1);
          else if (line.startsWith("-")) oldRem = Math.max(0, oldRem - 1);
          else { oldRem = Math.max(0, oldRem - 1); newRem = Math.max(0, newRem - 1); }
        }
      }
    }
    return { statAdd: added, statDel: deleted };
  }
  const content = typeof e.content === "string" && e.content ? e.content : "";
  if (content && Array.isArray(e.files) && e.files.length > 0) {
    const n = content.replace(/\r\n/g, "\n").split("\n").length;
    return { statAdd: n * e.files.length, statDel: 0 };
  }
  return { statAdd: 0, statDel: 0 };
}

/** 生成轻量元数据：剥离 diff/content/title，附加 key 与统计字段 */
export function toEditMeta(e: Record<string, unknown>, key: string): Record<string, unknown> {
  const { diff, content, title: _title, ...rest } = e;
  void _title;
  const { statAdd, statDel } = summarizeEditStats(e);
  return {
    ...rest,
    key,
    statAdd,
    statDel,
    hasDiff: typeof diff === "string" && diff.length > 0,
    hasContent: typeof content === "string" && content.length > 0,
  };
}
