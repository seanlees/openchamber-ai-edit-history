// test/core.test.mjs — 共享核心单元测试（journal/家族/去重/指纹/统计/提取/轮转/偏好）。
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCore } from "./helpers.mjs";

const core = await loadCore();
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ai-edit-history-core-test-"));
  process.env.AI_EDIT_HISTORY_HOME = home;
  core.clearJournalCaches();
});

afterEach(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch {}
  delete process.env.AI_EDIT_HISTORY_HOME;
});

function rec(over = {}) {
  return {
    v: 1,
    ts: 1000,
    sessionId: "s1",
    parentId: null,
    sessionTitle: null,
    agent: null,
    turnId: "t1",
    callId: null,
    tool: "edit",
    files: ["a.txt"],
    diff: null,
    content: null,
    ...over,
  };
}

test("paths: 环境变量每次调用时解析，安全文件名替换非法字符", () => {
  process.env.AI_EDIT_HISTORY_HOME = join(home, "A");
  assert.equal(core.journalDir(), join(home, "A", "edits"));
  assert.equal(core.prefsFile(), join(home, "A", "ui-prefs.json"));
  process.env.AI_EDIT_HISTORY_HOME = join(home, "B");
  assert.equal(core.journalDir(), join(home, "B", "edits"));
  assert.equal(core.prefsFile(), join(home, "B", "ui-prefs.json"));
  assert.equal(core.safeSessionId("ses/1:a b"), "ses_1_a_b");
  assert.equal(core.safeSessionId("ok.id-_9"), "ok.id-_9");
});

test("journal: append/read 按会话家族归并（多级子代理）并按 ts 倒序", () => {
  const main = "main/sess 1";
  assert.equal(core.appendRecord(rec({ sessionId: main, callId: "c1", ts: 100, diff: "Index: a\n@@ -1 +1 @@\n-a\n+b" })), true);
  assert.equal(core.appendRecord(rec({ sessionId: "child-A", parentId: main, callId: "c2", ts: 300, diff: "d2" })), true);
  assert.equal(core.appendRecord(rec({ sessionId: "grand-1", parentId: "child-A", callId: "c3", ts: 200, diff: "d3" })), true);
  assert.equal(core.appendRecord(rec({ sessionId: "other", parentId: null, callId: "c4", ts: 400, diff: "d4" })), true);
  assert.ok(existsSync(join(home, "edits", "main_sess_1.jsonl")));

  const all = core.readSessionEdits(main, true);
  assert.deepEqual(all.edits.map((e) => e.key), ["c:c2", "c:c3", "c:c1"]);
  assert.equal(all.edits[0].parentId, main);
  assert.equal(all.edits[1].parentId, "child-A");

  const childView = core.readSessionEdits("child-A", true);
  assert.deepEqual(childView.edits.map((e) => e.key), ["c:c2", "c:c3"]);

  const otherView = core.readSessionEdits("other", true);
  assert.deepEqual(otherView.edits.map((e) => e.key), ["c:c4"]);

  const missing = core.readSessionEdits("no-such-session", true);
  assert.deepEqual(missing.edits, []);
  assert.equal(typeof missing.fingerprint, "string");
});

test("journal: 首条 parentId 为空时由后续记录补齐，子代理仍能归并", () => {
  core.appendRecord(rec({ sessionId: "late", parentId: null, callId: "l1", ts: 1 }));
  core.appendRecord(rec({ sessionId: "late", parentId: "root", callId: "l2", ts: 2 }));
  core.appendRecord(rec({ sessionId: "root", callId: "r1", ts: 3 }));
  const view = core.readSessionEdits("root", true);
  assert.deepEqual(view.edits.map((e) => e.key), ["c:r1", "c:l2", "c:l1"]);
});

test("journal: 按 callId 去重；无 callId 用 r:<file>:<index> 键", () => {
  core.appendRecord(rec({ sessionId: "dup", callId: "same", ts: 100, diff: "first" }));
  core.appendRecord(rec({ sessionId: "dup", callId: "same", ts: 200, diff: "second" }));
  core.appendRecord(rec({ sessionId: "dup", callId: null, ts: 50, diff: "n1" }));
  core.appendRecord(rec({ sessionId: "dup", callId: "", ts: 60, diff: "n2" }));

  const meta = core.readSessionEdits("dup", true);
  assert.equal(meta.edits.length, 3);
  assert.deepEqual(meta.edits.map((e) => e.key), ["c:same", "r:dup.jsonl:2", "r:dup.jsonl:1"]);
  // 去重保留首次写入的记录
  const full = core.readSessionEdits("dup", false);
  assert.equal(full.edits.length, 3);
  assert.equal(full.edits[0].diff, "first");
  assert.equal(full.edits[1].diff, "n2");
  assert.equal(full.edits[2].diff, "n1");
});

test("journal: metaOnly 剥离 diff/content/title 并附统计字段", () => {
  const diff = "Index: a.txt\n@@ -1,2 +1,2 @@\n-old\n+new\n keep";
  core.appendRecord(rec({
    sessionId: "meta", callId: "m1", ts: 10, title: "工具原始输出", diff,
    [Symbol.for("x")]: undefined,
  }));
  core.appendRecord(rec({ sessionId: "meta", callId: "m2", ts: 20, files: ["w.txt"], content: "a\nb\n", diff: null }));

  const { edits } = core.readSessionEdits("meta", true);
  const [m2, m1] = edits;
  assert.equal(m1.title, undefined);
  assert.equal("diff" in m1, false);
  assert.equal("content" in m1, false);
  assert.equal("title" in m1, false);
  assert.equal(m1.hasDiff, true);
  assert.equal(m1.hasContent, false);
  assert.equal(m1.statAdd, 1);
  assert.equal(m1.statDel, 1);
  assert.equal(m1.sessionId, "meta");
  assert.equal(m2.hasDiff, false);
  assert.equal(m2.hasContent, true);
  assert.equal(m2.statAdd, 3); // "a\nb\n" -> 3 行
  assert.equal(m2.statDel, 0);

  const full = core.readSessionEdits("meta", false);
  assert.equal(full.edits[0].content, "a\nb\n");
  assert.equal(full.edits[1].diff, diff);
  assert.equal(full.edits[1].title, "工具原始输出");
});

test("stats: unified diff 口径（hunk +/- 行、多段、Property/Binary、3000 行上限、CRLF）", () => {
  const diff1 = [
    "Index: a.txt",
    "===================================================================",
    "--- a.txt\t(revision 1)",
    "+++ a.txt\t(working copy)",
    "@@ -1,3 +1,4 @@",
    " line1",
    "-old2",
    "+new2",
    "+new3",
    " line3",
    "\\ No newline at end of file",
    "@@ -10,2 +11,2 @@",
    "-x",
    "+y",
    " ctx",
  ].join("\r\n");
  assert.deepEqual(core.summarizeEditStats({ diff: diff1 }), { statAdd: 3, statDel: 2 });

  // 无 Index: 行也按 @@ 识别为 text
  const diff2 = "@@ -1 +1 @@\n-a\n+b\n+b";
  assert.deepEqual(core.summarizeEditStats({ diff: diff2 }), { statAdd: 2, statDel: 1 });

  // hunk 外与 Property changes 段内的 +/- 不计
  const diff3 = [
    "+outside",
    "Index: a.txt",
    "-outside2",
    "@@ -1 +1 @@",
    "-in",
    "+in",
    "Property changes on: a.txt",
    "+prop",
    "-prop",
    "@@ -2 +2 @@",
    "+afterPropsIgnored",
  ].join("\n");
  assert.deepEqual(core.summarizeEditStats({ diff: diff3 }), { statAdd: 1, statDel: 1 });

  // 多文件 diff：git 风格（diff --git）与无 Index 的 ---/+++ 头不把文件头计成增删行
  const diffGit = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1,2 @@",
    " const a = 1;",
    "+const a2 = 2;",
    "diff --git a/src/b.ts b/src/b.ts",
    "index 3333333..4444444 100644",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    "-oldB",
    "+newB",
  ].join("\n");
  assert.deepEqual(core.summarizeEditStats({ diff: diffGit }), { statAdd: 2, statDel: 1 });

  const diffMultiPlain = [
    "--- a/one.txt",
    "+++ b/one.txt",
    "@@ -1 +1 @@",
    "-one-old",
    "+one-new",
    "--- a/two.txt",
    "+++ b/two.txt",
    "@@ -1,2 +1,2 @@",
    " same",
    "-two-old",
    "+two-new",
  ].join("\n");
  assert.deepEqual(core.summarizeEditStats({ diff: diffMultiPlain }), { statAdd: 2, statDel: 2 });

  // hunk 行上限 3000
  const big = ["@@ -1,5000 +1,5000 @@", ...Array(4000).fill("+add"), ...Array(10).fill("-del")].join("\n");
  assert.deepEqual(core.summarizeEditStats({ diff: big }), { statAdd: 3000, statDel: 0 });

  // 无 diff 时 content 按行数 * 文件数算新增
  assert.deepEqual(core.summarizeEditStats({ diff: null, content: "x\ny", files: ["a", "b"] }), { statAdd: 4, statDel: 0 });
  assert.deepEqual(core.summarizeEditStats({ content: "x\r\ny\r\n", files: ["a"] }), { statAdd: 3, statDel: 0 });
  assert.deepEqual(core.summarizeEditStats({ content: "x", files: [] }), { statAdd: 0, statDel: 0 });
  assert.deepEqual(core.summarizeEditStats({ diff: null, content: null, files: ["a"], deleted: true }), { statAdd: 0, statDel: 0 });
  assert.deepEqual(core.summarizeEditStats({ diff: "not a diff\n+not counted" }), { statAdd: 0, statDel: 0 });
});

test("bodies: readEditBodies 仅在本家族内取正文，单次最多 200 个 key", () => {
  core.appendRecord(rec({ sessionId: "fam", callId: "k1", diff: "D1", content: null }));
  core.appendRecord(rec({ sessionId: "kid", parentId: "fam", callId: "k2", diff: null, content: "C2" }));
  core.appendRecord(rec({ sessionId: "outsider", callId: "k3", diff: "D3" }));

  const bodies = core.readEditBodies("fam", ["c:k1", "c:k2", "c:k3", "c:nope", ""]);
  assert.deepEqual(bodies, {
    "c:k1": { diff: "D1", content: null },
    "c:k2": { diff: null, content: "C2" },
  });

  assert.deepEqual(core.readEditBodies("fam", []), {});
  assert.deepEqual(core.readEditBodies("fam", [""]), {});

  // 205 个 key 只取前 200 个
  const keys = [];
  for (let i = 0; i < 205; i++) {
    const callId = `bulk-${String(i).padStart(3, "0")}`;
    keys.push(callId);
    core.appendRecord(rec({ sessionId: "bulk", callId, ts: i, diff: `D${i}` }));
  }
  const got = core.readEditBodies("bulk", keys.map((k) => `c:${k}`));
  assert.equal(Object.keys(got).length, 200);
  assert.equal(got["c:bulk-000"].diff, "D0");
  assert.equal(got["c:bulk-199"].diff, "D199");
  assert.equal(got["c:bulk-200"], undefined);
  // 传入重复 key 也只算一个
  const dupKeys = Array(250).fill("c:bulk-001");
  assert.equal(Object.keys(core.readEditBodies("bulk", dupKeys)).length, 1);
});

test("fingerprint: 命中返回 unchanged；家族外写入不影响；追加后失效", () => {
  core.appendRecord(rec({ sessionId: "fp", callId: "a", ts: 1 }));
  const first = core.readSessionEdits("fp", true);
  const parsed = JSON.parse(first.fingerprint);
  const st = statSync(join(home, "edits", "fp.jsonl"));
  assert.deepEqual(parsed, [["fp.jsonl", st.mtimeMs, st.size]]);

  const hit = core.readSessionEdits("fp", true, first.fingerprint);
  assert.equal(hit.unchanged, true);
  assert.deepEqual(hit.edits, []);
  assert.equal(hit.fingerprint, first.fingerprint);

  // 其他会话写入不改变本会话家族指纹
  core.appendRecord(rec({ sessionId: "unrelated", callId: "u", ts: 2 }));
  const still = core.readSessionEdits("fp", true, first.fingerprint);
  assert.equal(still.unchanged, true);

  // 后代子代理写入改变家族指纹
  core.appendRecord(rec({ sessionId: "fp-kid", parentId: "fp", callId: "b", ts: 3 }));
  const changed = core.readSessionEdits("fp", true, first.fingerprint);
  assert.equal(changed.unchanged, undefined);
  assert.notEqual(changed.fingerprint, first.fingerprint);
  assert.deepEqual(changed.edits.map((e) => e.key), ["c:b", "c:a"]);

  // 再次用新指纹命中
  const hit2 = core.readSessionEdits("fp", false, changed.fingerprint);
  assert.equal(hit2.unchanged, true);
});

test("fingerprint: 大文件尾部的 parentId 兜底可被 head 扫描捕获", () => {
  // 首行很大且 parentId 为空，parentId 出现在文件尾部 -> 仍能归并到父会话
  const lines = [JSON.stringify(rec({ sessionId: "bigkid", callId: "b0", ts: 1, diff: "x".repeat(70_000) }))];
  for (let i = 1; i < 30; i++) lines.push(JSON.stringify(rec({ sessionId: "bigkid", callId: `b${i}`, ts: 1 + i, diff: "y".repeat(4000) })));
  lines.push(JSON.stringify(rec({ sessionId: "bigkid", parentId: "bigparent", callId: "blast", ts: 99 })));
  mkdirSync(join(home, "edits"), { recursive: true });
  writeFileSync(join(home, "edits", "bigkid.jsonl"), lines.join("\n") + "\n", "utf8");
  core.appendRecord(rec({ sessionId: "bigparent", callId: "p1", ts: 5 }));
  const view = core.readSessionEdits("bigparent", true);
  const keys = view.edits.map((e) => e.key);
  assert.ok(keys.includes("c:p1"));
  assert.ok(keys.includes("c:blast"));

  // 首行可解析但缺 parentId，parentId 出现在 >64KB 的尾部 -> 走尾部 64KB 探测补齐
  const lines2 = [JSON.stringify(rec({ sessionId: "bigkid2", callId: "t0", ts: 1 }))];
  for (let i = 1; i < 20; i++) lines2.push(JSON.stringify(rec({ sessionId: "bigkid2", callId: `t${i}`, ts: 1 + i, diff: "z".repeat(4000) })));
  lines2.push(JSON.stringify(rec({ sessionId: "bigkid2", parentId: "bigparent2", callId: "tlast", ts: 99 })));
  const text2 = lines2.join("\n") + "\n";
  assert.ok(text2.length > 65536);
  writeFileSync(join(home, "edits", "bigkid2.jsonl"), text2, "utf8");
  core.appendRecord(rec({ sessionId: "bigparent2", callId: "q1", ts: 5 }));
  core.clearJournalCaches();
  const view2 = core.readSessionEdits("bigparent2", true);
  const keys2 = view2.edits.map((e) => e.key);
  assert.ok(keys2.includes("c:q1"));
  assert.ok(keys2.includes("c:tlast"));
});

test("rotation: 超过 8MB 轮转为 <safe>.<ms>.jsonl，保留最近 4 个，新旧记录都归并", () => {
  const sid = "rot/sess";
  const safe = "rot_sess";
  const dir = join(home, "edits");
  core.appendRecord(rec({ sessionId: sid, callId: "old", ts: 1, diff: "OLD_DIFF" }));
  const mainFile = join(dir, `${safe}.jsonl`);
  // 预置 5 个旧轮转文件，验证轮转后只保留最新 4 个
  for (const ms of [1000, 2000, 3000, 4000, 5000]) {
    writeFileSync(join(dir, `${safe}.${ms}.jsonl`), JSON.stringify(rec({ sessionId: sid, callId: `pre${ms}`, ts: ms })) + "\n", "utf8");
  }
  // 垫到超过 8MB 触发轮转
  appendFileSync(mainFile, "x".repeat(8 * 1024 * 1024 + 16));
  assert.ok(statSync(mainFile).size > 8 * 1024 * 1024);

  assert.equal(core.appendRecord(rec({ sessionId: sid, callId: "new", ts: 9999, diff: "NEW_DIFF" })), true);

  const names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  const rotated = names.filter((n) => n !== `${safe}.jsonl`).sort();
  assert.ok(names.includes(`${safe}.jsonl`));
  // 5 个旧轮转 + 新轮转 = 6 -> 删除最旧的 1000、2000，保留 3000..5000 与新轮转
  assert.equal(rotated.length, 4);
  assert.equal(existsSync(join(dir, `${safe}.1000.jsonl`)), false);
  assert.equal(existsSync(join(dir, `${safe}.2000.jsonl`)), false);
  assert.ok(rotated.includes(`${safe}.3000.jsonl`));
  assert.ok(rotated.includes(`${safe}.4000.jsonl`));
  assert.ok(rotated.includes(`${safe}.5000.jsonl`));
  const fresh = rotated.find((n) => !/^rot_sess\.(3000|4000|5000)\.jsonl$/.test(n));
  assert.match(fresh, /^rot_sess\.\d{13,}\.jsonl$/);
  assert.equal(existsSync(join(dir, `${safe}.6000.jsonl`)), false);

  // 新文件只含新记录；旧记录在轮转文件里
  const mainLines = readFileSync(mainFile, "utf8").trim().split("\n");
  assert.equal(mainLines.length, 1);
  assert.equal(JSON.parse(mainLines[0]).callId, "new");
  const rotatedText = readFileSync(join(dir, fresh), "utf8");
  assert.ok(rotatedText.includes('"OLD_DIFF"'));

  // 家族读取合并主文件与轮转文件，按 ts 倒序、跨文件按 key 去重
  core.clearJournalCaches();
  const view = core.readSessionEdits(sid, true);
  const keys = view.edits.map((e) => e.key);
  assert.equal(keys[0], "c:new");
  assert.equal(keys.filter((k) => k === "c:old").length, 1);
  assert.ok(keys.includes("c:pre5000"));

  // 第二轮：再垫满触发轮转，轮转总数仍为 4，最早的自建轮转 3000 被清理
  appendFileSync(mainFile, "y".repeat(8 * 1024 * 1024 + 16));
  assert.equal(core.appendRecord(rec({ sessionId: sid, callId: "newer", ts: 10000 })), true);
  const rotated2 = readdirSync(dir).filter((n) => n !== `${safe}.jsonl` && n.endsWith(".jsonl"));
  assert.equal(rotated2.length, 4);
  assert.equal(existsSync(join(dir, `${safe}.3000.jsonl`)), false);
  assert.ok(existsSync(join(dir, `${safe}.5000.jsonl`)));
});

test("rotation: 其他会话的同前缀文件名不会被误判或删除", () => {
  const dir = join(home, "edits");
  const sid = "abc";
  core.appendRecord(rec({ sessionId: sid, callId: "a", ts: 1 }));
  writeFileSync(join(dir, "abc.def.1000.jsonl"), JSON.stringify(rec({ sessionId: "abc.def", callId: "z", ts: 2 })) + "\n");
  writeFileSync(join(dir, "abcx.1000.jsonl"), JSON.stringify(rec({ sessionId: "abcx", callId: "y", ts: 3 })) + "\n");
  appendFileSync(join(dir, "abc.jsonl"), "x".repeat(8 * 1024 * 1024 + 16));
  core.appendRecord(rec({ sessionId: sid, callId: "b", ts: 4 }));
  assert.ok(existsSync(join(dir, "abc.def.1000.jsonl")));
  assert.ok(existsSync(join(dir, "abcx.1000.jsonl")));
});

test("appendRecord 永不抛异常：无效目录或无 sessionId 返回 false", () => {
  const blocker = join(home, "not-a-dir");
  writeFileSync(blocker, "file");
  process.env.AI_EDIT_HISTORY_HOME = blocker;
  assert.equal(core.appendRecord(rec({ sessionId: "x" })), false);
  process.env.AI_EDIT_HISTORY_HOME = home;
  assert.equal(core.appendRecord(rec({ sessionId: "" })), false);
  assert.equal(core.appendRecord(null), false);
});

test("appendRecordAsync：并发串行不丢记录、轮转生效、失败不 reject", async () => {
  const jobs = [];
  for (let i = 0; i < 40; i++) {
    jobs.push(core.appendRecordAsync(rec({ sessionId: "async-s", callId: `a${i}`, ts: 1000 + i, diff: `D${i}` })));
  }
  const results = await Promise.all(jobs);
  assert.equal(results.every(Boolean), true);
  const { edits } = core.readSessionEdits("async-s", true);
  assert.equal(edits.length, 40);
  assert.equal(new Set(edits.map((e) => e.key)).size, 40);

  // 轮转：已有活动文件超过 8MB 时异步追加会先轮转
  const dir = join(home, "edits");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "async-rot.jsonl"), "x".repeat(core.MAX_FILE_BYTES + 16) + "\n");
  assert.equal(await core.appendRecordAsync(rec({ sessionId: "async-rot", callId: "r1" })), true);
  const rotated = readdirSync(dir).filter((n) => /^async-rot\.\d+\.jsonl$/.test(n));
  assert.equal(rotated.length, 1);
  assert.equal(readFileSync(join(dir, "async-rot.jsonl"), "utf8").trim().split("\n").length, 1);

  // 非法入参/序列化异常返回 false，不 reject
  assert.equal(await core.appendRecordAsync(null), false);
  assert.equal(await core.appendRecordAsync({ sessionId: "" }), false);
  const circular = { v: 1, ts: 1, sessionId: "async-bad", files: ["a"], diff: null, content: null };
  circular.self = circular;
  assert.equal(await core.appendRecordAsync(circular), false);
});

test("提取：extractDeletedPaths 覆盖旗标/引号/多段/重定向/大小写/上限", () => {
  const d = core.extractDeletedPaths;
  assert.deepEqual(d("rm -f a.txt b.txt"), ["a.txt", "b.txt"]);
  assert.deepEqual(d('rm -rf "dir with space" \'q.txt\''), ["dir with space", "q.txt"]);
  assert.deepEqual(d("sudo rm -rf /tmp/x"), ["/tmp/x"]);
  assert.deepEqual(d("rm -f a.txt 2>/dev/null"), ["a.txt"]);
  assert.deepEqual(d("rm -f a.txt >log.txt 2>&1"), ["a.txt"]);
  assert.deepEqual(d("echo hi && rm a.txt; del /q b.txt | rmdir c"), ["a.txt", "b.txt", "c"]);
  assert.deepEqual(d("node a.js\nrm b.txt"), ["b.txt"]);
  assert.deepEqual(d("del /f /s /q C:\\x\\y.txt"), ["C:\\x\\y.txt"]);
  assert.deepEqual(d("Remove-Item -Recurse -Force C:\\tmp\\x.ps1"), ["C:\\tmp\\x.ps1"]);
  assert.deepEqual(d("ri old.txt"), ["old.txt"]);
  assert.deepEqual(d("unlink gone.txt"), ["gone.txt"]);
  assert.deepEqual(d("erase gone2.txt"), ["gone2.txt"]);
  assert.deepEqual(d("shell rm removed.log"), []);
  assert.deepEqual(d("ls -la"), []);
  assert.deepEqual(d("echo rm fake.txt"), []);
  assert.deepEqual(d("rm -f /dev/null nul real.txt &>x"), ["real.txt"]);
  // 环境变量与通配符占位不是可定位的真实路径，不入 journal
  assert.deepEqual(d("rm -f *.tmp a.log"), ["a.log"]);
  assert.deepEqual(d("rm -rf $TMPDIR/cache ${HOME}/x %TEMP%/y"), []);
  assert.deepEqual(d('rm -rf "logs/*.log" $HOME/keep.txt real.txt'), ["real.txt"]);
  assert.deepEqual(d("rm a.txt || rm b.txt"), ["a.txt", "b.txt"]);
  assert.equal(d("rm " + Array.from({ length: 20 }, (_, i) => `f${i}.txt`).join(" ")).length, 12);
  assert.deepEqual(d(""), []);
});

test("提取：extractFromEvent 检查三处 metadata 并截断超长 diff", () => {
  const longPatch = "+" + "a".repeat(200_010);
  const ev = {
    result: {
      content: [{ metadata: { files: [{ file: "a.txt", patch: "@@ -1 +1 @@\n-a\n+b" }] } }, { metadata: null }],
      metadata: { files: [{ file: "b.txt", patch: "PATCH_B" }] },
    },
    metadata: { files: [{ file: "c.txt" }, { patch: "PATCH_C" }, null] },
  };
  const r = core.extractFromEvent(ev);
  assert.deepEqual(r.files, ["a.txt", "b.txt", "c.txt"]);
  assert.equal(r.diff, "@@ -1 +1 @@\n-a\n+b\n\nPATCH_B\n\nPATCH_C");

  const trunc = core.extractFromEvent({ metadata: { files: [{ file: "x", patch: longPatch }] } });
  assert.equal(trunc.diff.endsWith("\n… [diff truncated]"), true);
  assert.equal(trunc.diff.length, 200_000 + "\n… [diff truncated]".length);

  assert.deepEqual(core.extractFromEvent({}), { files: [], diff: null });
  assert.deepEqual(core.extractFromEvent(null), { files: [], diff: null });
});

test("提取：inputPaths / pickParent / isEditTool", () => {
  assert.deepEqual(
    core.inputPaths({ filePath: "a", file_path: "b", path: "c", operations: [{ filePath: "d" }, { path: "e" }, null] }),
    ["a", "b", "c", "d", "e"],
  );
  assert.deepEqual(core.inputPaths({ operations: Array.from({ length: 20 }, (_, i) => ({ filePath: `f${i}` })) }).length, 12);
  assert.deepEqual(core.inputPaths(null), []);
  assert.deepEqual(core.inputPaths("x"), []);

  assert.equal(core.pickParent({ parentID: "p1", parentId: "p2" }), "p1");
  assert.equal(core.pickParent({ parentId: "p2" }), "p2");
  assert.equal(core.pickParent({ parentID: "", parentId: "p2" }), "p2");
  assert.equal(core.pickParent({ parentID: "", metadata: { openchamber: { parentID: "p3" } } }), "p3");
  assert.equal(core.pickParent({ metadata: { openchamber: { parentID: "" } } }), null);
  assert.equal(core.pickParent({}), null);
  assert.equal(core.pickParent(null), null);

  for (const t of ["edit", "write", "batchWrite", "apply_patch", "patch", "create", "update", "write_file", "replace"]) {
    assert.equal(core.EDIT_TOOLS.has(t), true);
    assert.equal(core.isEditTool(t), true);
  }
  assert.equal(core.isEditTool("Edit"), true);
  assert.equal(core.isEditTool("Write"), true);
  assert.equal(core.isEditTool("BATCHWRITE"), true);
  assert.equal(core.isEditTool("read"), false);
  assert.equal(core.isEditTool("bash"), false);
  assert.equal(core.isEditTool(null), false);
});

test("prefs: 读写删与损坏文件兜底", () => {
  assert.equal(core.getPref("missing"), null);
  assert.equal(core.setPref("a.b", 12), 12);
  assert.equal(core.setPref("s", "中文"), "中文");
  assert.equal(core.setPref("flag", false), false);
  assert.equal(core.getPref("a.b"), 12);
  assert.equal(core.getPref("flag"), false);
  const saved = JSON.parse(readFileSync(join(home, "ui-prefs.json"), "utf8"));
  assert.deepEqual(saved, { "a.b": 12, s: "中文", flag: false });
  core.setPref("a.b", null);
  assert.equal(core.getPref("a.b"), null);
  writeFileSync(join(home, "ui-prefs.json"), "{broken", "utf8");
  assert.deepEqual(core.loadPrefs(), {});
  assert.equal(core.setPref("x", 1), 1);
  assert.equal(core.getPref("x"), 1);
  // 原子写（临时文件 + rename）：落盘后不残留 .tmp，重复写入正常覆盖
  assert.deepEqual(readdirSync(home).filter((n) => n.endsWith(".tmp")), []);
  core.setPref("x", 2);
  assert.equal(core.getPref("x"), 2);
  assert.deepEqual(readdirSync(home).filter((n) => n.endsWith(".tmp")), []);
});
