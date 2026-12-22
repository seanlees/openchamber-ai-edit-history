// test/helpers.mjs — 测试公共工具：把 core/index.ts 打包成临时 ESM 后加载。
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let corePromise = null;

/** 加载共享核心（用 esbuild 现场打包一次） */
export function loadCore() {
  if (!corePromise) {
    corePromise = (async () => {
      const dir = mkdtempSync(join(tmpdir(), "ai-edit-history-core-"));
      const outfile = join(dir, "core.mjs");
      await build({
        entryPoints: [join(repoRoot, "core", "index.ts")],
        outfile,
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node20",
        logLevel: "silent",
      });
      const mod = await import(pathToFileURL(outfile).href);
      process.on("exit", () => {
        try { rmSync(dir, { recursive: true, force: true }); } catch {}
      });
      return mod;
    })();
  }
  return corePromise;
}
