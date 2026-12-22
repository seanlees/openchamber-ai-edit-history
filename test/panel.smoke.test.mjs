// test/panel.smoke.test.mjs — 在 jsdom 中运行“真实构建出的面板代码”的冒烟测试：
// 用替身替换 @openchamber/sdk（把 host.serviceRequest 转发给真实 service），
// 验证面板能从 journal 经 service 读取记录，并完成列表 / diff / 按文件多轮回放 /
// 按轮次回放 / Markdown 红绿预览 / 设置页等交互且无脚本错误。
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { repoRoot } from "./helpers.mjs";

const TOKEN = "panel-token";
const serviceMain = resolve(repoRoot, "service", "main.js");
const panelDir = resolve(repoRoot, "panel");

let home = "";
let port = 0;
let base = "";
let child = null;
let stderr = "";
let dom = null;
let win = null;
let doc = null;
let harnessBundle = "";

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

async function waitFor(fn, label, timeout = 6000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try { const v = fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(25);
  }
  throw new Error(`等待超时：${label}${last ? `（最后错误：${last.message}）` : ""}`);
}

function click(el) {
  assert.ok(el, "要点击的元素不存在");
  el.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));
}

function buttonsByText(text, scope = doc) {
  return Array.from(scope.querySelectorAll("button")).filter((b) => (b.textContent || "").trim() === text);
}

const mainEdit1 = [
  "Index: C:\\proj\\src\\app.ts",
  "===================================================================",
  "--- C:\\proj\\src\\app.ts",
  "+++ C:\\proj\\src\\app.ts",
  "@@ -1,2 +1,3 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
].join("\n");

const mainEdit2 = [
  "Index: C:\\proj\\src\\app.ts",
  "===================================================================",
  "--- C:\\proj\\src\\app.ts",
  "+++ C:\\proj\\src\\app.ts",
  "@@ -2,2 +2,3 @@",
  " const b = 3;",
  " const c = 4;",
  "+const d = 5;",
].join("\n");

const mdPatch = [
  "Index: C:\\proj\\docs\\guide.md",
  "===================================================================",
  "--- C:\\proj\\docs\\guide.md",
  "+++ C:\\proj\\docs\\guide.md",
  "@@ -1,2 +1,3 @@",
  " # 标题",
  "-旧段落",
  "+新段落",
  "+补充",
].join("\n");

// apply_patch / patch 类工具常见的 git 风格多文件 diff（diff --git a/… b/…）
const gitMultiPatch = [
  "diff --git a/src/git-a.ts b/src/git-a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/git-a.ts",
  "+++ b/src/git-a.ts",
  "@@ -1 +1,2 @@",
  " const g1 = 1;",
  "+const g2 = 2;",
  "diff --git a/src/git-b.ts b/src/git-b.ts",
  "index 3333333..4444444 100644",
  "--- a/src/git-b.ts",
  "+++ b/src/git-b.ts",
  "@@ -1 +1 @@",
  "-oldB",
  "+newB",
].join("\n");

function jsonl(records) {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

before(async () => {
  home = mkdtempSync(join(tmpdir(), "ai-edit-history-panel-smoke-"));
  const editsDir = join(home, "edits");
  mkdirSync(editsDir, { recursive: true });

  writeFileSync(join(editsDir, "main.jsonl"), jsonl([
    {
      v: 1, ts: 1_700_000_000_000, sessionId: "main", parentId: null, sessionTitle: "主会话", agent: null,
      turnId: "msg-1", callId: "call-edit-1", tool: "edit", files: ["C:\\proj\\src\\app.ts"], diff: mainEdit1, content: null,
    },
    {
      v: 1, ts: 1_700_000_001_000, sessionId: "main", parentId: null, sessionTitle: "主会话", agent: null,
      turnId: "msg-2", callId: "call-edit-2", tool: "edit", files: ["C:\\proj\\src\\app.ts"], diff: mainEdit2, content: null,
    },
    {
      v: 1, ts: 1_700_000_003_000, sessionId: "main", parentId: null, sessionTitle: "主会话", agent: null,
      turnId: "msg-4", callId: "call-md-4", tool: "edit", files: ["C:\\proj\\docs\\guide.md"], diff: mdPatch, content: null,
    },
    {
      v: 1, ts: 1_700_000_002_500, sessionId: "main", parentId: null, sessionTitle: "主会话", agent: null,
      turnId: "msg-6", callId: "call-git-6", tool: "apply_patch", files: ["src/git-a.ts", "src/git-b.ts"], diff: gitMultiPatch, content: null,
    },
  ]), "utf8");
  writeFileSync(join(editsDir, "sub.jsonl"), jsonl([
    {
      v: 1, ts: 1_700_000_002_000, sessionId: "sub", parentId: "main", sessionTitle: "实现改动", agent: "general",
      turnId: "msg-3", callId: "call-write-3", tool: "batchWrite", files: ["C:\\proj\\docs\\notes.md"], diff: null, content: "# 笔记\n\n正文\n",
    },
    {
      v: 1, ts: 1_700_000_004_000, sessionId: "sub", parentId: "main", sessionTitle: "实现改动", agent: "general",
      turnId: "msg-5", callId: "call-del-5", tool: "shell", deleted: true, files: ["C:\\proj\\old.txt"], diff: null, content: null,
    },
  ]), "utf8");

  port = await getFreePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [serviceMain], {
    env: { ...process.env, AI_EDIT_HISTORY_HOME: home, OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: TOKEN },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const deadline = Date.now() + 8000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`service 提前退出 (${child.exitCode}): ${stderr}`);
    try {
      const r = await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (r.status === 200) break;
    } catch {}
    if (Date.now() > deadline) throw new Error(`service 未就绪: ${stderr}`);
    await sleep(50);
  }

  // 用替身模块替换 @openchamber/sdk，打包真实 panel/main.ts
  const mockDir = resolve(panelDir, "..", "test", "panel-mocks");
  const result = await build({
    entryPoints: [resolve(panelDir, "main.ts")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2020",
    logLevel: "silent",
    alias: {
      "@openchamber/sdk": resolve(mockDir, "sdk.ts"),
      "@openchamber/sdk/ui": resolve(mockDir, "ui.ts"),
    },
  });
  harnessBundle = result.outputFiles[0].text;

  const html = readFileSync(resolve(panelDir, "index.html"), "utf8");
  assert.match(html, /<script[^>]*src=["']\.\/main\.js["'][^>]*><\/script>/, "index.html 应引用 ./main.js");
  const safeBundle = harnessBundle.replace(/<\/script/gi, "<\\/script");
  const harnessHtml = html
    .replace(/<style>[\s\S]*?<\/style>/, "<style></style>") // jsdom 不需要样式，避免 CSS 解析噪音
    .replace(/<script[^>]*src=["']\.\/main\.js["'][^>]*><\/script>/, () => `<script>${safeBundle}</script>`);

  dom = new JSDOM(harnessHtml, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url: pathToFileURL(resolve(panelDir, "index.html")).href,
    beforeParse(window) {
      window.__panelErrors = [];
      window.__SERVICE_BASE__ = base;
      window.__SERVICE_TOKEN__ = TOKEN;
      window.__nodeFetch = (input, init) => fetch(input, init);
      window.__PANEL_CTX__ = {
        directory: "C:\\proj",
        session: { id: "main" },
        theme: { tokens: { font: "", mono: "" } },
        item: null,
      };
      window.addEventListener("error", (e) => window.__panelErrors.push(String(e.message || e.error)));
      window.addEventListener("unhandledrejection", (e) => window.__panelErrors.push(String(e.reason)));
    },
  });
  win = dom.window;
  doc = win.document;
});

after(() => {
  try { dom?.window?.close(); } catch {}
  try { child?.kill(); } catch {}
  try { rmSync(home, { recursive: true, force: true }); } catch {}
});

test("面板从 journal 读取记录并渲染列表（含子代理胶囊与统计）", async () => {
  await waitFor(() => doc.querySelectorAll(".svc-card[data-i]").length === 6, "初始列表渲染");
  assert.match(doc.querySelector(".svc-header-title")?.textContent ?? "", /AI 修改记录/);
  const cards = Array.from(doc.querySelectorAll(".svc-card"));
  const allText = cards.map((c) => c.textContent || "").join("\n");
  assert.match(allText, /app\.ts/);
  assert.match(allText, /notes\.md/);
  assert.match(allText, /guide\.md/);
  assert.match(allText, /old\.txt/);
  assert.match(allText, /git-a\.ts/);
  // 子代理胶囊
  const tags = Array.from(doc.querySelectorAll(".svc-childtag")).map((t) => t.textContent);
  assert.ok(tags.includes("general"), "子代理记录应带 general 胶囊");
  assert.equal(win.__panelErrors.length, 0, `脚本错误：${win.__panelErrors.join(" | ")}`);
});

test("点击记录显示 diff（并排/统一 + 增删统计）", async () => {
  const target = doc.querySelector('.svc-card[data-i="5"]'); // 最旧一条：call-edit-1 (mainEdit1)
  assert.ok(target, "应有 data-i=5 的 edit 记录");
  click(target);
  await waitFor(() => doc.querySelector(".svc-detail .svc-code-add"), "edit diff 渲染");
  const detail = doc.querySelector(".svc-detail");
  assert.match(detail.textContent, /const b = 3;/);
  assert.match(detail.textContent, /const b = 2;/);
  const added = detail.querySelectorAll(".svc-code-add").length;
  const deleted = detail.querySelectorAll(".svc-code-del").length;
  assert.equal(added, 2);
  assert.equal(deleted, 1);
  // 切到统一视图
  const unified = buttonsByText("统一", doc.querySelector(".svc-right"))[0];
  click(unified);
  await waitFor(() => doc.querySelectorAll(".svc-detail .svc-urow").length > 0, "统一视图渲染");
  // 切回并排
  click(buttonsByText("并排", doc.querySelector(".svc-right"))[0]);
  await waitFor(() => doc.querySelector(".svc-detail .svc-splitrow"), "并排视图渲染");
});

test("Markdown 记录支持红绿块级 diff 预览", async () => {
  const cards = Array.from(doc.querySelectorAll(".svc-card"));
  const mdCard = cards.find((c) => c.hasAttribute("data-i") && (c.textContent || "").includes("guide.md"));
  assert.ok(mdCard, "应找到 guide.md 的记录卡片");
  click(mdCard);
  await waitFor(() => buttonsByText("预览", doc.querySelector(".svc-right")).length > 0, "预览按钮出现");
  click(buttonsByText("预览", doc.querySelector(".svc-right"))[0]);
  await waitFor(() => doc.querySelector(".svc-md-block") && doc.querySelector(".svc-md-add"), "Markdown 预览渲染");
  assert.ok(doc.querySelector(".svc-md-del"), "删除块应以红色块内联显示");
  assert.match(doc.querySelector(".svc-md").textContent, /新段落/);
  assert.match(doc.querySelector(".svc-md-del").textContent, /旧段落/);
  // 关闭预览，避免影响后续用例
  click(buttonsByText("预览", doc.querySelector(".svc-right"))[0]);
});

test("git 风格多文件 diff（diff --git）按文件正确拆分，不合并成未知文件", async () => {
  const gitCard = doc.querySelector('.svc-card[data-i="2"]'); // call-git-6
  assert.ok(gitCard, "应有 data-i=2 的 apply_patch 记录");
  assert.match(gitCard.textContent || "", /git-a\.ts/);
  click(gitCard);
  await waitFor(() => /git-a\.ts/.test(doc.querySelector(".svc-head-sub")?.textContent ?? ""), "git diff 第一个文件头");
  assert.equal((doc.querySelector(".svc-head-sub")?.textContent ?? "").includes("未知文件"), false);
  await waitFor(() => /const g2 = 2;/.test(doc.querySelector(".svc-detail")?.textContent ?? ""), "git-a.ts diff 渲染");
  assert.match(doc.querySelector(".svc-detail")?.textContent ?? "", /const g1 = 1;/);
  // 多文件选择器：切到第二个文件
  const picker = doc.querySelector(".svc-right .svc-roundsel-btn");
  assert.ok(picker, "多文件应有文件选择器");
  assert.match(picker.textContent || "", /git-a\.ts/);
  click(picker);
  await waitFor(() => doc.querySelector(".svc-popsel-item"), "文件下拉列表");
  const second = Array.from(doc.querySelectorAll(".svc-popsel-item")).find((b) => /git-b\.ts/.test(b.textContent || ""));
  assert.ok(second, "应列出第二个文件 git-b.ts");
  click(second);
  await waitFor(() => /git-b\.ts/.test(doc.querySelector(".svc-head-sub")?.textContent ?? ""), "切到 git-b.ts");
  await waitFor(() => /newB/.test(doc.querySelector(".svc-detail")?.textContent ?? "") && /oldB/.test(doc.querySelector(".svc-detail")?.textContent ?? ""), "git-b.ts diff 渲染");
  // 两条文件路径均来自 diff --git 头，且统计与两文件一致
  assert.match(doc.querySelector(".svc-head-path")?.textContent ?? "", /共 2 个文件/);
});

test("按文件分组：同一文件两轮改动可用轮次选择器回放", async () => {
  click(buttonsByText("按文件")[0]);
  // 按文件分组以每条记录的主文件（files[0]）为键：app.ts / guide.md / old.txt / notes.md / git-a.ts 共 5 个
  await waitFor(() => doc.querySelectorAll(".svc-card[data-f]").length === 5, "按文件分组渲染");
  const fileCard = Array.from(doc.querySelectorAll(".svc-card[data-f]")).find((c) => (c.getAttribute("data-f") || "").includes("app.ts"));
  assert.ok(fileCard, "应有 app.ts 文件卡片");
  assert.match(fileCard.textContent, /2 轮/);
  click(fileCard);
  await waitFor(() => /app\.ts · 2 轮/.test(doc.querySelector(".svc-head-path")?.textContent ?? ""), "按文件右栏头部");
  await waitFor(() => /const d = 5;/.test(doc.querySelector(".svc-detail")?.textContent ?? ""), "默认回放最新一轮");
  // 轮次选择器：选第 1 轮
  const picker = doc.querySelector(".svc-right .svc-roundsel-btn");
  assert.ok(picker, "应有轮次选择器");
  assert.match(picker.textContent, /第 2 轮/);
  click(picker);
  await waitFor(() => doc.querySelector(".svc-popsel-item"), "轮次下拉列表");
  const first = Array.from(doc.querySelectorAll(".svc-popsel-item")).find((b) => /第 1 轮/.test(b.textContent));
  assert.ok(first, "应有第 1 轮选项");
  click(first);
  await waitFor(() => /const b = 3;/.test(doc.querySelector(".svc-detail")?.textContent ?? ""), "回放第 1 轮 diff");
});

test("按轮次分组：整轮回放；删除记录展示被删文件清单", async () => {
  click(buttonsByText("按轮次")[0]);
  await waitFor(() => doc.querySelectorAll(".svc-card[data-t]").length >= 1, "按轮次分组渲染");
  const turnCards = Array.from(doc.querySelectorAll(".svc-card[data-t]"));
  const texts = turnCards.map((c) => c.textContent || "").join("\n");
  assert.match(texts, /第 \d+ 轮/);
  // 点开最近一轮（纯删除轮次）：展示删除说明与被删文件清单
  click(turnCards[0]);
  await waitFor(() => doc.querySelector(".svc-right .svc-empty, .svc-right .svc-detail"), "轮次详情渲染");
  await waitFor(() => /old\.txt/.test(doc.querySelector(".svc-right").textContent || ""), "删除文件清单");
  assert.match(doc.querySelector(".svc-right").textContent, /删除/);
  // 再点一个含 diff 的轮次
  const diffTurn = turnCards.find((c) => (c.getAttribute("title") || "").includes("修改"));
  assert.ok(diffTurn, "应有含修改的轮次");
  click(diffTurn);
  await waitFor(() => doc.querySelector(".svc-detail .svc-code-add, .svc-detail .svc-splitrow, .svc-detail .svc-urow"), "轮次 diff 渲染");
  assert.equal(win.__panelErrors.length, 0, `脚本错误：${win.__panelErrors.join(" | ")}`);
});

test("设置页显示记录位置并返回列表；全程无脚本错误", async () => {
  click(buttonsByText("按时间")[0]);
  await waitFor(() => doc.querySelectorAll(".svc-card[data-i]").length === 6, "回到按时间分组");
  const gear = Array.from(doc.querySelectorAll("button")).find((b) => (b.getAttribute("title") || "").startsWith("设置"));
  assert.ok(gear, "应有设置按钮");
  click(gear);
  await waitFor(() => doc.querySelector(".svc-set-title")?.textContent === "设置", "设置页渲染");
  assert.match(doc.querySelector(".svc-settings").textContent, /记录位置/);
  await waitFor(() => doc.querySelector(".svc-settings").textContent.includes(join(home, "edits")), "设置页显示 journal 目录");
  assert.match(doc.querySelector(".svc-settings").textContent, /ui-prefs\.json/);
  click(gear);
  await waitFor(() => doc.querySelectorAll(".svc-card[data-i]").length === 6, "从设置返回列表");
  assert.equal(win.__panelErrors.length, 0, `面板不应出现脚本错误：${win.__panelErrors.join(" | ")}`);
});

test("服务不可用时显示错误与处理提示，而不是误报“暂无改动”", async () => {
  const exited = new Promise((r) => child.once("exit", r));
  child.kill();
  await Promise.race([exited, sleep(3000)]);
  // 切到一个没有本地缓存的新会话：拉取必然失败
  win.__panelReadyCb({
    directory: "C:\\proj",
    session: { id: "main-offline" },
    theme: { tokens: { font: "", mono: "" } },
    surface: "panel",
    item: null,
  });
  await waitFor(() => doc.querySelector(".svc-left .svc-error"), "错误提示渲染");
  const leftText = doc.querySelector(".svc-left").textContent || "";
  assert.match(leftText, /读取记录失败/);
  assert.match(leftText, /Settings → Extensions/);
  assert.equal(leftText.includes("本会话还没有 AI 文件改动"), false, "服务失败不应显示成没有改动");
  assert.equal(win.__panelErrors.length, 0, `脚本错误：${win.__panelErrors.join(" | ")}`);
});
