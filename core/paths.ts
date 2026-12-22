// core/paths.ts — 目录与文件命名约定。
// 根目录每次调用时从环境变量 AI_EDIT_HISTORY_HOME 解析（默认 ~/.ai-edit-history），
// 不在模块加载时固化，方便测试覆盖环境变量。
import { homedir } from "node:os";
import { join } from "node:path";

export const APP_DIR_NAME = ".ai-edit-history";

/** 记录根目录：AI_EDIT_HISTORY_HOME 或 ~/.ai-edit-history */
export function aiEditHistoryHome(): string {
  const env = process.env.AI_EDIT_HISTORY_HOME;
  if (typeof env === "string" && env.trim()) return env;
  return join(homedir(), APP_DIR_NAME);
}

/** journal 目录：<home>/edits */
export function journalDir(): string {
  return join(aiEditHistoryHome(), "edits");
}

/** UI 偏好文件：<home>/ui-prefs.json */
export function prefsFile(): string {
  return join(aiEditHistoryHome(), "ui-prefs.json");
}

/** 文件版本快照目录：<home>/snapshots（仅开启快照开关后由插件写入） */
export function snapshotsDir(): string {
  return join(aiEditHistoryHome(), "snapshots");
}

/** 会话名安全化：非 [A-Za-z0-9._-] 字符替换为 _ */
export function safeSessionId(sessionId: unknown): string {
  return String(sessionId ?? "").replace(/[^A-Za-z0-9._-]/g, "_");
}
