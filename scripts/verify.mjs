// scripts/verify.mjs — 一键验证：构建 → 语法检查 → 官方 guest check → 全部测试。
// 用法：npm run check
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testFiles = readdirSync(join(root, "test"))
  .filter((f) => f.endsWith(".test.mjs"))
  .sort()
  .map((f) => join("test", f));

const steps = [
  ["构建 plugin / service / panel", ["scripts/build.mjs", "all"]],
  ["语法检查 plugin/index.js", ["--check", "plugin/index.js"]],
  ["语法检查 service/main.js", ["--check", "service/main.js"]],
  ["语法检查 panel/main.js", ["--check", "panel/main.js"]],
  ["官方 openchamber-guest-check（Node 包装）", ["scripts/guest-check.mjs"]],
  [`测试（${testFiles.length} 个测试文件）`, ["--test", ...testFiles]],
];

for (const [label, args] of steps) {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`\n[verify] 失败：${label}（退出码 ${r.status ?? "?"}）`);
    process.exit(r.status ?? 1);
  }
}
console.log("\n[verify] 全部通过。");
