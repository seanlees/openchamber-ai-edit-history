// opencode-plugin/index.ts — AI 修改记录 OpenCode 插件源码。
// 监听 tool.execute.after：把结构化编辑/写入（含 unified diff 或写入内容）
// 以及 bash/shell 的删除命令记录到 journal，供 OpenChamber 面板按会话回放。
// 不记录原始事件对象，只写白名单字段；任何失败静默忽略。
// 旁路式观察：不改工具入参/结果；session.get 带超时，journal 异步写盘并串行排队，不阻塞事件循环。
// 可选：偏好 snapshotsEnabled=true 时，每次编辑成功后保存文本文件快照引用（默认关闭）。
import { isAbsolute, join } from "node:path";
import {
  appendRecordAsync, captureFileSnapshot, extractDeletedPaths, extractFromEvent,
  gcSnapshots, getPrefAsync, inputPaths, isEditTool, MAX_DIFF, pickParent,
} from "../core/index.js";

type AnyObj = Record<string, any>;

const PLUGIN_ID = "ai-edit-history-recorder";
/** session.get 最长等待时间：超时按“拿不到父会话/标题/代理/目录”继续记录，避免拖住工具完成 */
const SESSION_GET_TIMEOUT_MS = 1500;
/** 单条记录最多尝试快照的文件数（防止异常工具一次报出大量文件拖慢钩子） */
const MAX_SNAPSHOT_FILES_PER_RECORD = 20;
/** 进程内只安排一次启动 GC（每个 location 的 setup 都会调用，避免重复全盘扫描） */
let startupGcScheduled = false;

type SessionMeta = {
  parentId: string | null;
  sessionTitle: string | null;
  agent: string | null;
  /** 会话工程目录（来自 session.location.directory），用于解析相对路径；拿不到为 null */
  directory: string | null;
};

/** 读取会话元信息（只读），带超时与异常兜底；任何失败都返回空元信息而不是抛出/卡住 */
async function readSessionMeta(ctx: AnyObj, sessionID: string): Promise<SessionMeta> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SESSION_GET_TIMEOUT_MS);
    });
    const s = await Promise.race([
      Promise.resolve().then(() => ctx.session.get({ sessionID })),
      timeout,
    ]) as AnyObj | null;
    const locDir = s?.location?.directory;
    const directory = typeof locDir === "string" && locDir
      ? locDir
      : typeof s?.directory === "string" && s.directory ? s.directory : null;
    return {
      parentId: pickParent(s),
      sessionTitle: typeof s?.title === "string" && s.title ? s.title : null,
      agent: typeof s?.agent === "string" && s.agent ? s.agent : null,
      directory,
    };
  } catch {
    return { parentId: null, sessionTitle: null, agent: null, directory: null };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 把记录里的文件路径解析成可读取的绝对路径；相对路径依赖会话工程目录 */
function resolveSnapshotPath(file: string, baseDir: string | null): string | null {
  if (!file) return null;
  if (isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file) || file.startsWith("\\\\")) return file;
  if (!baseDir) return null;
  return join(baseDir, file);
}

/** 快照开关：每次编辑异步读取 ui-prefs.json（缺失/损坏/非 true 一律按关闭处理） */
async function snapshotsEnabled(): Promise<boolean> {
  try {
    return (await getPrefAsync("snapshotsEnabled")) === true;
  } catch {
    return false;
  }
}

/** 对记录涉及的文件采集“修改后”的文本快照；失败/跳过静默忽略，不影响记录写入 */
async function collectSnapshots(
  files: string[],
  directory: string | null,
): Promise<Array<{ path: string; hash: string; size: number; gzSize: number }>> {
  const out: Array<{ path: string; hash: string; size: number; gzSize: number }> = [];
  const seen = new Set<string>();
  for (const file of files.slice(0, MAX_SNAPSHOT_FILES_PER_RECORD)) {
    const raw = String(file ?? "");
    if (!raw) continue;
    const abs = resolveSnapshotPath(raw, directory);
    if (!abs) continue;
    const dedupeKey = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const res = await captureFileSnapshot(abs);
    if (res.ok) out.push({ path: raw, ...res.ref });
  }
  return out;
}

export default {
  id: PLUGIN_ID,
  async setup(ctx: AnyObj) {
    // 启动后延迟执行一次快照 GC（清理未被任何 journal 引用的旧 blob；新 blob 有保护期）
    if (!startupGcScheduled) {
      startupGcScheduled = true;
      try {
        const timer = setTimeout(() => { void gcSnapshots().catch(() => {}); }, 10_000);
        (timer as { unref?: () => void }).unref?.();
      } catch {}
    }
    await ctx.tool.hook("execute.after", async (event: AnyObj) => {
      try {
        if (!event || event.status !== "completed") return;
        if (!event.sessionID) return;
        const toolName = String(event.tool ?? "").toLowerCase();
        const turnId = typeof event.messageID === "string" && event.messageID ? event.messageID : null;
        const callId = event.id ?? event.toolUseID ?? null;

        // 删除捕获：bash/shell 的删除命令记为无 diff 的删除条目（被删文件已不存在，不采集快照）
        if ((toolName === "bash" || toolName === "shell") && typeof event.input?.command === "string") {
          const delPaths = extractDeletedPaths(event.input.command);
          if (delPaths.length === 0) return;
          const { parentId, sessionTitle, agent } = await readSessionMeta(ctx, event.sessionID);
          await appendRecordAsync({
            v: 1,
            ts: Date.now(),
            sessionId: event.sessionID,
            parentId,
            sessionTitle,
            agent,
            turnId,
            callId,
            tool: toolName,
            deleted: true,
            files: delPaths,
            diff: null,
            content: null,
          });
          return;
        }

        if (!isEditTool(event.tool)) return;
        // 保留工具名原始大小写（如 batchWrite），与参考 journal 及面板分组口径一致
        const recordedTool = String(event.tool);
        const { files, diff } = extractFromEvent(event);
        if (files.length === 0) {
          const fallback = inputPaths(event.input);
          if (fallback.length > 0) files.push(...fallback);
        }
        // write/batchWrite 没有 patch：保留写入内容，供面板按全新增展示
        let content: string | null = null;
        if ((toolName === "write" || toolName === "batchwrite") && typeof event.input?.content === "string") {
          content = event.input.content.length > MAX_DIFF
            ? event.input.content.slice(0, MAX_DIFF) + "\n… [content truncated]"
            : event.input.content;
        }
        if (!diff && files.length === 0) return;

        // 子代理会话带自己的 sessionID；记录父 ID / 标题 / 代理类型 / 工程目录
        const meta = await readSessionMeta(ctx, event.sessionID);
        let snapshots: Array<{ path: string; hash: string; size: number; gzSize: number }> | undefined;
        if (files.length > 0 && await snapshotsEnabled()) {
          const captured = await collectSnapshots(files, meta.directory);
          if (captured.length > 0) snapshots = captured;
        }
        const entry: Record<string, unknown> = {
          v: 1,
          ts: Date.now(),
          sessionId: event.sessionID,
          parentId: meta.parentId,
          sessionTitle: meta.sessionTitle,
          agent: meta.agent,
          turnId,
          callId,
          tool: recordedTool,
          files,
          diff,
          content,
        };
        if (snapshots) entry.snapshots = snapshots;
        await appendRecordAsync(entry);
      } catch {}
    });
  },
};
