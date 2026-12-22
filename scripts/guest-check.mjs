// Runs the official @openchamber/sdk guest package check without Bun.
// The SDK ships the checker as a TypeScript script that only uses Node APIs;
// Node refuses to strip types inside node_modules, so we bundle it with the
// local esbuild into a temp file and run it with Node.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const sdkDir = join(root, "node_modules", "@openchamber", "sdk");
const outDir = mkdtempSync(join(tmpdir(), "ai-edit-history-guest-check-"));
const outFile = join(outDir, "check-guest.mjs");

try {
  const result = await build({
    entryPoints: [join(sdkDir, "scripts", "check-guest.ts")],
    outfile: outFile,

    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    logLevel: "silent",
  });
  if (result.errors.length > 0) {
    console.error("无法打包 openchamber-guest-check：", result.errors.map((e) => e.text).join("; "));
    process.exit(1);
  }
  const run = spawnSync(process.execPath, [outFile, root], { stdio: "inherit", cwd: root });
  process.exitCode = run.status ?? 1;
} finally {
  try { rmSync(outDir, { recursive: true, force: true }); } catch {}
}
