// opencode-plugin/index.ts — AI 修改记录 OpenCode 插件源码。
// 监听 tool.execute.after：把结构化编辑/写入（含 unified diff 或写入内容）
// 以及 bash/shell 的删除命令记录到 journal，供 OpenChamber 面板按会话回放。
// 不记录原始事件对象，只写白名单字段；任何失败静默忽略。
// 旁路式观察：不改工具入参/结果；session.get 带超时，journal 异步写盘并串行排队，不阻塞事件循环。
import {
  appendRecordAsync, extractDeletedPaths, extractFromEvent, inputPaths,
  isEditTool, MAX_DIFF, pickParent,
} from "../core/index.js";

type AnyObj = Record<string, any>;

const PLUGIN_ID = "ai-edit-history-recorder";
/** session.get 最长等待时间：超时按“拿不到父会话/标题/代理”继续记录，避免拖住工具完成 */
const SESSION_GET_TIMEOUT_MS = 1500;

type SessionMeta = { parentId: string | null; sessionTitle: string | null; agent: string | null };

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
    return {
      parentId: pickParent(s),
      sessionTitle: typeof s?.title === "string" && s.title ? s.title : null,
      agent: typeof s?.agent === "string" && s.agent ? s.agent : null,
    };
  } catch {
    return { parentId: null, sessionTitle: null, agent: null };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export default {
  id: PLUGIN_ID,
  async setup(ctx: AnyObj) {
    await ctx.tool.hook("execute.after", async (event: AnyObj) => {
      try {
        if (!event || event.status !== "completed") return;
        if (!event.sessionID) return;
        const toolName = String(event.tool ?? "").toLowerCase();
        const turnId = typeof event.messageID === "string" && event.messageID ? event.messageID : null;
        const callId = event.id ?? event.toolUseID ?? null;

        // 删除捕获：bash/shell 的删除命令记为无 diff 的删除条目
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

        // 子代理会话带自己的 sessionID；记录父 ID / 标题 / 代理类型供面板归并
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
          tool: recordedTool,
          files,
          diff,
          content,
        });
      } catch {}
    });
  },
};
