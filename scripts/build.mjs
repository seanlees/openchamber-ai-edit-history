// scripts/build.mjs — 用本地 esbuild 构建插件、服务与面板。
// 用法：node scripts/build.mjs <plugin|service|panel|all>（默认 all）
import { build } from "esbuild";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const targets = {
  plugin: {
    entry: "opencode-plugin/index.ts",
    outfile: "plugin/index.js",
    format: "esm",
    platform: "node",
    external: ["node:*"],
  },
  service: {
    entry: "service/main.ts",
    outfile: "service/main.js",
    format: "esm",
    platform: "node",
    external: ["node:*"],
  },
  panel: {
    entry: "panel/main.ts",
    outfile: "panel/main.js",
    format: "iife",
    platform: "browser",
  },
};

function formatSize(n) {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

async function buildOne(name) {
  const t = targets[name];
  const entry = resolve(root, t.entry);
  if (!existsSync(entry)) throw new Error(`${t.entry} 不存在（${name} 入口缺失）`);
  const outfile = resolve(root, t.outfile);
  const options = {
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: t.format,
    platform: t.platform,
    target: t.platform === "node" ? "node20" : "es2020",
    logLevel: "silent",
  };
  if (t.external) options.external = t.external;
  await build(options);
  const size = statSync(outfile).size;
  console.log(`[build] ${name}: ${t.entry} -> ${t.outfile} (${formatSize(size)})`);
}

const arg = String(process.argv[2] ?? "all").toLowerCase();
if (arg !== "all" && !targets[arg]) {
  console.error(`[build] 未知目标: ${arg}（可选 plugin|service|panel|all）`);
  process.exit(1);
}
const names = arg === "all" ? ["plugin", "service", "panel"] : [arg];
for (const name of names) {
  try {
    await buildOne(name);
  } catch (e) {
    const detail = Array.isArray(e?.errors) && e.errors.length > 0
      ? e.errors.map((x) => `${x.location?.file ?? "?"}:${x.location?.line ?? "?"} ${x.text}`).join("\n")
      : String(e?.message ?? e);
    console.error(`[build] ${name} 失败: ${detail}`);
    process.exit(1);
  }
}
