// opencode-plugin/index.ts
import { isAbsolute, join as join4 } from "node:path";

// core/paths.ts
import { homedir } from "node:os";
import { join } from "node:path";
var APP_DIR_NAME = ".ai-edit-history";
function aiEditHistoryHome() {
  const env = process.env.AI_EDIT_HISTORY_HOME;
  if (typeof env === "string" && env.trim()) return env;
  return join(homedir(), APP_DIR_NAME);
}
function journalDir() {
  return join(aiEditHistoryHome(), "edits");
}
function prefsFile() {
  return join(aiEditHistoryHome(), "ui-prefs.json");
}
function snapshotsDir() {
  return join(aiEditHistoryHome(), "snapshots");
}
function safeSessionId(sessionId) {
  return String(sessionId ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
}

// core/extract.ts
var MAX_DIFF = 2e5;
var EDIT_TOOLS = /* @__PURE__ */ new Set([
  "edit",
  "write",
  "batchWrite",
  "apply_patch",
  "patch",
  "create",
  "update",
  "write_file",
  "replace"
]);
var EDIT_TOOLS_LOWER = new Set(
  Array.from(EDIT_TOOLS, (t) => t.toLowerCase())
);
function isEditTool(tool) {
  return typeof tool === "string" && EDIT_TOOLS_LOWER.has(tool.toLowerCase());
}
function extractFromEvent(event) {
  const files = [];
  let diff = "";
  const collect = (meta) => {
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
  if (diff.length > MAX_DIFF) diff = diff.slice(0, MAX_DIFF) + "\n\u2026 [diff truncated]";
  return { files, diff: diff ? diff : null };
}
function inputPaths(input) {
  const out = [];
  if (!input || typeof input !== "object") return out;
  const obj = input;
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
function extractDeletedPaths(command) {
  const out = [];
  if (typeof command !== "string" || !command) return out;
  for (const seg of command.split(/&&|\|\||;|\||\n/)) {
    const m = seg.match(/^\s*(?:sudo\s+)?(rm|rmdir|del|erase|Remove-Item|ri|unlink)\s/i);
    if (!m) continue;
    const rest = seg.slice(m.index + m[0].length);
    const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
    const PS_VALUE_FLAGS = /^-(?:erroraction|ea|warningaction|wa|informationaction|infa|erroractionpreference|include|exclude|filter|credential|encoding|stream|errorvariable|ev|warningvariable|wv|outvariable|ov|outbuffer|ob|pipelinevariable|pv)$/i;
    let skipNext = false;
    let t;
    while ((t = tokenRe.exec(rest)) !== null) {
      const tok = t[1] ?? t[2] ?? t[3];
      if (!tok) continue;
      if (tok.startsWith("-")) {
        skipNext = PS_VALUE_FLAGS.test(tok);
        continue;
      }
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (/^\/\w{1,2}$/i.test(tok)) continue;
      if (/[$*?]/.test(tok) || /%[^%]+%/.test(tok)) continue;
      if (/^\d*[<>]/.test(tok) || tok.startsWith("&>")) break;
      if (/^(\/dev\/null|nul)$/i.test(tok)) continue;
      out.push(tok);
      if (out.length >= 12) return out;
    }
  }
  return out;
}
function pickParent(s) {
  for (const v of [s?.parentID, s?.parentId, s?.metadata?.openchamber?.parentID]) {
    if (typeof v === "string" && v) return v;
  }
  return null;
}

// core/journal.ts
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync
} from "node:fs";
import {
  access as accessAsync,
  appendFile as appendFileAsync,
  mkdir as mkdirAsync,
  readdir as readdirAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync
} from "node:fs/promises";
import { join as join2, sep } from "node:path";
var MAX_FILE_BYTES = 8 * 1024 * 1024;
var MAX_ROTATED_FILES = 4;
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
async function pruneRotatedAsync(dir, safe) {
  try {
    const re = new RegExp(`^${escapeRegExp(safe)}\\.(\\d+)\\.jsonl$`);
    const list = [];
    for (const name of await readdirAsync(dir)) {
      const m = re.exec(name);
      if (m) list.push({ name, ms: Number(m[1]) });
    }
    if (list.length <= MAX_ROTATED_FILES) return;
    list.sort((a, b) => a.ms - b.ms);
    const drop = list.slice(0, list.length - MAX_ROTATED_FILES);
    await Promise.all(drop.map((item) => unlinkAsync(join2(dir, item.name)).catch(() => {
    })));
  } catch {
  }
}
async function writeRecordAsync(entry) {
  try {
    const dir = journalDir();
    await mkdirAsync(dir, { recursive: true });
    const safe = safeSessionId(entry.sessionId);
    const file = join2(dir, `${safe}.jsonl`);
    let needRotate = false;
    try {
      needRotate = (await statAsync(file)).size > MAX_FILE_BYTES;
    } catch {
    }
    if (needRotate) {
      let ms = Date.now();
      let target = join2(dir, `${safe}.${ms}.jsonl`);
      for (; ; ) {
        try {
          await accessAsync(target);
          ms++;
          target = join2(dir, `${safe}.${ms}.jsonl`);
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
var appendQueues = /* @__PURE__ */ new Map();
function appendRecordAsync(entry) {
  let key;
  try {
    if (!entry || typeof entry !== "object") return Promise.resolve(false);
    if (typeof entry.sessionId !== "string" || !entry.sessionId) return Promise.resolve(false);
    key = `${journalDir()}\0${safeSessionId(entry.sessionId)}`;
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

// core/snapshots.ts
import { createHash } from "node:crypto";
import { readdirSync as readdirSync2, readFileSync as readFileSync2 } from "node:fs";
import { access, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join as join3 } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
var gzipAsync = promisify(gzip);
var gunzipAsync = promisify(gunzip);
var MAX_SNAPSHOT_BYTES = 512 * 1024;
var MAX_SNAPSHOT_TOTAL_BYTES = 200 * 1024 * 1024;
var SNAPSHOT_HASH_RE = /^[a-f0-9]{64}$/;
var SNAPSHOT_FILE_RE = /^([a-f0-9]{64})\.gz$/;
async function captureFileSnapshot(filePath, opts) {
  const maxBytes = opts?.maxBytes ?? MAX_SNAPSHOT_BYTES;
  const maxTotalBytes = opts?.maxTotalBytes ?? MAX_SNAPSHOT_TOTAL_BYTES;
  try {
    let st;
    try {
      st = await stat(filePath);
    } catch (e) {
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
    const target = join3(dir, `${hash}.gz`);
    let gzSize = 0;
    let exists = false;
    try {
      const t = await stat(target);
      if (t.isFile()) {
        exists = true;
        gzSize = t.size;
      }
    } catch {
    }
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
          try {
            await access(target);
            await unlink(tmp);
          } catch {
            throw e;
          }
        }
      } catch (e) {
        try {
          await unlink(tmp);
        } catch {
        }
        throw e;
      }
      gzSize = gz.length;
    }
    return { ok: true, ref: { hash, size: buf.length, gzSize } };
  } catch {
    return { ok: false, reason: "failed" };
  }
}
async function snapshotUsage() {
  try {
    const dir = snapshotsDir();
    const names = await readdir(dir);
    let files = 0;
    let bytes = 0;
    for (const name of names) {
      if (!SNAPSHOT_FILE_RE.test(name)) continue;
      try {
        const st = await stat(join3(dir, name));
        if (st.isFile()) {
          files++;
          bytes += st.size;
        }
      } catch {
      }
    }
    return { files, bytes };
  } catch {
    return { files: 0, bytes: 0 };
  }
}
function referencedSnapshotHashes() {
  const keep = /* @__PURE__ */ new Set();
  try {
    const dir = journalDir();
    for (const name of readdirSync2(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      let text = "";
      try {
        text = readFileSync2(join3(dir, name), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line.replace(/^\uFEFF/, ""));
          if (!Array.isArray(e?.snapshots)) continue;
          for (const ref of e.snapshots) {
            if (ref && typeof ref.hash === "string" && SNAPSHOT_HASH_RE.test(ref.hash)) keep.add(ref.hash);
          }
        } catch {
        }
      }
    }
  } catch {
  }
  return keep;
}
var GC_GRACE_MS = 10 * 60 * 1e3;
async function gcSnapshots() {
  const keep = referencedSnapshotHashes();
  let removed = 0;
  let bytes = 0;
  let names = [];
  try {
    names = await readdir(snapshotsDir());
  } catch {
    return { removed: 0, bytes: 0 };
  }
  const now = Date.now();
  for (const name of names) {
    const m = SNAPSHOT_FILE_RE.exec(name);
    if (m && keep.has(m[1])) continue;
    if (!m && !name.endsWith(".tmp")) continue;
    try {
      const full = join3(snapshotsDir(), name);
      const st = await stat(full);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs < GC_GRACE_MS) continue;
      bytes += st.size;
      await unlink(full);
      removed++;
    } catch {
    }
  }
  return { removed, bytes };
}

// core/prefs.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync3, renameSync as renameSync2, unlinkSync as unlinkSync2, writeFileSync } from "node:fs";
import { readFile as readFile2 } from "node:fs/promises";
import { dirname } from "node:path";
async function getPrefAsync(key) {
  try {
    const saved = JSON.parse(await readFile2(prefsFile(), "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved) && key in saved) {
      return saved[key] ?? null;
    }
  } catch {
  }
  return null;
}

// opencode-plugin/index.ts
var PLUGIN_ID = "ai-edit-history-recorder";
var SESSION_GET_TIMEOUT_MS = 1500;
var MAX_SNAPSHOT_FILES_PER_RECORD = 20;
var startupGcScheduled = false;
async function readSessionMeta(ctx, sessionID) {
  let timer;
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), SESSION_GET_TIMEOUT_MS);
    });
    const s = await Promise.race([
      Promise.resolve().then(() => ctx.session.get({ sessionID })),
      timeout
    ]);
    const locDir = s?.location?.directory;
    const directory = typeof locDir === "string" && locDir ? locDir : typeof s?.directory === "string" && s.directory ? s.directory : null;
    return {
      parentId: pickParent(s),
      sessionTitle: typeof s?.title === "string" && s.title ? s.title : null,
      agent: typeof s?.agent === "string" && s.agent ? s.agent : null,
      directory
    };
  } catch {
    return { parentId: null, sessionTitle: null, agent: null, directory: null };
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
function resolveSnapshotPath(file, baseDir) {
  if (!file) return null;
  if (isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file) || file.startsWith("\\\\")) return file;
  if (!baseDir) return null;
  return join4(baseDir, file);
}
async function snapshotsEnabled() {
  try {
    return await getPrefAsync("snapshotsEnabled") === true;
  } catch {
    return false;
  }
}
async function collectSnapshots(files, directory) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const file of files.slice(0, MAX_SNAPSHOT_FILES_PER_RECORD)) {
    const raw = String(file ?? "");
    if (!raw) continue;
    const abs = resolveSnapshotPath(raw, directory);
    if (!abs) continue;
    const dedupeKey = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const res = await captureFileSnapshot(abs);
    if (res.ok) out.push({ path: raw, ...res.ref });
  }
  return out;
}
var index_default = {
  id: PLUGIN_ID,
  async setup(ctx) {
    if (!startupGcScheduled) {
      startupGcScheduled = true;
      try {
        const timer = setTimeout(() => {
          void gcSnapshots().catch(() => {
          });
        }, 1e4);
        timer.unref?.();
      } catch {
      }
    }
    await ctx.tool.hook("execute.after", async (event) => {
      try {
        if (!event || event.status !== "completed") return;
        if (!event.sessionID) return;
        const toolName = String(event.tool ?? "").toLowerCase();
        const turnId = typeof event.messageID === "string" && event.messageID ? event.messageID : null;
        const callId = event.id ?? event.toolUseID ?? null;
        if ((toolName === "bash" || toolName === "shell") && typeof event.input?.command === "string") {
          const delPaths = extractDeletedPaths(event.input.command);
          if (delPaths.length === 0) return;
          const { parentId, sessionTitle, agent } = await readSessionMeta(ctx, event.sessionID);
          await appendRecordAsync({
            v: 1,
            ts: Date.now(),
            sessionId: event.sessionID,
            parentId,
            sessionTitle,
            agent,
            turnId,
            callId,
            tool: toolName,
            deleted: true,
            files: delPaths,
            diff: null,
            content: null
          });
          return;
        }
        if (!isEditTool(event.tool)) return;
        const recordedTool = String(event.tool);
        const { files, diff } = extractFromEvent(event);
        if (files.length === 0) {
          const fallback = inputPaths(event.input);
          if (fallback.length > 0) files.push(...fallback);
        }
        let content = null;
        if ((toolName === "write" || toolName === "batchwrite") && typeof event.input?.content === "string") {
          content = event.input.content.length > MAX_DIFF ? event.input.content.slice(0, MAX_DIFF) + "\n\u2026 [content truncated]" : event.input.content;
        }
        if (!diff && files.length === 0) return;
        const meta = await readSessionMeta(ctx, event.sessionID);
        let snapshots;
        if (files.length > 0 && await snapshotsEnabled()) {
          const captured = await collectSnapshots(files, meta.directory);
          if (captured.length > 0) snapshots = captured;
        }
        const entry = {
          v: 1,
          ts: Date.now(),
          sessionId: event.sessionID,
          parentId: meta.parentId,
          sessionTitle: meta.sessionTitle,
          agent: meta.agent,
          turnId,
          callId,
          tool: recordedTool,
          files,
          diff,
          content
        };
        if (snapshots) entry.snapshots = snapshots;
        await appendRecordAsync(entry);
      } catch {
      }
    });
  }
};
export {
  index_default as default
};
