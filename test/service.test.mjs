// test/service.test.mjs — 启动构建后的 service/main.js，验证鉴权与各路由返回形状。
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { repoRoot } from "./helpers.mjs";

const TOKEN = "test-token";
const serviceMain = resolve(repoRoot, "service", "main.js");
let home = "";
let port = 0;
let base = "";
let child = null;
let stderr = "";
// 快照测试数据（在 before 中填充）
const snapV1 = "line1\nline2\n";
const snapV2 = "line1\nline2 changed\nline3\n";
const snapOrphan = "orphan content\n";
let snapHash1 = "";
let snapHash2 = "";
let snapOrphanHash = "";
let snapBlobOrphan = "";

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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

async function post(path, body, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers ?? {}) };
  const token = opts.token === undefined ? TOKEN : opts.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  const res = await fetch(base + path, { method: opts.method ?? "POST", headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

async function get(path, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  const token = opts.token === undefined ? TOKEN : opts.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { headers });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function rawRequest(text) {
  return new Promise((resolveReq, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(text));
    let data = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("raw request 超时")); }, 3000);
    sock.on("data", (d) => { data += d.toString("utf8"); });
    sock.on("end", () => { clearTimeout(timer); resolveReq(data); });
    sock.on("error", (e) => { clearTimeout(timer); resolveReq(data || String(e)); });
  });
}

const mainDiff = "Index: a.txt\n@@ -1 +1 @@\n-a\n+b\n+c";
const mainRec = {
  v: 1, ts: 1000, sessionId: "svc/main", parentId: null, sessionTitle: "主会话", agent: null,
  turnId: "t1", callId: "call-1", tool: "edit", title: "RAW_TITLE_IN_META", files: ["a.txt"],
  diff: mainDiff, content: null,
};
const childRec = {
  v: 1, ts: 2000, sessionId: "svc-child", parentId: "svc/main", sessionTitle: "子代理", agent: "general",
  turnId: "t2", callId: "call-2", tool: "write", files: ["new.txt"],
  diff: null, content: "x\ny",
};

before(async () => {
  home = mkdtempSync(join(tmpdir(), "ai-edit-history-svc-test-"));
  const dir = join(home, "edits");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "svc_main.jsonl"), JSON.stringify(mainRec) + "\n", "utf8");
  writeFileSync(join(dir, "svc-child.jsonl"), JSON.stringify(childRec) + "\n", "utf8");
  // 510 条记录用于验证 /edit-bodies 的 500 key 上限与 core 200 分批
  const capLines = [];
  for (let i = 0; i < 510; i++) {
    capLines.push(JSON.stringify({
      v: 1, ts: 100 + i, sessionId: "svc-cap", parentId: null, sessionTitle: null, agent: null,
      turnId: null, callId: `j${i}`, tool: "edit", files: ["f.txt"], diff: `D${i}`, content: null,
    }));
  }
  writeFileSync(join(dir, "svc-cap.jsonl"), capLines.join("\n") + "\n", "utf8");

  // 快照数据：snapshots/<sha256>.gz；其中 orphan 未被任何记录引用且 mtime 超过保护期
  const snapDir = join(home, "snapshots");
  mkdirSync(snapDir, { recursive: true });
  const makeBlob = (text) => {
    const buf = Buffer.from(text, "utf8");
    const hash = createHash("sha256").update(buf).digest("hex");
    const gz = gzipSync(buf);
    writeFileSync(join(snapDir, `${hash}.gz`), gz);
    return { hash, gz };
  };
  const blob1 = makeBlob(snapV1);
  const blob2 = makeBlob(snapV2);
  const blobOrphan = makeBlob(snapOrphan);
  snapHash1 = blob1.hash;
  snapHash2 = blob2.hash;
  snapOrphanHash = blobOrphan.hash;
  snapBlobOrphan = join(snapDir, `${snapOrphanHash}.gz`);
  const oldTime = new Date(Date.now() - 20 * 60 * 1000);
  utimesSync(snapBlobOrphan, oldTime, oldTime);
  const snapLines = [
    {
      ...mainRec, sessionId: "svc-snap", parentId: null, ts: 3000, callId: "call-snap-1",
      files: ["a.txt"], snapshots: [{ path: "a.txt", hash: snapHash1, size: Buffer.byteLength(snapV1), gzSize: blob1.gz.length }],
    },
    {
      ...mainRec, sessionId: "svc-snap", parentId: null, ts: 3001, callId: "call-snap-2",
      files: ["a.txt", "gone.txt"], snapshots: [
        { path: "a.txt", hash: snapHash2, size: Buffer.byteLength(snapV2), gzSize: blob2.gz.length },
        { path: "gone.txt", hash: "f".repeat(64), size: 5, gzSize: 5 },
        { path: "bad.txt", hash: "../outside" },
      ],
    },
  ];
  writeFileSync(join(dir, "svc-snap.jsonl"), snapLines.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  port = await getFreePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [serviceMain], {
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_SERVICE_PORT: String(port),
      AI_EDIT_HISTORY_HOME: home,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  await waitReady();
});

after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    await Promise.race([exited, sleep(3000)]);
  }
  for (let i = 0; i < 10; i++) {
    try { rmSync(home, { recursive: true, force: true }); break; } catch { await sleep(100); }
  }
});

test("启动校验：缺少或空 token 时 stderr 提示并 exit 1", () => {
  for (const tokenValue of [undefined, ""]) {
    const env = { ...process.env, OPENCHAMBER_SERVICE_PORT: "1", AI_EDIT_HISTORY_HOME: home };
    if (tokenValue === undefined) delete env.OPENCHAMBER_SERVICE_TOKEN;
    else env.OPENCHAMBER_SERVICE_TOKEN = tokenValue;
    const r = spawnSync(process.execPath, [serviceMain], { env, encoding: "utf8", timeout: 5000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /OPENCHAMBER_SERVICE_TOKEN/);
  }
});

test("鉴权：所有请求（含 /health）都校验 Bearer token", async () => {
  const noAuth = await get("/health", { token: null });
  assert.equal(noAuth.status, 401);
  const wrong = await get("/health", { token: "wrong" });
  assert.equal(wrong.status, 401);
  const noAuthPost = await post("/info", {}, { token: null });
  assert.equal(noAuthPost.status, 401);
  const wrongPost = await post("/pref", { key: "x", value: 1 }, { token: "wrong" });
  assert.equal(wrongPost.status, 401);
  assert.equal(existsSync(join(home, "ui-prefs.json")), false);
});

test("GET /health：200 JSON {\"ok\":true}，带 Content-Type", async () => {
  const r = await get("/health");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/json");
  assert.equal(r.text, '{"ok":true}');
  assert.deepEqual(r.json, { ok: true });
});

test("POST /info：返回 journalDir / prefsFile / 快照目录与占用", async () => {
  const r = await post("/info", {});
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/json");
  assert.equal(r.json.journalDir, join(home, "edits"));
  assert.equal(r.json.prefsFile, join(home, "ui-prefs.json"));
  assert.equal(r.json.snapshotsDir, join(home, "snapshots"));
  assert.equal(r.json.snapshotsEnabled, false);
  assert.equal(r.json.snapshotsUsage.files, 3);
  assert.ok(r.json.snapshotsUsage.bytes > 0);
});

test("POST /session-edits：metaOnly 元数据、ts 倒序、家族归并、fingerprint 与 unchanged", async () => {
  // 缺 sessionId
  const missing = await post("/session-edits", {});
  assert.deepEqual(missing.json, { error: "sessionId required" });
  // 畸形 JSON
  const bad = await post("/session-edits", "{not json");
  assert.equal(bad.status, 200);
  assert.deepEqual(bad.json, { error: "bad json body" });

  const first = await post("/session-edits", { sessionId: "svc/main", metaOnly: true });
  assert.equal(first.status, 200);
  assert.equal(first.json.sessionId, "svc/main");
  assert.equal(typeof first.json.fingerprint, "string");
  assert.equal(first.json.edits.length, 2);

  const [childMeta, mainMeta] = first.json.edits;
  assert.equal(childMeta.key, "c:call-2");
  assert.equal(childMeta.sessionId, "svc-child");
  assert.equal(childMeta.parentId, "svc/main");
  assert.equal(childMeta.agent, "general");
  assert.equal(childMeta.statAdd, 2);
  assert.equal(childMeta.statDel, 0);
  assert.equal(childMeta.hasDiff, false);
  assert.equal(childMeta.hasContent, true);
  assert.equal("diff" in childMeta, false);
  assert.equal("content" in childMeta, false);
  assert.equal("title" in childMeta, false);

  assert.equal(mainMeta.key, "c:call-1");
  assert.equal(mainMeta.sessionId, "svc/main");
  assert.equal(mainMeta.sessionTitle, "主会话");
  assert.equal(mainMeta.statAdd, 2);
  assert.equal(mainMeta.statDel, 1);
  assert.equal(mainMeta.hasDiff, true);
  assert.equal(mainMeta.hasContent, false);
  assert.equal("diff" in mainMeta, false);
  assert.equal("content" in mainMeta, false);
  assert.equal("title" in mainMeta, false);

  const fp = first.json.fingerprint;
  // 指纹命中
  const cached = await post("/session-edits", { sessionId: "svc/main", metaOnly: true, fingerprint: fp });
  assert.deepEqual(cached.json, { unchanged: true, fingerprint: fp, edits: [] });
  // 指纹错误时全量返回
  const stale = await post("/session-edits", { sessionId: "svc/main", metaOnly: true, fingerprint: "stale" });
  assert.equal(stale.json.unchanged, undefined);
  assert.equal(stale.json.edits.length, 2);
  assert.equal(stale.json.fingerprint, fp);

  // 非 metaOnly 返回完整记录（含 diff/content/title），最多 200 条
  const full = await post("/session-edits", { sessionId: "svc/main" });
  assert.equal(full.json.sessionId, "svc/main");
  assert.equal(full.json.edits.length, 2);
  assert.equal(full.json.edits[0].content, "x\ny");
  assert.equal(full.json.edits[1].diff, mainDiff);
  assert.equal(full.json.edits[1].title, "RAW_TITLE_IN_META");

  // 子会话独立视图
  const childOnly = await post("/session-edits", { sessionId: "svc-child", metaOnly: true });
  assert.deepEqual(childOnly.json.edits.map((e) => e.key), ["c:call-2"]);

  // metaOnly 不截断：510 条全量返回
  const capMeta = await post("/session-edits", { sessionId: "svc-cap", metaOnly: true });
  assert.equal(capMeta.json.edits.length, 510);
  // 非 metaOnly 截断为 200 条
  const capFull = await post("/session-edits", { sessionId: "svc-cap" });
  assert.equal(capFull.json.edits.length, 200);
});

test("POST /edit-bodies：仅返回家族内正文，过滤空串，支持 205 keys 与 500 上限", async () => {
  const missing = await post("/edit-bodies", { keys: ["c:call-1"] });
  assert.deepEqual(missing.json, { error: "sessionId required" });
  const bad = await post("/edit-bodies", "{oops");
  assert.deepEqual(bad.json, { error: "bad json body" });
  const arr = await post("/edit-bodies", "null");
  assert.deepEqual(arr.json, { error: "sessionId required" });

  const r = await post("/edit-bodies", { sessionId: "svc/main", keys: ["c:call-1", "c:call-2", "c:nope", "", null] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    ok: true,
    bodies: {
      "c:call-1": { diff: mainDiff, content: null },
      "c:call-2": { diff: null, content: "x\ny" },
    },
  });

  // 非家族 key 不可见
  const other = await post("/edit-bodies", { sessionId: "svc/main", keys: ["c:j0"] });
  assert.deepEqual(other.json, { ok: true, bodies: {} });

  // 205 个 key：core 单次 200 上限由 service 分批合并
  const keys205 = Array.from({ length: 205 }, (_, i) => `c:j${i}`);
  const r205 = await post("/edit-bodies", { sessionId: "svc-cap", keys: keys205 });
  assert.equal(r205.json.ok, true);
  assert.equal(Object.keys(r205.json.bodies).length, 205);
  assert.deepEqual(r205.json.bodies["c:j0"], { diff: "D0", content: null });
  assert.deepEqual(r205.json.bodies["c:j204"], { diff: "D204", content: null });

  // 510 个 key：最多取前 500 个
  const keys510 = Array.from({ length: 510 }, (_, i) => `c:j${i}`);
  const r510 = await post("/edit-bodies", { sessionId: "svc-cap", keys: keys510 });
  assert.equal(Object.keys(r510.json.bodies).length, 500);
  assert.ok(r510.json.bodies["c:j499"]);
  assert.equal(r510.json.bodies["c:j500"], undefined);
  assert.equal(r510.json.bodies["c:j509"], undefined);
});

test("POST /pref：读写删、类型校验、key 清洗与截断、落盘 ui-prefs.json", async () => {
  const bad = await post("/pref", "{oops");
  assert.deepEqual(bad.json, { error: "bad json body" });

  const setNum = await post("/pref", { key: "panel.split", value: 320 });
  assert.deepEqual(setNum.json, { ok: true, value: 320 });
  const getNum = await post("/pref", { key: "panel.split" });
  assert.deepEqual(getNum.json, { value: 320 });

  const setStr = await post("/pref", { key: "view.mode", value: "compact" });
  assert.deepEqual(setStr.json, { ok: true, value: "compact" });
  const setBool = await post("/pref", { key: "flag", value: true });
  assert.deepEqual(setBool.json, { ok: true, value: true });
  const setFalse = await post("/pref", { key: "flag2", value: false });
  assert.deepEqual(setFalse.json, { ok: true, value: false });

  const prefsPath = join(home, "ui-prefs.json");
  assert.ok(existsSync(prefsPath));
  assert.deepEqual(JSON.parse(readFileSync(prefsPath, "utf8")), {
    "panel.split": 320, "view.mode": "compact", flag: true, flag2: false,
  });

  // null 删除键
  const del = await post("/pref", { key: "panel.split", value: null });
  assert.deepEqual(del.json, { ok: true, value: null });
  const afterDel = await post("/pref", { key: "panel.split" });
  assert.deepEqual(afterDel.json, { value: null });
  assert.equal("panel.split" in JSON.parse(readFileSync(prefsPath, "utf8")), false);

  // 不支持的 value 类型
  for (const value of [{ a: 1 }, [1, 2], [1]]) {
    const r = await post("/pref", { key: "k", value });
    assert.deepEqual(r.json, { error: "unsupported value type" });
  }

  // 空 key 或全部被清洗为空
  assert.deepEqual((await post("/pref", { key: "///", value: 1 })).json, { error: "key required" });
  assert.deepEqual((await post("/pref", {})).json, { error: "key required" });

  // key 清洗与 120 截断
  const dirty = await post("/pref", { key: "a b@c/d!e:f.g-h_i", value: 1 });
  assert.deepEqual(dirty.json, { ok: true, value: 1 });
  const longKey = "k".repeat(130);
  const longRes = await post("/pref", { key: longKey, value: "v" });
  assert.deepEqual(longRes.json, { ok: true, value: "v" });
  const saved = JSON.parse(readFileSync(prefsPath, "utf8"));
  assert.equal(saved["abcde:f.g-h_i"], 1);
  assert.equal(saved["k".repeat(120)], "v");
  assert.equal("k".repeat(121) in saved, false);

  // 字符串长度：16000 允许，16001 拒绝
  const s16000 = await post("/pref", { key: "s16k", value: "x".repeat(16_000) });
  assert.equal(s16000.json.ok, true);
  assert.equal(s16000.json.value.length, 16_000);
  const s16001 = await post("/pref", { key: "s16k1", value: "x".repeat(16_001) });
  assert.deepEqual(s16001.json, { error: "value too large" });
  assert.equal("s16k1" in JSON.parse(readFileSync(prefsPath, "utf8")), false);
});

test("POST /snapshots：按会话家族读取快照正文，缺失/非法 hash 与 key 上限", async () => {
  assert.deepEqual((await post("/snapshots", "{oops")).json, { error: "bad json body" });
  assert.deepEqual((await post("/snapshots", { keys: ["c:call-snap-1"] })).json, { error: "sessionId required" });

  const r = await post("/snapshots", { sessionId: "svc-snap", keys: ["c:call-snap-1", "c:call-snap-2", "c:nope", ""] });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.snapshots["c:call-snap-1"].length, 1);
  const first = r.json.snapshots["c:call-snap-1"][0];
  assert.equal(first.missing, false);
  assert.equal(first.path, "a.txt");
  assert.equal(first.content, snapV1);
  assert.equal(first.hash, snapHash1);
  const second = r.json.snapshots["c:call-snap-2"];
  assert.equal(second.length, 2, "非法 hash 引用被忽略");
  assert.equal(second[0].content, snapV2);
  assert.equal(second[0].missing, false);
  assert.equal(second[1].path, "gone.txt");
  assert.equal(second[1].missing, true);
  assert.equal("content" in second[1], false);
  assert.deepEqual(r.json.snapshots["c:nope"], []);

  // 跨会话隔离：非本会话家族的 key 不可见
  const other = await post("/snapshots", { sessionId: "svc/main", keys: ["c:call-snap-1"] });
  assert.deepEqual(other.json, { ok: true, snapshots: { "c:call-snap-1": [] } });
  // 无快照字段的记录返回空数组
  const noSnap = await post("/snapshots", { sessionId: "svc/main", keys: ["c:call-1"] });
  assert.deepEqual(noSnap.json, { ok: true, snapshots: { "c:call-1": [] } });
  // 单次最多 10 个 key
  const many = Array.from({ length: 12 }, (_, i) => `c:k${i}`);
  const capped = await post("/snapshots", { sessionId: "svc-snap", keys: many });
  assert.equal(Object.keys(capped.json.snapshots).length, 10);
  assert.equal(capped.json.snapshots["c:k10"], undefined);
  // 只读边界：GET 不可用；key 不能绕过家族记录读取任意路径
  const getSnap = await get("/snapshots");
  assert.equal(getSnap.status, 404);
  const traversal = await post("/snapshots", { sessionId: "svc-snap", keys: ["../../etc/passwd", "c:call-snap-1"] });
  assert.equal(traversal.json.ok, true);
  assert.deepEqual(traversal.json.snapshots["../../etc/passwd"], []);
  assert.equal(traversal.json.snapshots["c:call-snap-1"][0].content, snapV1);
});

test("POST /snapshots/clear：gc 只清未引用旧 blob，all 清空快照目录", async () => {
  assert.deepEqual((await post("/snapshots/clear", "{oops")).json, { error: "bad json body" });
  assert.deepEqual((await post("/snapshots/clear", { mode: "weird" })).json, { error: "bad mode" });

  const gc = await post("/snapshots/clear", { mode: "gc" });
  assert.equal(gc.json.ok, true);
  assert.equal(gc.json.removed, 1);
  assert.ok(gc.json.bytes > 0);
  assert.equal(gc.json.usage.files, 2);
  assert.equal(existsSync(snapBlobOrphan), false);
  assert.equal(existsSync(join(home, "snapshots", `${snapHash1}.gz`)), true);
  // 仍可读取被引用快照
  const still = await post("/snapshots", { sessionId: "svc-snap", keys: ["c:call-snap-1"] });
  assert.equal(still.json.snapshots["c:call-snap-1"][0].content, snapV1);
  // 默认 mode=gc
  const def = await post("/snapshots/clear", {});
  assert.equal(def.json.ok, true);
  assert.equal(def.json.removed, 0);
  // all：清空所有快照；journal 记录保留，读取变为 missing
  const all = await post("/snapshots/clear", { mode: "all" });
  assert.equal(all.json.ok, true);
  assert.equal(all.json.removed, 2);
  assert.equal(all.json.usage.files, 0);
  const afterAll = await post("/snapshots", { sessionId: "svc-snap", keys: ["c:call-snap-1"] });
  assert.equal(afterAll.json.snapshots["c:call-snap-1"][0].missing, true);
  // journal 记录未受影响
  const edits = await post("/session-edits", { sessionId: "svc-snap", metaOnly: true });
  assert.equal(edits.json.edits.length, 2);
  assert.equal(edits.json.edits.find((e) => e.key === "c:call-snap-1").snapshots.length, 1);

  // /info 反射 snapshotsEnabled 偏好
  await post("/pref", { key: "snapshotsEnabled", value: true });
  assert.equal((await post("/info", {})).json.snapshotsEnabled, true);
  await post("/pref", { key: "snapshotsEnabled", value: null });
  assert.equal((await post("/info", {})).json.snapshotsEnabled, false);
});

test("未知路由与禁用路由返回 404 {}", async () => {
  for (const p of ["/svn-status", "/svn-diff", "/tags", "/fonts", "/open", "/find", "/read", "/panel-debug", "/nope"]) {
    const r = await post(p, { directory: "C:/", action: "get" });
    assert.equal(r.status, 404, p);
    assert.equal(r.text, "{}", p);
  }
  const wrongMethod = await get("/session-edits");
  assert.equal(wrongMethod.status, 404);
  assert.equal(wrongMethod.text, "{}");
  const wrongMethod2 = await get("/info");
  assert.equal(wrongMethod2.status, 404);
});

test("请求体上限 2MB：超限返回 413", async () => {
  const bigBody = JSON.stringify({ sessionId: "svc/main", pad: "a".repeat(2_000_001) });
  const r = await post("/session-edits", bigBody);
  assert.equal(r.status, 413);
  assert.equal(r.headers.get("content-type"), "application/json");
  assert.equal(typeof r.json.error, "string");
});

test("畸形 URL 返回 400", async () => {
  const raw = await rawRequest(`GET http://[::1 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
  assert.match(raw, /^HTTP\/1\.1 400/);
});

test("端口被占用时输出可读错误并 exit 1", () => {
  const env = {
    ...process.env,
    OPENCHAMBER_SERVICE_TOKEN: TOKEN,
    OPENCHAMBER_SERVICE_PORT: String(port),
    AI_EDIT_HISTORY_HOME: home,
  };
  const r = spawnSync(process.execPath, [serviceMain], { env, encoding: "utf8", timeout: 5000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /服务启动失败/);
  assert.match(r.stderr, /已被占用/);
});

test("服务进程无额外 stderr 报错", () => {
  assert.equal(stderr.trim(), "");
});
