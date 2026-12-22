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
    let t;
    while ((t = tokenRe.exec(rest)) !== null) {
      const tok = t[1] ?? t[2] ?? t[3];
      if (!tok) continue;
      if (tok.startsWith("-")) continue;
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

// core/prefs.ts
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2, renameSync as renameSync2, unlinkSync as unlinkSync2, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// opencode-plugin/index.ts
var PLUGIN_ID = "ai-edit-history-recorder";
var SESSION_GET_TIMEOUT_MS = 1500;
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
    return {
      parentId: pickParent(s),
      sessionTitle: typeof s?.title === "string" && s.title ? s.title : null,
      agent: typeof s?.agent === "string" && s.agent ? s.agent : null
    };
  } catch {
    return { parentId: null, sessionTitle: null, agent: null };
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
}
var index_default = {
  id: PLUGIN_ID,
  async setup(ctx) {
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
          const { parentId: parentId2, sessionTitle: sessionTitle2, agent: agent2 } = await readSessionMeta(ctx, event.sessionID);
          await appendRecordAsync({
            v: 1,
            ts: Date.now(),
            sessionId: event.sessionID,
            parentId: parentId2,
            sessionTitle: sessionTitle2,
            agent: agent2,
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
          tool: recordedTool,
          files,
          diff,
          content
        });
      } catch {
      }
    });
  }
};
export {
  index_default as default
};
