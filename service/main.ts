// service/main.ts — AI 修改记录 OpenChamber host service。
// 只做 HTTP 壳：鉴权、请求体上限、路由分发，业务全部委托给 core。
// 不启动子进程、不访问外部网络；所有请求（含 /health）都要 Bearer token。
import http from "node:http";
import {
  clearSnapshots, findEditSnapshotRefs, gcSnapshots, getPref, journalDir, prefsFile,
  readEditBodies, readSessionEdits, readSnapshotBuffer, setPref, snapshotUsage, snapshotsDir,
} from "../core/index.js";

const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!token) {
  // 空 token 时鉴权比较对象退化为公开常量，拒绝启动
  process.stderr.write("[ai-edit-history] OPENCHAMBER_SERVICE_TOKEN 未设置，服务拒绝启动\n");
  process.exit(1);
}

const MAX_BODY_BYTES = 2_000_000; // 请求体上限 2MB
const MAX_KEYS = 500; // /edit-bodies 最多 500 个 key
const BODY_BATCH = 200; // core.readEditBodies 单次上限
const MAX_SNAPSHOT_KEYS = 10; // /snapshots 单次最多 10 个记录 key（面板实际逐个按需取）

type JsonObject = Record<string, any>;

function parseJsonObject(body: string): { ok: true; value: JsonObject } | { ok: false } {
  try {
    const parsed = JSON.parse(body || "{}");
    const value: JsonObject = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

const json = (value: unknown) => JSON.stringify(value);

// 返回 null 表示未知路由（404）
const route = async (method: string, path: string, body: string): Promise<Record<string, unknown> | null> => {
  if (path === "/health") return { ok: true };

  if (method === "POST" && path === "/session-edits") {
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId) return { error: "sessionId required" };
    const metaOnly = input.metaOnly === true;
    const expectedFp = typeof input.fingerprint === "string" ? input.fingerprint : undefined;
    const { edits, fingerprint, unchanged } = readSessionEdits(sessionId, metaOnly, expectedFp);
    if (unchanged) return { unchanged: true, fingerprint, edits: [] };
    return { sessionId, edits, fingerprint };
  }

  if (method === "POST" && path === "/edit-bodies") {
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId) return { error: "sessionId required" };
    const rawKeys = Array.isArray(input.keys) ? input.keys.slice(0, MAX_KEYS) : [];
    const keys = rawKeys.map((k: unknown) => String(k ?? "")).filter(Boolean);
    // core 单次最多 200 个 key，这里分批取并合并
    const bodies: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i += BODY_BATCH) {
      Object.assign(bodies, readEditBodies(sessionId, keys.slice(i, i + BODY_BATCH)));
    }
    return { ok: true, bodies };
  }

  if (method === "POST" && path === "/pref") {
    // 小型持久化偏好（如分栏宽度）。Body: { key, value? }
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const key = String(input.key ?? "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 120);
    if (!key) return { error: "key required" };
    try {
      if ("value" in input) {
        const v = input.value;
        // value=null 删除键；对象/数组等类型拒绝写入防膨胀
        if (v === null) {
          setPref(key, null);
          return { ok: true, value: getPref(key) ?? null };
        }
        if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") {
          if (typeof v === "string" && v.length > 16_000) return { error: "value too large" };
          setPref(key, v);
          return { ok: true, value: getPref(key) ?? null };
        }
        return { error: "unsupported value type" };
      }
      return { value: getPref(key) ?? null };
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) };
    }
  }

  if (method === "POST" && path === "/snapshots") {
    // 按记录 key 读取关联的文件版本快照内容（只允许本会话家族内记录引用的 hash）
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId) return { error: "sessionId required" };
    const rawKeys = Array.isArray(input.keys) ? input.keys.slice(0, MAX_SNAPSHOT_KEYS) : [];
    const keys = rawKeys.map((k: unknown) => String(k ?? "")).filter(Boolean);
    const refsByKey = findEditSnapshotRefs(sessionId, keys);
    // 无原型对象：key 来自请求体，避免 "__proto__"/"constructor" 命中原型链
    const snapshots: Record<string, unknown[]> = Object.create(null);
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(snapshots, key)) continue;
      const list: unknown[] = [];
      for (const ref of refsByKey[key] ?? []) {
        const buf = await readSnapshotBuffer(ref.hash);
        if (buf === null) {
          list.push({ path: ref.path, hash: ref.hash, size: ref.size, gzSize: ref.gzSize, missing: true });
        } else {
          list.push({ path: ref.path, hash: ref.hash, size: ref.size, gzSize: ref.gzSize, missing: false, content: buf.toString("utf8") });
        }
      }
      snapshots[key] = list;
    }
    return { ok: true, snapshots };
  }

  if (method === "POST" && path === "/snapshots/clear") {
    // 清理扩展自己的快照存储：mode="gc" 只删未被引用的 blob；mode="all" 清空快照目录
    const parsed = parseJsonObject(body);
    if (!parsed.ok) return { error: "bad json body" };
    const input = parsed.value;
    const mode = String(input.mode ?? "gc");
    if (mode !== "gc" && mode !== "all") return { error: "bad mode" };
    const result = mode === "all" ? await clearSnapshots() : await gcSnapshots();
    const usage = await snapshotUsage();
    return { ok: true, removed: result.removed, bytes: result.bytes, usage };
  }

  if (method === "POST" && path === "/info") {
    return {
      journalDir: journalDir(),
      prefsFile: prefsFile(),
      snapshotsDir: snapshotsDir(),
      snapshotsEnabled: getPref("snapshotsEnabled") === true,
      snapshotsUsage: await snapshotUsage(),
    };
  }

  return null;
};

const server = http
  .createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://x").pathname;
    } catch {
      res.writeHead(400).end(); // 畸形请求行：new URL 同步抛，不接住进程直接崩
      return;
    }
    if (path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let tooBig = false;
    req.on("data", (chunk: Buffer) => {
      if (tooBig) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) { tooBig = true; return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooBig) {
        res.writeHead(413, { "Content-Type": "application/json" }).end('{"error":"请求体过大"}');
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8");
      route(req.method ?? "GET", path, body).then(
        (answer) => {
          res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" }).end(json(answer ?? {}));
        },
        () => {
          res.writeHead(500, { "Content-Type": "application/json" }).end('{"error":"internal"}');
        },
      );
    });
  });

// 启动失败（如 EADDRINUSE）给出可读原因并以非零退出，避免裸崩无提示
server.on("error", (err: NodeJS.ErrnoException) => {
  const port = process.env.OPENCHAMBER_SERVICE_PORT ?? "?";
  const reason = err?.code === "EADDRINUSE"
    ? `端口 ${port} 已被占用`
    : String(err?.message ?? err);
  process.stderr.write(`[ai-edit-history] 服务启动失败：${reason}\n`);
  process.exit(1);
});

server.listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), "127.0.0.1");
