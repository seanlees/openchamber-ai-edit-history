// core/types.ts — journal 记录、元数据与缓存结构类型。

/** 单条编辑记录（JSONL 每行一条；允许扩展字段，保持向后兼容） */
export interface EditRecord {
  v?: number;
  ts: number;
  sessionId: string;
  parentId: string | null;
  sessionTitle: string | null;
  agent: string | null;
  turnId: string | null;
  callId: string | null;
  tool: string;
  files: string[];
  diff: string | null;
  content: string | null;
  deleted?: boolean;
  title?: string | null;
  [key: string]: unknown;
}

/** metaOnly 返回的轻量元数据（已剥离 diff/content/title） */
export interface EditMeta {
  key: string;
  statAdd: number;
  statDel: number;
  hasDiff: boolean;
  hasContent: boolean;
  [key: string]: unknown;
}

/** 按需取回的正文 */
export interface EditBody {
  diff: string | null;
  content: string | null;
}

/** 从文件头部（或尾部兜底）扫描出的归并信息 */
export interface JournalHead {
  sid: string;
  parent: string | null;
}

export interface JournalHeadEntry {
  mtimeMs: number;
  size: number;
  head: JournalHead | null;
}

export interface JournalFileEntry {
  mtimeMs: number;
  size: number;
  head: JournalHead | null;
  entries: Array<Record<string, unknown>>;
  metas: Array<Record<string, unknown>>;
  byKey: Map<string, EditBody>;
}

/** tool.execute.after 事件的最小白名单字段 */
export interface ToolAfterEvent {
  status?: string;
  sessionID?: string;
  tool?: string;
  messageID?: string;
  id?: string;
  toolUseID?: string;
  input?: Record<string, unknown>;
  result?: {
    content?: unknown;
    metadata?: unknown;
    output?: unknown;
  };
  metadata?: unknown;
  [key: string]: unknown;
}
