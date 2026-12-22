// service/main.ts
import http from "node:http";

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

// core/stats.ts
function summarizeEditStats(e) {
  let added = 0;
  let deleted = 0;
  const diff = typeof e.diff === "string" && e.diff ? e.diff : "";
  if (diff) {
    const lines = diff.replace(/\r\n/g, "\n").split("\n");
    let kind = "none";
    let inHunk = false;
    let hunkLines = 0;
    let oldRem = 0;
    let newRem = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^Index: .+$/.test(line)) {
        kind = "text";
        inHunk = false;
        hunkLines = 0;
        oldRem = 0;
        newRem = 0;
        continue;
      }
      if (/^Property changes on: .+$/.test(line)) {
        kind = "props";
        inHunk = false;
        hunkLines = 0;
        oldRem = 0;
        newRem = 0;
        continue;
      }
      if (kind === "props") continue;
      if (/^Binary files .* differ$/.test(line) && kind !== "none") {
        kind = "binary";
        inHunk = false;
        continue;
      }
      if (kind === "binary") continue;
      if (line.startsWith("diff --git ")) {
        kind = "text";
        inHunk = false;
        hunkLines = 0;
        oldRem = 0;
        newRem = 0;
        continue;
      }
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
          oldRem = hm[2] === void 0 ? 1 : Number(hm[2]);
          newRem = hm[4] === void 0 ? 1 : Number(hm[4]);
        }
        continue;
      }
      if (kind === "text" && inHunk) {
        if (line.startsWith("\\")) continue;
        if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.length === 0) {
          if (hunkLines < 3e3) {
            hunkLines++;
            if (line.startsWith("+")) added++;
            else if (line.startsWith("-")) deleted++;
          }
          if (line.startsWith("+")) newRem = Math.max(0, newRem - 1);
          else if (line.startsWith("-")) oldRem = Math.max(0, oldRem - 1);
          else {
            oldRem = Math.max(0, oldRem - 1);
            newRem = Math.max(0, newRem - 1);
          }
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
function toEditMeta(e, key) {
  const { diff, content, title: _title, ...rest } = e;
  void _title;
  const { statAdd, statDel } = summarizeEditStats(e);
  return {
    ...rest,
    key,
    statAdd,
    statDel,
    hasDiff: typeof diff === "string" && diff.length > 0,
    hasContent: typeof content === "string" && content.length > 0
  };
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
var JOURNAL_CACHE_MAX = 24;
var MAX_BODY_KEYS = 200;
var HEAD_PROBE = 65536;
var headCache = /* @__PURE__ */ new Map();
var fileCache = /* @__PURE__ */ new Map();
function scanHeadFromLines(text) {
  let head = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line.replace(/^\uFEFF/, ""));
      if (!head) {
        const sid = typeof e.sessionId === "string" ? e.sessionId : "";
        const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
        head = sid ? { sid, parent } : null;
      } else if (!head.parent) {
        const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
        if (parent) head = { sid: head.sid, parent };
      }
      if (head?.parent) break;
    } catch {
    }
  }
  return head;
}
function readJournalHead(f) {
  const dir = journalDir();
  const full = join2(dir, f);
  let st;
  try {
    st = statSync(full);
  } catch {
    headCache.delete(full);
    fileCache.delete(full);
    return null;
  }
  const cached = headCache.get(full);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
  const fullCached = fileCache.get(full);
  if (fullCached && fullCached.mtimeMs === st.mtimeMs && fullCached.size === st.size) {
    const h = { mtimeMs: st.mtimeMs, size: st.size, head: fullCached.head };
    headCache.set(full, h);
    return h;
  }
  let head = null;
  let readOk = false;
  try {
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
      } finally {
        closeSync(fd);
      }
      if (!head) {
        head = scanHeadFromLines(readFileSync(full, "utf8"));
      } else if (!head.parent && tailText) {
        const tailHead = scanHeadFromLines(tailText);
        if (tailHead?.parent) head = { sid: head.sid, parent: tailHead.parent };
      }
    }
    readOk = true;
  } catch {
  }
  if (!readOk) {
    headCache.delete(full);
    return null;
  }
  const v = { mtimeMs: st.mtimeMs, size: st.size, head };
  headCache.set(full, v);
  return v;
}
function touchFileCache(full, v) {
  fileCache.delete(full);
  fileCache.set(full, v);
  while (fileCache.size > JOURNAL_CACHE_MAX) {
    const oldest = fileCache.keys().next().value;
    if (oldest === void 0) break;
    fileCache.delete(oldest);
  }
}
function readJournalFile(f) {
  const dir = journalDir();
  const full = join2(dir, f);
  let st;
  try {
    st = statSync(full);
  } catch {
    headCache.delete(full);
    fileCache.delete(full);
    return null;
  }
  const cached = fileCache.get(full);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    touchFileCache(full, cached);
    return cached;
  }
  let head = null;
  const entries = [];
  const metas = [];
  const byKey = /* @__PURE__ */ new Map();
  const seenPerFile = /* @__PURE__ */ new Set();
  let readOk = false;
  try {
    for (const line of readFileSync(full, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line.replace(/^\uFEFF/, ""));
        if (!head) {
          const sid = typeof e.sessionId === "string" ? e.sessionId : "";
          const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
          head = sid ? { sid, parent } : null;
        } else if (!head.parent) {
          const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
          if (parent) head = { sid: head.sid, parent };
        }
        const key = typeof e.callId === "string" && e.callId ? `c:${e.callId}` : `r:${f}:${entries.length}`;
        if (seenPerFile.has(key)) continue;
        seenPerFile.add(key);
        entries.push(e);
        metas.push(toEditMeta(e, key));
        byKey.set(key, {
          diff: typeof e.diff === "string" ? e.diff : null,
          content: typeof e.content === "string" ? e.content : null
        });
      } catch {
      }
    }
    readOk = true;
  } catch {
  }
  if (!readOk) {
    fileCache.delete(full);
    return null;
  }
  const v = { mtimeMs: st.mtimeMs, size: st.size, head, entries, metas, byKey };
  headCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, head });
  touchFileCache(full, v);
  return v;
}
function resolveSessionFamily(sessionId) {
  const dir = journalDir();
  const heads = /* @__PURE__ */ new Map();
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  if (existsSync(dir)) {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      names = [];
    }
    const existing = /* @__PURE__ */ new Set();
    for (const f of names) {
      if (!f.endsWith(".jsonl")) continue;
      existing.add(join2(dir, f));
      const h = readJournalHead(f);
      if (h) heads.set(f, h);
    }
    for (const k of Array.from(headCache.keys())) {
      if (k.startsWith(prefix) && !existing.has(k)) {
        headCache.delete(k);
        fileCache.delete(k);
      }
    }
    for (const k of Array.from(fileCache.keys())) {
      if (k.startsWith(prefix) && !existing.has(k)) fileCache.delete(k);
    }
  }
  const wanted = /* @__PURE__ */ new Set([String(sessionId)]);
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
  const files = [];
  const statList = [];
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
  statList.sort((a, b) => a[0] < b[0] ? -1 : 1);
  return { files, fingerprint: JSON.stringify(statList) };
}
function readSessionEdits(sessionId, metaOnly = false, expectedFingerprint) {
  const { files, fingerprint } = resolveSessionFamily(sessionId);
  if (typeof expectedFingerprint === "string" && expectedFingerprint === fingerprint) {
    return { unchanged: true, fingerprint, edits: [] };
  }
  const out = [];
  const seen = /* @__PURE__ */ new Set();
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
function readEditBodies(sessionId, keys) {
  const bodies = {};
  const want = /* @__PURE__ */ new Set();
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
      if (bodies[k] !== void 0) continue;
      const b = parsed.byKey.get(k);
      if (b) {
        bodies[k] = b;
        found++;
      }
    }
    if (found >= want.size) break;
  }
  return bodies;
}
function findEditSnapshotRefs(sessionId, keys) {
  const out = /* @__PURE__ */ Object.create(null);
  const want = /* @__PURE__ */ new Set();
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
      if (!key || !want.has(key) || out[key] !== void 0) continue;
      const e = parsed.entries[i];
      const raw = Array.isArray(e?.snapshots) ? e.snapshots : [];
      const refs = [];
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const r = item;
        if (typeof r.hash !== "string" || !/^[a-f0-9]{64}$/.test(r.hash)) continue;
        refs.push({
          path: typeof r.path === "string" ? r.path : "",
          hash: r.hash,
          size: typeof r.size === "number" ? r.size : 0,
          gzSize: typeof r.gzSize === "number" ? r.gzSize : 0
        });
      }
      out[key] = refs;
      found++;
    }
    if (found >= want.size) break;
  }
  for (const k of want) if (out[k] === void 0) out[k] = [];
  return out;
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
async function readSnapshotBuffer(hash, opts) {
  if (typeof hash !== "string" || !SNAPSHOT_HASH_RE.test(hash)) return null;
  try {
    const gz = await readFile(join3(snapshotsDir(), `${hash}.gz`));
    const maxOutputLength = opts?.maxOutputLength ?? MAX_SNAPSHOT_BYTES + 1;
    const out = await gunzipAsync(gz, { maxOutputLength });
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  } catch {
    return null;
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
async function clearSnapshots() {
  let removed = 0;
  let bytes = 0;
  let names = [];
  try {
    names = await readdir(snapshotsDir());
  } catch {
    return { removed: 0, bytes: 0 };
  }
  for (const name of names) {
    if (!SNAPSHOT_FILE_RE.test(name) && !name.endsWith(".tmp")) continue;
    try {
      const full = join3(snapshotsDir(), name);
      const st = await stat(full);
      if (st.isFile()) bytes += st.size;
      await unlink(full);
      removed++;
    } catch {
    }
  }
  return { removed, bytes };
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
function loadPrefs() {
  const file = prefsFile();
  try {
    if (existsSync2(file)) {
      const saved = JSON.parse(readFileSync3(file, "utf8"));
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        return saved;
      }
    }
  } catch {
  }
  return {};
}
function savePrefs(prefs) {
  const file = prefsFile();
  mkdirSync2(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(prefs), "utf8");
    renameSync2(tmp, file);
  } catch (e) {
    try {
      unlinkSync2(tmp);
    } catch {
    }
    throw e;
  }
}
function getPref(key) {
  const prefs = loadPrefs();
  return key in prefs ? prefs[key] ?? null : null;
}
function setPref(key, value) {
  const prefs = loadPrefs();
  if (value === null) delete prefs[key];
  else prefs[key] = value;
  savePrefs(prefs);
  return value === null ? null : value;
}

// service/main.ts
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!token) {
  process.stderr.write("[ai-edit-history] OPENCHAMBER_SERVICE_TOKEN \u672A\u8BBE\u7F6E\uFF0C\u670D\u52A1\u62D2\u7EDD\u542F\u52A8\n");
  process.exit(1);
}
var MAX_BODY_BYTES = 2e6;
var MAX_KEYS = 500;
var BODY_BATCH = 200;
var MAX_SNAPSHOT_KEYS = 10;
function parseJsonObject(body) {
  try {
    const parsed = JSON.parse(body || "{}");
    const value = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}
var json = (value) => JSON.stringify(value);
var route = async (method, path, body) => {
  if (path === "/health") return { ok: true };
  if (method === "POST" && path === "/session-edits") {
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId) return { error: "sessionId required" };
    const metaOnly = input.metaOnly === true;
    const expectedFp = typeof input.fingerprint === "string" ? input.fingerprint : void 0;
    const { edits, fingerprint, unchanged } = readSessionEdits(sessionId, metaOnly, expectedFp);
    if (unchanged) return { unchanged: true, fingerprint, edits: [] };
    return { sessionId, edits, fingerprint };
  }
  if (method === "POST" && path === "/edit-bodies") {
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId) return { error: "sessionId required" };
    const rawKeys = Array.isArray(input.keys) ? input.keys.slice(0, MAX_KEYS) : [];
    const keys = rawKeys.map((k) => String(k ?? "")).filter(Boolean);
    const bodies = {};
    for (let i = 0; i < keys.length; i += BODY_BATCH) {
      Object.assign(bodies, readEditBodies(sessionId, keys.slice(i, i + BODY_BATCH)));
    }
    return { ok: true, bodies };
  }
  if (method === "POST" && path === "/pref") {
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const key = String(input.key ?? "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 120);
    if (!key) return { error: "key required" };
    try {
      if ("value" in input) {
        const v = input.value;
        if (v === null) {
          setPref(key, null);
          return { ok: true, value: getPref(key) ?? null };
        }
        if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") {
          if (typeof v === "string" && v.length > 16e3) return { error: "value too large" };
          setPref(key, v);
          return { ok: true, value: getPref(key) ?? null };
        }
        return { error: "unsupported value type" };
      }
      return { value: getPref(key) ?? null };
    } catch (e) {
      return { error: String(e?.message ?? e) };
    }
  }
  if (method === "POST" && path === "/snapshots") {
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId) return { error: "sessionId required" };
    const rawKeys = Array.isArray(input.keys) ? input.keys.slice(0, MAX_SNAPSHOT_KEYS) : [];
    const keys = rawKeys.map((k) => String(k ?? "")).filter(Boolean);
    const refsByKey = findEditSnapshotRefs(sessionId, keys);
    const snapshots = /* @__PURE__ */ Object.create(null);
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(snapshots, key)) continue;
      const list = [];
      for (const ref of refsByKey[key] ?? []) {
        const buf = await readSnapshotBuffer(ref.hash);
        if (buf === null) {
          list.push({ path: ref.path, hash: ref.hash, size: ref.size, gzSize: ref.gzSize, missing: true });
        } else {
          list.push({ path: ref.path, hash: ref.hash, size: ref.size, gzSize: ref.gzSize, missing: false, content: buf.toString("utf8") });
        }
      }
      snapshots[key] = list;
    }
    return { ok: true, snapshots };
  }
  if (method === "POST" && path === "/snapshots/clear") {
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const mode = String(input.mode ?? "gc");
    if (mode !== "gc" && mode !== "all") return { error: "bad mode" };
    const result = mode === "all" ? await clearSnapshots() : await gcSnapshots();
    const usage = await snapshotUsage();
    return { ok: true, removed: result.removed, bytes: result.bytes, usage };
  }
  if (method === "POST" && path === "/info") {
    return {
      journalDir: journalDir(),
      prefsFile: prefsFile(),
      snapshotsDir: snapshotsDir(),
      snapshotsEnabled: getPref("snapshotsEnabled") === true,
      snapshotsUsage: await snapshotUsage()
    };
  }
  return null;
};
var server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end();
    return;
  }
  let path;
  try {
    path = new URL(req.url ?? "/", "http://x").pathname;
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (path === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    return;
  }
  const chunks = [];
  let total = 0;
  let tooBig = false;
  req.on("data", (chunk) => {
    if (tooBig) return;
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      tooBig = true;
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (tooBig) {
      res.writeHead(413, { "Content-Type": "application/json" }).end('{"error":"\u8BF7\u6C42\u4F53\u8FC7\u5927"}');
      return;
    }
    const body = Buffer.concat(chunks).toString("utf8");
    route(req.method ?? "GET", path, body).then(
      (answer) => {
        res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" }).end(json(answer ?? {}));
      },
      () => {
        res.writeHead(500, { "Content-Type": "application/json" }).end('{"error":"internal"}');
      }
    );
  });
});
server.on("error", (err) => {
  const port = process.env.OPENCHAMBER_SERVICE_PORT ?? "?";
  const reason = err?.code === "EADDRINUSE" ? `\u7AEF\u53E3 ${port} \u5DF2\u88AB\u5360\u7528` : String(err?.message ?? err);
  process.stderr.write(`[ai-edit-history] \u670D\u52A1\u542F\u52A8\u5931\u8D25\uFF1A${reason}
`);
  process.exit(1);
});
server.listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), "127.0.0.1");
