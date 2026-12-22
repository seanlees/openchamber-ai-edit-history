// core/journal.ts — JSONL journal 的写入、轮转、缓存与查询。
// 每个 session 一个 <safeSessionId>.jsonl；轮转文件为 <safeSessionId>.<ms>.jsonl。
// 查询按 sessionId/parentId 归并整个后代家族，只读取家族内文件。
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, renameSync, statSync, unlinkSync,
} from "node:fs";
import {
  access as accessAsync, appendFile as appendFileAsync, mkdir as mkdirAsync,
  readdir as readdirAsync, rename as renameAsync, stat as statAsync, unlink as unlinkAsync,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { journalDir, safeSessionId } from "./paths.js";
import { toEditMeta } from "./stats.js";
import type {
  EditBody, EditSnapshotRef, JournalFileEntry, JournalHead, JournalHeadEntry,
} from "./types.js";

/** 单文件超过 8MB 时轮转 */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** 同一 session 保留最近 4 个轮转文件 */
export const MAX_ROTATED_FILES = 4;
/** 完整解析结果 LRU 上限 */
export const JOURNAL_CACHE_MAX = 24;
/** readEditBodies 单次最多取 200 个 key */
export const MAX_BODY_KEYS = 200;
/** head 探测块大小（前 64KB + 尾部兜底） */
const HEAD_PROBE = 65536;

// 两层缓存均以完整路径为键、mtime+size 为版本：
// headCache 存极轻头部；fileCache 存被访问会话家族的完整解析（LRU 24）
const headCache = new Map<string, JournalHeadEntry>();
const fileCache = new Map<string, JournalFileEntry>();

/** 清空内存缓存（测试用） */
export function clearJournalCaches(): void {
  headCache.clear();
  fileCache.clear();
}

// ---------- 写入 ----------

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 清理超出上限的旧轮转文件（保留时间戳最大的 4 个） */
function pruneRotated(dir: string, safe: string): void {
  try {
    const re = new RegExp(`^${escapeRegExp(safe)}\\.(\\d+)\\.jsonl$`);
    const list: Array<{ name: string; ms: number }> = [];
    for (const name of readdirSync(dir)) {
      const m = re.exec(name);
      if (m) list.push({ name, ms: Number(m[1]) });
    }
    if (list.length <= MAX_ROTATED_FILES) return;
    list.sort((a, b) => a.ms - b.ms);
    for (const item of list.slice(0, list.length - MAX_ROTATED_FILES)) {
      try { unlinkSync(join(dir, item.name)); } catch {}
    }
  } catch {}
}

/**
 * 追加一条记录到当前 session 的 journal。
 * 超过 8MB 先把现有文件重命名为 <safe>.<ms>.jsonl 再新建并清理旧轮转。
 * 永不向调用方抛异常，返回是否写入成功。
 */
export function appendRecord(entry: Record<string, unknown>): boolean {
  try {
    if (!entry || typeof entry !== "object") return false;
    if (typeof entry.sessionId !== "string" || !entry.sessionId) return false;
    const dir = journalDir();
    mkdirSync(dir, { recursive: true });
    const safe = safeSessionId(entry.sessionId);
    const file = join(dir, `${safe}.jsonl`);
    let needRotate = false;
    try { needRotate = statSync(file).size > MAX_FILE_BYTES; } catch {}
    if (needRotate) {
      let ms = Date.now();
      let target = join(dir, `${safe}.${ms}.jsonl`);
      while (existsSync(target)) {
        ms++;
        target = join(dir, `${safe}.${ms}.jsonl`);
      }
      renameSync(file, target);
      pruneRotated(dir, safe);
    }
    appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

/** 清理超出上限的旧轮转文件（异步版，保留时间戳最大的 4 个） */
async function pruneRotatedAsync(dir: string, safe: string): Promise<void> {
  try {
    const re = new RegExp(`^${escapeRegExp(safe)}\\.(\\d+)\\.jsonl$`);
    const list: Array<{ name: string; ms: number }> = [];
    for (const name of await readdirAsync(dir)) {
      const m = re.exec(name);
      if (m) list.push({ name, ms: Number(m[1]) });
    }
    if (list.length <= MAX_ROTATED_FILES) return;
    list.sort((a, b) => a.ms - b.ms);
    const drop = list.slice(0, list.length - MAX_ROTATED_FILES);
    await Promise.all(drop.map((item) => unlinkAsync(join(dir, item.name)).catch(() => {})));
  } catch {}
}

async function writeRecordAsync(entry: Record<string, unknown>): Promise<boolean> {
  try {
    const dir = journalDir();
    await mkdirAsync(dir, { recursive: true });
    const safe = safeSessionId(entry.sessionId);
    const file = join(dir, `${safe}.jsonl`);
    let needRotate = false;
    try { needRotate = (await statAsync(file)).size > MAX_FILE_BYTES; } catch {}
    if (needRotate) {
      let ms = Date.now();
      let target = join(dir, `${safe}.${ms}.jsonl`);
      for (;;) {
        try {
          await accessAsync(target);
          ms++;
          target = join(dir, `${safe}.${ms}.jsonl`);
        } catch {
          break;
        }
      }
      await renameAsync(file, target);
      await pruneRotatedAsync(dir, safe);
    }
    await appendFileAsync(file, JSON.stringify(entry) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

// 同一 journal 文件的异步追加串行排队：避免并发调用在“检查轮转/重命名/追加”之间交错
const appendQueues = new Map<string, Promise<boolean>>();

/**
 * appendRecord 的异步版本：使用 node:fs/promises，不阻塞事件循环。
 * 按 journal 文件串行排队，同进程并发调用不丢记录、不交错轮转；
 * 失败（含非法入参）只返回 false，永不 reject。
 */
export function appendRecordAsync(entry: Record<string, unknown>): Promise<boolean> {
  let key: string;
  try {
    if (!entry || typeof entry !== "object") return Promise.resolve(false);
    if (typeof entry.sessionId !== "string" || !entry.sessionId) return Promise.resolve(false);
    key = `${journalDir()}\u0000${safeSessionId(entry.sessionId)}`;
  } catch {
    return Promise.resolve(false);
  }
  const prev = appendQueues.get(key);
  const run = (prev ? prev.then(() => writeRecordAsync(entry)) : writeRecordAsync(entry)).catch(() => false);
  appendQueues.set(key, run);
  void run.then(() => {
    if (appendQueues.get(key) === run) appendQueues.delete(key);
  });
  return run;
}

// ---------- 头部扫描 ----------

// 从 jsonl 文本中扫描首条有效记录的 sessionId 与 parentId（后续记录可补齐缺失的 parentId）
function scanHeadFromLines(text: string): JournalHead | null {
  let head: JournalHead | null = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line.replace(/^\uFEFF/, "")) as Record<string, unknown>;
      if (!head) {
        const sid = typeof e.sessionId === "string" ? e.sessionId : "";
        const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
        head = sid ? { sid, parent } : null;
      } else if (!head.parent) {
        const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
        if (parent) head = { sid: head.sid, parent };
      }
      if (head?.parent) break;
    } catch {}
  }
  return head;
}

function readJournalHead(f: string): JournalHeadEntry | null {
  const dir = journalDir();
  const full = join(dir, f);
  let st;
  try { st = statSync(full); } catch { headCache.delete(full); fileCache.delete(full); return null; }
  const cached = headCache.get(full);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
  // 完整解析缓存同版本命中时直接复用其 head，零磁盘读
  const fullCached = fileCache.get(full);
  if (fullCached && fullCached.mtimeMs === st.mtimeMs && fullCached.size === st.size) {
    const h: JournalHeadEntry = { mtimeMs: st.mtimeMs, size: st.size, head: fullCached.head };
    headCache.set(full, h);
    return h;
  }
  let head: JournalHead | null = null;
  let readOk = false;
  try {
    // 先读前 64KB（绝大多数文件首行即可拿到 sid + parentId）；
    // 拿到 sid 但缺 parentId 且文件 > 64KB 时，额外探测末尾 64KB 补齐子代理晚出现的 parentId；
    // 仅当首行超大导致前 64KB 没解析出任何有效 JSON 行时才回退全读
    if (st.size <= HEAD_PROBE) {
      head = scanHeadFromLines(readFileSync(full, "utf8"));
    } else {
      const buf = Buffer.alloc(HEAD_PROBE);
      const fd = openSync(full, "r");
      let n = 0;
      let tailText = "";
      try {
        n = readSync(fd, buf, 0, HEAD_PROBE, 0);
        head = scanHeadFromLines(buf.subarray(0, n).toString("utf8"));
        if (head && !head.parent) {
          const tailOff = Math.max(0, st.size - HEAD_PROBE);
          const tn = readSync(fd, buf, 0, HEAD_PROBE, tailOff);
          tailText = buf.subarray(0, tn).toString("utf8");
        }
      } finally { closeSync(fd); }
      if (!head) {
        head = scanHeadFromLines(readFileSync(full, "utf8"));
      } else if (!head.parent && tailText) {
        const tailHead = scanHeadFromLines(tailText);
        if (tailHead?.parent) head = { sid: head.sid, parent: tailHead.parent };
      }
    }
    readOk = true;
  } catch {}
  if (!readOk) { headCache.delete(full); return null; }
  const v: JournalHeadEntry = { mtimeMs: st.mtimeMs, size: st.size, head };
  headCache.set(full, v);
  return v;
}

// ---------- 完整解析（LRU） ----------

function touchFileCache(full: string, v: JournalFileEntry): void {
  fileCache.delete(full);
  fileCache.set(full, v);
  while (fileCache.size > JOURNAL_CACHE_MAX) {
    const oldest = fileCache.keys().next().value;
    if (oldest === undefined) break;
    fileCache.delete(oldest);
  }
}

function readJournalFile(f: string): JournalFileEntry | null {
  const dir = journalDir();
  const full = join(dir, f);
  let st;
  try { st = statSync(full); } catch { headCache.delete(full); fileCache.delete(full); return null; }
  const cached = fileCache.get(full);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    touchFileCache(full, cached);
    return cached;
  }
  let head: JournalHead | null = null;
  const entries: Array<Record<string, unknown>> = [];
  const metas: Array<Record<string, unknown>> = [];
  const byKey = new Map<string, EditBody>();
  const seenPerFile = new Set<string>();
  let readOk = false;
  try {
    for (const line of readFileSync(full, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line.replace(/^\uFEFF/, "")) as Record<string, unknown>;
        if (!head) {
          const sid = typeof e.sessionId === "string" ? e.sessionId : "";
          const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
          head = sid ? { sid, parent } : null;
        } else if (!head.parent) {
          // 首条记录 parentId 缺失（偶发失败写 null）时用后续记录补齐
          const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
          if (parent) head = { sid: head.sid, parent };
        }
        // 文件内按 callId 去重；无 callId 的旧记录以 文件名+行序 为稳定键
        const key = typeof e.callId === "string" && e.callId ? `c:${e.callId}` : `r:${f}:${entries.length}`;
        if (seenPerFile.has(key)) continue;
        seenPerFile.add(key);
        entries.push(e);
        metas.push(toEditMeta(e, key));
        byKey.set(key, {
          diff: typeof e.diff === "string" ? e.diff : null,
          content: typeof e.content === "string" ? e.content : null,
        });
      } catch {}
    }
    readOk = true;
  } catch {}
  // 读失败（EBUSY/EACCES 等）不缓存空结果
  if (!readOk) { fileCache.delete(full); return null; }
  const v: JournalFileEntry = { mtimeMs: st.mtimeMs, size: st.size, head, entries, metas, byKey };
  headCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, head });
  touchFileCache(full, v);
  return v;
}

// ---------- 家族归并与查询 ----------

/**
 * 解析当前会话及其全部后代子代理对应的 journal 文件名集合与家族指纹。
 * 指纹只覆盖家族内文件（[文件名, mtimeMs, size] 排序列表），其他会话写入不影响命中。
 */
export function resolveSessionFamily(sessionId: string): { files: string[]; fingerprint: string } {
  const dir = journalDir();
  const heads = new Map<string, JournalHeadEntry>(); // 文件名 -> head 条目
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  if (existsSync(dir)) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { names = []; }
    const existing = new Set<string>();
    for (const f of names) {
      if (!f.endsWith(".jsonl")) continue;
      existing.add(join(dir, f));
      const h = readJournalHead(f);
      if (h) heads.set(f, h);
    }
    // 清理本目录下磁盘已删除文件的死键
    for (const k of Array.from(headCache.keys())) {
      if (k.startsWith(prefix) && !existing.has(k)) { headCache.delete(k); fileCache.delete(k); }
    }
    for (const k of Array.from(fileCache.keys())) {
      if (k.startsWith(prefix) && !existing.has(k)) fileCache.delete(k);
    }
  }
  // 逐层展开后代：子代理的子代理也归并进主会话视图
  const wanted = new Set<string>([String(sessionId)]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of heads.values()) {
      const h = entry.head;
      if (h && h.parent && wanted.has(h.parent) && !wanted.has(h.sid)) {
        wanted.add(h.sid);
        changed = true;
      }
    }
  }
  const selfFile = `${safeSessionId(sessionId)}.jsonl`;
  const files: string[] = [];
  const statList: Array<[string, number, number]> = [];
  for (const [f, entry] of heads) {
    if (!entry.head || !wanted.has(entry.head.sid)) continue;
    files.push(f);
    statList.push([f, entry.mtimeMs, entry.size]);
  }
  if (!files.includes(selfFile)) {
    files.push(selfFile);
    const selfHead = heads.get(selfFile) ?? readJournalHead(selfFile);
    if (selfHead) statList.push([selfFile, selfHead.mtimeMs, selfHead.size]);
  }
  statList.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { files, fingerprint: JSON.stringify(statList) };
}

/**
 * 读取会话家族的全部编辑记录，按 ts 倒序、跨文件按 key 去重。
 * metaOnly=true 返回轻量元数据（不截断）；否则返回完整记录，最多 200 条。
 * 指纹命中时返回 unchanged。
 */
export function readSessionEdits(
  sessionId: string,
  metaOnly = false,
  expectedFingerprint?: string,
): { edits: Array<Record<string, unknown>>; fingerprint: string; unchanged?: boolean } {
  const { files, fingerprint } = resolveSessionFamily(sessionId);
  if (typeof expectedFingerprint === "string" && expectedFingerprint === fingerprint) {
    return { unchanged: true, fingerprint, edits: [] };
  }
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const f of files) {
    const parsed = readJournalFile(f);
    if (!parsed) continue;
    const list = metaOnly ? parsed.metas : parsed.entries;
    for (let i = 0; i < list.length; i++) {
      const m = parsed.metas[i];
      const key = String(m.key ?? `r:${f}:${i}`);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(list[i]);
    }
  }
  out.sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
  return { edits: metaOnly ? out : out.slice(0, 200), fingerprint };
}

/**
 * 按 key 批量取 diff/content 正文，严格限定在本会话家族内，单次最多 200 个 key。
 */
export function readEditBodies(sessionId: string, keys: string[]): Record<string, EditBody> {
  const bodies: Record<string, EditBody> = {};
  const want = new Set<string>();
  if (Array.isArray(keys)) {
    for (const k of keys) {
      if (typeof k === "string" && k) want.add(k);
      if (want.size >= MAX_BODY_KEYS) break;
    }
  }
  if (want.size === 0) return bodies;
  const { files } = resolveSessionFamily(sessionId);
  let found = 0;
  for (const f of files) {
    const parsed = readJournalFile(f);
    if (!parsed) continue;
    for (const k of want) {
      if (bodies[k] !== undefined) continue;
      const b = parsed.byKey.get(k);
      if (b) { bodies[k] = b; found++; }
    }
    if (found >= want.size) break;
  }
  return bodies;
}

/**
 * 按 key 查找本会话家族内各记录的快照引用（不读取 blob 内容）。
 * 单次最多 50 个 key；未知/无快照的 key 返回空数组，保持返回形状稳定。
 */
export function findEditSnapshotRefs(sessionId: string, keys: string[]): Record<string, EditSnapshotRef[]> {
  // 无原型对象：避免 "__proto__"/"constructor" 之类 key 触发原型链行为
  const out: Record<string, EditSnapshotRef[]> = Object.create(null);
  const want = new Set<string>();
  if (Array.isArray(keys)) {
    for (const k of keys) {
      if (typeof k === "string" && k) want.add(k);
      if (want.size >= 50) break;
    }
  }
  if (want.size === 0) return out;
  const { files } = resolveSessionFamily(sessionId);
  let found = 0;
  for (const f of files) {
    const parsed = readJournalFile(f);
    if (!parsed) continue;
    for (let i = 0; i < parsed.metas.length; i++) {
      const key = String(parsed.metas[i].key ?? "");
      if (!key || !want.has(key) || out[key] !== undefined) continue;
      const e = parsed.entries[i] as Record<string, unknown> | undefined;
      const raw = Array.isArray(e?.snapshots) ? (e!.snapshots as unknown[]) : [];
      const refs: EditSnapshotRef[] = [];
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        if (typeof r.hash !== "string" || !/^[a-f0-9]{64}$/.test(r.hash)) continue;
        refs.push({
          path: typeof r.path === "string" ? r.path : "",
          hash: r.hash,
          size: typeof r.size === "number" ? r.size : 0,
          gzSize: typeof r.gzSize === "number" ? r.gzSize : 0,
        });
      }
      out[key] = refs;
      found++;
    }
    if (found >= want.size) break;
  }
  for (const k of want) if (out[k] === undefined) out[k] = [];
  return out;
}
