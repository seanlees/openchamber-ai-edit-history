// core/snapshots.ts — 文本文件版本快照存储（内容寻址 + gzip + 配额与清理）。
// 写入方：OpenCode 插件在每次编辑成功后按需调用 captureFileSnapshot。
// 读取方：OpenChamber service 按 journal 记录里的 hash 读取（不读任意磁盘路径）。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { journalDir, snapshotsDir } from "./paths.js";
import type { EditSnapshotRef } from "./types.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/** 单个快照原始文本上限 */
export const MAX_SNAPSHOT_BYTES = 512 * 1024;
/** 快照目录总量配额（gzip 后字节总和） */
export const MAX_SNAPSHOT_TOTAL_BYTES = 200 * 1024 * 1024;
/** 快照文件名 = 64 位小写 sha256 + .gz */
export const SNAPSHOT_HASH_RE = /^[a-f0-9]{64}$/;
const SNAPSHOT_FILE_RE = /^([a-f0-9]{64})\.gz$/;

export type SnapshotCaptureFailure = "not-found" | "not-file" | "too-large" | "binary" | "quota" | "failed";
export type SnapshotCaptureResult =
  | { ok: true; ref: Omit<EditSnapshotRef, "path"> }
  | { ok: false; reason: SnapshotCaptureFailure };

/**
 * 读取一个文件的文本内容并写入内容寻址快照（<home>/snapshots/<sha256>.gz）。
 * 只处理普通文本文件：超过上限、含 NUL 字节（二进制）、总配额超限都返回 ok:false，不抛异常。
 * 同一内容重复采集只保留一份 blob（按 hash 去重）。
 */
export async function captureFileSnapshot(
  filePath: string,
  opts?: { maxBytes?: number; maxTotalBytes?: number },
): Promise<SnapshotCaptureResult> {
  const maxBytes = opts?.maxBytes ?? MAX_SNAPSHOT_BYTES;
  const maxTotalBytes = opts?.maxTotalBytes ?? MAX_SNAPSHOT_TOTAL_BYTES;
  try {
    let st;
    try {
      st = await stat(filePath);
    } catch (e: any) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return { ok: false, reason: "not-found" };
      return { ok: false, reason: "failed" };
    }
    if (!st.isFile()) return { ok: false, reason: "not-file" };
    if (st.size > maxBytes) return { ok: false, reason: "too-large" };
    const buf = await readFile(filePath);
    if (buf.length > maxBytes) return { ok: false, reason: "too-large" };
    if (buf.includes(0)) return { ok: false, reason: "binary" };
    const hash = createHash("sha256").update(buf).digest("hex");
    const dir = snapshotsDir();
    await mkdir(dir, { recursive: true });
    const target = join(dir, `${hash}.gz`);
    let gzSize = 0;
    let exists = false;
    try {
      const t = await stat(target);
      if (t.isFile()) { exists = true; gzSize = t.size; }
    } catch {}
    if (!exists) {
      const gz = Buffer.from(await gzipAsync(buf));
      const usage = await snapshotUsage();
      if (usage.bytes + gz.length > maxTotalBytes) return { ok: false, reason: "quota" };
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      try {
        await writeFile(tmp, gz);
        try {
          await rename(tmp, target);
        } catch (e) {
          // 并发/已存在：目标已就绪则丢弃临时文件；否则把错误抛给外层
          try { await access(target); await unlink(tmp); } catch { throw e; }
        }
      } catch (e) {
        try { await unlink(tmp); } catch {}
        throw e;
      }
      gzSize = gz.length;
    }
    return { ok: true, ref: { hash, size: buf.length, gzSize } };
  } catch {
    return { ok: false, reason: "failed" };
  }
}

/** 按 hash 读取快照并解压；hash 非法、blob 缺失、解压超限（防解压炸弹）均返回 null */
export async function readSnapshotBuffer(
  hash: string,
  opts?: { maxOutputLength?: number },
): Promise<Buffer | null> {
  if (typeof hash !== "string" || !SNAPSHOT_HASH_RE.test(hash)) return null;
  try {
    const gz = await readFile(join(snapshotsDir(), `${hash}.gz`));
    const maxOutputLength = opts?.maxOutputLength ?? MAX_SNAPSHOT_BYTES + 1;
    const out = await gunzipAsync(gz, { maxOutputLength });
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  } catch {
    return null;
  }
}

/** 快照目录占用（只统计合法 .gz 文件） */
export async function snapshotUsage(): Promise<{ files: number; bytes: number }> {
  try {
    const dir = snapshotsDir();
    const names = await readdir(dir);
    let files = 0;
    let bytes = 0;
    for (const name of names) {
      if (!SNAPSHOT_FILE_RE.test(name)) continue;
      try {
        const st = await stat(join(dir, name));
        if (st.isFile()) { files++; bytes += st.size; }
      } catch {}
    }
    return { files, bytes };
  } catch {
    return { files: 0, bytes: 0 };
  }
}

/** 删除快照目录下所有 blob 与残留 .tmp 文件（不修改 journal 历史记录） */
export async function clearSnapshots(): Promise<{ removed: number; bytes: number }> {
  let removed = 0;
  let bytes = 0;
  let names: string[] = [];
  try { names = await readdir(snapshotsDir()); } catch { return { removed: 0, bytes: 0 }; }
  for (const name of names) {
    if (!SNAPSHOT_FILE_RE.test(name) && !name.endsWith(".tmp")) continue;
    try {
      const full = join(snapshotsDir(), name);
      const st = await stat(full);
      if (st.isFile()) bytes += st.size;
      await unlink(full);
      removed++;
    } catch {}
  }
  return { removed, bytes };
}

/** 扫描所有 journal 文件，收集仍被记录引用的快照 hash（同步；仅清理任务使用） */
function referencedSnapshotHashes(): Set<string> {
  const keep = new Set<string>();
  try {
    const dir = journalDir();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      let text = "";
      try { text = readFileSync(join(dir, name), "utf8"); } catch { continue; }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line.replace(/^\uFEFF/, "")) as Record<string, unknown>;
          if (!Array.isArray(e?.snapshots)) continue;
          for (const ref of e.snapshots as Array<Record<string, unknown>>) {
            if (ref && typeof ref.hash === "string" && SNAPSHOT_HASH_RE.test(ref.hash)) keep.add(ref.hash);
          }
        } catch {}
      }
    }
  } catch {}
  return keep;
}

/** GC 保护期：刚写入的 blob 可能尚未追加到 journal，10 分钟内不清理 */
const GC_GRACE_MS = 10 * 60 * 1000;

/** 清理未被任何现存 journal 记录引用的快照 blob（以及残留 .tmp） */
export async function gcSnapshots(): Promise<{ removed: number; bytes: number }> {
  const keep = referencedSnapshotHashes();
  let removed = 0;
  let bytes = 0;
  let names: string[] = [];
  try { names = await readdir(snapshotsDir()); } catch { return { removed: 0, bytes: 0 }; }
  const now = Date.now();
  for (const name of names) {
    const m = SNAPSHOT_FILE_RE.exec(name);
    if (m && keep.has(m[1])) continue;
    if (!m && !name.endsWith(".tmp")) continue;
    try {
      const full = join(snapshotsDir(), name);
      const st = await stat(full);
      if (!st.isFile()) continue;
      // 新写入尚未来得及被 journal 引用的 blob（或并发写临时文件）留在保护期内
      if (now - st.mtimeMs < GC_GRACE_MS) continue;
      bytes += st.size;
      await unlink(full);
      removed++;
    } catch {}
  }
  return { removed, bytes };
}
