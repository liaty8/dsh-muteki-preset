/**
 * muteki-workbench 服务端：给右侧栏工作台提供 HTTP 路由。
 *
 *   GET  /api/muteki/settings  → 当前 settings.json 覆盖层（raw）
 *   POST /api/muteki/settings  → 写覆盖层（白名单过滤；orchestrator 下一次额度判定即生效）
 *   GET  /api/muteki/ledger    → 账本快照（totals/buckets/runs/costs 计数），供工作台显示
 *
 * 覆盖层文件与 orchestrator 共用 storageDir：优先 config.storageDir，
 * 其次 ~/.dsh-muteki/config.json 的 storage_dir，最后默认 artifacts 目录。
 *
 * 安全：路由声明 `auth: "anonymous"`（宿主 0.3 缺省是 "required"，要登录态 peer 才放行；
 * 桌面端转发请求虽带会话头，但本机工具/curl 没有，缺省策略会把它们也拒掉）。来源信任由宿主
 * 按 Host/Origin 判定（回环/受信 Host、同 authority Origin、非 cross-site），跨域请求再过本插件
 * 围栏（0.3 用 connection.admit()，旧宿主用 requestRejection()），被拒返回 401/403 且不触达读写。
 */
import z from "@deepseek-ai/schemastery";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const name = "muteki-workbench";

// cordis 服务必须声明 inject 才能访问；webServer 由 web 平面异步提供，
// 直接读 ctx.webServer 会拿不到（helmd 同款坑：它用 ctx.inject 等就绪）。
// connection 不进 inject 依赖：desktop 宿主不一定把它作为可 inject 服务暴露，
// 写进依赖会让整组路由永不注册；改为请求时懒读（见 route handler）。
export const inject = ["webServer"];

export const Config = z.object({
  enabled: z.boolean().default(true),
  storageDir: z.string().default("").comment("省略则读 ~/.dsh-muteki/config.json 的 storage_dir"),
});

const SETTINGS_KEYS = [
  "mode", "tier", "poolSize", "maxRunsPerHour", "burstRuns", "onQuota",
  "maxWaitMinutes", "stagnationLimit", "maxCostUsdPerHour", "maxRunsPerChallenge",
  "maxCostUsdPerChallenge", "workerUsdPerMinute", "estimateToActual", "costBasis",
  "hardCancelOnFlag", "autoOpenPane", "currency", "usdToCny", "flagAlert", "firstSolveGate", "writeup",
];

// 工作台 UI 不托管（无控件）但编排器会读的覆盖键：保存时省略=保留原值，不当作收回。
const UNMANAGED_KEYS = [
  "hardCancelOnFlag", "onQuota", "maxWaitMinutes", "workerUsdPerMinute", "estimateToActual",
];

// 数字键：UI 的 <input> 给的是字符串，resolveLimits 只认 number，写入前 coerce。
const NUMERIC_KEYS = new Set([
  "poolSize", "maxRunsPerHour", "burstRuns", "maxWaitMinutes", "stagnationLimit",
  "maxCostUsdPerHour", "maxRunsPerChallenge", "maxCostUsdPerChallenge",
  "workerUsdPerMinute", "estimateToActual", "usdToCny",
]);

// 布尔键：只有「真」值才落盘（客户端 normalize 对 false 直接省略，等价于收回开关）
const BOOLEAN_KEYS = new Set(["writeup"]);

function coerce(key, value) {
  if (NUMERIC_KEYS.has(key) && typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  if (BOOLEAN_KEYS.has(key)) {
    if (typeof value === "string") return value === "true" || value === "1";
    return value === true || value === 1;
  }
  return value;
}

function defaultStorageDir() {
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), ".dsh-muteki", "config.json"), "utf8"));
    if (typeof cfg.storage_dir === "string" && cfg.storage_dir) return cfg.storage_dir;
  } catch {
    /* 没有 config.json 就用默认 */
  }
  return join(homedir(), ".dsh-muteki", "artifacts");
}

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function readJsonBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > limit) {
        reject(Object.assign(new Error("request body exceeds 8192 bytes"), { status: 413 }));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text.trim() === "" ? {} : JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("body must be a JSON object"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

export function apply(ctx, config) {
  if (!config.enabled) return;
  const storageDir = config.storageDir || defaultStorageDir();
  mkdirSync(storageDir, { recursive: true });
  const settingsFile = join(storageDir, "settings.json");

  ctx.inject(["webServer"], (webCtx) => {
    const webServer = webCtx.webServer;
    if (!webServer?.register) return; // 无 web 平面（headless）时静默不注册
    // 宿主 0.3：register 返回 disposer，重复注册同路径会**抛错**。用 effect 托管
    // disposer——web 平面重注入时先撤旧路由再注册；路径被别的插件占用也只 warn，
    // 不让一条路由把整组注册带崩（旧宿主没有 effect 时退化为直接注册）。
    const disposers = [];
    const registerSafe = (routeDef) => {
      try {
        disposers.push(webServer.register(routeDef));
      } catch (err) {
        ctx.logger?.warn?.(
          "muteki-workbench: 注册路由 %s 失败：%s",
          routeDef.path,
          err instanceof Error ? err.message : String(err),
        );
      }
    };
    webCtx.effect?.(() => () => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose?.();
        } catch {
          /* 已失效 */
        }
      }
    });
    function route(path, handler) {
      registerSafe({
        kind: "exact",
        path,
        // 宿主 0.3 起每条路由有 auth 策略，缺省 "required"（要登录态 peer）：desktop
        // webview 没有浏览器 cookie，会把自家 UI 也 401/403 掉（实机）。声明 "anonymous"
        // 后由宿主按来源信任放行（Host 回环/受信 + 同 authority Origin + 非 cross-site），
        // 跨站与 DNS rebinding 仍被宿主 403；旧宿主忽略此字段，行为不变。
        auth: "anonymous",
        handler: async (req, res) => {
          // 安全围栏：挡的是「浏览器里别的网页」跨站调用（它们必带跨域 Origin）。
          // 工作台自身 UI 与本机工具（同源 / dsh-app / 无 Origin）放行——desktop webview
          // 没有浏览器登录态 cookie。跨域请求才问 connection，问不到就直接 403。
          const origin = req.headers?.origin || "";
          const host = req.headers?.host || "";
          // 同源放行还要求 Host 是回环地址：否则 DNS rebinding（evil.com 解析到
          // 127.0.0.1）会让 origin=host=evil.com:port 骗过 endsWith 判定，把只读围栏
          // 变成可写绕过（读 flags/账本、写 settings、清 flags.jsonl）。
          const loopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
          const local =
            !origin || origin.startsWith("dsh-app:") || (loopback && origin.endsWith("://" + host));
          if (!local) {
            // 跨域再问宿主 connection：0.3 是 admit()（返回值带 rejection 即拒绝，
            // 否则带 peer 放行）；旧宿主是 requestRejection()（返回拒绝码，undefined=放行）；
            // 两者都没有或抛异常 = 拒绝（fail closed，抛错曾被宿主 catch 成 400）。
            let deny = true;
            let code = 403;
            try {
              const connection = Reflect.get(ctx, "connection");
              if (typeof connection?.admit === "function") {
                const verdict = connection.admit(req);
                if (verdict && typeof verdict === "object" && "rejection" in verdict) {
                  code = verdict.rejection === 401 ? 401 : 403;
                } else {
                  deny = false;
                }
              } else if (typeof connection?.requestRejection === "function") {
                const rejection = connection.requestRejection(req);
                if (rejection === undefined) deny = false;
                else code = rejection === 401 ? 401 : 403;
              }
            } catch {
              deny = true;
              code = 403;
            }
            if (deny) {
              res.statusCode = code;
              res.end();
              return;
            }
          }
          res.setHeader("content-type", "application/json");
          try {
            const data = await handler(req);
            res.statusCode = 200;
            res.end(JSON.stringify({ ok: true, data }));
          } catch (err) {
            res.statusCode = err?.status || 500;
            res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          }
        },
      });
    }

    route("/api/muteki/settings", async (req) => {
      if (req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw Object.assign(new Error("settings must be a JSON object"), { status: 400 });
        }
        const next = {};
        for (const key of SETTINGS_KEYS) {
          if (body[key] !== undefined && body[key] !== null && body[key] !== "") next[key] = coerce(key, body[key]);
        }
        // 工作台 UI 没有控件的覆盖键：POST 省略它们不等于「收回」，而是「不动」——
        // 否则点一次保存就静默丢掉手工设的 hardCancelOnFlag / onQuota 等（UI 还显示已同步）。
        // UI 托管的键仍是省略=收回的 replace 语义（flagAlert off、数值清空=follow）。
        const existing = readJsonSafe(settingsFile) || {};
        for (const key of UNMANAGED_KEYS) {
          if (key in next) continue;
          const prev = existing[key];
          if (prev !== undefined && prev !== null && prev !== "") next[key] = coerce(key, prev);
        }
        writeFileSync(settingsFile, JSON.stringify(next, null, 2) + "\n", "utf8");
        return { settings: next, file: settingsFile };
      }
      return { settings: readJsonSafe(settingsFile) || {}, file: settingsFile };
    });

    route("/api/muteki/ledger", () => {
      const totals = readJsonSafe(join(storageDir, "totals.json")) || {};
      const buckets = readJsonSafe(join(storageDir, "buckets.json")) || {};
      const runs = readJsonSafe(join(storageDir, "runs.json"));
      const costs = readJsonSafe(join(storageDir, "costs.json"));
      return {
        storageDir,
        totals,
        buckets,
        runsCount: Array.isArray(runs) ? runs.length : 0,
        costsCount: Array.isArray(costs) ? costs.length : 0,
      };
    });

    // 首解即报：orchestrator 检测到新 flag 即追加 flags.jsonl；这里读尾部供工作台横幅
    // 即时显示 flag 值（不用等主会话收束、不用人工点子代理）。
    // kind=flag-status 行是「已贴横幅的旗标被平台判错」的状态更新：合并进对应旗标行
    // （按 challenge+value），不单独占横幅条目；rejected 由客户端灰显「平台判错」。
    route("/api/muteki/flags", () => {
      let lines = [];
      try {
        lines = readFileSync(join(storageDir, "flags.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      } catch {
        /* 还没有 flag 留痕 */
      }
      const rows = [];
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (row && typeof row === "object") rows.push(row);
        } catch {
          /* 坏行跳过 */
        }
      }
      const keyOf = (r) => (r.challenge || "") + "|" + (r.value || "");
      const statusOf = new Map();
      for (const r of rows) {
        if (r.kind === "flag-status" && r.value) statusOf.set(keyOf(r), r.status);
      }
      const flags = rows
        .filter((r) => r.kind !== "flag-status" && r.value)
        .slice(-20)
        .map((r) => ({ ...r, status: statusOf.get(keyOf(r)) || r.status || "candidate" }));
      return { flags: flags.reverse() };
    });

    // 删除单条旗标留痕（仅 flags.jsonl，不碰黑板 flag）。按 ts+challenge+value 精确匹配。
    route("/api/muteki/flags/delete", async (req) => {
      if (req.method !== "POST") throw Object.assign(new Error("method not allowed"), { status: 405 });
      const body = await readJsonBody(req);
      const file = join(storageDir, "flags.jsonl");
      let lines = [];
      try {
        lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
      } catch {
        return { removed: 0 };
      }
      const kept = [];
      let removed = 0;
      for (const line of lines) {
        let row = null;
        try { row = JSON.parse(line); } catch { /* 坏行保留原样 */ }
        const hit = row && row.ts === body.ts && row.value === body.value && (row.challenge || "") === (body.challenge || "");
        if (hit) removed += 1;
        else kept.push(line);
      }
      writeFileSync(file, kept.length ? kept.join("\n") + "\n" : "", "utf8");
      return { removed };
    });

    // 清空全部旗标留痕（仅 flags.jsonl，不碰黑板 flag）。
    route("/api/muteki/flags/clear", async (req) => {
      if (req.method !== "POST") throw Object.assign(new Error("method not allowed"), { status: 405 });
      await readJsonBody(req);
      writeFileSync(join(storageDir, "flags.jsonl"), "", "utf8");
      return { cleared: true };
    });
  });
}

export default { name, Config, apply };