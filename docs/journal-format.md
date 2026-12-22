# Journal 数据约定（core 层契约）

本文档是 `core/` 与外部（OpenCode 插件、OpenChamber service、任何第三方工具）之间的稳定契约。
`opencode-plugin` 只负责**写入**，`service` 只负责**读取**，两者都从 `core/` 构建而来，运行期互不 import。

## 1. 目录与配置

| 项 | 值 |
|---|---|
| 根目录 | 环境变量 `AI_EDIT_HISTORY_HOME`；未设置时 `~/.ai-edit-history`（Windows：`C:\Users\<用户>\.ai-edit-history`） |
| journal 目录 | `<根目录>/edits/`（默认 `~/.ai-edit-history/edits/`） |
| UI 偏好文件 | `<根目录>/ui-prefs.json`（面板的缩放、分栏、会话视图状态、`showAllRounds`、`snapshotsEnabled` 等，**不属于** journal 契约） |
| 版本快照目录 | `<根目录>/snapshots/`（仅当偏好 `snapshotsEnabled === true` 时由插件写入 `<sha256>.gz`；未开启时不会创建/使用） |

- 根目录在**每次调用**时从环境变量解析，不在模块加载时固化。
- 两个可选偏好（面板设置页经 `POST /pref` 写入 `ui-prefs.json`，插件异步读取）：
  - `showAllRounds`（boolean，默认 `true`）：**纯面板界面偏好**，按文件视图直接列出全部修改轮次时间线；`false` 时保留单轮下拉选择器。不影响 journal 写入或快照采集。
  - `snapshotsEnabled`（boolean，默认 `false`）：**插件快照采集开关**。缺失、损坏或非 `true` 一律按关闭处理；关闭时插件不创建快照目录、不读取源码文件、不写 `snapshots` 字段。
- **`AI_EDIT_HISTORY_HOME` 在 OpenChamber 扩展模式下通常不可用**：OpenChamber 的 host service 只继承 `PATH` / `HOME` / 临时目录 / 区域设置 / Windows 系统变量，不继承宿主环境变量，因此在 OpenCode 侧设置的 `AI_EDIT_HISTORY_HOME` 不会被 service 看到。扩展模式下请保持不设置，插件与 service 共用默认路径 `~/.ai-edit-history`。该变量仅对纯 OpenCode 插件及手动启动的 `node service/main.js` 生效（手动启动时两端设为同一个值即可）。
- 为什么 journal 不放在 `OPENCHAMBER_SERVICE_DATA_DIR`：写入方插件运行在 OpenCode 进程内，看不到该变量；该数据目录也会随扩展卸载被清理。journal 需要跨扩展卸载长期保留，所以固定在用户主目录的 `~/.ai-edit-history/`。
- 隔离性：journal 与偏好都在 `~/.ai-edit-history/` 下，位于扩展包目录之外，面板/服务写入不会触发扩展热重载。OpenChamber 关闭或卸载扩展不会修改 journal 的格式或内容。

## 2. JSONL 文件与轮转

- 每个会话一个文件：`<safeSessionId>.jsonl`。`safeSessionId` 把 `[^A-Za-z0-9._-]` 的字符替换为 `_`。
- 每行一条 UTF-8 JSON 对象（记录），行尾 `\n`；空行与无法解析的行读取时忽略。
- 单文件超过 `8 MB` 时，下次追加前先把现有文件重命名为 `<safeSessionId>.<毫秒时间戳>.jsonl`，再新建 `<safeSessionId>.jsonl`。
- 每个会话最多保留最近 `4` 个轮转文件，更旧的轮转文件被删除（当前活动文件不计入这 4 个）。
- 追加失败（磁盘只读、权限等）由 core 静默吞掉并返回 `false`，绝不影响 OpenCode 会话。
- 写入提供两个接口：同步的 `appendRecord(entry)` 与异步的 `appendRecordAsync(entry) → Promise<boolean>`（`node:fs/promises`，不阻塞事件循环）。异步版按 journal 文件串行排队，同进程并发追加不会交错轮转或丢失记录；轮转规则与同步版一致。OpenCode 插件使用异步版。
- 读取时按**文件内容中的** `sessionId` / `parentId` 归并，因此轮转文件、手工复制来的文件都会自动纳入对应会话家族。

## 3. 记录（EditRecord）字段

插件写入的是白名单字段，**不会**把完整的工具事件对象落盘。

| 字段 | 类型 | 说明 |
|---|---|---|
| `v` | number | 记录格式版本，目前为 `1`。缺省视为旧记录，读取兼容。 |
| `ts` | number | 记录时间（Unix 毫秒）。 |
| `sessionId` | string | 产生改动的 OpenCode 会话 ID（必填）。 |
| `parentId` | string \| null | 父会话 ID；子代理会话用它归并到主会话。来源：`parentID` → `parentId` → `metadata.openchamber.parentID`（空串不短路）。 |
| `sessionTitle` | string \| null | 会话标题（子代理通常是派发时的描述）。 |
| `agent` | string \| null | 代理类型（如 `general`、`explore`）。 |
| `turnId` | string \| null | 所属轮次，通常为 OpenCode 的 `messageID`；面板按它聚类轮次。 |
| `callId` | string \| null | 工具调用 ID（`event.id ?? event.toolUseID`）；用于跨文件去重。 |
| `tool` | string | 工具名，保留原始大小写（`edit`、`write`、`batchWrite`、`apply_patch`、`patch`、`create`、`update`、`write_file`、`replace`；删除记录为 `bash` / `shell`）。 |
| `deleted` | boolean? | 仅删除记录带 `true`。普通编辑记录**不带**该字段。 |
| `files` | string[] | 涉及的文件路径（相对或绝对，原样记录）。删除记录为从命令中启发式抽取的路径；含 `$`、`*`、`?`、`%VAR%` 的环境变量/通配符占位 token 会被丢弃。 |
| `diff` | string \| null | unified diff 文本；删除记录为 `null`。来自工具结果 `metadata.files[].patch` 拼接，超过 200,000 字符截断并追加 `\n… [diff truncated]`。 |
| `content` | string \| null | 仅 `write` / `batchWrite` 记录写入内容（无 patch 时用来展示“全新增”）；超过 200,000 字符截断并追加 `\n… [content truncated]`。 |
| `snapshots` | Array<{ path, hash, size, gzSize }>? | 可选：本次修改后各文本文件的完整版本快照引用（仅快照开关开启且采集成功时存在；缺省=未开启/无快照/被跳过）。`path` 为记录中的原始文件路径，`hash` 为 64 位小写 sha256（即 `snapshots/<hash>.gz` 文件名），`size` 原始字节数，`gzSize` gzip 后字节数。 |
| `title` | string? | 旧版记录可能带有的工具输出文本；读取时保留在完整记录里，元数据投影会剥离。插件不再写入。 |

紧凑示例：

```json
{"v":1,"ts":1766300000000,"sessionId":"ses_main","parentId":null,"sessionTitle":"重构","agent":null,"turnId":"msg_1","callId":"call_1","tool":"edit","files":["src/app.ts"],"diff":"Index: src/app.ts\n@@ -1 +1 @@\n-a\n+b","content":null}
{"v":1,"ts":1766300000001,"sessionId":"ses_sub","parentId":"ses_main","sessionTitle":"实现改动","agent":"general","turnId":"msg_2","callId":"call_2","tool":"write","files":["docs/notes.md"],"diff":null,"content":"# 标题\n"}
{"v":1,"ts":1766300000002,"sessionId":"ses_main","parentId":null,"sessionTitle":"重构","agent":null,"turnId":"msg_3","callId":"call_3","tool":"shell","deleted":true,"files":["old/legacy.txt"],"diff":null,"content":null}
```

### diff / content 数据约定

- `diff`：标准 unified diff 文本（hunk 头 `@@ -a,b +c,d @@`，行首 `+` / `-` / 空格）。多文件时可用 `Index: <path>`（SVN/部分 patch 工具）、`diff --git a/<old> b/<new>`（git / `apply_patch` / `patch` 风格）或 `--- <old>` + `+++ <new>` 文件头分隔。面板解析器对三者都按文件分组（剥掉 `a/`、`b/` 前缀及行尾制表符时间戳）；只有 hunk 没有文件头时归入“(未知文件)”，面板会按记录自身的 `files` 回填路径（段数与 `files` 数一致时按序对应）；完全没有可识别结构时降级为“(原始 diff)”展示。hunk 内以 `---`/`+++` 开头的增删行不会被误判为文件头。
- `content`：完整写入文本，面板按 `\n` 拆分为“全新增”hunk（`@@ -0,0 +1,N @@`），用于 `write` / `batchWrite`。
- `deleted: true`：没有 diff/content；面板展示删除说明与 `files` 清单。
- 统计口径（`summarizeEditStats`）：解析 diff 的 hunk 内 `+` / `-` 行（跳过 `\` 行，每个 hunk 最多计 3000 行；`Index:` / `Property changes on:` / `Binary files ... differ` / `diff --git` 分段处理；多文件 unified diff 的 `---`/`+++` 文件头不计为增删行）；无 diff 但有 content 时按 `行数 × files.length` 计新增；否则为 0。

### 文件版本快照约定（可选）

- 粒度：每轮编辑成功后保存一次“修改后”的完整文本内容（按文件去重，同一 hash 只存一份 gzip blob），按时间正序即 v1..vN（v1 = 第一次修改后，**没有**修改前的原始 v0）。
- 存储：内容寻址 `<根目录>/snapshots/<sha256>.gz`，临时文件写入后原子 rename；`hash` 必须在 `^[a-f0-9]{64}$` 白名单内，读取端不会按记录里的 `path` 直接读磁盘。
- 采集范围（插件侧，仅 `snapshotsEnabled === true` 时）：
  - 只处理普通文本文件；相对路径用 `ctx.session.get` 返回的 `location.directory`（会话工程目录）解析，绝对路径直接读取；拿不到目录或无权限时跳过快照但不影响 journal 记录。
  - 跳过：不存在的文件、目录、二进制（含 NUL 字节）、超过 **512 KB**（`MAX_SNAPSHOT_BYTES`）的文件、读取/压缩失败；单条记录最多尝试 20 个文件（`MAX_SNAPSHOT_FILES_PER_RECORD`）。
  - 快照目录总量配额 **200 MB**（gzip 后字节总和，`MAX_SNAPSHOT_TOTAL_BYTES`），超出后新快照标记为跳过（`quota`），已有快照与 journal 记录不受影响。
  - 删除记录（`bash`/`shell`）不采集快照（文件已不存在）。
- 清理（GC）：`gcSnapshots()` 扫描所有现存 `*.jsonl` 中被引用的 hash，删除未被引用的 `.gz` 与残留 `.tmp`；对 10 分钟内新写入的 blob 留保护期，避免清掉“blob 已写、journal 尚未追加”的竞态窗口。插件启动约 10 秒后延迟执行一次 GC（每进程一次）；service 提供 `POST /snapshots/clear`（`mode: "gc"` 只清未引用 blob，`mode: "all"` 清空快照目录）。journal 轮转/删除导致的未引用 blob 由之后的 GC 回收。
- 只读语义：快照只用于面板“版本”页签的查看、对比与复制，**不会**自动写回磁盘或回滚文件；清除快照后 journal 记录仍在，读取时返回 `missing: true`。
- 兼容性：旧记录没有 `snapshots` 字段；未开启开关或采集被跳过的轮次也没有。面板按文件把有快照的轮次编号为 v1..vN，无快照时明确提示“无快照”。

## 4. 去重、排序与会话家族

- 文件内去重键：有 `callId` 用 `c:<callId>`，否则 `r:<文件名>:<去重后行序号>`（旧记录无 callId 时稳定）。跨文件合并时同 key 只保留先读到的文件中的那条。
- 排序：所有记录按 `ts` 倒序（最新在前）；`ts` 相同保持读取顺序。
- 会话家族：从请求的 `sessionId` 出发，反复把所有 `sessionId` 属于当前集合、且其记录头里的 `parentId` 指向集合内会话的文件加入，直到收敛。即主会话能看到子代理、孙代理……的全部记录；子代理会话只能看到自己及其后代；会话之间互相隔离。
- 头部探测：优先读文件前 64 KB 解析 `sessionId` / `parentId`；首条记录缺 `parentId` 时用后续记录补齐；大文件首 64 KB 无有效行时回退全读，缺 parentId 时额外探测末尾 64 KB。
- 家族指纹：`fingerprint = JSON.stringify(排序后的 [文件名, mtimeMs, size][])`，只覆盖本家族文件。请求携带相同指纹时返回 `{ unchanged: true, edits: [] }`，其他会话写入不影响命中。

## 5. 查询 API（core 与 HTTP 一一对应）

`core/journal.ts` 导出（`core/index.ts` 统一再导出）：

```ts
readSessionEdits(sessionId: string, metaOnly?: boolean, expectedFingerprint?: string)
  : { edits: Record<string, unknown>[]; fingerprint: string; unchanged?: boolean }

readEditBodies(sessionId: string, keys: string[])   // 单次最多 200 个唯一 key
  : Record<string, { diff: string | null; content: string | null }>

findEditSnapshotRefs(sessionId: string, keys: string[])  // 单次最多 50 个 key
  : Record<string, Array<{ path: string; hash: string; size: number; gzSize: number }>>

resolveSessionFamily(sessionId: string): { files: string[]; fingerprint: string }
appendRecord(entry: Record<string, unknown>): boolean
appendRecordAsync(entry: Record<string, unknown>): Promise<boolean>
clearJournalCaches(): void
```

`core/snapshots.ts` 导出（`core/index.ts` 统一再导出）：

```ts
captureFileSnapshot(filePath: string, opts?: { maxBytes?: number; maxTotalBytes?: number })
  : Promise<{ ok: true; ref: { hash: string; size: number; gzSize: number } } | { ok: false; reason: "not-found" | "not-file" | "too-large" | "binary" | "quota" | "failed" }>

readSnapshotBuffer(hash: string, opts?: { maxOutputLength?: number }): Promise<Buffer | null>
snapshotUsage(): Promise<{ files: number; bytes: number }>
gcSnapshots(): Promise<{ removed: number; bytes: number }>
clearSnapshots(): Promise<{ removed: number; bytes: number }>
SNAPSHOT_HASH_RE, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_TOTAL_BYTES
```

`core/prefs.ts` 另有 `getPrefAsync(key)`（插件侧异步读取，避免同步 IO 阻塞事件循环；文件缺失/损坏/键不存在返回 `null`）。

`metaOnly` 条目的形状（面板只读取这些轻量元数据，正文按需再取）：

```ts
{
  ...record,            // 保留 files / tool / deleted / sessionId / parentId / sessionTitle / agent / turnId / callId / ts …
  key: string,          // "c:<callId>" 或 "r:<file>:<index>"
  statAdd: number,
  statDel: number,
  hasDiff: boolean,
  hasContent: boolean,
}
// 不包含 diff / content / title
```

service 的 HTTP 路由（全部要求 `Authorization: Bearer <OPENCHAMBER_SERVICE_TOKEN>`）：

| 方法与路径 | 请求体 | 响应 |
|---|---|---|
| `GET /health` | — | `{"ok":true}` |
| `POST /session-edits` | `{ sessionId, metaOnly?: true, fingerprint? }` | `{ sessionId, edits, fingerprint }` 或 `{ unchanged: true, fingerprint, edits: [] }`；错误 `{ error }` |
| `POST /edit-bodies` | `{ sessionId, keys: string[] }`（最多 500 个，分批 200） | `{ ok: true, bodies: { [key]: { diff, content } } }` |
| `POST /pref` | `{ key, value? }`（有 `value` 即写入；`null` 删除；仅接受 string ≤16000 / number / boolean） | `{ ok: true, value }` 或 `{ value }`；错误 `{ error }` |
| `POST /snapshots` | `{ sessionId, keys: string[] }`（单次最多取前 10 个 key） | `{ ok: true, snapshots: { [key]: Array<{ path, hash, size, gzSize, missing, content? }> } }`；仅返回本会话家族记录引用且 hash 合法的快照；blob 缺失时 `missing: true` 且无 `content`；未知 key 返回 `[]`；错误 `{ error }` |
| `POST /snapshots/clear` | `{ mode?: "gc" \| "all" }`（默认 `"gc"`） | `{ ok: true, removed, bytes, usage: { files, bytes } }`；`gc` 只删未被引用的旧 blob（10 分钟保护期），`all` 清空 `snapshots/`；错误 `{ error }` |
| `POST /info` | `{}` | `{ journalDir, prefsFile, snapshotsDir, snapshotsEnabled, snapshotsUsage: { files, bytes } }` |

未知路由返回 404 `{}`；请求体超过 2 MB 返回 413；非 JSON 请求体返回 `{ error: "bad json body" }`。`/snapshots` 仅接受 POST（GET 返回 404）；解压快照时设置最大输出长度上限（防止解压炸弹）。

## 6. 使用方

- **写入方**：`opencode-plugin/index.ts`（构建为 `plugin/index.js`）。监听 `execute.after`，仅处理 `status === "completed"` 且有 `sessionID` 的事件；编辑工具记录 `files`/`diff`/`content`，`bash`/`shell` 命令启发式识别 `rm|rmdir|del|erase|Remove-Item|ri|unlink` 删除并记录路径（跳过 `-ErrorAction SilentlyContinue` 等 PowerShell 参数取值，不把参数值误记为被删路径）。`ctx.session.get` 带 1.5 秒超时：失败、超时或返回空都按“无父会话/标题/代理/目录”继续记录，不影响写入与工具完成；写入通过 `appendRecordAsync` 异步落盘并 `await` 完成。`snapshotsEnabled === true` 时，在编辑成功后按上述规则采集快照并写入 `snapshots` 字段（异步读取偏好、失败/跳过静默忽略）；启动约 10 秒后延迟执行一次 GC。
- **读取方**：`service/main.ts`（构建为 `service/main.js`）。只读取 journal 目录、UI 偏好文件与 `<home>/snapshots/` 下 hash 合法的快照 blob（不按记录里的 `path` 读磁盘、无 `/read`）；不 spawn 子进程、不读任意本地文件、不发起外部网络请求。写入只有 `ui-prefs.json`（面板偏好）与通过 `/snapshots/clear` 删除扩展自己的快照 blob。
- **展示方**：`panel/main.ts`（构建为 `panel/main.js`）。只通过 `host.serviceRequest` 访问上述路由，不直接读写磁盘。

### 与参考项目 journal 的关系

本 fork 的 journal 字段与 `openchamber-svn-changes`（`~/.openchamber-svn-changes/edits/`）兼容，但**不会自动迁移**。如需沿用旧记录，可把旧的 `*.jsonl` 复制到 `~/.ai-edit-history/edits/`，重启 service 即可读取。
