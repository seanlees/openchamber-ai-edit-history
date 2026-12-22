// test/e2e.test.mjs — 端到端：模拟 OpenCode execute.after 事件 → 插件写 journal →
// 启动构建后的 service → 按面板的真实请求形状读取元数据、正文与偏好。
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "./helpers.mjs";

const TOKEN = "e2e-token";
const serviceMain = resolve(repoRoot, "service", "main.js");
const pluginMod = await import(pathToFileURL(resolve(repoRoot, "plugin", "index.js")).href);
const plugin = pluginMod.default;

let home = "";
let port = 0;
let base = "";
let child = null;
let stderr = "";
let fileBefore = 0;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolvePort(p));
    });
  });
}

async function post(path, body) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json, text };
}

async function waitReady() {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`service 提前退出 (${child.exitCode}): ${stderr}`);
    try {
      const r = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (r.status === 200) return;
    } catch {}
    await sleep(50);
  }
  throw new Error(`service 未在 8 秒内就绪: ${stderr}`);
}

const mainPatch = [
  "Index: src/app.ts",
  "===================================================================",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,2 +1,3 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
].join("\n");

before(async () => {
  home = mkdtempSync(join(tmpdir(), "ai-edit-history-e2e-"));
  process.env.AI_EDIT_HISTORY_HOME = home;

  // 1) 模拟 OpenCode 插件宿主
  let handler = null;
  const sessions = {
    "sess-main": { title: "主会话：重构", parentID: null },
    "sess-sub": { parentID: "sess-main", title: "实现改动", agent: "general" },
    "sess-grand": { parentID: "", metadata: { openchamber: { parentID: "sess-sub" } }, title: "孙代理", agent: "explore" },
  };
  await plugin.setup({
    tool: { hook: async (name, fn) => { assert.equal(name, "execute.after"); handler = fn; } },
    session: { get: async ({ sessionID }) => sessions[sessionID] ?? null },
  });
  assert.equal(typeof handler, "function");
  const fire = async (event) => { await handler(event); await sleep(4); };

  await fire({
    status: "completed", sessionID: "sess-main", tool: "edit", id: "call-edit-1", messageID: "msg-turn-1",
    input: { filePath: "src/app.ts" },
    result: { content: [{ metadata: { files: [{ file: "src/app.ts", patch: mainPatch }] } }] },
  });
  await fire({
    status: "completed", sessionID: "sess-sub", tool: "write", id: "call-write-2", messageID: "msg-turn-2",
    input: { filePath: "docs/notes.md", content: "# 标题\n\n正文\n" },
    result: { content: [{ metadata: { files: [{ file: "docs/notes.md" }] } }] },
  });
  await fire({
    status: "completed", sessionID: "sess-grand", tool: "shell", id: "call-del-3", messageID: "msg-turn-3",
    input: { command: "rm -f old/legacy.txt 2>/dev/null" },
    result: {},
  });
  await fire({
    status: "completed", sessionID: "sess-main", tool: "batchWrite", id: "call-batch-4", messageID: "msg-turn-1",
    input: { content: "one\ntwo" },
    result: { metadata: { files: [{ file: "a.txt" }, { file: "b.txt" }] } },
  });
  // 未完成与无关事件不记录
  await fire({ status: "error", sessionID: "sess-main", tool: "edit", id: "call-failed", input: { filePath: "x.txt" }, result: { metadata: { files: [{ file: "x.txt", patch: mainPatch }] } } });
  await fire({ status: "completed", sessionID: "sess-main", tool: "bash", id: "call-ls", input: { command: "ls -la" }, result: {} });

  const journalFile = join(home, "edits", "sess-main.jsonl");
  fileBefore = statSync(journalFile).size;

  // 2) 启动构建后的 service
  port = await getFreePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [serviceMain], {
    env: { ...process.env, AI_EDIT_HISTORY_HOME: home, OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: TOKEN },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  await waitReady();
});

after(() => {
  try { child?.kill(); } catch {}
  try { rmSync(home, { recursive: true, force: true }); } catch {}
  delete process.env.AI_EDIT_HISTORY_HOME;
});

test("端到端：插件写入的 4 条记录（含子/孙代理）按面板形状返回", async () => {
  const r = await post("/session-edits", { sessionId: "sess-main", metaOnly: true });
  assert.equal(r.status, 200);
  assert.equal(r.json.error, undefined);
  assert.equal(r.json.edits.length, 4, "主会话应归并子代理与孙代理记录，且忽略失败/无关事件");
  const byKey = Object.fromEntries(r.json.edits.map((e) => [e.key, e]));
  assert.deepEqual(Object.keys(byKey).sort(), ["c:call-batch-4", "c:call-del-3", "c:call-edit-1", "c:call-write-2"]);

  const edit = byKey["c:call-edit-1"];
  assert.equal(edit.tool, "edit");
  assert.equal(edit.sessionId, "sess-main");
  assert.equal(edit.turnId, "msg-turn-1");
  assert.deepEqual(edit.files, ["src/app.ts"]);
  assert.equal(edit.statAdd, 2);
  assert.equal(edit.statDel, 1);
  assert.equal(edit.hasDiff, true);
  assert.equal(edit.hasContent, false);
  assert.equal("diff" in edit, false, "元数据不应携带 diff 正文");
  assert.equal("content" in edit, false);

  const write = byKey["c:call-write-2"];
  assert.equal(write.tool, "write");
  assert.equal(write.sessionId, "sess-sub");
  assert.equal(write.agent, "general");
  assert.equal(write.sessionTitle, "实现改动");
  assert.equal(write.hasContent, true);
  assert.equal(write.statAdd, 4); // "# 标题\n\n正文\n" → 4 行

  const del = byKey["c:call-del-3"];
  assert.equal(del.deleted, true);
  assert.equal(del.tool, "shell");
  assert.equal(del.sessionId, "sess-grand");
  assert.deepEqual(del.files, ["old/legacy.txt"]);
  assert.equal(del.agent, "explore");
  assert.equal(del.statAdd, 0);

  const batch = byKey["c:call-batch-4"];
  assert.equal(batch.tool, "batchWrite", "保留原始工具名大小写");
  assert.deepEqual(batch.files, ["a.txt", "b.txt"]);
  assert.equal(batch.statAdd, 4); // 2 行 × 2 文件

  // 时间倒序（最新在前）
  const ts = r.json.edits.map((e) => e.ts);
  assert.deepEqual(ts, [...ts].sort((a, b) => b - a));
  assert.equal(typeof r.json.fingerprint, "string");

  // 指纹命中
  const again = await post("/session-edits", { sessionId: "sess-main", metaOnly: true, fingerprint: r.json.fingerprint });
  assert.equal(again.json.unchanged, true);
  assert.deepEqual(again.json.edits, []);
});

test("端到端：面板按需取正文，且会话家族互相隔离", async () => {
  const r = await post("/edit-bodies", { sessionId: "sess-main", keys: ["c:call-edit-1", "c:call-write-2", "c:call-del-3", "c:call-batch-4"] });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.bodies["c:call-edit-1"].diff, mainPatch);
  assert.equal(r.json.bodies["c:call-edit-1"].content, null);
  assert.equal(r.json.bodies["c:call-write-2"].content, "# 标题\n\n正文\n");
  assert.equal(r.json.bodies["c:call-write-2"].diff, null);
  assert.deepEqual(r.json.bodies["c:call-del-3"], { diff: null, content: null });
  assert.equal(r.json.bodies["c:call-batch-4"].content, "one\ntwo");

  // 子代理会话查自己的记录：不应看到父会话条目
  const sub = await post("/session-edits", { sessionId: "sess-sub", metaOnly: true });
  assert.deepEqual(sub.json.edits.map((e) => e.key).sort(), ["c:call-del-3", "c:call-write-2"]);
  // 未知会话拿不到其他会话的正文
  const other = await post("/edit-bodies", { sessionId: "sess-unknown", keys: ["c:call-edit-1"] });
  assert.deepEqual(other.json.bodies, {});
});

test("端到端：UI 偏好 /info 与已删除旧路由", async () => {
  const info = await post("/info", {});
  assert.equal(info.status, 200);
  assert.equal(info.json.journalDir.toLowerCase(), join(home, "edits").toLowerCase());
  assert.equal(info.json.prefsFile.toLowerCase(), join(home, "ui-prefs.json").toLowerCase());

  const state = JSON.stringify({ groupBy: "file", selectedCallId: "call-edit-1", leftScroll: 120 });
  const set = await post("/pref", { key: "viewState:sess-main", value: state });
  assert.equal(set.json.ok, true);
  const got = await post("/pref", { key: "viewState:sess-main" });
  assert.equal(got.json.value, state);
  const del = await post("/pref", { key: "viewState:sess-main", value: null });
  assert.equal(del.json.value, null);

  for (const old of ["/svn-status", "/svn-diff", "/find", "/read", "/open", "/fonts", "/tags", "/panel-debug"]) {
    const res = await post(old, {});
    assert.equal(res.status, 404, `${old} 应已移除`);
  }
  const health = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(health.status, 200);
  const noAuth = await fetch(`${base}/health`);
  assert.equal(noAuth.status, 401);
  assert.ok(fileBefore > 0);
});
