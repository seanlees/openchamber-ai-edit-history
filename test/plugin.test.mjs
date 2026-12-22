// test/plugin.test.mjs — 通过模拟 execute.after 事件验证构建后的 plugin/index.js。
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadCore, repoRoot } from "./helpers.mjs";

const pluginMod = await import(pathToFileURL(resolve(repoRoot, "plugin", "index.js")).href);
const plugin = pluginMod.default;
const core = await loadCore();

let home = "";
let projDir = "";
let handlers = [];
let sessions = {};
let getCalls = [];

function readJournal(sessionId) {
  const safe = core.safeSessionId(sessionId);
  const file = join(home, "edits", `${safe}.jsonl`);
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ai-edit-history-plugin-test-"));
  projDir = join(home, "proj");
  mkdirSync(projDir, { recursive: true });
  process.env.AI_EDIT_HISTORY_HOME = home;
  core.clearJournalCaches();
  handlers = [];
  getCalls = [];
  sessions = {
    "sess-1": { title: "Main Session", parentID: null },
    "sess-dir": { title: "Proj Session", parentID: null, location: { directory: projDir } },
    "sub-1": { parentID: "sess-1", title: "子代理任务", agent: "general" },
    "sub-2": { parentID: "", metadata: { openchamber: { parentID: "sub-1" } }, title: "孙代理" },
  };
  const ctx = {
    tool: {
      hook: async (name, fn) => { handlers.push({ name, fn }); },
    },
    session: {
      get: async (arg) => {
        getCalls.push(arg);
        if (arg.sessionID === "sess-throw") throw new Error("session.get failed");
        if (arg.sessionID === "sess-hang") return new Promise(() => {}); // 永不返回，用于验证超时
        return sessions[arg.sessionID] ?? null;
      },
    },
  };
  await plugin.setup(ctx);
});

afterEach(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch {}
  delete process.env.AI_EDIT_HISTORY_HOME;
});

async function fire(event) {
  assert.equal(handlers.length, 1);
  await handlers[0].fn(event);
}

test("插件契约：id 与 execute.after 钩子", async () => {
  assert.equal(plugin.id, "ai-edit-history-recorder");
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].name, "execute.after");
  assert.equal(typeof handlers[0].fn, "function");
});

test("edit 带 patch：记录白名单字段，不落盘 raw event", async () => {
  const patch = "Index: src/a.ts\n===================================================================\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n+more";
  const event = {
    status: "completed",
    sessionID: "sess-1",
    tool: "edit",
    id: "call-edit-1",
    toolUseID: "unused-tooluse",
    messageID: "msg-1",
    input: { filePath: "src/a.ts", secretInput: "INPUT_SECRET" },
    result: {
      output: "RAW_OUTPUT_SECRET",
      content: [{ metadata: { files: [{ file: "src/a.ts", patch }] } }],
    },
    metadata: { token: "META_SECRET" },
    rawEventSecret: "RAW_EVENT_SECRET",
  };
  await fire(event);

  const lines = readJournal("sess-1");
  assert.equal(lines.length, 1);
  const r = lines[0];
  assert.equal(r.v, 1);
  assert.equal(typeof r.ts, "number");
  assert.equal(r.sessionId, "sess-1");
  assert.equal(r.parentId, null);
  assert.equal(r.sessionTitle, "Main Session");
  assert.equal(r.agent, null);
  assert.equal(r.turnId, "msg-1");
  assert.equal(r.callId, "call-edit-1");
  assert.equal(r.tool, "edit");
  assert.deepEqual(r.files, ["src/a.ts"]);
  assert.equal(r.diff, patch);
  assert.equal(r.content, null);
  assert.equal("deleted" in r, false);

  const rawText = readFileSync(join(home, "edits", "sess-1.jsonl"), "utf8");
  for (const secret of ["INPUT_SECRET", "RAW_OUTPUT_SECRET", "META_SECRET", "RAW_EVENT_SECRET", "toolUseID"]) {
    assert.equal(rawText.includes(secret), false, `不应写入 ${secret}`);
  }
  assert.deepEqual(getCalls.at(-1), { sessionID: "sess-1" });

  // 面板元数据统计口径
  const meta = core.readSessionEdits("sess-1", true).edits[0];
  assert.equal(meta.key, "c:call-edit-1");
  assert.equal(meta.statAdd, 2);
  assert.equal(meta.statDel, 1);
  assert.equal(meta.hasDiff, true);
  assert.equal(meta.hasContent, false);
});

test("write / batchWrite 记录 content（含截断与大小写兼容）", async () => {
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "write",
    id: "call-write-1",
    messageID: "msg-2",
    input: { filePath: "docs/new.md", content: "line1\nline2\n" },
    result: { content: [{ metadata: { files: [{ file: "docs/new.md" }] } }] },
  });
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "BatchWrite",
    id: "call-batch-1",
    input: { content: "BATCH_CONTENT" },
    result: { metadata: { files: [{ file: "b1.txt" }, { file: "b2.txt" }] } },
  });
  const big = "z".repeat(200_010);
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "WRITE",
    id: "call-write-big",
    input: { filePath: "big.txt", content: big },
    result: { metadata: { files: [{ file: "big.txt", patch: "" }] } },
  });

  const recs = readJournal("sess-1");
  assert.equal(recs.length, 3);
  const [w, batch, bigRec] = recs;
  assert.equal(w.tool, "write");
  assert.equal(w.callId, "call-write-1");
  assert.equal(w.turnId, "msg-2");
  assert.equal(w.content, "line1\nline2\n");
  assert.equal(w.diff, null);
  assert.deepEqual(w.files, ["docs/new.md"]);

  assert.equal(batch.tool, "BatchWrite");
  assert.equal(batch.content, "BATCH_CONTENT");
  assert.deepEqual(batch.files, ["b1.txt", "b2.txt"]);

  assert.equal(bigRec.tool, "WRITE");
  assert.equal(bigRec.content.endsWith("\n… [content truncated]"), true);
  assert.equal(bigRec.content.length, 200_000 + "\n… [content truncated]".length);

  const metas = core.readSessionEdits("sess-1", true).edits;
  const wMeta = metas.find((m) => m.key === "c:call-write-1");
  assert.equal(wMeta.hasContent, true);
  assert.equal(wMeta.hasDiff, false);
  assert.equal(wMeta.statAdd, 3);
  assert.equal(wMeta.statDel, 0);
});

test("bash/shell 删除捕获：rm/del/Remove-Item，不记录无关命令", async () => {
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "bash",
    toolUseID: "call-rm-1",
    messageID: "msg-3",
    input: { command: 'rm -f "src/old file.ts" temp.log 2>/dev/null && echo done' },
    result: { output: "RAW_SHELL_OUTPUT" },
  });
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "Bash",
    id: "call-del-1",
    input: { command: "del /q gone.txt" },
  });
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "shell",
    id: "call-rm-2",
    input: { command: "Remove-Item -Force old.ps1" },
  });
  // 无关命令不记录
  await fire({ status: "completed", sessionID: "sess-1", tool: "bash", id: "call-ls", input: { command: "ls -la" } });
  await fire({ status: "completed", sessionID: "sess-1", tool: "bash", id: "call-echo", input: { command: "echo rm fake.txt" } });
  // 无 command 也不记录
  await fire({ status: "completed", sessionID: "sess-1", tool: "bash", id: "call-nocmd", input: {} });

  const recs = readJournal("sess-1");
  assert.equal(recs.length, 3);
  const [r1, r2, r3] = recs;
  assert.equal(r1.tool, "bash");
  assert.equal(r1.callId, "call-rm-1");
  assert.equal(r1.turnId, "msg-3");
  assert.equal(r1.deleted, true);
  assert.deepEqual(r1.files, ["src/old file.ts", "temp.log"]);
  assert.equal(r1.diff, null);
  assert.equal(r1.content, null);
  assert.equal(r1.sessionTitle, "Main Session");

  assert.equal(r2.tool, "bash");
  assert.equal(r2.callId, "call-del-1");
  assert.equal(r2.deleted, true);
  assert.deepEqual(r2.files, ["gone.txt"]);

  assert.equal(r3.tool, "shell");
  assert.equal(r3.deleted, true);
  assert.deepEqual(r3.files, ["old.ps1"]);

  const meta = core.readSessionEdits("sess-1", true).edits;
  assert.equal(meta.find((m) => m.key === "c:call-rm-1").statAdd, 0);
  assert.equal(meta.find((m) => m.key === "c:call-rm-1").hasDiff, false);
  assert.equal(meta.find((m) => m.key === "c:call-rm-1").deleted, true);
});

test("子代理：parentID 归并、空串不短路、metadata.openchamber.parentID 兜底", async () => {
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "edit",
    id: "call-main",
    result: { metadata: { files: [{ file: "main.txt", patch: "@@ -1 +1 @@\n-m\n+m" }] } },
  });
  await fire({
    status: "completed",
    sessionID: "sub-1",
    tool: "edit",
    id: "call-sub",
    result: { metadata: { files: [{ file: "sub.txt", patch: "@@ -1 +1 @@\n-s\n+s" }] } },
  });
  await fire({
    status: "completed",
    sessionID: "sub-2",
    tool: "write",
    id: "call-grand",
    input: { filePath: "grand.txt", content: "g" },
    result: { metadata: { files: [{ file: "grand.txt" }] } },
  });

  const sub = readJournal("sub-1")[0];
  assert.equal(sub.parentId, "sess-1");
  assert.equal(sub.sessionTitle, "子代理任务");
  assert.equal(sub.agent, "general");

  const grand = readJournal("sub-2")[0];
  assert.equal(grand.parentId, "sub-1");
  assert.equal(grand.sessionTitle, "孙代理");
  assert.equal(grand.agent, null);

  const family = core.readSessionEdits("sess-1", true).edits;
  assert.deepEqual(family.map((e) => e.key).sort(), ["c:call-grand", "c:call-main", "c:call-sub"]);
  assert.deepEqual(core.readSessionEdits("sub-1", true).edits.map((e) => e.key).sort(), ["c:call-grand", "c:call-sub"]);
  assert.equal(core.readSessionEdits("sub-2", true).edits.length, 1);
});

test("状态/会话/工具过滤与 session.get 失败兜底", async () => {
  // 非 completed 不记录
  await fire({ status: "error", sessionID: "sess-1", tool: "edit", id: "x1", result: { metadata: { files: [{ file: "a", patch: "p" }] } } });
  await fire({ status: "running", sessionID: "sess-1", tool: "bash", id: "x2", input: { command: "rm a.txt" } });
  await fire({ tool: "edit", id: "x3", result: { metadata: { files: [{ file: "a", patch: "p" }] } } });
  // 缺 sessionID
  await fire({ status: "completed", tool: "edit", id: "x4", result: { metadata: { files: [{ file: "a", patch: "p" }] } } });
  // 非编辑工具
  await fire({ status: "completed", sessionID: "sess-1", tool: "read", id: "x5", result: { metadata: { files: [{ file: "a", patch: "p" }] } } });
  await fire({ status: "completed", sessionID: "sess-1", tool: "grep", id: "x6", input: { filePath: "a" } });
  // 编辑工具但既无 diff 也无路径
  await fire({ status: "completed", sessionID: "sess-1", tool: "edit", id: "x7", input: {}, result: { output: "no change" } });
  // 空事件 / null
  await fire(null);
  await fire(undefined);
  await fire({});

  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(join(home, "edits")) ? readdirSync(join(home, "edits")).length : 0, 0);
  assert.equal(getCalls.length, 0);

  // session.get 抛错不丢记录
  await fire({
    status: "completed",
    sessionID: "sess-throw",
    tool: "edit",
    id: "call-throw",
    messageID: "m-throw",
    input: { filePath: "fallback/f.txt" },
    result: { content: [{ metadata: {} }] },
  });
  const recs = readJournal("sess-throw");
  assert.equal(recs.length, 1);
  assert.equal(recs[0].parentId, null);
  assert.equal(recs[0].sessionTitle, null);
  assert.equal(recs[0].agent, null);
  assert.equal(recs[0].tool, "edit");
  assert.deepEqual(recs[0].files, ["fallback/f.txt"]);
  assert.equal(recs[0].diff, null);
  assert.equal(recs[0].content, null);

  // session.get 返回 null 同样不丢记录
  await fire({
    status: "completed",
    sessionID: "sess-unknown",
    tool: "edit",
    id: "call-unknown",
    input: { operations: [{ filePath: "op1.txt" }, { filePath: "op2.txt" }] },
    result: { metadata: { files: [{ file: "from-meta.txt", patch: "P" }] } },
  });
  const unk = readJournal("sess-unknown")[0];
  assert.equal(unk.parentId, null);
  assert.equal(unk.sessionTitle, null);
  assert.equal(unk.agent, null);
  assert.deepEqual(unk.files, ["from-meta.txt"]);
  assert.equal(unk.diff, "P");
  assert.equal(unk.callId, "call-unknown");
  assert.equal(unk.turnId, null);

  // 无 patch 时用 inputPaths 的 operations 兜底
  await fire({
    status: "completed",
    sessionID: "sess-unknown",
    tool: "update",
    id: "call-ops",
    input: { operations: [{ filePath: "op1.txt" }, { filePath: "op2.txt" }] },
    result: {},
  });
  const ops = readJournal("sess-unknown")[1];
  assert.deepEqual(ops.files, ["op1.txt", "op2.txt"]);
  assert.equal(ops.diff, null);
  assert.equal(ops.tool, "update");
});

test("session.get 超时降级：约 1.5s 后继续写记录，不拖死工具完成", async () => {
  const t0 = Date.now();
  await fire({
    status: "completed",
    sessionID: "sess-hang",
    tool: "edit",
    id: "call-hang",
    messageID: "m-hang",
    result: { metadata: { files: [{ file: "hang.ts", patch: "Index: hang.ts\n@@ -1 +1 @@\n-a\n+b" }] } },
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 1300, `应等待约 1.5s 超时，实际 ${elapsed}ms`);
  assert.ok(elapsed < 4000, `超时后应立即继续，实际 ${elapsed}ms`);
  const recs = readJournal("sess-hang");
  assert.equal(recs.length, 1);
  assert.equal(recs[0].parentId, null);
  assert.equal(recs[0].sessionTitle, null);
  assert.equal(recs[0].agent, null);
  assert.deepEqual(recs[0].files, ["hang.ts"]);
  assert.equal(recs[0].callId, "call-hang");
});

test("写入永不抛异常到钩子：无效 home 时静默跳过", async () => {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(home, "blocker-file"), "file");
  process.env.AI_EDIT_HISTORY_HOME = join(home, "blocker-file");
  await assert.doesNotReject(() => fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "edit",
    id: "call-fail",
    result: { metadata: { files: [{ file: "a.txt", patch: "P" }] } },
  }));
});

test("快照默认关闭：开启偏好前不写快照字段、不创建快照目录", async () => {
  mkdirSync(join(projDir, "src"), { recursive: true });
  writeFileSync(join(projDir, "src", "a.ts"), "const a = 1;\n", "utf8");
  await fire({
    status: "completed",
    sessionID: "sess-dir",
    tool: "edit",
    id: "call-off-1",
    input: { filePath: "src/a.ts" },
    result: { metadata: { files: [{ file: "src/a.ts", patch: "@@ -1 +1 @@\n-const a = 0;\n+const a = 1;" }] } },
  });
  const recs = readJournal("sess-dir");
  assert.equal(recs.length, 1);
  assert.equal("snapshots" in recs[0], false);
  assert.equal(existsSync(join(home, "snapshots")), false);
});

test("快照开启：每轮修改后保存完整文本快照（按 session.location.directory 解析相对路径）", async () => {
  mkdirSync(join(projDir, "src"), { recursive: true });
  core.setPref("snapshotsEnabled", true);
  const v1 = "const a = 1;\nconst b = 2;\n";
  const v2 = v1 + "const c = 3;\n";
  writeFileSync(join(projDir, "src", "a.ts"), v1, "utf8");
  await fire({
    status: "completed",
    sessionID: "sess-dir",
    tool: "edit",
    id: "call-snap-1",
    messageID: "msg-snap-1",
    input: { filePath: "src/a.ts" },
    result: { metadata: { files: [{ file: "src/a.ts", patch: "@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;" }] } },
  });
  const r1 = readJournal("sess-dir")[0];
  assert.equal(Array.isArray(r1.snapshots), true);
  assert.equal(r1.snapshots.length, 1);
  const s1 = r1.snapshots[0];
  assert.equal(s1.path, "src/a.ts");
  assert.match(s1.hash, /^[a-f0-9]{64}$/);
  assert.equal(s1.size, Buffer.byteLength(v1));
  assert.ok(s1.gzSize > 0);
  assert.equal((await core.readSnapshotBuffer(s1.hash)).toString("utf8"), v1);
  // 第二轮修改后保存新版本
  writeFileSync(join(projDir, "src", "a.ts"), v2, "utf8");
  await fire({
    status: "completed",
    sessionID: "sess-dir",
    tool: "edit",
    id: "call-snap-2",
    messageID: "msg-snap-2",
    input: { filePath: "src/a.ts" },
    result: { metadata: { files: [{ file: "src/a.ts", patch: "@@ -2 +2,2 @@\n const b = 1;\n+const c = 3;" }] } },
  });
  const r2 = readJournal("sess-dir")[1];
  assert.equal(r2.snapshots.length, 1);
  assert.notEqual(r2.snapshots[0].hash, s1.hash);
  assert.equal((await core.readSnapshotBuffer(r2.snapshots[0].hash)).toString("utf8"), v2);
  // 元数据列表带 snapshots（面板版本入口依赖）
  const metas = core.readSessionEdits("sess-dir", true).edits;
  assert.equal(metas.find((m) => m.key === "c:call-snap-2").snapshots[0].hash, r2.snapshots[0].hash);
});

test("快照多文件/跳过规则：按各自路径采集；二进制/缺失/无会话目录不阻塞记录", async () => {
  core.setPref("snapshotsEnabled", true);
  mkdirSync(join(projDir, "src"), { recursive: true });
  writeFileSync(join(projDir, "src", "one.ts"), "ONE\n", "utf8");
  writeFileSync(join(projDir, "src", "two.bin"), Buffer.from([0x41, 0, 0x42]));
  // 多文件补丁：两个文件各自修改后的内容
  await fire({
    status: "completed",
    sessionID: "sess-dir",
    tool: "apply_patch",
    id: "call-multi",
    result: { metadata: { files: [
      { file: "src/one.ts", patch: "@@ -1 +1 @@\n-1\n+ONE" },
      { file: "src/two.bin", patch: "@@ -1 +1 @@\n-x\n+y" },
    ] } },
  });
  const multi = readJournal("sess-dir").at(-1);
  assert.equal(multi.snapshots.length, 1, "二进制文件被跳过，只采集文本文件");
  assert.equal(multi.snapshots[0].path, "src/one.ts");
  assert.equal((await core.readSnapshotBuffer(multi.snapshots[0].hash)).toString("utf8"), "ONE\n");
  // 绝对路径不依赖会话目录
  const abs = join(home, "abs.txt");
  writeFileSync(abs, "ABS", "utf8");
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "edit",
    id: "call-abs",
    input: { filePath: abs },
    result: { metadata: { files: [{ file: abs, patch: "@@ -1 +1 @@\n-a\n+ABS" }] } },
  });
  const absRec = readJournal("sess-1").at(-1);
  assert.equal(absRec.snapshots.length, 1);
  assert.equal(absRec.snapshots[0].path, abs);
  // 无会话目录且相对路径：跳过快照但仍写记录
  await fire({
    status: "completed",
    sessionID: "sess-1",
    tool: "edit",
    id: "call-nodir",
    result: { metadata: { files: [{ file: "rel.ts", patch: "@@ -1 +1 @@\n-a\n+b" }] } },
  });
  const nodir = readJournal("sess-1").at(-1);
  assert.equal(nodir.callId, "call-nodir");
  assert.equal("snapshots" in nodir, false);
  // 文件不存在：跳过快照但不影响记录
  await fire({
    status: "completed",
    sessionID: "sess-dir",
    tool: "write",
    id: "call-missing",
    input: { filePath: "src/gone.ts", content: "x" },
    result: { metadata: { files: [{ file: "src/gone.ts" }] } },
  });
  const missing = readJournal("sess-dir").at(-1);
  assert.equal(missing.callId, "call-missing");
  assert.equal("snapshots" in missing, false);
  // 内容去重：相同内容两轮只占 1 个 blob
  writeFileSync(join(projDir, "src", "three.ts"), "ONE\n", "utf8");
  await fire({
    status: "completed",
    sessionID: "sess-dir",
    tool: "edit",
    id: "call-dedupe",
    result: { metadata: { files: [{ file: "src/three.ts", patch: "@@ -1 +1 @@\n-0\n+ONE" }] } },
  });
  const dedupe = readJournal("sess-dir").at(-1);
  assert.equal(dedupe.snapshots[0].hash, multi.snapshots[0].hash);
  const usage = await core.snapshotUsage();
  assert.equal(usage.files, 2, "ONE 与 ABS 两个去重后的 blob");
});

test("plugin/package.json 与产物形态", async () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, "plugin", "package.json"), "utf8"));
  assert.deepEqual(pkg, {
    name: "ai-edit-history-opencode-plugin",
    version: "2.0.0",
    license: "MIT",
    type: "module",
    main: "index.js",
    exports: { ".": "./index.js" },
  });
  const code = readFileSync(join(repoRoot, "plugin", "index.js"), "utf8");
  const importSpecs = [...code.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(importSpecs.length > 0);
  for (const spec of importSpecs) assert.ok(spec.startsWith("node:"), `plugin/index.js 不应导入 ${spec}`);
  assert.equal(code.includes("@openchamber/sdk"), false);
  assert.equal(/\brequire\(/.test(code), false);
});
