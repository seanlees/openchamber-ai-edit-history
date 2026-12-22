# AI Edit History（AI 修改记录）

记录 AI 对本地文件的每一次改动（`write` / `edit` / `batchWrite` / `apply_patch` / `patch` / 删除等），并在 OpenChamber 里按会话回放。

本项目是 [laughingCavin/openchamber-svn-changes](https://github.com/laughingCavin/openchamber-svn-changes)（MIT）的精简 fork：**只保留 AI Edit Replay（记录 / 回放）**，去掉了 SVN 工作副本、Everything 检索与文件查看、注册表/字体枚举、外部打开等全部无关功能。原始 MIT 许可证与原作者版权声明保留在 [LICENSE](./LICENSE)。

核心记录能力是独立的：`opencode-plugin/` 构建出的 `plugin/index.js` 是自包含的 OpenCode 插件，**不依赖 OpenChamber**；OpenChamber 只是可选的界面外壳，通过同一个本地 JSONL journal 与插件交换数据。

当前版本：`v2.0.0`（在 v1.0.0 基础上新增多轮修改时间线展示开关、多文件归组修复与可选的完整文件版本快照）。

---

## 改动摘要（相对参考项目）

**新增 / 重构**

- `core/`：纯 Node/TypeScript 共享核心，不依赖 `@openchamber/sdk` 或任何 OpenChamber 代码。统一负责 journal 路径（`~/.ai-edit-history/edits/`，可用 `AI_EDIT_HISTORY_HOME` 覆盖）、JSONL 写入与 8 MB 轮转、会话家族（子/孙代理）归并、`callId` 去重、`mtime+size` 指纹缓存、diff 统计、删除命令路径提取、UI 偏好存储、可选的文本文件版本快照存储（内容寻址 gzip blob、配额、GC，见 `core/snapshots.ts`）。插件与 service 都从它构建，运行期互不 import 对方代码。
- `opencode-plugin/index.ts` → `plugin/index.js`：独立 OpenCode 插件（`id: "ai-edit-history-recorder"`，`setup(ctx)` + `ctx.tool.hook("execute.after")`），自包含 ESM，仅依赖 `node:` 内置模块；`plugin/package.json` 提供 `exports`，可直接用目录路径配置到 `opencode.json` 的 `plugins`。旁路式观察，不改工具入参/结果：`ctx.session.get` 带 **1.5 秒超时**（超时按无父会话信息继续记录）；journal 通过 `appendRecordAsync` 异步写盘并按会话文件串行排队，不阻塞 OpenCode 事件循环。可选开启版本快照：异步读取 `ui-prefs.json` 的 `snapshotsEnabled`，仅开启后对之后经过插件的文本编辑保存每轮修改后的完整内容（相对路径用 `session.location.directory` 解析）。
- `service/main.ts` → `service/main.js`：极简 OpenChamber host service（仅 `node:http` + `core`），提供 `/health`、`/session-edits`、`/edit-bodies`、`/pref`、`/info`、`/snapshots`、`/snapshots/clear` 七个接口。
- `panel/main.ts` → `panel/main.js`：从参考面板裁剪重写的 AI Edit Replay 单一视图，中文界面，保留原有 diff/Markdown 渲染、分组、轮次聚类、会话视图状态持久化、轮询等成熟逻辑；新增“全部轮次时间线”展示开关、按全部 `files` 归组的多文件补丁修复，以及“版本”页签（快照版本对比、全文查看/复制）。

**删除（相对参考项目）**

- SVN：`/svn-status`、`/svn-diff`、`/tags`、工作副本页签、目录树、状态徽标与相关 UI / 状态 / 代码。
- Everything / 文件查看：`/find`、`/read`、`/open`、全局文件查看页签、最近查看清单。
- 字体与注册表：`/fonts`、`reg` 查询、字体覆盖与 datalist（仅保留跟随宿主主题字体 + 面板缩放）。
- 调试日志：`/panel-debug`。
- 全文模式：原面板的“全文”视图依赖 `/read` 读取磁盘当前文件；为满足“service 只读本地 journal”，本 fork 已移除该模式及相关导航、缓存。空态提示中不再引导到“工作副本”。
- Service manifest 不再声明 `permissions.exec`（`svn`、`reg`、`rundll32`、`open`、`xdg-open`、`es`、`es.exe` 均已去掉），无网络访问，不 spawn 任何子进程。

**行为变化 / 说明**

- journal 目录改为 `~/.ai-edit-history/edits/`（旧项目为 `~/.openchamber-svn-changes/edits/`）；格式字段兼容但**不自动迁移**，需要沿用旧记录时手动复制 `*.jsonl` 即可。
- 超限文件由“清空”改为“轮转保留最近 4 个”，减少历史丢失。
- 插件保留工具名原始大小写（如 `batchWrite`）写入 `tool`；面板的分组/徽标判断对大小写不敏感，兼容旧 journal。
- 版本：本机 OpenChamber 为 **2.11.1**，npm 上 `@openchamber/sdk` 最新稳定版为 **2.11.1**，因此 manifest 使用 `"engines": { "openchamber": ">=2.11.1" }` 与依赖 `"@openchamber/sdk": "2.11.1"`（参考项目旧的 `>=2.8.1` / SDK `2.8.1` 已升级）。

### 多轮展示与版本快照（v2.0.0 新增，可选）

- **多文件补丁归组修复**（不受开关控制）：按文件分组时按每条记录的全部 `files` 归组——一条 `apply_patch` 同时修改 `a.ts` 与 `b.ts` 时，两个文件卡片下都能看到这条记录；右栏按选中的文件路径匹配对应的 diff 与快照，而不是固定取 `files[0]`。同时修复删除命令提取把 `-ErrorAction SilentlyContinue` 之类 PowerShell 参数取值误记为被删路径的问题。
- **开关一：多轮修改展示**（`showAllRounds`，默认开，纯面板界面偏好）：
  - 开：按文件视图右栏头部直接列出该文件全部修改轮次时间线（旧→新，显示轮次、工具、时间与增删统计），点击切换；仍然**只渲染选中轮次的 diff**（不一次性渲染上百轮）。
  - 关：保留原有可搜索单轮下拉选择器。设置页随时切换，即时生效并持久化到 `ui-prefs.json`。
- **开关二：保存完整文件版本快照**（`snapshotsEnabled`，默认关）：
  - 开启后，插件只对**之后**经过它的文本编辑保存每轮修改后的完整内容快照（v1..vN，内容寻址 `~/.ai-edit-history/snapshots/<sha256>.gz`，按内容去重 gzip 存储）；单文件上限 **512 KB**、总量配额 **200 MB**、跳过二进制与读取失败的文件，单条记录最多 20 个文件。相对路径通过 `ctx.session.get` 的 `location.directory` 解析；删除记录不采集。未开启时不读取源码文件、不创建/写入快照目录（每次编辑仅异步读取一次 `ui-prefs.json` 判断开关）。
  - 面板按文件视图新增“版本”页签：版本时间线（`基准 → 目标` 两个下拉，可任选两版）、行级 diff（基于 `diff` 库的 `structuredPatch`，复用现有并排/统一/换行/高亮渲染）、目标版本全文查看与“复制此版本”。默认展示上一版本 → 所选轮次版本。
  - 只读：快照只用于查看、对比、复制，**不会自动写回磁盘或回滚**。旧记录、未开启快照或采集被跳过的轮次会明确提示“无快照”及开启方式。
  - 设置页显示开关状态、快照目录、占用（`已用 X / 200 MB`，N 个去重版本）与“清理未引用快照”按钮（只删未被任何现存 journal 记录引用的旧 blob；插件启动约 10 秒后也会延迟 GC 一次，10 分钟内新写的 blob 有保护期）。
- 兼容性：journal 仅新增可选 `snapshots` 字段；未开启快照时记录形状与 v1.0.0 完全一致，旧记录照常读取与回放。

---

## 架构与分层

```text
                OpenCode 会话（工具调用）
                          │  execute.after 事件
                          ▼
   ┌──────────────────────────────────────────────┐
   │ OpenCode 插件  plugin/index.js               │  ← 纯 OpenCode 可用（不依赖 OpenChamber）
   │ （源码 opencode-plugin/index.ts + core/）    │
   └──────────────────────────────────────────────┘
                          │  写 JSONL（白名单字段）+ 可选快照（snapshotsEnabled=true 时）
                          ▼
   ~/.ai-edit-history/edits/<safeSessionId>.jsonl   ← core/ 定义的 journal 契约（见 docs/journal-format.md）
   ~/.ai-edit-history/snapshots/<sha256>.gz         ← 可选：每轮修改后的完整文本快照（默认关闭）
   ~/.ai-edit-history/ui-prefs.json                 ← 面板偏好（含两个开关，与 journal 分离）
                          ▲  读 journal / 快照（+/pref 写偏好，/snapshots/clear 清理快照）
   ┌──────────────────────────────────────────────┐
   │ OpenChamber service  service/main.js         │  ← 127.0.0.1 + Bearer token，无 exec / 无外网
   └──────────────────────────────────────────────┘
                          ▲  host.serviceRequest（仅本机回环）
   ┌──────────────────────────────────────────────┐
   │ OpenChamber 面板  panel/main.js              │  ← 可选 UI 外壳（AI 修改记录）
   └──────────────────────────────────────────────┘
```

| 层 | 位置 | 依赖 | 职责 |
|---|---|---|---|
| 共享核心 | `core/` | 仅 `node:` 内置模块 | 路径、JSONL 格式与读写、查询、家族归并、统计、事件提取、偏好、快照存储/GC |
| OpenCode 插件 | `opencode-plugin/` → `plugin/` | `core`（打包进产物）+ `node:` | 监听 `execute.after`，记录编辑与删除；开关开启时采集版本快照 |
| OpenChamber service | `service/` | `core`（打包进产物）+ `node:http` | 鉴权后的本地 HTTP 查询（journal / 快照）+ UI 偏好 + 快照清理 |
| OpenChamber 面板 | `panel/` | `@openchamber/sdk`、`highlight.js`、`markdown-it`、`diff` | 列表、筛选、分组、diff / Markdown 预览、轮次时间线、版本对比、设置 |

更详细的数据契约（记录字段、轮转、去重、家族归并、HTTP 接口形状）见 [docs/journal-format.md](./docs/journal-format.md)。

---

## 目录结构

```text
ai-edit-history/
├─ package.json                # OpenChamber manifest + 构建/检查脚本 + 依赖
├─ package-lock.json
├─ LICENSE                     # MIT（原作者 laughingCavin 版权声明保留）
├─ README.md
├─ docs/
│  └─ journal-format.md        # journal JSONL 格式与 core/HTTP 契约
├─ core/                       # 共享核心（纯 Node/TS，无 SDK / UI 依赖）
│  ├─ index.ts                 # 公共 API 汇总导出
│  ├─ paths.ts                 # AI_EDIT_HISTORY_HOME / edits / ui-prefs.json / safeSessionId
│  ├─ types.ts                 # 类型定义
│  ├─ extract.ts               # 事件提取、删除命令抽取、父会话识别
│  ├─ stats.ts                 # diff 增删统计、元数据投影
│  ├─ journal.ts               # 追加、轮转、家族归并、缓存、查询、快照引用查找
│  ├─ snapshots.ts             # 版本快照存储：采集、读取、去重、配额、GC、清空
│  └─ prefs.ts                 # UI 偏好读写（同步 + 异步读取）
├─ opencode-plugin/
│  └─ index.ts                 # 独立 OpenCode 插件源码
├─ plugin/                     # 插件构建产物（可直接被 OpenCode 加载）
│  ├─ index.js                 # 自包含 ESM（16.2 KB，仅 node: 内置 import）
│  └─ package.json             # name / exports / license 指向 index.js
├─ service/
│  ├─ main.ts                  # OpenChamber host service 源码
│  └─ main.js                  # 构建产物（24.9 KB，单文件 ESM）
├─ panel/
│  ├─ index.html               # 面板页面与样式
│  ├─ main.ts                  # 面板 TypeScript 源码
│  └─ main.js                  # 构建产物（723.0 KB，IIFE）
├─ scripts/
│  ├─ build.mjs                # esbuild 构建 plugin / service / panel
│  ├─ guest-check.mjs          # 用 Node 运行官方 openchamber-guest-check
│  └─ verify.mjs               # 一键：构建 + 语法检查 + guest-check + 全部测试
└─ test/                       # 58 项测试（node:test）
   ├─ helpers.mjs
   ├─ core.test.mjs            # core 单测（19）
   ├─ plugin.test.mjs          # 构建后 plugin/index.js 模拟事件（12）
   ├─ service.test.mjs         # 构建后 service/main.js HTTP 接口（14）
   ├─ e2e.test.mjs             # 插件事件 → journal / 快照 → service 查询 全链路（4）
   ├─ panel.smoke.test.mjs     # jsdom 中运行真实面板代码 + 真实 service（9）
   └─ panel-mocks/             # 面板冒烟测试用的 SDK 替身
```

---

## 数据目录与 JSONL 格式

- 根目录：`AI_EDIT_HISTORY_HOME`，默认 `~/.ai-edit-history`（Windows 即 `C:\Users\<用户>\.ai-edit-history`）。
- journal 目录：`<根目录>/edits/`，默认 `~/.ai-edit-history/edits/`。每个会话一个 `<safeSessionId>.jsonl`，每行一条记录。
- 单文件超过 8 MB 时轮转到 `<safeSessionId>.<毫秒时间戳>.jsonl`，每个会话保留最近 4 个轮转文件。
- 版本快照目录：`<根目录>/snapshots/`，默认 `~/.ai-edit-history/snapshots/`。仅开启快照后写入 `<64位sha256>.gz`（内容寻址、同内容去重）；未开启时不创建。清除快照不会删除 journal 记录。
- UI 偏好：`<根目录>/ui-prefs.json`（面板缩放、分栏、视图状态、`showAllRounds`、`snapshotsEnabled` 等；删除只会重置界面偏好与开关，其中 `snapshotsEnabled` 重置为默认关闭）。
- 自定义根目录（`AI_EDIT_HISTORY_HOME`）的适用范围：
  - **纯 OpenCode 使用**：OpenCode 进程继承该环境变量即可，插件会写到自定义目录。
  - **OpenChamber 扩展模式**：请保持**不设置**，两端都使用默认路径 `~/.ai-edit-history`。原因是 OpenChamber 的 host service 只继承 `PATH` / `HOME` / 临时目录 / 区域设置 / Windows 系统变量，**不继承宿主环境**，通常看不到你在 shell 或 OpenCode 配置里设置的 `AI_EDIT_HISTORY_HOME`；若只给 OpenCode 设置，会出现插件写 A 目录、面板的 service 读 B 目录而显示为空。
  - **手动启动 service**（`node service/main.js`）时，可以与 OpenCode 设置同一个 `AI_EDIT_HISTORY_HOME`。
- 为什么不用 OpenChamber 的 `OPENCHAMBER_SERVICE_DATA_DIR`：journal 由运行在 **OpenCode 进程内**的插件写入，插件看不到这个变量；而且该数据目录会随扩展卸载/重装被清理，而 journal 需要跨扩展卸载长期保留。因此 journal 固定放在用户主目录下的 `~/.ai-edit-history/`（`ui-prefs.json` 与之同根，由 service 写入）。

一条记录示例（实际文件为单行 JSON）：

```json
{
  "v": 1,
  "ts": 1766300000000,
  "sessionId": "ses_main",
  "parentId": null,
  "sessionTitle": "重构",
  "agent": null,
  "turnId": "msg_1",
  "callId": "call_1",
  "tool": "edit",
  "files": ["src/app.ts"],
  "diff": "Index: src/app.ts\n@@ -1 +1 @@\n-a\n+b",
  "content": null,
  "snapshots": [
    { "path": "src/app.ts", "hash": "<64位sha256>", "size": 1234, "gzSize": 456 }
  ]
}
```

- `snapshots`（可选）：仅当快照开关开启且采集成功时出现；每个元素对应本次修改后的一个文本文件快照引用。旧记录、关闭期间或采集被跳过的轮次没有该字段。
- 删除记录：`deleted: true`，`tool` 为 `bash` 或 `shell`，`files` 为从 `rm / rmdir / del / erase / Remove-Item / ri / unlink` 命令中抽取的路径（含 `$VAR`、`*.tmp`、`?`、`%VAR%` 等环境变量/通配符占位的 token 会被丢弃；PowerShell 参数取值如 `-ErrorAction SilentlyContinue` 也会被跳过，不写入 journal），`diff` 与 `content` 为 `null`。
- `write` / `batchWrite`：无 patch 时把写入文本存进 `content`（上限 200,000 字符）；面板将其展示为“全新增”。
- 子代理：记录自己的 `sessionId` 与 `parentId`（也兼容 `parentId`、`metadata.openchamber.parentID`），读取时所有后代自动归并到主会话。
- 完整字段表、快照约定、截断/统计口径与接口返回形状见 [docs/journal-format.md](./docs/journal-format.md)。

默认路径一览：

| 内容 | 路径 |
|---|---|
| Journal 记录 | `C:\Users\zhongtian\.ai-edit-history\edits\*.jsonl` |
| 版本快照（可选，默认关闭） | `C:\Users\zhongtian\.ai-edit-history\snapshots\<sha256>.gz` |
| 面板偏好 | `C:\Users\zhongtian\.ai-edit-history\ui-prefs.json` |
| 参考项目旧记录（不自动迁移） | `C:\Users\zhongtian\.openchamber-svn-changes\edits\*.jsonl` |

---

## 纯 OpenCode 使用（不依赖 OpenChamber）

`plugin/` 目录可直接被 OpenCode 作为本地插件加载，无需安装或运行 OpenChamber。

1. 确认已构建 `plugin/index.js`（仓库已附带构建产物；修改源码后运行 `npm run build:plugin`）。
2. 在 OpenCode 配置的 `plugins` 数组中加入该目录的**绝对路径**（`opencode.json` 或 `opencode.jsonc`；本机全局配置位于 `C:\Users\zhongtian\.config\opencode\opencode.jsonc`，项目级配置也可）。JSON 中用正斜杠最省事：

```json
{
  "plugins": [
    "C:/Users/zhongtian/openchamber-extensions/ai-edit-history/plugin"
  ]
}
```

   如果使用反斜杠，需要写成双反斜杠：`"C:\\Users\\zhongtian\\openchamber-extensions\\ai-edit-history\\plugin"`。
   这与 OpenChamber 自身本地插件（`...\.config\openchamber\plugins\openchamber`，含 `package.json` + `exports`）的写法相同。只加 `plugin/` 目录，不要指向项目根目录。

3. 保存配置即可。OpenCode 会热重载配置与插件，**不需要重启**；若当前会话没有加载到新插件，可用 `/reload` 强制重载（或重新打开 OpenCode）。之后每次 AI 完成编辑/删除工具调用，记录会追加到 `~/.ai-edit-history/edits/<sessionId>.jsonl`。
4. 可选：`opencode plugin list` 应能看到本地插件条目（来源为上述目录）；纯 OpenCode 使用时可设置 `AI_EDIT_HISTORY_HOME` 把记录改到其他目录（OpenCode 进程需继承该环境变量；OpenChamber 扩展模式见上文说明，请使用默认路径）。
5. 纯 OpenCode 下没有界面，可直接查看 JSONL，或之后安装 OpenChamber 扩展，面板会读取同一份 journal 并回放历史记录。
6. 可选版本快照（纯 OpenCode 无设置页）：默认关闭。需要时在 `<AI_EDIT_HISTORY_HOME 或 ~/.ai-edit-history>/ui-prefs.json` 写入 `{"snapshotsEnabled": true}`（插件每次编辑异步读取该文件，修改后下一次编辑即生效；删除或设为 `false` 即关闭）。快照 blob 保存在同根目录的 `snapshots/` 下，仅之后经过插件的文本编辑会采集。

> 契约说明：插件与参考项目一致，使用 OpenCode 2.x 的 V2 设置接口 `export default { id, setup(ctx) }` 与 `ctx.tool.hook("execute.after", ...)`，不 import 任何第三方包。本机独立 OpenCode CLI 为 v2.2.0，`opencode plugin list` 支持上述目录形式；实际记录链路由模拟 `execute.after` 事件验证（见“验证结果”），未在本次任务中驱动真实模型会话。

---

## OpenChamber 安装与使用

### 安装

- 点击安装链接： [安装 AI 修改记录](openchamber://extensions/install?path=C%3A%5CUsers%5Czhongtian%5Copenchamber-extensions%5Cai-edit-history)

  原始链接：`openchamber://extensions/install?path=C%3A%5CUsers%5Czhongtian%5Copenchamber-extensions%5Cai-edit-history`

- 或在 OpenChamber 中打开 **Settings → Extensions → Add local extension（添加本地文件夹）**，选择：
  `C:\Users\zhongtian\openchamber-extensions\ai-edit-history`

### 需要你在 OpenChamber 里确认的操作

扩展会声明三项能力，安装/启用时 OpenChamber 会弹窗列出，请由你本人确认：

1. **Service（宿主服务）**：`service/main.js`，`runtime: "host"`，**不申请任何 `exec` / 网络权限**（仅本机回环 HTTP）。
2. **Panel**：侧边栏面板“AI 修改记录”（`panel/index.html`）。
3. **OpenCode Plugin**：`opencodePlugin: "plugin"`，即随扩展一起激活的 `plugin/index.js` 记录器。

我没有修改你的全局 OpenChamber / OpenCode 配置；是否安装、是否批准权限由你在界面中点击完成。若 OpenChamber 提示需要重载 OpenCode 或重新打开会话，按提示操作即可。

### 使用

- 启用后，在侧边栏打开 **AI 修改记录** 面板（扩展图标 `file-list-2`），它只显示当前会话（含其子代理）的改动。
- 记录由插件写入，面板每 5 秒轮询一次；也可点右上角“刷新”。
- 若面板一直为空：确认扩展已启用、OpenCode 插件已激活（或按上一节把 `plugin` 目录手动加入 `opencode.json` 的 `plugins`），然后新产生一次 AI 文件改动；设置页“记录位置”块会显示 service 当前使用的 journal 目录与偏好文件路径。
- 关闭或卸载 OpenChamber 扩展不会改变 journal 格式，也不会删除记录；独立配置在 `opencode.json` 里的插件会继续记录。反过来，退出 OpenCode 插件后既有 journal 仍可在面板中回放。

### 面板功能（仅 AI Edit Replay）

- **列表**：按时间 / 类型 / 文件 / 轮次分组；类型（修改/新增/其他/删除）、日期（今天/昨天/更早）、位置（全部位置/仅工程内）筛选；搜索文件或工具；按天折叠；子代理记录带胶囊（如 `general`）并归并到主会话。
- **统计与路径**：每条记录显示增删行数、时间；支持单条复制与当前清单的工程内相对/绝对路径批量复制。
- **diff 视图**：并排 / 统一、自动换行、上下文折叠、`highlight.js` 语法高亮（按需注册常见语言）。
- **Markdown 预览**：按 hunk 展示渲染后的片段，并叠加红绿块级 diff（新增/修改块标绿，删除块原位插红）。
- **按文件回放**：同一文件的多次改动合并为一项；多文件补丁按记录全部 `files` 归组（每个涉及的文件各有一张卡片），右栏按选中文件匹配对应 diff/快照。默认（`showAllRounds` 开）在右栏头部直接列出全部修改轮次时间线，点击切换；关闭后保留可搜索的单轮下拉选择器。始终只渲染选中轮次的 diff，默认最新一轮，选择按 `callId` 锚定。
- **版本（按文件）**：每个文件都有“本步 diff / 版本”页签。“版本”页签列出该文件有完整快照的版本 `v1..vN`（按时间正序），提供 `基准` / `目标` 两个版本选择器（可任选两版）、行级差异视图（并排/统一/换行/高亮）、目标版本全文与“复制此版本”按钮；在版本页签内切换轮次会把目标版本同步到该轮次。旧记录/未开启快照/采集被跳过的文件会提示“无快照”及开启方式；部分轮次有快照时会标出覆盖数量。快照只读，不会写回磁盘。
- **按轮次回放**：一个 `turnId`（或时间聚类的旧记录）为一轮，整轮全部文件合并展示；单轮超过 500 条时有保护提示。
- **键盘**：非输入状态下 `↑` / `↓` 切换多文件项或文件轮次。
- **视图状态恢复**：每个会话的筛选、分组、选中项、文件/轮次、左右滚动位置保存在内存快照并持久化到 `/pref`（`viewState:<sid>`），切换会话或面板 iframe 被回收重建后自动恢复。
- **设置页**：界面缩放 80–150%、默认 diff 视图（并排/统一）、默认换行、默认 Markdown 预览、分栏布局（详情在右/在下）、多轮修改展示（全部轮次/单轮下拉）、完整文件版本快照（“开启 / 关闭”两段式开关，默认关闭）、快照占用与“清理未引用快照”、恢复默认、记录位置（journal 目录 / 偏好文件 / 快照目录）。
- **不包含**：SVN 工作副本、Everything 检索、全局文件查看、外部程序打开、字体枚举、全文模式（快照全文仅来自显式开启后的版本记录，不读取磁盘当前文件）。

---

## 权限与安全

- **service**：仅监听 `127.0.0.1:$OPENCHAMBER_SERVICE_PORT`；每个请求（含 `/health`）校验 `Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN`，缺失 token 时拒绝启动；请求体上限 2 MB；只接受 `GET /health` 与 `POST /session-edits|/edit-bodies|/pref|/info|/snapshots|/snapshots/clear`，其余一律 404。
- **只读本地 journal 与快照**：service 不读取任意磁盘文件（无 `/read`、无 Everything、无外部打开），不启动子进程（无 `exec`），不访问外网。`/snapshots` 只按本会话家族 journal 记录引用的 64 位十六进制 sha256 读取 `<home>/snapshots/<hash>.gz`，忽略记录里的 `path`，单次最多 10 个 key，解压设置最大输出长度上限，不存在的 blob 返回 `missing: true`。写入仅限 `<home>/ui-prefs.json` 里的面板偏好（字符串 ≤ 16,000 字符，数字/布尔，键名白名单过滤）以及通过 `/snapshots/clear` 删除扩展自己的快照 blob（`gc` 只删未引用的旧 blob，`all` 清空快照目录，均不修改 journal）。
- **插件**：只向 journal 追加白名单字段，不落盘完整工具事件/工具原始输出/入参里的秘密字段；追加失败静默忽略，不影响 OpenCode。版本快照仅在用户通过设置开启 `snapshotsEnabled` 后写入 `<home>/snapshots/`，内容来自工具修改后的本地文本文件；不读取其他文件、不写回源码文件，失败静默跳过。
- **无网络**：service、插件均不发起对外请求；面板的 Markdown 渲染设置 `html: false`，禁用远程图片与链接跳转，避免本地内容触发外连。
- **manifest 无 `permissions` 块**（即不申请 `exec` / `sockets`）。

---

## 构建、检查与验证

环境：Windows、Node `v22.23.4`、npm `10.9.9`、OpenChamber `2.11.1`、`@openchamber/sdk` `2.11.1`；**本机没有 bun**，因此构建使用本地 `esbuild`，官方 `openchamber-guest-check` 通过 `scripts/guest-check.mjs` 用 Node 运行（用 esbuild 把 SDK 自带的 `scripts/check-guest.ts` 打到临时目录再执行，检查逻辑与 `bunx openchamber-guest-check` 相同，仅缺 Bun 运行时）。

```powershell
cd C:\Users\zhongtian\openchamber-extensions\ai-edit-history
npm install          # 安装依赖（含 devDependencies: esbuild、jsdom）
npm run build        # 构建 plugin/index.js、service/main.js、panel/main.js
npm run check        # 一键：构建 + 语法检查 + guest-check + 58 项测试
# 或分步：
node scripts/build.mjs all
node --check plugin/index.js
node --check service/main.js
node --check panel/main.js
node scripts/guest-check.mjs     # 等价于官方 SDK 的 check-guest.ts
npm test                         # node --test test/*.test.mjs
```

说明：官方包装器 `npx openchamber-guest-bundle` / `npx openchamber-guest-check` 的 bin 脚本需要 Bun（`bunx` 可用时可直接 `bunx openchamber-guest-check`）；等价的手工 esbuild 命令为：

```powershell
npx esbuild opencode-plugin/index.ts --bundle --outfile=plugin/index.js --format=esm --platform=node --external:node:*
npx esbuild service/main.ts --bundle --outfile=service/main.js --format=esm --platform=node --external:node:*
npx esbuild panel/main.ts --bundle --outfile=panel/main.js --format=iife --platform=browser
```

### 实际验证结果（本次运行）

| 检查 | 命令 | 结果 |
|---|---|---|
| 构建 | `npm run build` | 通过：`plugin/index.js` 16.2 KB、`service/main.js` 24.9 KB、`panel/main.js` 723.0 KB |
| 语法 | `node --check plugin/index.js` / `service/main.js` / `panel/main.js` | 三者退出码均为 0 |
| 官方包检查 | `node scripts/guest-check.mjs` | `Package is ready to add in Settings → Extensions.`（退出码 0） |
| 测试 | `npm test` | **58 项全部通过**（核心 19、插件 12、service 14、端到端 4、面板冒烟 9） |
| 产物自包含 | 检查 `plugin/index.js`、`service/main.js` 的 import | 仅 `node:` 内置模块；无 `@openchamber/sdk`、无相对/第三方 import；`panel/main.js` 为 IIFE |
| 手工 service 冒烟 | 临时 `AI_EDIT_HISTORY_HOME` 启动 `node service/main.js` 后请求 | `/health` → `{"ok":true}`；`/session-edits` 返回 `key:"c:call-1"`、`statAdd:2`、`statDel:1`、`hasDiff:true`；`/edit-bodies` `ok:true` 且带回 diff；无 token 请求返回 401 |
| 快照存储（`test/core.test.mjs`） | 采集/去重/读取/白名单校验/二进制/超限/配额/GC 保护期/clear | 相同内容只保留 1 个 blob；非法或大写 hash 返回 `null`；二进制 `binary`、超限 `too-large`、配额 `quota` 均返回 `ok:false` 不抛异常；新 blob 在保护期内不被 GC，回拨 mtime 后被清理，被引用 blob 不被 GC，`clearSnapshots` 清空目录 |
| 快照采集（`test/plugin.test.mjs`） | 默认关闭 / 开启后两轮文本修改 / 多文件补丁 / 二进制 / 绝对路径 / 无会话目录 / 文件不存在 / 内容去重 | 默认关闭不产生 `snapshots` 字段与目录；开启后每轮写入不同 hash 且可解压回原文；相对路径按 `session.location.directory` 解析；二进制与缺失文件跳过但记录照常写入；去重后 2 个内容只占 2 个 blob |
| 快照接口（`test/service.test.mjs`） | `POST /snapshots`、`POST /snapshots/clear`、`POST /info` | 按家族返回正文；缺失 blob 返回 `missing:true` 无 `content`；非法 hash 引用被忽略；未知/跨家族 key 返回 `[]`；单次最多 10 个 key；`/snapshots` GET 返回 404；`mode:"gc"` 只清未引用旧 blob（保留被引用 blob），`mode:"all"` 清空后读取变为 `missing` 且 journal 记录仍在；`/info` 反射 `snapshotsEnabled` 与占用 |
| 多轮展示与多文件归组（`test/panel.smoke.test.mjs`） | jsdom 中点击按文件分组、时间线、设置开关 | 多文件补丁的 `git-a.ts` / `git-b.ts` 各自生成文件卡片；点 `git-b.ts` 右栏显示 `newB` 而非 `files[0]` 的 diff；默认时间线 2 个轮次条目且只渲染 1 个 `.svc-file`；点第 1 轮只显示第 1 轮内容；设置页切到“单轮下拉”落盘 `showAllRounds:false` 后出现下拉选择器并可切回第 1 轮；切回“全部轮次”恢复时间线 |
| 版本对比 UI（`test/panel.smoke.test.mjs`） | app.ts 两轮快照、git-b.ts 单轮快照、notes.md 无快照 | 默认展示 `v1→v2` 行级 diff（+1 行、−0 行）；基准选 v2 显示“两个版本内容相同”；切回 v1 后“目标版本全文”与 v2 原文逐字一致；版本页签内切轮次同步切换目标版本；git-b.ts 全文为 `newB` 不串到 git-a.ts；notes.md 进入“版本”页签提示“无快照”且无版本选择器；设置页显示快照目录、`4 个去重版本` 占用，快照开关切换落盘 `snapshotsEnabled` 为 true/false |
| 插件健壮性（`test/plugin.test.mjs` + `test/core.test.mjs`） | 模拟 `session.get` 挂起不返回、`appendRecordAsync` 40 路并发与 8 MB 轮转、循环引用序列化失败 | `session.get` 约 1.5 秒超时后继续写入记录（`parentId`/标题/代理为空）；异步并发 40 条全部落盘无丢失、超过 8 MB 先轮转；非法/异常输入返回 `false` 不抛异常 |
| 端到端（`test/e2e.test.mjs`） | 模拟 `execute.after` 事件（edit / write / 孙代理 shell rm / batchWrite / 失败事件 / 无关 bash）→ 真实 `plugin/index.js` 写 journal → 真实 service HTTP 查询；再经 `/pref` 开启快照 → 真实文件编辑 → `/snapshots` 读取 | 主会话归并 4 条（孙代理正确归并），元数据无 diff/content 正文，`batchWrite` 保留原始大小写，指纹二次请求返回 `unchanged:true`，`/edit-bodies` 仅返回本家族正文，旧路由 `/svn-status`、`/find`、`/read`、`/open`、`/fonts` 等均为 404；开启后插件写入 `snapshots` 且 service 返回完整版本正文，关闭后新记录不再带 `snapshots`，`/info` 占用文件数为 1 |
| 面板运行时（`test/panel.smoke.test.mjs`） | jsdom 加载 `panel/index.html` + 真实构建的面板代码（仅把 `@openchamber/sdk` 替换为将 `serviceRequest` 转发到真实 service 的替身） | 列表从 journal 渲染 6 条记录与子代理胶囊；点击记录显示并排/统一 diff（+2/−1）；`diff --git` 多文件 diff 正确拆成两个文件并可切换（`git-a.ts` / `git-b.ts`，不合并成“未知文件”）；Markdown 预览出现 `.svc-md-add` / `.svc-md-del`；按文件分组回放同一文件 2 轮并可切换轮次；按轮次分组展示纯删除轮次清单与 diff 轮次；设置页显示 journal/快照目录并切换开关；停掉 service 后显示“读取记录失败”与 Settings → Extensions 处理提示而非“暂无改动”；全程无脚本错误 |

### 未验证 / 已知限制

- **未在真实 OpenChamber GUI 中点击安装**：按任务要求不擅自修改全局配置，安装与权限批准需要你在 OpenChamber 中操作；因此面板在真实宿主 iframe 中的视觉细节（主题配色、窄栏布局、缩放）未由本次自动化验证覆盖，逻辑层已由 jsdom 冒烟测试覆盖。
- **未驱动真实模型会话**：插件契约沿用参考项目（OpenCode 2.x `execute.after`），通过模拟事件验证；本机独立 OpenCode `v2.2.0` 的 `opencode plugin list` 已确认支持目录形式的本地插件，但未在真实模型会话里触发一次写入（避免改动用户全局 `opencode.jsonc`）。
- 为保持 service 只读 journal 与快照，本 fork 移除了原面板读取磁盘当前文件的“全文”模式；`write`/`batchWrite` 的新建内容仍以“全新增”diff 展示；“版本”页签的全文只来自开启快照后记录的历史版本。
- 版本快照是可选功能（默认关闭）：只保存每轮修改后的完整文本（v1..vN），**不保存修改前的原始 v0**；只覆盖经过插件且未被跳过的文本文件（≤512 KB、非二进制、读取成功）；相对路径在拿不到 `session.location.directory`（如 `session.get` 超时）时跳过快照。开启后插件钩子会 `await` 快照采集（受单文件 512 KB / 单条最多 20 文件上限约束），关闭时无此开销。快照不会自动写回或回滚文件。
- 快照 GC 需要扫描全部 journal 文件；journal 很大时启动 GC 或手动“清理未引用快照”会有一次性的磁盘读取开销；未引用 blob 在 10 分钟保护期内不会被自动清理。
- 没有界面时（纯 OpenCode）只能读取 JSONL 文件；没有提供独立 CLI 查看器（快照开关需手动编辑 `ui-prefs.json`）。
- 旧 journal（`~/.openchamber-svn-changes/edits/`）不会自动迁移；需要时手动复制 `*.jsonl` 到 `~/.ai-edit-history/edits/`。
- OpenChamber 的 host service 不继承宿主环境变量，扩展模式下无法通过 `AI_EDIT_HISTORY_HOME` 改变 journal 位置（固定为默认 `~/.ai-edit-history`）；该变量只对纯 OpenCode 插件以及手动启动的 service 生效。
- 插件对 `ctx.session.get` 设 1.5 秒超时：若 OpenCode 会话查询异常缓慢，超时后按“无父会话信息”写入记录（子代理记录可能不会归并到主会话，但不会拖住工具完成或丢记录）。journal 写入为异步 `fs.promises` 并按会话文件串行排队，插件钩子仍会 `await` 写入完成以保证顺序与落盘。
- 已打开的面板若仍是旧版页面，需要重新加载/重启 OpenChamber 扩展以加载新的 service 路由（`/snapshots`、`/snapshots/clear`、扩展后的 `/info`）与新版面板 UI。

---

## 许可与致谢

- 本项目基于 [laughingCavin/openchamber-svn-changes](https://github.com/laughingCavin/openchamber-svn-changes)，MIT License，原始版权 `Copyright (c) 2026 laughingCavin`。`LICENSE` 文件保留原版权声明；面板的 diff 渲染、Markdown 块级 diff 预览、轮次聚类、视图状态恢复等逻辑来自该项目的 AI Edit Replay 部分。
- 第三方依赖：`@openchamber/sdk`（面板宿主通信，仅构建时打入 panel）、`highlight.js`（语法高亮）、`markdown-it`（Markdown 渲染）、`diff`（面板版本对比的行级 diff）、`esbuild`（构建）、`jsdom`（仅测试）。
