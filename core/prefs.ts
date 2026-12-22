// core/prefs.ts — UI 偏好读写（<home>/ui-prefs.json）。
// 每次调用都重新解析 home，支持测试覆盖环境变量。
// 写入采用“同目录临时文件 + rename”原子替换，避免写到一半崩溃损坏偏好文件。
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { prefsFile } from "./paths.js";

/** 读取偏好文件；缺失、损坏或非对象时返回空对象 */
export function loadPrefs(): Record<string, unknown> {
  const file = prefsFile();
  try {
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        return saved as Record<string, unknown>;
      }
    }
  } catch {}
  return {};
}

/** 原子落盘偏好文件（写临时文件后 rename 覆盖） */
export function savePrefs(prefs: Record<string, unknown>): void {
  const file = prefsFile();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(prefs), "utf8");
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}

/** 读取单个偏好，不存在返回 null */
export function getPref(key: string): unknown {
  const prefs = loadPrefs();
  return key in prefs ? (prefs[key] ?? null) : null;
}

/**
 * 异步读取单个偏好（插件侧使用，避免同步文件 IO 阻塞事件循环）。
 * 文件缺失、损坏或键不存在都返回 null；调用方按最安全默认值处理。
 */
export async function getPrefAsync(key: string): Promise<unknown> {
  try {
    const saved = JSON.parse(await readFile(prefsFile(), "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved) && key in saved) {
      return (saved as Record<string, unknown>)[key] ?? null;
    }
  } catch {}
  return null;
}

/** 写入（value 为 null 时删除）单个偏好，返回写入后的值 */
export function setPref(key: string, value: string | number | boolean | null): unknown {
  const prefs = loadPrefs();
  if (value === null) delete prefs[key];
  else prefs[key] = value;
  savePrefs(prefs);
  return value === null ? null : value;
}
