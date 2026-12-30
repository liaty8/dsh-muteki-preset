/**
 * muteki-orchestrator — Muteki 蜂群预设的程序化派单层。
 *
 * 挂在 preset-muteki 的 plugins 数组里（agent scope），因此：
 *   - 工具对使用该预设的会话可见；
 *   - execute 收到的 exec.agent 就是调用者本人，能通过 subagents 的
 *     "exact live parent agent" 校验。
 *
 * 提供：
 *   1. muteki_dispatch 工具：认领 lane（可选）→ startActivation 起子代理；
 *   2. muteki_tick 工具：从黑板任务队列取 open 任务，原子认领后批量派单；
 *   3. muteki_run 工具：自动循环 tick，等子代理完成、发现 flag 即停止调度；
 *   4. 子代理生命周期记账（subagents.jsonl）；
 *   5. 额度闸门：派单令牌桶（buckets.json，容量=突发、按小时回填）+ 每小时成本（costs.json）
 *      + 整题累计总闸（totals.json），按 mode（attended 人主导 / unattended 无人值守）取预设，
 *      显式 config 优先；attended 下令牌不足可等待（onQuota）或显式越过（override_quota，留痕）；
 *   6. muteki_cli 工具：用本地 Claude Code CLI（config-worker 干净配置）跑异构 Step。
 */
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { spawnSync, execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const name = "muteki-orchestrator";

export const inject = ["tools"];

export const PRESETS = {
  // attended：人坐在屏幕前主导做题，额度放宽（硬题需要几十上百个 Step），
  //           开局给一大桶突发额度，令牌不够时愿意等一会儿而不是直接停。
  // unattended：无人值守 / 定时任务，额度收紧、不给突发、绝不自作主张等待。
  attended: {
    runsPerHour: 40, costPerHour: 15, runsPerChallenge: 300, costPerChallenge: 50,
    burstRuns: 60, onQuota: "wait", maxWaitMinutes: 10, stagnationLimit: 5,
  },
  unattended: {
    runsPerHour: 12, costPerHour: 5, runsPerChallenge: 100, costPerChallenge: 15,
    burstRuns: 12, onQuota: "stop", maxWaitMinutes: 0, stagnationLimit: 3,
  },
  // bulk：靶场/批量模式。整批题共用一个 challenge，完成驱动池并行求解，
  //       不设停滞熔断、不做全局首解 cancel（flag 按题归属）。数值按 tier 取。
  bulk: { onQuota: "wait", maxWaitMinutes: 5, stagnationLimit: 0 },
};

/** bulk 三档：并发池 / 令牌 / 成本墙。显式 config 仍可覆盖每一项。 */
export const BULK_TIERS = {
  lite: {
    poolSize: 4, runsPerHour: 60, costPerHour: 10, burstRuns: 60,
    runsPerChallenge: 600, costPerChallenge: 30,
  },
  standard: {
    poolSize: 8, runsPerHour: 120, costPerHour: 25, burstRuns: 120,
    runsPerChallenge: 1200, costPerChallenge: 80,
  },
  max: {
    poolSize: 16, runsPerHour: 240, costPerHour: 60, burstRuns: 240,
    runsPerChallenge: 2400, costPerChallenge: 200,
  },
};

/** 显式 config 优先于 mode 预设；缺失/非法值回落到预设。导出供测试与文档核对。 */
export const resolveLimits = (config) => {
  const mode = PRESETS[config?.mode] ? config.mode : "attended";
  const tier = BULK_TIERS[config?.tier] ? config.tier : "standard";
  const preset = mode === "bulk" ? { ...PRESETS.bulk, ...BULK_TIERS[tier] } : PRESETS[mode];
  const pick = (value, fallback) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
  const pickNonNeg = (value, fallback) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  const onQuota = config?.onQuota === "wait" || config?.onQuota === "stop" ? config.onQuota : preset.onQuota;
  return {
    mode,
    tier,
    poolSize: Math.min(32, pick(config?.poolSize, preset.poolSize ?? 3)),
    runsPerHour: pick(config?.maxRunsPerHour, preset.runsPerHour),
    costPerHour: pick(config?.maxCostUsdPerHour, preset.costPerHour),
    runsPerChallenge: pick(config?.maxRunsPerChallenge, preset.runsPerChallenge),
    costPerChallenge: pick(config?.maxCostUsdPerChallenge, preset.costPerChallenge),
    burstRuns: pick(config?.burstRuns, preset.burstRuns),
    onQuota,
    maxWaitMinutes: pickNonNeg(config?.maxWaitMinutes, preset.maxWaitMinutes),
    stagnationLimit: pickNonNeg(config?.stagnationLimit, preset.stagnationLimit),
  };
};

export const Config = z.object({
  python: z.string().default("").comment("省略回落 ~/.dsh-muteki/config.json 的 python，再回落 python"),
  boardPy: z.string().default("").comment("省略回落 config.json 的 board_py，再回落 ~/.dsh-muteki/board.py"),
  storageDir: z.string().default("").comment("省略回落 config.json 的 storage_dir，再回落 ~/.dsh-muteki/artifacts"),
  mode: z
    .union([z.const("attended"), z.const("unattended"), z.const("bulk")])
    .default("attended")
    .comment("attended=人主导单题攻坚（额度宽、给突发、可等待）；unattended=无人值守/定时任务（额度紧、不等待）；bulk=靶场批量（完成驱动并发池，按 tier 取额度）"),
  tier: z
    .union([z.const("lite"), z.const("standard"), z.const("max")])
    .default("standard")
    .comment("bulk 模式档位：lite 池4/60次h/$10h；standard 池8/120次h/$25h；max 池16/240次h/$60h。仅 bulk 生效"),
  poolSize: z
    .number()
    .step(1)
    .min(1)
    .max(32)
    .comment("bulk 并发池上限（同时活跃 worker 数）；省略按 tier（4/8/16）。宿主自身的活跃子代理上限仍然生效"),
  maxRunsPerHour: z
    .number()
    .step(1)
    .min(1)
    .comment("派单令牌的每小时回填速率；省略则用 mode 预设（attended 40 / unattended 12）"),
  burstRuns: z
    .number()
    .step(1)
    .min(1)
    .comment("令牌桶容量=开局可一次性派多少单；省略则用 mode 预设（attended 60 / unattended 12）"),
  onQuota: z
    .union([z.const("wait"), z.const("stop")])
    .comment("muteki_run 令牌不足时：wait=等回填（最多 maxWaitMinutes）；stop=立即停。省略按 mode（attended wait / unattended stop）"),
  maxWaitMinutes: z
    .number()
    .min(0)
    .comment("onQuota=wait 时单次最长等待分钟数；省略按 mode（attended 10 / unattended 0）"),
  stagnationLimit: z
    .number()
    .step(1)
    .min(0)
    .comment("连续多少轮没有新增带证据 fact / flag 就停并写复核意见；0=关闭。省略按 mode（attended 5 / unattended 3）"),
  workerUsdPerMinute: z
    .number()
    .min(0)
    .comment("DSH 子代理每分钟估算成本（Anthropic 标价口径），默认 0.1；0=不估 worker 成本。subagent/end 不带 usage，只能按墙钟估"),
  estimateToActual: z
    .number()
    .comment("估算口径 → 真实账单口径的换算系数，默认 0.1（接 DeepSeek 后端时约 1/10）"),
  costBasis: z
    .union([z.const("estimate"), z.const("actual")])
    .default("estimate")
    .comment("成本闸门用哪个口径：estimate=Anthropic 标价估算（默认）；actual=估算×estimateToActual（此时应把上限调低约 10 倍）"),
  maxCostUsdPerHour: z
    .number()
    .comment("每题每小时成本上限（美元，估算口径）；省略则用 mode 预设（attended 15 / unattended 5）"),
  maxRunsPerChallenge: z
    .number()
    .step(1)
    .min(1)
    .comment("整题累计派单总闸（不随小时重置）；省略则用 mode 预设（attended 300 / unattended 100）"),
  maxCostUsdPerChallenge: z
    .number()
    .comment("整题累计成本总闸（美元，不随小时重置）；省略则用 mode 预设（attended 50 / unattended 15）"),
  hardCancelOnFlag: z.boolean().default(true),
  flagAlert: z
    .boolean()
    .default(false)
    .comment("首解即报（抢速度）：新 flag 落账 flags.jsonl 供工作台横幅即时显示；attended 同时把 flag 探测加密到 1s 并在返回里提示主会话跳过 review 直接报 flag"),
  firstSolveGate: z
    .string()
    .default("evidence")
    .comment("首解门槛：evidence=带证据或已提交/已确认才算首解（防 worker 编造假旗）；accepted=只认平台确认（防靶场诱饵）；any=旧行为任何新 flag 都算。rejected 在三档下都不算首解；非法值回落 evidence"),
  writeup: z
    .boolean()
    .default(false)
    .comment("Writeup 录制：开启后 worker 提示词追加『关键步骤截图 + 人话说明』要求（截图优先 DSH 电脑操控 cua_run_code，退回 ego 浏览器 / chrome-use），用 board.py writeup add 记入时间线；收尾 board.py writeup build 拼成带图 Word 题解 writeup-<题>.docx（截图内嵌、正文四号；--format md 出 Markdown）。bulk 批量模式共用题名，不追加"),
  workerPreset: z
    .string()
    .default("muteki-worker")
    .comment("解题 worker 子预设 id（DSH 0.4 spawn agentPreset）；省略默认 muteki-worker；置空则 worker 继承主预设"),
  writeupPreset: z
    .string()
    .default("muteki-writeup")
    .comment("writeup 录制 worker 子预设 id；省略默认 muteki-writeup；置空则继承主预设"),
  tokenUsdPerMillionInput: z
    .number()
    .min(0)
    .comment("真实 token 计费（实际口径 美元/百万 tokens）：未缓存输入，默认 0.28（DeepSeek 公开价近似）"),
  tokenUsdPerMillionOutput: z
    .number()
    .min(0)
    .comment("真实 token 计费：输出，默认 0.42"),
  tokenUsdPerMillionCacheRead: z
    .number()
    .min(0)
    .comment("真实 token 计费：缓存命中读取，默认 0.028"),
  tokenUsdPerMillionCacheWrite: z
    .number()
    .min(0)
    .comment("真实 token 计费：缓存写入，默认 0.28"),
  claudeBin: z.string().default("claude"),
  claudeConfigDir: z.string().default(""),
  enabled: z.boolean().default(true),
});

const HOUR = 3600_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 安装配置（install.ps1 / muteki-preset bootstrap 写入）；读不到返回空对象。 */
export function readInstallConfig(file = join(homedir(), ".dsh-muteki", "config.json")) {
  try {
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    return cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg : {};
  } catch {
    return {};
  }
}

/**
 * 路径字段解析：显式 config > ~/.dsh-muteki/config.json > 内置默认。
 * 手动安装的 patch 三个字段都显式给值，行为不变；market bundle 的 patch
 * 不带路径（装进 node_modules 后无法预知本机路径），全靠这层回落。
 */
export function resolvePaths(config, cfg = readInstallConfig()) {
  const str = (v) => (typeof v === "string" && v.trim() !== "" ? v : "");
  return {
    ...config,
    python: str(config.python) || str(cfg.python) || "python",
    boardPy: str(config.boardPy) || str(cfg.board_py) || join(homedir(), ".dsh-muteki", "board.py"),
    storageDir: str(config.storageDir) || str(cfg.storage_dir) || join(homedir(), ".dsh-muteki", "artifacts"),
  };
}

export function apply(ctx, config) {
  if (!config.enabled) return;
  config = resolvePaths(config);

  /** 把模板里的 {{PYTHON}} / {{BOARD}} / {{STORAGE}} 替换成本机配置。 */
  const fillCmd = (text) =>
    String(text)
      .replaceAll("{{PYTHON}}", config.python || "python")
      .replaceAll("{{BOARD}}", config.boardPy || "board.py")
      .replaceAll("{{STORAGE}}", config.storageDir);

  const runsFile = join(config.storageDir, "runs.json");
  const subagentLog = join(config.storageDir, "subagents.jsonl");
  const flagsFile = join(config.storageDir, "flags.jsonl");
  const watchFile = join(config.storageDir, "watch.jsonl");
  mkdirSync(config.storageDir, { recursive: true });

  // ── 工作台运行时覆盖层（settings.json）─────────────────────────────────
  // muteki-workbench 工作台经 HTTP 写这个文件；优先级高于 patch config，
  // 改档/改墙在下一次额度判定即生效，不用重启 DSH。省略字段回落 patch config。
  const SETTINGS_KEYS = [
    "mode", "tier", "poolSize", "maxRunsPerHour", "burstRuns", "onQuota",
    "maxWaitMinutes", "stagnationLimit", "maxCostUsdPerHour", "maxRunsPerChallenge",
    "maxCostUsdPerChallenge", "workerUsdPerMinute", "estimateToActual", "costBasis",
    "hardCancelOnFlag", "flagAlert", "firstSolveGate", "writeup",
  ];
  const settingsFile = join(config.storageDir, "settings.json");
  // 数字键容错：工作台 <input> 可能写字符串，resolveLimits 只认 number，读时 coerce。
  const SETTINGS_NUMERIC = new Set([
    "poolSize", "maxRunsPerHour", "burstRuns", "maxWaitMinutes", "stagnationLimit",
    "maxCostUsdPerHour", "maxRunsPerChallenge", "maxCostUsdPerChallenge",
    "workerUsdPerMinute", "estimateToActual",
  ]);
  let settingsCache = { mtime: -1, value: {} };
  const settingsOverride = () => {
    try {
      const ms = statSync(settingsFile).mtimeMs;
      if (ms !== settingsCache.mtime) {
        const raw = JSON.parse(readFileSync(settingsFile, "utf8"));
        const value = {};
        for (const key of SETTINGS_KEYS) {
          if (raw && raw[key] !== undefined && raw[key] !== null) {
            let v = raw[key];
            if (SETTINGS_NUMERIC.has(key) && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) v = Number(v);
            value[key] = v;
          }
        }
        settingsCache = { mtime: ms, value };
      }
    } catch (err) {
      // 文件被删=收回覆盖；读坏=沿用上一次已知好的值
      if (err && err.code === "ENOENT") settingsCache = { mtime: -1, value: {} };
    }
    return settingsCache.value;
  };
  const cfg = () => ({ ...config, ...settingsOverride() });

  const readRuns = () => {
    try {
      const parsed = JSON.parse(readFileSync(runsFile, "utf8"));
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((x) => (typeof x === "number" ? { ts: x, challenge: "" } : x))
        .filter((x) => x && typeof x.ts === "number");
    } catch {
      return [];
    }
  };
  // 额度按「题」独立：只统计当前题最近一小时内的派单，其他题的记录不占本题额度。
  const recentRuns = (challenge) =>
    readRuns().filter((x) => Date.now() - x.ts < HOUR && x.challenge === (challenge ?? ""));
  const recordRun = (challenge) => {
    // 保留 24h 内所有题的记录，切回旧题时额度仍连续；只清理过期项。
    const runs = readRuns().filter((x) => Date.now() - x.ts < 24 * HOUR);
    runs.push({ ts: Date.now(), challenge: challenge ?? "" });
    try {
      writeFileSync(runsFile, JSON.stringify(runs), "utf8");
    } catch {
      /* 账本写不进去不影响派单 */
    }
    bumpTotals(challenge, { runs: 1 });
    consumeToken(challenge);
  };

  // ── 成本记账（两种口径并存，闸门按 costBasis 选一种）─────────────────────
  // usdEstimate：Anthropic 标价口径的估算。CLI 上报的 total_cost_usd 就是这个口径；
  //              DSH 0.2.2-rc.3 的 subagent/end 只带 runInfo + stopReason + lastAssistantMessage，
  //              **没有 token usage**（已核对 dsh-subagent / dsh-llm 的类型定义），
  //              所以 worker 只能按墙钟时间 × workerUsdPerMinute 估，并如实标 basis。
  // usdActual：  估算 × estimateToActual（接 DeepSeek 后端约 0.1），用来表达真实账单口径。
  // 老账本只有 usd 字段 → 回落读 usd 并按当前口径换算，不丢历史。
  const costsFile = join(config.storageDir, "costs.json");
  const readCosts = () => {
    try {
      const parsed = JSON.parse(readFileSync(costsFile, "utf8"));
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((x) => (x && typeof x.ts === "number" ? { ...x, challenge: x.challenge ?? "" } : null))
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  const recentCosts = (challenge) =>
    readCosts().filter((x) => Date.now() - x.ts < HOUR && x.challenge === (challenge ?? ""));
  const estimateToActual = () => {
    const value = Number(cfg().estimateToActual);
    return Number.isFinite(value) && value > 0 ? value : 0.1;
  };
  const costField = () => (cfg().costBasis === "actual" ? "usdActual" : "usdEstimate");
  const entryUsd = (row) => {
    const direct = Number(row?.[costField()]);
    if (Number.isFinite(direct) && direct > 0) return direct;
    const legacy = Number(row?.usd);
    if (!Number.isFinite(legacy) || legacy <= 0) return 0;
    return cfg().costBasis === "actual" ? legacy * estimateToActual() : legacy;
  };
  const totalCost = (challenge) =>
    recentCosts(challenge).reduce((sum, x) => sum + entryUsd(x), 0);
  const recordCost = (usdEstimate, engine, challenge, extra = {}) => {
    const estimateIn = Number(usdEstimate) || 0;
    const actualIn = Number(extra.actualUsd);
    const hasActual = Number.isFinite(actualIn) && actualIn > 0;
    if (estimateIn <= 0 && !hasActual) return;
    const estimate = estimateIn > 0 ? estimateIn : actualIn / estimateToActual();
    const actual = hasActual ? Number(actualIn.toFixed(6)) : Number((estimate * estimateToActual()).toFixed(6));
    try {
      const all = readCosts().filter((x) => Date.now() - x.ts < 24 * HOUR);
      all.push({
        ts: Date.now(),
        usd: estimate,
        usdEstimate: estimate,
        usdActual: actual,
        basis: extra.basis || "estimate",
        engine,
        challenge: challenge ?? "",
        ...(extra.ms ? { ms: extra.ms } : {}),
        ...(extra.tokens ? { tokens: extra.tokens } : {}),
      });
      writeFileSync(costsFile, JSON.stringify(all), "utf8");
    } catch {
      /* 记账失败不影响结果 */
    }
    bumpTotals(challenge, { usdEstimate: estimate, usdActual: actual });
  };

  // ── 真实 token 计量（DSH 0.4）─────────────────────────────────────────────
  // 0.4 的 subagent/end 仍不带 usage，但 token-meter 注册了会话投影 tokenUsage
  // （uncachedInputTokens、outputTokens、cacheReadTokens、cacheWriteTokens，整段 session 累计）。
  // subagent/start 时先抓住子会话对象，end 时读它的投影；有真实 token 就按 token 计费
  // （写题 worker 等首解的空等不再按墙钟虚高），没有则回落墙钟估算。
  const workerSessions = new Map();
  const tokenRate = (key, fallback) => {
    const v = Number(cfg()[key]);
    return Number.isFinite(v) && v >= 0 ? v : fallback;
  };
  const tokenCostUsd = (tokens) =>
    (Number(tokens?.input || 0) * tokenRate("tokenUsdPerMillionInput", 0.28) +
      Number(tokens?.output || 0) * tokenRate("tokenUsdPerMillionOutput", 0.42) +
      Number(tokens?.cacheRead || 0) * tokenRate("tokenUsdPerMillionCacheRead", 0.028) +
      Number(tokens?.cacheWrite || 0) * tokenRate("tokenUsdPerMillionCacheWrite", 0.28)) /
    1_000_000;
  const readWorkerTokenUsage = (childId) => {
    try {
      const session = workerSessions.get(childId);
      const projections = ctx.get("sessionProjections");
      if (!session || !projections || typeof projections.getProjections !== "function") return null;
      const snap = projections.getProjections(session, ["tokenUsage"]);
      const u = snap?.values?.tokenUsage;
      if (!u) return null;
      const tokens = {
        input: Number(u.uncachedInputTokens) || 0,
        output: Number(u.outputTokens) || 0,
        cacheRead: Number(u.cacheReadTokens) || 0,
        cacheWrite: Number(u.cacheWriteTokens) || 0,
      };
      return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite > 0 ? tokens : null;
    } catch {
      return null;
    }
  };

  // ── 整题累计总闸（totals.json）──────────────────────────────────────────
  // runs.json / costs.json 只保留 24h（供滚动小时窗口用）。整题总闸要跨小时累计，
  // 所以另记一份不清理的 totals：每小时上限防的是「短时间失控」，整题总闸防的是
  // 「一道题连打八小时把预算烧穿」——后者以前没有任何东西拦得住。
  const totalsFile = join(config.storageDir, "totals.json");
  const readTotals = () => {
    try {
      const parsed = JSON.parse(readFileSync(totalsFile, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const totalsFor = (challenge) => {
    const row = readTotals()[challenge ?? ""] || {};
    const legacy = Number(row.usd) || 0;
    return {
      runs: Number(row.runs) || 0,
      usdEstimate: Number(row.usdEstimate ?? legacy) || 0,
      usdActual: Number(row.usdActual ?? legacy * estimateToActual()) || 0,
    };
  };
  const bumpTotals = (challenge, delta) => {
    try {
      const all = readTotals();
      const key = challenge ?? "";
      const cur = all[key] || {};
      const legacy = Number(cur.usd) || 0;
      const estimate = (Number(cur.usdEstimate ?? legacy) || 0) + (delta.usdEstimate || 0);
      const actual =
        (Number(cur.usdActual ?? legacy * estimateToActual()) || 0) + (delta.usdActual || 0);
      all[key] = {
        runs: (Number(cur.runs) || 0) + (delta.runs || 0),
        usd: Number(estimate.toFixed(6)),
        usdEstimate: Number(estimate.toFixed(6)),
        usdActual: Number(actual.toFixed(6)),
        since: cur.since || Date.now(),
        updated: Date.now(),
      };
      mkdirSync(config.storageDir, { recursive: true });
      writeFileSync(totalsFile, JSON.stringify(all), "utf8");
    } catch {
      /* 记账失败不影响派单 */
    }
  };

  // ── 令牌桶（buckets.json）──────────────────────────────────────────────
  // 滚动小时窗口是「悬崖」：打满上限后最坏要干等 60 分钟才腾出 1 个额度。
  // 令牌桶把速率限制变成「容量 + 回填」：开局能一次性派 burstRuns 个，把 recon
  // 与第一轮 exp 全铺出去，之后按 runsPerHour 持续供给，没有悬崖。
  const bucketsFile = join(config.storageDir, "buckets.json");
  const readBuckets = () => {
    try {
      const parsed = JSON.parse(readFileSync(bucketsFile, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  const bucketFor = (challenge) => {
    const limits = resolveLimits(cfg());
    const row = readBuckets()[challenge ?? ""] || {};
    const capacity = limits.burstRuns;
    const stored =
      typeof row.tokens === "number" && Number.isFinite(row.tokens) ? row.tokens : capacity;
    const updated = Number(row.updated) || Date.now();
    const elapsed = Math.max(0, Date.now() - updated);
    const tokens = Math.min(capacity, stored + (elapsed / HOUR) * limits.runsPerHour);
    return { tokens, capacity, refillPerHour: limits.runsPerHour };
  };
  const saveBucket = (challenge, tokens) => {
    try {
      const all = readBuckets();
      all[challenge ?? ""] = { tokens: Number(tokens.toFixed(6)), updated: Date.now() };
      mkdirSync(config.storageDir, { recursive: true });
      writeFileSync(bucketsFile, JSON.stringify(all), "utf8");
    } catch {
      /* 记账失败不影响派单 */
    }
  };
  const consumeToken = (challenge) => {
    const bucket = bucketFor(challenge);
    saveBucket(challenge, Math.max(0, bucket.tokens - 1));
  };
  /** 还差多少毫秒才回填出 need 个令牌（0 = 现在就够）。 */
  const tokenWaitMs = (challenge, need = 1) => {
    const bucket = bucketFor(challenge);
    if (bucket.tokens >= need) return 0;
    return Math.ceil(((need - bucket.tokens) / bucket.refillPerHour) * HOUR);
  };

  const LIMIT_LABELS = {
    tokens: "派单令牌",
    costPerHour: "每小时成本($)",
    runsPerChallenge: "整题累计派单",
    costPerChallenge: "整题累计成本($)",
  };

  /** 统一额度判定：dispatch / tick / run / cli 四个闸门都用它，避免口径分叉。 */
  const quotaState = (challenge) => {
    const limits = resolveLimits(cfg());
    const bucket = bucketFor(challenge);
    const runsHour = recentRuns(challenge).length;
    const costHour = totalCost(challenge);
    const totals = totalsFor(challenge);
    const costTotal = cfg().costBasis === "actual" ? totals.usdActual : totals.usdEstimate;
    const hits = [];
    if (bucket.tokens < 1) {
      hits.push({
        limit: "tokens",
        used: Number(bucket.tokens.toFixed(2)),
        cap: bucket.capacity,
        waitMs: tokenWaitMs(challenge),
      });
    }
    if (costHour >= limits.costPerHour) {
      hits.push({ limit: "costPerHour", used: Number(costHour.toFixed(4)), cap: limits.costPerHour });
    }
    if (totals.runs >= limits.runsPerChallenge) {
      hits.push({ limit: "runsPerChallenge", used: totals.runs, cap: limits.runsPerChallenge });
    }
    if (costTotal >= limits.costPerChallenge) {
      hits.push({ limit: "costPerChallenge", used: Number(costTotal.toFixed(4)), cap: limits.costPerChallenge });
    }
    return {
      ok: hits.length === 0,
      hits,
      limits,
      bucket,
      runsHour,
      costHour,
      runsTotal: totals.runs,
      costTotal,
    };
  };

  const quotaSummary = (state) => ({
    mode: state.limits.mode,
    costBasis: cfg().costBasis === "actual" ? "actual" : "estimate",
    tokens: Number(state.bucket.tokens.toFixed(2)),
    burstRuns: state.bucket.capacity,
    runsPerHour: state.limits.runsPerHour,
    onQuota: state.limits.onQuota,
    maxWaitMinutes: state.limits.maxWaitMinutes,
    runsHour: state.runsHour,
    runsTotal: state.runsTotal,
    runsPerChallenge: state.limits.runsPerChallenge,
    costHour: Number(state.costHour.toFixed(4)),
    costPerHour: state.limits.costPerHour,
    costTotal: Number(state.costTotal.toFixed(4)),
    costPerChallenge: state.limits.costPerChallenge,
    limitHit: state.hits.map((hit) => hit.limit).join(","),
  });

  const quotaMessage = (challenge, state) => {
    const parts = state.hits.map((hit) =>
      hit.limit === "tokens"
        ? `派单令牌 ${hit.used}/${hit.cap}（按 ${state.limits.runsPerHour} 次/小时回填，约 ` +
          `${Math.max(1, Math.ceil((hit.waitMs || 0) / 60000))} 分钟后有 1 个）`
        : `${LIMIT_LABELS[hit.limit]} ${hit.used}/${hit.cap}`,
    );
    const tokens = state.hits.some((hit) => hit.limit === "tokens");
    const hourly = state.hits.some((hit) => hit.limit === "costPerHour");
    const total = state.hits.some((hit) => hit.limit.endsWith("PerChallenge"));
    return (
      `额度已用尽（题 ${challenge}，模式 ${state.limits.mode}）：${parts.join("；")}。` +
      (tokens
        ? "令牌会持续回填：muteki_run 在 onQuota=wait 时会自动等；手动派单可带 override_quota=true 越过本轮速率限制（仅 attended）。"
        : "") +
      (hourly ? "每小时成本上限等窗口滚动就会恢复。" : "") +
      (total
        ? "整题总闸不随时间恢复、也不能被 override_quota 越过：换一道新题（不继承本题额度），或在配置里提高 maxRunsPerChallenge / maxCostUsdPerChallenge。"
        : "")
    );
  };

  const quotaSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string" },
      costBasis: { type: "string" },
      tokens: { type: "number" },
      burstRuns: { type: "number" },
      runsPerHour: { type: "number" },
      onQuota: { type: "string" },
      maxWaitMinutes: { type: "number" },
      runsHour: { type: "number" },
      runsTotal: { type: "number" },
      runsPerChallenge: { type: "number" },
      costHour: { type: "number" },
      costPerHour: { type: "number" },
      costTotal: { type: "number" },
      costPerChallenge: { type: "number" },
      limitHit: { type: "string" },
    },
  };

  /**
   * 人工授权留痕：黑板写一条 observation（无证据，不算事实）+ 一行账本。
   * **只要人显式表了态就留痕**，不管这次授权是否真的放宽了限制、是否被拒——
   * 否则「令牌本来就够」时 override_quota 是静默 no-op，人在黑板上看不到自己的授权。
   */
  const logOverride = (challenge, cwd, reason, info = {}, bo = {}) => {
    const allowed = info.allowed !== false;
    const needed = info.needed === true;
    const title = allowed ? "额度越过（人工授权）" : "额度越过被拒（人工授权尝试）";
    const detail = allowed
      ? needed
        ? "已越过本轮派单速率限制。"
        : "本轮令牌充足，未实际放宽任何限制，仅记录这次人工授权。"
      : info.blockedBy === "mode"
        ? "未生效：当前 mode 不是 attended，无人值守不允许越过额度。"
        : `未生效：撞上 ${info.blockedBy || "成本/整题总闸"}，钱的闸不可越过。`;
    try {
      runBoard(
        ["fact", title, `题 ${challenge} 显式 override_quota：${reason}。${detail}成本与整题总闸始终生效。`],
        cwd,
        { ...bo, challenge },
      );
    } catch {
      /* 留痕失败不阻断派单 */
    }
    try {
      mkdirSync(config.storageDir, { recursive: true });
      appendFileSync(
        join(config.storageDir, "overrides.jsonl"),
        JSON.stringify({
          ts: Date.now(),
          challenge: challenge ?? "",
          reason,
          allowed,
          needed,
          blockedBy: info.blockedBy || "",
        }) + "\n",
        "utf8",
      );
    } catch {
      /* 同上 */
    }
  };

  /**
   * 取额度；令牌不足时按 onQuota 决定等还是停（只有 allowWait=true 的调用方会等）。
   * 只有「派单令牌」这一条可等待 / 可越过；成本与整题总闸是钱的闸，绝不放宽。
   */
  const ensureQuota = async (challenge, args, exec, cwd, allowWait = false, bo = {}) => {
    let state = quotaState(challenge);
    const onlyTokens = state.hits.every((hit) => hit.limit === "tokens");
    const idle = { state, waitedMs: 0, overridden: false, rateBypassed: false, overrideRequested: false, overrideNote: "" };

    if (args?.override_quota === true) {
      const reason = String(args.override_reason || "人工显式授权越过本轮速率限制");
      // 不抛异常：让调用方按「额度不足」正常停/拒，并把原因带出去。
      // 否则 run 跑到一半撞上钱的闸时会整个工具报错，而不是优雅收束。
      if (state.limits.mode !== "attended") {
        logOverride(challenge, cwd, reason, { allowed: false, needed: !state.ok, blockedBy: "mode" }, bo);
        return {
          ...idle, overrideRequested: true,
          overrideNote: "override_quota 只在 mode=attended（人主导）下可用；无人值守模式不允许越过额度（这次授权尝试已留痕）。",
        };
      }
      if (!state.ok && !onlyTokens) {
        const blockedBy = state.hits.map((hit) => hit.limit).join(",");
        logOverride(challenge, cwd, reason, { allowed: false, needed: true, blockedBy }, bo);
        return {
          ...idle, overrideRequested: true,
          overrideNote: "override_quota 只能越过派单速率限制，不能越过成本/整题总闸（这次授权尝试已留痕）。",
        };
      }
      const needed = !state.ok;
      logOverride(challenge, cwd, reason, { allowed: true, needed }, bo);
      return {
        state: { ...state, ok: true },
        waitedMs: 0,
        overridden: needed,
        rateBypassed: true,
        overrideRequested: true,
        overrideNote: needed ? "" : "本轮令牌充足，override_quota 未实际放宽限制，但已按人工授权留痕。",
      };
    }

    if (state.ok) return idle;

    let waitedMs = 0;
    if (allowWait && onlyTokens && state.limits.onQuota === "wait" && state.limits.maxWaitMinutes > 0) {
      const capMs = Math.round(state.limits.maxWaitMinutes * 60_000);
      const deadline = Date.now() + Math.min(tokenWaitMs(challenge), capMs);
      const began = Date.now();
      while (Date.now() < deadline) {
        if (exec?.signal?.aborted) break;
        await sleep(Math.min(1000, Math.max(20, deadline - Date.now())));
        if (quotaState(challenge).ok) break;
      }
      waitedMs = Date.now() - began;
      state = quotaState(challenge);
    }
    return { ...idle, state, waitedMs };
  };

  const overrideParams = {
    override_quota: {
      type: "boolean",
      description:
        "显式授权越过本轮派单速率限制（仅 mode=attended 生效）。" +
        "无论令牌是否真的不足、授权是否被拒，都会留痕（黑板 observation + overrides.jsonl）。" +
        "不能越过成本上限与整题总闸。",
    },
    override_reason: {
      type: "string",
      description: "越过额度的原因（写进留痕，便于复盘）。",
    },
  };

  // ── DSH 子代理花费记账 ──────────────────────────────────────────────────
  // 以前账本只有 muteki_cli 的估算，主力用的 DSH worker 花多少一无所知。
  // 已核对 DSH 0.2.2-rc.3：subagent/end 的 payload 是 runInfo + stopReason +
  // lastAssistantMessage（ContentBlock[]），**不带 token usage**，所以只能按墙钟估，
  // 并如实标 basis=estimate-time。若将来版本带上 usage / costUsd，这里会自动改用真实值。
  const workerStarts = new Map();
  const workerChallenge = new Map();
  // 极短命的子代理可能在 startActivation 返回之前就 end（那时还没拿到 childId），
  // 所以派单前先按 FIFO 挂一个待归属的题；start 事件到达时认领，noteWorker 再权威覆盖。
  const pendingChallenges = [];
  const notePending = (challenge) => {
    if (!challenge) return null;
    // 派单失败时不会有 start 事件来认领，队列要有界，避免陈旧条目越积越多。
    while (pendingChallenges.length >= 16) pendingChallenges.shift();
    const token = { challenge };
    pendingChallenges.push(token);
    return token;
  };
  const dropPending = (token) => {
    if (!token) return;
    const idx = pendingChallenges.indexOf(token);
    if (idx >= 0) pendingChallenges.splice(idx, 1);
  };
  const noteWorker = (childId, challenge) => {
    if (!childId) return;
    workerStarts.set(childId, Date.now());
    if (challenge) workerChallenge.set(childId, challenge);
  };
  const pickUsage = (info) => {
    const usage = info?.usage ?? info?.tokenUsage ?? info?.tokens ?? null;
    return {
      costUsd: Number(info?.costUsd ?? info?.total_cost_usd ?? usage?.costUsd ?? 0) || 0,
      inputTokens: Number(usage?.inputTokens ?? 0) || 0,
      outputTokens: Number(usage?.outputTokens ?? 0) || 0,
    };
  };
  const recordWorkerCost = (info) => {
    const childId = info?.id;
    if (!childId) return;
    const challenge = workerChallenge.get(childId);
    const began = workerStarts.get(childId);
    workerStarts.delete(childId);
    workerChallenge.delete(childId);
    const projected = readWorkerTokenUsage(childId);
    workerSessions.delete(childId);
    // 归因不了就不记：宁可少记，也不要把花费算到别的题头上。
    if (!challenge || !began) return;
    const ms = Math.max(0, Date.now() - began);
    const usage = pickUsage(info);
    if (usage.costUsd > 0) {
      recordCost(usage.costUsd, "dsh-subagent", challenge, { basis: "actual", ms });
      return;
    }
    if (projected) {
      const actualUsd = tokenCostUsd(projected);
      if (actualUsd > 0) {
        const estimate = actualUsd / estimateToActual();
        recordCost(estimate, "dsh-subagent", challenge, {
          basis: "token-usage",
          ms,
          tokens: projected,
          actualUsd,
        });
        logSubagent("worker-cost", {
          childId,
          challenge,
          basis: "token-usage",
          ms,
          tokens: projected,
          usdActual: Number(actualUsd.toFixed(6)),
        });
        return;
      }
    }
    const perMinute = Number(cfg().workerUsdPerMinute);
    const rate = Number.isFinite(perMinute) && perMinute >= 0 ? perMinute : 0.1;
    const tokens =
      usage.inputTokens || usage.outputTokens
        ? { input: usage.inputTokens, output: usage.outputTokens }
        : undefined;
    recordCost((ms / 60_000) * rate, "dsh-subagent", challenge, {
      basis: "estimate-time",
      ms,
      ...(tokens ? { tokens } : {}),
    });
  };

  const logSubagent = (kind, info) => {
    try {
      appendFileSync(
        subagentLog,
        JSON.stringify({ kind, ts: new Date().toISOString(), ...info }) + "\n",
        "utf8",
      );
    } catch {
      /* 记账失败不应中断子代理 */
    }
  };
  ctx.on("subagent/start", (info) => {
    logSubagent("start", info);
    if (!info?.id) return;
    if (!workerStarts.has(info.id)) workerStarts.set(info.id, Date.now());
    if (!workerChallenge.has(info.id) && pendingChallenges.length) {
      workerChallenge.set(info.id, pendingChallenges.shift().challenge);
    }
    // 抓住子会话对象，subagent/end 时读 tokenUsage 投影（end 前激活已 dispose）。
    try {
      const agent = ctx.get("agents")?.get?.(info.id);
      if (agent?.session) workerSessions.set(info.id, agent.session);
    } catch {
      /* 老宿主没有 agents 服务时退回墙钟估算 */
    }
  });
  ctx.on("subagent/end", (info) => {
    logSubagent("end", info);
    recordWorkerCost(info);
    const resume = info?.id ? resumedResolvers.get(info.id) : undefined;
    if (resume) {
      resumedResolvers.delete(info.id);
      try {
        resume();
      } catch {
        /* 唤醒续聊等待者失败不影响收尾 */
      }
    }
  });

  const runBoard = (argv, cwd, opts = {}) => {
    const env = { ...process.env };
    // 会话级当前题：编排器的 spawnSync 没有 shell 工具注入的 DSH_SESSION_ID，
    // 由我们显式传 MUTEKI_SESSION_ID（= 主控会话 id）；已知题名时再钉 MUTEKI_CHALLENGE。
    if (opts.sessionId) env.MUTEKI_SESSION_ID = String(opts.sessionId);
    if (opts.challenge) env.MUTEKI_CHALLENGE = String(opts.challenge);
    const run = spawnSync(config.python, [config.boardPy, ...argv], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      env,
    });
    return { status: run.status ?? 1, out: `${run.stdout || ""}${run.stderr || ""}`.trim() };
  };

  const boardOpts = (parent, challenge) => ({
    ...(parent?.id ? { sessionId: parent.id } : {}),
    ...(challenge ? { challenge } : {}),
  });

  const openTasks = (cwd, bo = {}) => {
    const run = runBoard(["task", "list", "--status", "open", "--json"], cwd, bo);
    if (run.status !== 0) throw new Error(`读取任务队列失败：${run.out}`);
    try {
      const parsed = JSON.parse(run.out || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      throw new Error(`任务队列 JSON 解析失败：${run.out.slice(0, 200)}`);
    }
  };

  const boardJson = (cwd, bo = {}) => {
    const run = runBoard(["context", "--json"], cwd, bo);
    if (run.status !== 0) return null;
    try {
      return JSON.parse(run.out);
    } catch {
      return null;
    }
  };

  const knownFlags = (cwd, bo = {}) => {
    const data = boardJson(cwd, bo);
    return Array.isArray(data?.flags) ? data.flags : [];
  };

  const currentChallenge = (cwd, bo = {}) => {
    const run = runBoard(["current"], cwd, bo);
    return run.status === 0 ? run.out.trim() || "default" : "default";
  };

  // 会话工作目录默认值：与 dsh-subagent 省略 cwd 时同源（workingDirectory.ensure）。
  // 旧默认 process.cwd() 是服务进程目录，导致编排器读 A 板、worker 写 B 板，首解永远看不到。
  const sessionCwd = async (parent, signal) => {
    try {
      const wd = ctx.get("workingDirectory");
      if (wd && typeof wd.ensure === "function") return await wd.ensure(parent, signal);
    } catch { /* 服务不可用/已中断时回落 process.cwd() */ }
    return undefined;
  };

  /**
   * 进展快照：最新带证据 fact 的 id + flag 条数。
   * observation / deadend **不算进展**——硬题真正的风险是同一条死路换个说法反复试，
   * 只有「拿到了新的可复用结论」或「拿到 flag」才说明这一轮没白派。
   * context --json 的 facts 按 id DESC 取前 N 条，所以 max(id) 就是全题最新 fact id。
   */
  const progressSnapshot = (cwd, bo = {}) => {
    const data = boardJson(cwd, bo);
    const facts = Array.isArray(data?.facts) ? data.facts : [];
    const flags = Array.isArray(data?.flags) ? data.flags : [];
    return {
      factId: facts.reduce((max, row) => Math.max(max, Number(row?.id) || 0), 0),
      flagCount: flags.length,
    };
  };

  const flagValue = (flag) =>
    typeof flag === "string" ? flag : String(flag?.value ?? flag?.flag ?? flag);

  // ── 首解门槛（v1.14.1）：假旗不该触发首解即报 ─────────────────────────────
  // 黑板早有 flag 状态机（candidate/submitted/accepted/rejected）与证据绑定字段，
  // 旧首解判定只取 value 不看它们，worker 编造/诱饵假旗也会贴横幅+收束。
  // 现在判定读这两个字段：rejected 三档都不算；evidence 档要求带证据或已提交/已确认；
  // accepted 档只认平台确认；any 档保留旧行为。状态推进后（candidate→submitted/accepted）
  // 会在下一次扫描补报，不会漏真旗。
  const flagStatus = (flag) => String(flag?.status ?? "candidate");
  const flagEvidence = (flag) => {
    const a = flag?.artifacts;
    if (Array.isArray(a)) return a.length;
    if (typeof a === "string" && a.trim() !== "") {
      try {
        const parsed = JSON.parse(a);
        return Array.isArray(parsed) ? parsed.length : 1;
      } catch {
        return 1; // 非 JSON 的非空串也视为有绑定（旧库手写值）
      }
    }
    return 0;
  };
  const solveGate = () => {
    const g = cfg().firstSolveGate;
    return g === "any" || g === "accepted" ? g : "evidence";
  };
  const isFirstSolve = (flag) => {
    const st = flagStatus(flag);
    if (st === "rejected") return false;
    const g = solveGate();
    if (g === "any") return true;
    if (g === "accepted") return st === "accepted";
    return st === "submitted" || st === "accepted" || flagEvidence(flag) > 0;
  };
  const solveFlags = (cwd, bo = {}) => knownFlags(cwd, bo).filter(isFirstSolve);

  // 首解留痕：新 flag 一出现就追加 flags.jsonl，供工作台横幅即时读取（不用等主会话收束、
  // 不用人工点子代理）。seen 为去重集合；run/bulk/哨兵共用 seenFor(challenge)，同一条不重复落账。
  // 行内带 status/evidence，供横幅分级显示（未验证/已提交/已确认/平台判错）。
  const recordNewFlags = (challenge, rows, seen) => {
    for (const row of rows) {
      const value = flagValue(row);
      if (seen.has(value)) continue;
      seen.add(value);
      try {
        appendFileSync(
          flagsFile,
          JSON.stringify({ ts: Date.now(), challenge, value, status: flagStatus(row), evidence: flagEvidence(row) > 0 }) + "\n",
          "utf8",
        );
      } catch {
        /* 留痕失败不阻断派单/收束 */
      }
    }
  };
  // 已贴过横幅的旗标被平台判错：补一行状态更新，工作台据此灰显「平台判错」，
  // 且 rejected 不再参与首解判定（不会因它收束/再贴）。每个值只补一次。
  const rejectedLogged = new Map(); // challenge → Set(value)
  const recordRejected = (challenge, rows, seen) => {
    let logged = rejectedLogged.get(challenge);
    if (!logged) {
      logged = new Set();
      rejectedLogged.set(challenge, logged);
    }
    for (const row of rows) {
      const value = flagValue(row);
      if (flagStatus(row) !== "rejected" || !seen.has(value) || logged.has(value)) continue;
      logged.add(value);
      try {
        appendFileSync(flagsFile, JSON.stringify({ ts: Date.now(), kind: "flag-status", challenge, value, status: "rejected" }) + "\n", "utf8");
      } catch {
        /* 留痕失败不阻断 */
      }
    }
  };

  // ── 首解硬 cancel：活 worker 登记 + 全覆盖旗标哨兵（v1.13.0）─────────────────
  // 旧实现只中断「muteki_run 当前批次」：muteki_tick / muteki_dispatch 派出的 worker
  // 是 fire-and-forget，出现 flag 后没人中断它们——继续烧到自然结束，收束消息还会
  // 反复唤醒主会话，同一对话没法切下一题。现在凡经 dispatchTask 派出的 worker 都登记：
  // 只要有活 worker 哨兵就轮询黑板、新 flag 落账横幅；非 bulk 且 hardCancelOnFlag 未显式关
  // 时再中断全部活 worker（bulk/关开关只留痕不收束）。muteki_run 批等期间由 run 自己轮询并负责中断
  // （runPolling 计数让哨兵让位，避免双倍读板）。
  const liveWorkers = new Map(); // childId → { parent, challenge, cwd, activation, role, taskId }
  const knownWorkers = new Map(); // childId → { cwd, challenge, role, taskId }（最近派出的 worker，供续聊默认 cwd/题）
  const resumedResolvers = new Map(); // childId → resolve（续聊唤醒后等下一轮 subagent/end）
  const rememberWorker = (childId, info) => {
    if (!childId) return;
    knownWorkers.delete(childId);
    knownWorkers.set(childId, { ...info, ts: Date.now() });
    while (knownWorkers.size > 200) {
      const oldest = knownWorkers.keys().next().value;
      knownWorkers.delete(oldest);
    }
  };
  const flagSeenByChallenge = new Map(); // challenge → Set
  const seenFor = (challenge) => {
    let seen = flagSeenByChallenge.get(challenge);
    if (!seen) {
      seen = new Set();
      flagSeenByChallenge.set(challenge, seen);
    }
    return seen;
  };
  let watchTimer = null;
  let watchBaseline = null;
  let watchCwd = null;
  let watchChallenge = null;
  let watchSessionId = "";
  let runPolling = 0;

  /** 首解豁免时主动 steer 通知录制 worker：能走 subagents.sendMessage 就发；失败只留痕，绝不影响豁免与收束。 */
  const writeupFlagNotice = "首解已出：立即运行 board.py context 读取本题的 flag 与解法 fact，按它复现录制；不要再自己尝试解题。";
  const notifyWriteupWorker = (subagents, childId, worker) => {
    const fail = (err) => logSubagent("flag-notify", { childId, challenge: worker?.challenge, ok: false, error: err instanceof Error ? err.message : String(err) });
    try {
      if (typeof subagents?.sendMessage !== "function" || !worker?.parent) {
        fail("subagents.sendMessage 不可用或无 parent");
        return;
      }
      const message = [{ type: "text", text: writeupFlagNotice }];
      Promise.resolve(subagents.sendMessage(worker.parent, childId, message, { signal: new AbortController().signal }))
        .then((messageId) => logSubagent("flag-notify", { childId, challenge: worker.challenge, ok: true, messageId }))
        .catch(fail);
    } catch (err) {
      fail(err);
    }
  };

  /**
   * 中断活 worker：interrupt 发信号 + dispose 硬收束；失败不再静默吞掉。
   * reason==="flag"（首解）：只中断解题 worker；role==="writeup" 的录制 worker 豁免，
   *   继续在后台跑（记入 exempted 返回给 run 与留痕）。
   * reason==="interrupted"（用户中断）：一律收束，不豁免（录制 worker 也停）。
   */
  const cancelAllWorkers = (reason) => {
    const subagents = ctx.get("subagents");
    let cancelled = 0;
    const errors = [];
    const exempted = [];
    for (const [childId, worker] of liveWorkers) {
      if (reason === "flag" && worker.role === "writeup") {
        exempted.push({
          childId,
          ...(typeof worker.taskId === "number" ? { taskId: worker.taskId } : {}),
          challenge: worker.challenge,
        });
        notifyWriteupWorker(subagents, childId, worker); // 豁免不等于通知：主动让录制 worker 立刻读 flag/解法 fact
        continue;
      }
      try {
        // interrupt 是 fire-and-return：信号立即发出，已收束的目标是可接受的 no-op。
        subagents?.interrupt(childId, { kind: "ancestor", agent: worker.parent });
      } catch (err) {
        errors.push(`interrupt ${childId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        // interrupt 语义是「暂停当前 turn、保留子代理」；dispose 才是硬收束。
        // close 事务幂等：interrupt 内部已 dispose 过时，这里是同一笔。
        const disposal = worker.activation?.dispose?.();
        if (disposal && typeof disposal.catch === "function") {
          disposal.catch((err) => logSubagent("cancel-errors", { reason, errors: [`dispose ${childId}: ${String(err)}`] }));
        }
      } catch (err) {
        errors.push(`dispose ${childId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      cancelled += 1;
    }
    if (errors.length) {
      logSubagent("cancel-errors", { reason, errors });
      try {
        ctx.logger?.warn?.("muteki: %d 个 worker 中断失败（%s）：%s", errors.length, reason, errors.join("; "));
      } catch { /* 日志也不许抛 */ }
    }
    if (reason === "flag") {
      // 可 grep 的收束留痕：收了几条、豁免了哪些录制 worker（复盘/验收用）。
      try {
        logSubagent("flag-cancel", { reason, cancelled, errors, exempted });
      } catch { /* 留痕失败不阻断 */ }
    }
    return { cancelled, errors, exempted };
  };

  const stopWatch = () => {
    if (watchTimer !== null) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
    watchBaseline = null;
  };
  const hardCancelArmed = () => resolveLimits(cfg()).mode !== "bulk" && cfg().hardCancelOnFlag !== false;
  /** flag 路径专用：hardCancelOnFlag=false 时尊重配置不收 worker（用户中断路径不受此开关影响）。 */
  const cancelOnFlag = () => (cfg().hardCancelOnFlag !== false ? cancelAllWorkers("flag") : null);
  /** 扫一次黑板：过门槛的新 flag 落账横幅；仅 armed 时收束。tick 与「末个 worker 收尾」共用。 */
  const sweepWatch = () => {
    if (watchCwd === null || watchBaseline === null) return;
    const bo = { ...(watchSessionId ? { sessionId: watchSessionId } : {}), ...(watchChallenge ? { challenge: watchChallenge } : {}) };
    const data = boardJson(watchCwd, bo);
    const rows = Array.isArray(data?.flags) ? data.flags : [];
    // 用户中途 board use 切题：旧 baseline 对新题无效，重快照而不是误收束。
    const ch = typeof data?.challenge === "string" && data.challenge ? data.challenge : watchChallenge;
    if (ch !== watchChallenge) {
      watchChallenge = ch;
      watchBaseline = new Set(rows.filter(isFirstSolve).map(flagValue));
      return;
    }
    recordRejected(ch, rows, seenFor(ch));
    const freshRows = rows.filter((f) => isFirstSolve(f) && !watchBaseline.has(flagValue(f)));
    if (freshRows.length === 0) return;
    for (const f of freshRows) watchBaseline.add(flagValue(f));
    recordNewFlags(watchChallenge, freshRows, seenFor(watchChallenge));
    if (hardCancelArmed()) cancelOnFlag();
  };
  const watchTick = () => {
    if (liveWorkers.size === 0) {
      stopWatch();
      return;
    }
    if (runPolling > 0) return; // run 批等中：run 负责轮询与中断
    sweepWatch();
  };
  /** 派单前调用：登记空时快照 baseline（极快 worker 可能在 startActivation 返回前就写回 flag）。 */
  const armWatch = (cwd, challenge, bo = {}) => {
    if (liveWorkers.size === 0 || watchBaseline === null || challenge !== watchChallenge || cwd !== watchCwd) {
      watchBaseline = new Set(solveFlags(cwd, { ...bo, challenge }).map(flagValue));
      watchCwd = cwd;
      watchChallenge = challenge;
      watchSessionId = bo.sessionId || watchSessionId || "";
    } else if (bo.sessionId && !watchSessionId) {
      watchSessionId = bo.sessionId;
    }
    if (watchTimer === null) {
      watchTimer = setInterval(watchTick, cfg().flagAlert ? 1000 : 2000);
      watchTimer.unref?.();
    }
    // 留痕与硬 cancel 解耦后 bulk/关开关也会 arm（只落账不收束）；打一行让
    // 「mode 被工作台覆盖成 bulk / 开关被关」这类静默失效一眼可见。
    try {
      ctx.logger?.info?.(
        "muteki: 旗标哨兵 cwd=%s challenge=%s baseline=%d mode=%s 首解cancel=%s 门槛=%s",
        cwd, challenge, watchBaseline.size, resolveLimits(cfg()).mode, hardCancelArmed() ? "on" : "off", solveGate(),
      );
    } catch { /* 日志不许抛 */ }
    // 桌面宿主会丢弃 console（logger 行不落盘）：同内容再记一笔 subagents.jsonl，保证可 grep 取证。
    logSubagent("watch-arm", {
      cwd, challenge, baseline: watchBaseline.size,
      mode: resolveLimits(cfg()).mode, cancel: hardCancelArmed() ? "on" : "off", gate: solveGate(),
    });
  };
  // ── worker 子预设（DSH 0.4 agentPreset）──────────────────────────────────
  // worker 默认不再继承主预设（省掉 muteki_* 编排工具 schema，结构上禁止递归派单）；
  // 老宿主 / 预置 id 不可用时才回落继承主预设。
  const workerPresetFor = (role) => {
    const raw = role === "writeup" ? config.writeupPreset : config.workerPreset;
    const fallback = role === "writeup" ? "muteki-writeup" : "muteki-worker";
    const id = raw === undefined ? fallback : String(raw || "").trim();
    return id;
  };
  const startActivationSafe = async (subagents, spec, presetId) => {
    if (!presetId) return await subagents.startActivation(spec);
    try {
      return await subagents.startActivation({ ...spec, agentPreset: presetId });
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      const msg = String(err?.message || err || "");
      const unsupportedPreset =
        code === "UNSUPPORTED_CAPABILITY" ||
        (/agentPreset|agent preset/i.test(msg) && /unsupported|does not support|not support|unknown/i.test(msg));
      if (unsupportedPreset) {
        logSubagent("preset-fallback", { preset: presetId, error: msg || String(err) });
        return await subagents.startActivation(spec);
      }
      throw err;
    }
  };

  // ── 宿主活跃子代理容量（DSH 0.4 capacityOf；默认上限 8，可被 profile 配置成更高）──
  const capacityInfo = (parent) => {
    try {
      const subagents = ctx.get("subagents");
      if (typeof subagents?.capacityOf !== "function") return null;
      const cap = subagents.capacityOf(parent);
      const running = Number(cap?.running);
      const limit = Number(cap?.limit);
      if (Number.isFinite(running) && Number.isFinite(limit) && limit > 0) return { running, limit };
    } catch {
      /* 老宿主无 capacityOf 或 caller 已销毁：不限制 */
    }
    return null;
  };
  const isCapacityError = (err) => {
    if (err && typeof err === "object" && err.code === "ACTIVATION_LIMIT_REACHED") return true;
    return /ACTIVATION_LIMIT_REACHED|subagent limit reached/i.test(String(err?.message || err || ""));
  };
  const waitForCapacity = async (parent, exec, deadline) => {
    for (;;) {
      if (exec?.signal?.aborted) return false;
      const cap = capacityInfo(parent);
      if (!cap || cap.running < cap.limit) return true;
      if (Date.now() >= deadline) return false;
      await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
    }
  };

  // ── 任务 lane：task.lane 非空时派单自动 claim / 完成自动 release ──
  const TASK_LANE_TTL = 3600;
  const claimTaskLane = (task, parent, cwd, challenge) => {
    const lane = typeof task?.lane === "string" ? task.lane.trim() : "";
    if (!lane) return { lane: "", owner: "", ok: true };
    // 同一主控会话可能同时跑同 lane 的两条任务：board.py 允许同 owner 续约，
    // 所以任务 lane 的 owner 带上 task id（parent.id#tN），让不同任务之间按不同 owner 互斥。
    const owner = `${parent.id}#t${task.id}`;
    const r = runBoard(
      ["claim", lane, "--owner", owner, "--ttl", String(TASK_LANE_TTL), "--note", `t${task.id}`],
      cwd,
      boardOpts(parent, challenge),
    );
    return { lane, owner, ok: r.status === 0, detail: r.out };
  };
  const releaseLane = (lane, owner, cwd, challenge) => {
    const name = typeof lane === "string" ? lane.trim() : "";
    if (!name) return;
    try {
      runBoard(["release", name, "--owner", owner], cwd, boardOpts(null, challenge));
    } catch {
      /* 释放失败不阻断收尾 */
    }
  };

  /** 领了但没在跑的 claimed 任务：同 owner、且不在本进程 liveWorkers 里 → 立即 reopen。
   *  覆盖「claim 后 startActivation 前被中断/进程重启」留下的孤儿认领，不等 30 分钟 reclaim。 */
  const reclaimOrphanOwned = (parent, cwd, challenge) => {
    const bo = boardOpts(parent, challenge);
    const run = runBoard(["task", "list", "--status", "claimed", "--json"], cwd, bo);
    if (run.status !== 0) return 0;
    let rows = [];
    try {
      rows = JSON.parse(run.out || "[]");
    } catch {
      return 0;
    }
    const liveTaskIds = new Set(
      [...liveWorkers.values()].map((w) => w.taskId).filter((n) => typeof n === "number"),
    );
    let reopened = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (String(row?.owner || "") !== String(parent.id)) continue;
      if (liveTaskIds.has(Number(row?.id))) continue;
      const r = runBoard(["task", "reopen", String(row.id)], cwd, bo);
      if (r.status === 0) reopened += 1;
    }
    if (reopened) logSubagent("task-orphan-reclaim", { challenge, reopened });
    return reopened;
  };

  const trackWorker = (activation, parent, challenge, cwd, meta = {}) => {
    const worker = {
      parent,
      challenge,
      cwd,
      activation,
      role: meta.role === "writeup" ? "writeup" : "solver",
      taskId: typeof meta.taskId === "number" ? meta.taskId : undefined,
      lane: typeof meta.lane === "string" ? meta.lane : "",
      laneOwner: typeof meta.laneOwner === "string" ? meta.laneOwner : "",
      autoReopen: meta.autoReopen === true,
    };
    liveWorkers.set(activation.childId, worker);
    rememberWorker(activation.childId, {
      cwd,
      challenge,
      role: worker.role,
      ...(typeof worker.taskId === "number" ? { taskId: worker.taskId } : {}),
    });
    const result = activation.result?.promise ?? activation.result;
    Promise.resolve(result).catch(() => {}).finally(() => {
      liveWorkers.delete(activation.childId);
      if (worker.lane) releaseLane(worker.lane, worker.laneOwner || parent.id, cwd, challenge);
      if (worker.autoReopen && typeof worker.taskId === "number") {
        // attended/tick 派出的 worker 结束但没标 done：自动释放回 open（done 时 reopen 会失败，属正常）。
        try {
          runBoard(["task", "reopen", String(worker.taskId)], cwd, boardOpts(parent, challenge));
        } catch {
          /* 释放失败不阻断收尾 */
        }
      }
      if (liveWorkers.size === 0) {
        // 极快 worker 可能在首个 tick 前就写回 flag 并结束：收尾再扫一次，横幅不丢。
        sweepWatch();
        stopWatch();
      }
    });
  };

  const openReviews = (cwd, bo = {}) => {
    const run = runBoard(["review", "list", "--status", "open", "--json"], cwd, bo);
    if (run.status !== 0) return [];
    try {
      const parsed = JSON.parse(run.out || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const openReviewIds = (cwd, bo = {}) => openReviews(cwd, bo).map((row) => row.id);
  const reviewRow = (cwd, id, bo = {}) => openReviews(cwd, bo).find((row) => row.id === id);

  const agentOptionsFor = (args) => {
    const options = {};
    if (args.provider && args.model) {
      options.provider = args.provider;
      options.model = args.model;
      if (args.reasoning_effort) options.reasoningEffort = args.reasoning_effort;
    }
    return options;
  };

  /** 软收敛（借鉴 sapper）：把剩余预算写进派单 prompt，让 worker 自己收敛，而不是撞硬闸才停。 */
  const budgetLine = (challenge, remainingMs) => {
    const s = quotaState(challenge);
    const leftCh = Math.max(0, s.limits.costPerChallenge - s.costTotal);
    const leftHr = Math.max(0, s.limits.costPerHour - s.costHour);
    const time = remainingMs > 0 ? `；本轮剩余约 ${Math.ceil(remainingMs / 60000)} 分钟` : "";
    return `[预算] 本题已用 $${s.costTotal.toFixed(2)}/$${s.limits.costPerChallenge}（整题剩 $${leftCh.toFixed(2)}）；本小时 $${s.costHour.toFixed(2)}/$${s.limits.costPerHour}（剩 $${leftHr.toFixed(2)}）；派单令牌 ${s.bucket.tokens.toFixed(1)}/${s.bucket.capacity}${time}。请在预算内收敛：优先能复用、能交旗的增量，别重复已 deadend 的方向。`;
  };

  /**
   * lessons 文件名净化：必须与 board.py 的 `_safe_name` 逐字一致——
   * 去路径分隔符与 Windows 保留字符、去尾点空格、折叠 `..`、限 64 字（按码点）。
   * 未净化时 challenge 里的 `../` 能读到黑板目录之外的 .md 并注入 worker prompt。
   */
  const safeName = (challenge) => {
    const s = Array.from(
      String(challenge || "")
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
        .trim()
        .replace(/[. ]+$/, "")
        .replace(/\.\./g, "_"),
    )
      .slice(0, 64)
      .join("");
    return s || "default";
  };
  const lessonsFile = (challenge) => `lessons-${safeName(challenge)}.md`;

  /** 尸检注入（借鉴 sapper）：上次 report/lessons 留下的教训，下次派单自动带上，别重复死路。 */
  const lessonsBlock = (cwd, challenge) => {
    try {
      const p = join(cwd, ".muteki-board", lessonsFile(challenge));
      if (!existsSync(p)) return "";
      const text = readFileSync(p, "utf8").trim();
      if (!text) return "";
      return "\n\n## 上次教训（自动注入，别重复死路）\n" + text.slice(0, 1200);
    } catch {
      return "";
    }
  };

  /** 写题模式（工作台 writeup 开关）：worker 边做边用真实截图 + 人话说明记 writeup 时间线。 */
  const writeupOn = () => cfg().writeup === true;
  const writeupBlock = (cwd, challenge) => {
    if (!writeupOn()) return "";
    const boardDir = join(cwd, ".muteki-board");
    return fillCmd(`\n\n## Writeup 录制（工作台已开启，边做边留素材）
这道题在录 writeup：关键节点要留下真实截图 + 人话说明；收尾主控会按顺序拼成 Word 题解 writeup-<题>.docx（截图内嵌、图注居中）。
- 什么时候记：到达关键页面（首页/登录框/上传点/回显或报错/拿到 flag 的那一页）。失败尝试不用逐条记。
- 截图（真实窗口截图，不要伪造、不要抓前端贴文本；前一种真的不可用才换下一种）：
  1) DSH 电脑操控（首选，工具 cua_run_code，程序里全局 cua）：
     inspect(await cua.listApps())   // 看正在运行的应用：浏览器优先 Chrome（名字是 chrome），没有再选 Edge（Microsoft Edge / MSEdge）；id 原样复制别自己拼
     // 列表里没有 Chrome/Edge（浏览器没开）：自己拉起——inspect(await cua.findApps("Chrome"))（没有再 "Edge"）→ 用返回的 id 走下面 getApp 启动（Chrome/Edge 已授权可直接拉起，等几秒再 getWindows）；一个拉不起来换另一个，两个都拉不起来才换 2)
     const app = await cua.getApp("<浏览器那条 / findApps 返回的 id>"); const wins = await app.getWindows();
     const win = await app.getWindow(wins.find(w => w.title.includes("<目标页标题关键字>")).windowId);
     // 在地址栏（Ctrl+L）打开题目 URL 再截关键页面；窗口最小化时 isOnScreen=false、bounds 可能是负坐标：先 await win.show() 还原再操作
     const shot = await win.getScreenshot(); inspect(shot); inspect(shot.path);
     把 shot.path 交给下面的 --image。
     报 USER_ACTIVE（桌面 500ms 内有键鼠输入，typeText/paste/scroll 最多等 1000ms 仍等不到静默、动作未派发）不是权限错：停几秒重试一次；仍不行该输入改走窗口级 setValue/invoke（先 await win.getAccessibilityTree() 找元素 id，再 await win.setValue(id, "文本") 或 await win.invoke(id)）；还不行换另一个浏览器（Chrome↔Edge）同法试一次；不要对同一输入反复重试。两个浏览器都拉不起/用不了，或报 APP_APPROVAL_UNAVAILABLE / MODEL_DOES_NOT_SUPPORT_IMAGES 等 → 换 2)。
  2) ego 浏览器（最后手段；它的截图常截不全整个浏览器窗口，还会截到操控时的鼠标指针把图污染，尽量用 1)）：ego_navigate / ego_click / ego_fill 操作页面；ego_screenshot({ path: "${boardDir}\\ego-1.png", inline: false }) 存图（换文件名防撞），再把该文件交给 --image。
  3) 再不行用 chrome-use 的 chrome_screenshot 存文件。都截不到就只记文字，别卡住做题（录制 worker 在最终回复里说明缺图）。
- 记一步：\`{{PYTHON}} {{BOARD}} writeup add "<小标题>" "<人话说明：用了什么方法、在 URL/输入框填了什么、到了哪个页面、看到什么>" --image "<截图文件路径>" [--url "<页面URL>"] --challenge "${challenge || "default"}"\`
- 写法像人写的题解：写你做了什么、输入了什么、回显是什么（真实 URL / 表单值 / payload / 命令），按操作顺序；正文可用 \`行内代码\`、**加粗** 和 \`\`\` 围栏代码块（build 按 Word 样式渲染）；别写成页面元素清单（别逐一罗列占位符/颜色/布局），别贴整页 HTML/源码，别用"首先其次最后综上所述"套话。`);
  };
  /** 工具返回里的写题模式提示（只在开关打开时出现，让主控知道收尾要拼 writeup）。 */
  const writeupHint = () =>
    writeupOn()
      ? "\n写题模式已开：worker 会把关键步骤+截图记入 writeup 时间线（board.py writeup list 可看）；收尾用 board.py writeup build 生成带图的 Word 题解 writeup-<题>.docx（写法见 muteki-board 技能）。录制任务请以 [writeup] 开头建在队列里（如 `[writeup] 录制 Whois 题关键节点截图`，优先级 2，detail 必带题目 URL/入口，与解题任务同轮派出）：首解硬收束时它豁免、后台继续录，完成后主控收到通知再对旧题 build 并说「已交付」。"
      : "";

  /** 任务角色：标题以 [writeup] 开头 → 专职录制 worker（首解收束豁免）；其余 solver。
   *  只看标题，不看详情/正文（避免解题任务里出现 writeup 字样被误判）。 */
  const roleOfTask = (task) => (/^\[writeup\]/i.test(String(task?.title || "").trim()) ? "writeup" : "solver");

  /** 所有 worker 通用的钉题纪律：主控/其他会话随时可能切题，每条 board 命令都要钉死本题。
   *  DSH 0.4 的 shell 工具会注入子会话自己的 DSH_SESSION_ID，不能依赖会话默认当前题。 */
  const pinBlock = (challenge) => {
    const ch = String(challenge || "default");
    const psCh = ch.replace(/'/g, "''");
    return fillCmd(`\n\n## 钉题纪律（必须遵守）
主控或其他会话可能已切换当前题（board.py use 新题）。你执行的每一条涉及 board.py 的 shell 命令都必须先钉死本题：在 PowerShell 里以 \`$env:MUTEKI_CHALLENGE='${psCh}';\` 开头（例：\`$env:MUTEKI_CHALLENGE='${psCh}'; & {{PYTHON}} {{BOARD}} context\`），或等价地每次带 \`--challenge ${ch}\`。绝对不要运行 board.py use；不要依赖「当前题」（不钉题就会读写到别的题）。`);
  };

  /** 录制 worker 的钉题纪律：主控随时会 board.py use 下一题，每条 board 命令都要用环境变量钉死本题。 */
  const writeupPinBlock = (challenge) => {
    const ch = String(challenge || "default");
    const psCh = ch.replace(/'/g, "''");
    return `\n\n## 钉题纪律（writeup 录制 worker 必读）
主控拿到 flag 后会立刻切到下一题（board.py use 新题），全局「当前题」随时会变。你在 shell 里执行每一条涉及 board.py 的命令，都必须以 \`$env:MUTEKI_CHALLENGE='${psCh}';\` 开头（放在调用 {{PYTHON}} {{BOARD}} 之前），writeup add / writeup build 也加 --challenge ${ch}。绝对不要运行 board.py use；绝对不要依赖「当前题」（不带环境变量就会把内容读/写到别的题）。例：\`$env:MUTEKI_CHALLENGE='${psCh}'; & {{PYTHON}} {{BOARD}} context\``;
  };

  /** 专职 writeup 录制 worker 提示词：只录制不解题；与解题 worker 并行，首解收束时豁免、后台继续。 */
  const workerPromptWriteup = (task, challenge, remainingMs, cwd) => {
    const ch = String(challenge || "default");
    const psCh = ch.replace(/'/g, "''");
    const pin = `$env:MUTEKI_CHALLENGE='${psCh}';`;
    const boardDir = join(cwd || ".", ".muteki-board");
    return fillCmd(`你是题 ${ch} 的专职 writeup 录制 worker，和解题 worker 并行工作。只录制关键步骤与真实截图，不解题。
任务编号：t${task.id}
标题：${task.title}
详情：${task.detail || "（无）"}${writeupPinBlock(challenge)}

## 你只负责录制
⚠️ 若上方「详情」或本节描述与角色定位冲突（例如让你自己动手走通、自己解题），一律以「你只负责录制、绝不解题」为准。
- 不要在黑板写 flag、不要改事实/死路/别人的任务；你唯一要写黑板的命令是：
  \`${pin} & {{PYTHON}} {{BOARD}} writeup add "<小标题>" "<人话说明>" --image "<真实截图路径>" [--url "<页面URL>"] --challenge ${ch}\`
  以及收尾的 \`${pin} & {{PYTHON}} {{BOARD}} task done ${task.id}\`。

## 步骤
a) 先看本题现状：\`${pin} & {{PYTHON}} {{BOARD}} context\` 看 fact/deadend/flag；\`${pin} & {{PYTHON}} {{BOARD}} writeup list\` 看已录了哪几步（w 编号/标题，已录的不要重复录）。题目 URL/入口先在任务详情里找，其次从 context 的 fact/flag 里找；都没有就向主控（lead）发消息问入口，不要自己猜。已有 flag 或解法 fact → 直接按它复现录制；还没有 → 先把现在能录的录了（题目首页、正常查询/正常行为页面）。
b) 关键节点要留下真实截图（不要伪造、不要抓前端贴文本），按优先级（前一种真的不可用才换下一种）：
   1) DSH 电脑操控（首选，工具 cua_run_code，程序里全局 cua）：
      inspect(await cua.listApps())   // 看正在运行的应用：浏览器优先 Chrome（名字是 chrome），没有再选 Edge（Microsoft Edge / MSEdge）；id 原样复制别自己拼
      // 列表里没有 Chrome/Edge（浏览器没开）：自己拉起——inspect(await cua.findApps("Chrome"))（没有再 "Edge"）→ 用返回的 id 走下面 getApp 启动（Chrome/Edge 已授权可直接拉起，等几秒再 getWindows）；一个拉不起来换另一个，两个都拉不起来才换 2)
      const app = await cua.getApp("<浏览器那条 / findApps 返回的 id>"); const wins = await app.getWindows();
      const win = await app.getWindow(wins.find(w => w.title.includes("<目标页标题关键字>")).windowId);
      // 在地址栏（Ctrl+L）打开题目 URL 再截关键页面；窗口最小化时 isOnScreen=false、bounds 可能是负坐标：先 await win.show() 还原再操作
      const shot = await win.getScreenshot(); inspect(shot); inspect(shot.path);
      把 shot.path 交给下面的 --image。
      报 USER_ACTIVE（桌面 500ms 内有键鼠输入，typeText/paste/scroll 最多等 1000ms 仍等不到静默、动作未派发）不是权限错：停几秒重试一次；仍不行该输入改走窗口级 setValue/invoke（先 await win.getAccessibilityTree() 找元素 id，再 await win.setValue(id, "文本") 或 await win.invoke(id)）；还不行换另一个浏览器（Chrome↔Edge）同法试一次；不要对同一输入反复重试。两个浏览器都拉不起/用不了，或报 APP_APPROVAL_UNAVAILABLE / MODEL_DOES_NOT_SUPPORT_IMAGES 等 → 换 2)。
   2) ego 浏览器（最后手段；它的截图常截不全整个浏览器窗口，还会截到操控时的鼠标指针把图污染，尽量用 1)）：ego_navigate / ego_click / ego_fill 操作页面；ego_screenshot({ path: "${boardDir}\\ego-1.png", inline: false }) 存图（换文件名防撞），再把该文件交给 --image。
   3) 再不行用 chrome-use 的 chrome_screenshot 存文件。都截不到就只记文字，并在最终回复里说明缺图。
c) 等首解（硬规则，优先级高于一切录制动作）：
   - 你只录制、绝不解题：不要写探测脚本、不要自己试 payload、不要读源码求解；题解素材只从黑板 fact/flag 取。若上面「详情」里写了让你自己动手走通、自己找 payload 之类的话，以本节为准，一律不执行。
   - 首解出现时编排器会尽量给你发一条消息提醒，但别依赖它（可能延迟或失败；豁免只是保证你不被中断），主要靠你自己按下面的节奏重查。
   - 每次工具调用后、尤其 sleep 醒来第一件事，先跑 \`${pin} & {{PYTHON}} {{BOARD}} context\`。没有 flag/解法 fact 就 \`Start-Sleep -Seconds 15\` 再查，循环直到出现或到停止边界；两次 context 间隔不得超过约 20 秒，期间不写任何脚本、不访问靶场、不做任何求解尝试。
   - 一旦看到 flag 或解法 fact，立刻转 d) 按黑板里的 payload 与 URL 复现录制，不要继续手上自己的尝试。
d) 首解出现后：用黑板 fact/flag 里的 payload 与 URL 自己复现一遍（例如在地址栏打开注入用的 URL），截图 flag 回显；把「利用步骤（payload/输入是什么、为什么有效，用解题 fact 的人话转述）」和「flag 回显」用 writeup add 记进本题时间线。常见四类步骤：首页、正常行为、利用复现、flag 回显——已有哪步就补缺的。
e) 停止边界：总等待/录制时间不超过约 15 分钟（且不晚于下面预算里的本轮剩余时间）。超时仍无首解 → 把已录内容留在黑板，\`${pin} & {{PYTHON}} {{BOARD}} task done ${task.id}\`，最终回复里说清缺哪一步、为什么。已录到 flag 回显且没有明显缺口 → 尽快收尾：task done ${task.id}，返回简短摘要（记录了几步 w 编号、覆盖了哪些节点、有无缺图、提醒主控 build）。
f) 不要自己 build docx、不要交付——那是主控收到你完成通知后的事。完成后正常结束（你的完成消息会自动投递给主控）。

## 写法（像人写的题解）
- writeup add 的说明写你做了什么、输入了什么、回显是什么（真实 URL / 表单值 / payload / 命令），按操作顺序；正文可用 \`行内代码\`、**加粗** 和 \`\`\` 围栏代码块（主控 build 时按 Word 样式渲染）；别写成页面元素清单（别逐一罗列占位符/颜色/布局），别贴整页 HTML/源码，别用"首先其次最后综上所述"套话。

## 预算（软收敛，硬闸仍会拦）
${budgetLine(challenge, remainingMs)}`);
  };

  const workerPrompt = (task, contextText, challenge, remainingMs) => fillCmd(`你是 Muteki 蜂群的一名 Worker，只执行下面这一个有界 Step。

当前题：${challenge || "default"}（黑板已按题隔离；你的所有黑板命令都只作用于这道题，不会看到旧题的结论）
若主控可能已切题：所有 board.py 命令用 --challenge ${challenge || "default"} 或先 $env:MUTEKI_CHALLENGE='${String(challenge || "default").replace(/'/g, "''")}' 钉死本题。

## 团队黑板（只读摘要）
${contextText}

## 你的任务
任务编号：t${task.id}
标题：${task.title}
详情：${task.detail || "（无）"}

## 预算（软收敛，硬闸仍会拦）
${budgetLine(challenge, remainingMs)}

## 硬要求
1. 开始前先跑一次 \`{{PYTHON}} {{BOARD}} context\`：如果图中已有 flag，立刻 \`{{PYTHON}} {{BOARD}} task done ${task.id}\` 并结束，不要重复劳动。
2. 只推进这个任务；每条结论都要有真实工具输出作为证据。
3. 结束前用黑板记录（命令行，命令说明见 muteki-board 技能）：
   - 有证据的新结论：\`{{PYTHON}} {{BOARD}} fact "<标题>" "<本 Step 的增量结论>" --artifact <证据id>\`
     证据 id 必须先用 \`{{PYTHON}} {{BOARD}} artifact list\` 查真实存在的 a 开头 id；伪造会被 exit 2 拒绝。
   - 实测排除的方向：\`{{PYTHON}} {{BOARD}} deadend "<原因>" --tested "<测试范围>" --observed "<实际结果>"\`
   - 候选 flag：\`{{PYTHON}} {{BOARD}} flag "<值>" --source "<来源>"\`
   - 完成后：\`{{PYTHON}} {{BOARD}} task done ${task.id}\`（id 写数字或带前缀都行：\`task done ${task.id}\` 等价于 \`task done t${task.id}\`）
4. 不写没有证据的"事实"；不确定的内容省略 --artifact（会记为 observation）。
5. 提交完立即结束，不要续做别的任务。${pinBlock(challenge)}`);

  /** bulk 模式提示词：整批共用黑板，必须屏蔽「图中已有 flag 就结束」的共享捷径。 */
  const workerPromptBulk = (task, challenge, remainingMs) => fillCmd(`你是 Muteki 靶场批量模式的一名 Worker，只执行下面这一个有界 Step（一道独立题目）。

当前批次：${challenge || "default"}（黑板整批共享，里面有**其它题**的结论与 flag：不要读它们，也不要因为图中已有 flag 就结束——只认你自己这道题打出来的 flag）

## 你的任务
任务编号：t${task.id}
标题：${task.title}
详情：${task.detail || "（无）"}

## 预算（软收敛，硬闸仍会拦）
${budgetLine(challenge, remainingMs)}

## 硬要求
1. 只推进这道题；每条结论都要有真实工具输出作为证据。
2. 结束前用黑板记录（命令行，命令说明见 muteki-board 技能）：
   - 有证据的新结论：\`{{PYTHON}} {{BOARD}} fact "<标题>" "<本 Step 的增量结论>" --artifact <证据id>\`
     证据 id 必须先用 \`{{PYTHON}} {{BOARD}} artifact list\` 查真实存在的 a 开头 id；伪造会被 exit 2 拒绝。
   - 实测排除的方向：\`{{PYTHON}} {{BOARD}} deadend "<原因>" --tested "<测试范围>" --observed "<实际结果>"\`
   - 本题 flag：\`{{PYTHON}} {{BOARD}} flag "<值>" --source "<来源>"\`
   - 完成后：\`{{PYTHON}} {{BOARD}} task done ${task.id}\`（id 写数字或带前缀都行）
3. 不写没有证据的"事实"；不确定的内容省略 --artifact（会记为 observation）。黑板**没有 \`observation\` 子命令**：记观察一律用不带 \`--artifact\` 的 \`fact\`，不要试 \`board.py observation\`（会 argparse 报错浪费一轮）。
4. 打出本题 flag 后写回并 task done，立即结束，不要续做别的任务。${pinBlock(challenge)}`);

  /** 认领并派发一个任务；返回 activation 或 null（认领失败）。
   *  role：opts.role 显式优先，否则按任务标题（[writeup] 开头）判 roleOfTask。
   *  writeup 角色用专职录制提示词 workerPromptWriteup（不叠 writeupBlock/lessons），
   *  label 改 writeup-t<id> 便于在日志/收束留痕里认人；bulk 分支保持原样。 */
  const dispatchTask = async (task, parent, exec, cwd, args, contextText, challenge, opts = {}) => {
    const bo = boardOpts(parent, challenge);
    // 任务 lane（task add --lane）：同 lane 同时只允许一个 worker；被别人占着就跳过本任务（保持 open）。
    const lane = claimTaskLane(task, parent, cwd, challenge);
    if (!lane.ok) return null;
    const claim = runBoard(["task", "claim", String(task.id), "--owner", parent.id], cwd, bo);
    if (claim.status !== 0) {
      releaseLane(lane.lane, lane.owner, cwd, challenge);
      return null;
    }
    const role = opts.role || roleOfTask(task);
    const label = opts.bulk
      ? `bulk-t${task.id}`
      : role === "writeup"
        ? `writeup-t${task.id}`
        : `tick-t${task.id}`;
    const promptText = opts.bulk
      ? workerPromptBulk(task, challenge, opts.remainingMs) + lessonsBlock(cwd, challenge)
      : role === "writeup"
        ? workerPromptWriteup(task, challenge, opts.remainingMs, cwd)
        : workerPrompt(task, contextText, challenge, opts.remainingMs) + writeupBlock(cwd, challenge) + lessonsBlock(cwd, challenge);
    const pendingToken = notePending(challenge);
    armWatch(cwd, challenge, bo);
    const presetId = opts.agentPreset !== undefined ? opts.agentPreset : workerPresetFor(role);
    let activation;
    try {
      activation = await startActivationSafe(ctx.get("subagents"), {
        provider: "spawn",
        label,
        prompt: [{ type: "text", text: promptText }],
        parent,
        signal: exec.signal,
        delivery: "parent",
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(Object.keys(agentOptionsFor(args)).length
          ? { agentOptions: agentOptionsFor(args) }
          : {}),
      }, presetId);
    } catch (err) {
      dropPending(pendingToken);
      // 认领后启动失败（用户中断/重名/容量已满等）：立刻把任务放回 open 并释放 lane，避免留下假 claimed。
      try {
        runBoard(["task", "reopen", String(task.id)], cwd, bo);
      } catch {
        /* 释放失败不掩盖原始错误 */
      }
      releaseLane(lane.lane, lane.owner, cwd, challenge);
      throw err;
    }
    noteWorker(activation.childId, challenge);
    trackWorker(activation, parent, challenge, cwd, {
      role,
      taskId: task.id,
      lane: lane.lane,
      laneOwner: lane.owner,
      autoReopen: !opts.bulk && opts.autoReopen !== false,
    });
    recordRun(challenge);
    return activation;
  };

  /** bulk（靶场批量）：完成驱动并发池——任一 worker 结束立刻补派下一个 open 任务，
   *  不等整批最慢者。flag 按「派单时 baseline 差集」归属到题，不做全局首解 cancel；
   *  停滞熔断关闭；worker 没标 done 的任务最多重试一次，再失败就 drop。 */
  const runBulk = async (args, exec, parent, cwd, challenge, started) => {
    const bo = boardOpts(parent, challenge);
    const limits = resolveLimits(cfg());
    const poolSize = Math.max(1, Math.min(16, args.limit ?? limits.poolSize));
    const maxMs = Math.max(1, Math.min(120, args.max_minutes ?? 120)) * 60_000;
    const pool = new Map();
    const attempts = new Map();
    const dispatched = [];
    const solvedFlags = new Set();
    const flagSeen = seenFor(challenge);
    // 首解即报：run 级 baseline + 1s 旗标守望——worker 写回 flag 的瞬间就落账供横幅显示，
    // 不等该 worker 跑完（bulk 里别的题还在跑，人要先看到已解出的 flag）。
    const bulkBaseline = new Set(solveFlags(cwd, bo).map(flagValue));
    let flagTimer = null;
    if (cfg().flagAlert) {
      flagTimer = setInterval(() => {
        try {
          const rows = knownFlags(cwd, bo);
          recordRejected(challenge, rows, flagSeen);
          recordNewFlags(challenge, rows.filter((f) => isFirstSolve(f) && !bulkBaseline.has(flagValue(f))), flagSeen);
        } catch {
          /* 守望失败不影响并发池 */
        }
      }, 1000);
    }
    let dropped = 0;
    let peakPool = 0;
    let rounds = 0;
    let stoppedReason = "empty";
    let waitedMs = 0;
    let overridden = false;
    let overrideRequested = false;
    let overrideNote = "";

    try {
      reclaimOrphanOwned(parent, cwd, challenge);
      runBoard(["task", "reclaim", "--minutes", "30"], cwd, bo);
    } catch {
      /* 没有卡住的任务时这条命令只打印提示，不影响派单 */
    }
    const trackGate = (gate) => {
      waitedMs += gate.waitedMs;
      overridden = overridden || gate.overridden;
      overrideRequested = overrideRequested || gate.overrideRequested;
      overrideNote = gate.overrideNote || overrideNote;
    };

    try {
      for (;;) {
        if (Date.now() - started > maxMs) {
          stoppedReason = "timeout";
          break;
        }
        if (exec.signal?.aborted) {
          stoppedReason = "interrupted";
          break;
        }
        // 补池：池空时才允许等令牌回填（池里还有人干活就不阻塞界面）
        let tasks = openTasks(cwd, bo);
        let budgetHit = false;
        let capacityBlocked = false;
        while (pool.size < poolSize && tasks.length > 0) {
          // 宿主容量（maxActiveSubagents，默认 8，整棵树共享）：到顶先不再派，等池里完成腾位。
          const cap = capacityInfo(parent);
          if (cap && cap.running >= cap.limit) {
            capacityBlocked = true;
            break;
          }
          const gate = await ensureQuota(challenge, args, exec, cwd, pool.size === 0, bo);
          trackGate(gate);
          if (exec.signal?.aborted) {
            stoppedReason = "interrupted";
            break;
          }
          if (!gate.state.ok) {
            budgetHit = true;
            break;
          }
          const task = tasks.shift();
          // baseline 必须在派单**前**快照：极快 worker 可能在 startActivation 返回前就写回 flag
          const baseline = new Set(solveFlags(cwd, bo).map(flagValue));
          let activation = null;
          try {
            activation = await dispatchTask(task, parent, exec, cwd, args, "", challenge, { bulk: true });
          } catch (err) {
            if (isCapacityError(err)) {
              // 与宿主并发上限竞态：任务已 reopen、lane 已释放，回外层等槽位再来
              capacityBlocked = true;
              break;
            }
            throw err;
          }
          if (!activation) continue;
          attempts.set(task.id, (attempts.get(task.id) || 0) + 1);
          pool.set(activation.childId, { task, activation, baseline });
          dispatched.push({ taskId: task.id, childId: activation.childId, name: activation.name, role: roleOfTask(task) });
          rounds += 1;
          peakPool = Math.max(peakPool, pool.size);
        }
        if (stoppedReason === "interrupted") break;
        if (pool.size === 0) {
          if (capacityBlocked) {
            // 容量被树里其它（非本池）子代理占满：等槽位释放，超时即停
            if (Date.now() - started > maxMs) {
              stoppedReason = "timeout";
              break;
            }
            await sleep(300);
            continue;
          }
          stoppedReason = budgetHit ? "budget" : "empty";
          break;
        }
        // 完成驱动：谁先结束谁先腾席位，立刻回到补池
        const childId = await Promise.race(
          [...pool.entries()].map(([id, item]) => item.activation.result.then(() => id, () => id)),
        );
        const item = pool.get(childId);
        pool.delete(childId);
        if (!item) continue;
        const allRows = knownFlags(cwd, bo);
        const freshRows = allRows.filter((f) => isFirstSolve(f) && !item.baseline.has(flagValue(f)));
        for (const f of freshRows) solvedFlags.add(flagValue(f));
        recordRejected(challenge, allRows, flagSeen);
        recordNewFlags(challenge, freshRows, flagSeen);
        // worker 没自己标 done：没到重试上限就释放回 open，到了就 drop
        let reopened = false;
        try {
          reopened = runBoard(["task", "reopen", String(item.task.id)], cwd, bo).status === 0;
        } catch {
          /* 黑板异常不影响收束 */
        }
        if (reopened && (attempts.get(item.task.id) || 0) >= 2) {
          try {
            runBoard(["task", "drop", String(item.task.id)], cwd, bo);
            dropped += 1;
          } catch {
            /* 同上 */
          }
        }
      }
      const exitQuota = quotaState(challenge);
      const tokenHit = exitQuota.hits.find((hit) => hit.limit === "tokens");
      return {
        kind: "run",
        challenge,
        rounds,
        dispatched,
        flags: [...solvedFlags],
        solved: solvedFlags.size > 0,
        // 首解即报：bulk 不全局停（别的题还要打），但提示主会话先报已解出的 flag、跳过 review
        ...(cfg().flagAlert && solvedFlags.size > 0
          ? { advice: "首解即报：已解出 " + solvedFlags.size + " 题，flag 见 flags 与工作台横幅；先向用户报 flag / 提交，跳过 review；剩余 open 任务如需继续再 run。" }
          : {}),
        stoppedReason,
        quota: quotaSummary(exitQuota),
        resumeAt: tokenHit ? Date.now() + (tokenHit.waitMs || 0) : 0,
        waitedMs,
        overridden,
        overrideRequested,
        overrideNote,
        stagnantRounds: 0,
        bulk: { poolSize, peakPool, solved: solvedFlags.size, dropped },
      };
    } finally {
      if (flagTimer) clearInterval(flagTimer);
      // 与单题路径一致：派出但没做完的任务释放回 open，不留假 claimed
      for (const item of dispatched) {
        try {
          runBoard(["task", "reopen", String(item.taskId)], cwd, bo);
        } catch {
          /* 已完成（done）或已释放的任务 reopen 会失败，属正常 */
        }
      }
    }
  };

  ctx.tools.register(defineTool({
    name: "muteki_dispatch",
    description:
      "派发一个 Muteki 子代理执行一个有界 Step。可选先认领 lane（同一目标同时只允许一个执行者），" +
      "并受额度闸门约束（每小时派单/成本 + 整题累计总闸，按 mode 取预设）。子代理是全新上下文，不会继承当前会话历史；" +
      "任务描述要自带背景、预期证据和停止边界。派出的 worker 受首解硬 cancel 保护：本题出现新 flag 时自动中断；role=writeup 的专职录制 worker 豁免、继续后台跑（用户中断时仍收束；bulk 除外）。",
    parameters: {
      prompt: {
        type: "string",
        required: true,
        description:
          "交给子代理的完整任务：背景、要回答的问题、预期可观察证据、停止边界。" +
          "子代理看不到当前会话，必须自包含。",
      },
      name: {
        type: "string",
        description:
          "子代理短名：必须小写字母开头，只含小写字母/数字/连字符，≤32 字符，不能是 lead，同会话内唯一；不合规会在认领 lane 之前直接报错。省略时自动生成。",
      },
      role: {
        type: "string",
        description:
          "solver（默认）或 writeup；writeup 角色是专职录制 worker：首解收束时豁免、继续后台录制（用户中断仍会收束），提示词自动补钉题纪律（MUTEKI_CHALLENGE）。",
      },
      lane: {
        type: "string",
        description: "可选：先认领的资源 lane（如 target-1.2.3.4:80、challenge-web-01）。认领失败则不派单。",
      },
      lane_ttl: {
        type: "number",
        description: "lane 认领的有效秒数，默认 900。",
      },
      provider: {
        type: "string",
        description: "子代理 LLM provider id（与 model 同时提供才生效）。",
      },
      model: {
        type: "string",
        description: "子代理 model id（与 provider 同时提供才生效）。",
      },
      reasoning_effort: {
        type: "string",
        description: "子代理思考强度 id（requires provider + model）。",
      },
      cwd: {
        type: "string",
        description: "子代理工作目录；也决定 board.py 使用哪个工作区级黑板。省略时用会话工作目录（与子代理默认同源）。",
      },
      ...overrideParams,
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", required: true, const: "activation" },
          childId: { type: "string", required: true },
          name: { type: "string", required: true },
          cwd: { type: "string", required: true },
          challenge: { type: "string", required: true },
          role: { type: "string", required: true },
        },
      },
      render: (_args, value) => [
        { type: "text", text: `已派发子代理 ${value.name}（${value.childId}）· 题 ${value.challenge} · cwd ${value.cwd}` + writeupHint() },
      ],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent) {
        throw new Error("muteki_dispatch 需要一个调用者 agent（exec.agent 为空）");
      }
      const subagents = ctx.get("subagents");
      if (!subagents) {
        throw new Error("muteki_dispatch 需要 subagents 服务，但当前 scope 不可用");
      }

      const cwd = args.cwd || (await sessionCwd(exec.agent, exec.signal)) || process.cwd();
      const bo = boardOpts(parent);
      const challenge = currentChallenge(cwd, bo);
      const cbo = boardOpts(parent, challenge);

      const { state: quota, overrideNote } = await ensureQuota(challenge, args, exec, cwd, false, cbo);
      if (!quota.ok) {
        throw new Error(
          `muteki_dispatch ${quotaMessage(challenge, quota)}${overrideNote ? ` ${overrideNote}` : ""}`,
        );
      }

      // 宿主对子代理 name 有命名规则（^[a-z][a-z0-9-]{0,31}$、不能是 lead、兄弟间唯一），
      // 不合规要到 startActivation 才抛错——那时 lane 已认领，会留孤儿认领。先校验再认领。
      const AGENT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
      if (args.name !== undefined && args.name !== null && args.name !== "") {
        if (typeof args.name !== "string" || !AGENT_NAME.test(args.name) || args.name === "lead") {
          throw new Error(
            `name「${args.name}」不合规：必须小写字母开头、只含小写字母/数字/连字符、≤32 字符，且不能是 lead；省略 name 则由宿主自动命名。`,
          );
        }
      }

      if (args.lane) {
        if (!existsSync(config.boardPy)) {
          throw new Error(`lane 认领失败：找不到 board.py（${config.boardPy}）`);
        }
        const claimed = runBoard(
          [
            "claim",
            args.lane,
            "--owner",
            parent.id,
            "--ttl",
            String(args.lane_ttl ?? 900),
            "--note",
            (args.name || args.prompt.slice(0, 60)).replace(/\s+/g, " "),
          ],
          cwd,
          cbo,
        );
        if (claimed.status !== 0) {
          const detail = claimed.out;
          throw new Error(`lane 认领失败：${detail || `exit ${claimed.status}`}`);
        }
      }

      const pendingToken = notePending(challenge);
      armWatch(cwd, challenge, cbo);
      const role = args.role === "writeup" ? "writeup" : "solver";
      const presetId = workerPresetFor(role);
      let activation;
      try {
        activation = await startActivationSafe(subagents, {
          provider: "spawn",
          label: args.name || (role === "writeup" ? "writeup-worker" : "muteki-worker"),
          ...(args.name ? { name: args.name } : {}),
          prompt: [{ type: "text", text: args.prompt + "\n\n## 预算（软收敛，硬闸仍会拦）\n" + budgetLine(challenge) + (role === "writeup" ? writeupPinBlock(challenge) : pinBlock(challenge)) + writeupBlock(cwd, challenge) + lessonsBlock(cwd, challenge) }],
          parent,
          signal: exec.signal,
          delivery: "parent",
          ...(args.cwd ? { cwd: args.cwd } : {}),
          ...(Object.keys(agentOptionsFor(args)).length
            ? { agentOptions: agentOptionsFor(args) }
            : {}),
        }, presetId);
      } catch (err) {
        dropPending(pendingToken);
        // 起子代理失败（含宿主拒绝重名/容量已满）：把刚认领的 lane 释放回去，别留孤儿认领挡住别的代理。
        // release 要带认领时的 owner（否则默认 anon，与 parent.id 不匹配会拒放）。
        if (args.lane) {
          try {
            runBoard(["release", args.lane, "--owner", parent.id], cwd, cbo);
          } catch {
            /* 释放失败不掩盖原始错误 */
          }
        }
        if (isCapacityError(err)) {
          const cap = capacityInfo(parent);
          throw new Error(`子代理并发已满${cap ? `（${cap.running}/${cap.limit}）` : ""}：宿主活跃子代理上限已到，等现有子代理结束后再派单。`);
        }
        throw err;
      }

      noteWorker(activation.childId, challenge);
      trackWorker(activation, parent, challenge, cwd, { role, lane: args.lane || "", laneOwner: parent.id, autoReopen: false });
      recordRun(challenge);
      return { kind: "activation", childId: activation.childId, name: activation.name, cwd, challenge, role };
    },
  }));

  ctx.tools.register(defineTool({
    name: "muteki_continue",
    description:
      "续聊一个之前派出的 worker（同一子会话上下文 / 宿主冷恢复），用于 Review 返工、补充证据或写题补录；不新建 worker。" +
      "child_id 取自 muteki_dispatch / muteki_tick / muteki_run / muteki_review 的返回。worker 仍在跑时消息作为 steer 注入下一步；已结束则唤醒它继续同一上下文。" +
      "cwd/challenge 省略时按该 worker 上次派单信息自动带上。受额度闸门约束（消耗 1 次派单令牌与成本记账）。",
    parameters: {
      child_id: {
        type: "string",
        required: true,
        description: "要续聊的 worker 的 childId（会话 id）。",
      },
      message: {
        type: "string",
        required: true,
        description: "追加给该 worker 的任务/纠正/补充要求（自包含，它会带着自己上下文继续）。",
      },
      cwd: {
        type: "string",
        description: "可选：黑板工作目录；省略时用该 worker 上次派单的 cwd，再退回会话工作目录。",
      },
      challenge: {
        type: "string",
        description: "可选：题名；省略时用该 worker 上次派单的题名，再退回当前会话的当前题。",
      },
      ...overrideParams,
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", required: true, const: "continue" },
          childId: { type: "string", required: true },
          messageId: { type: "string", required: true },
          cwd: { type: "string", required: true },
          challenge: { type: "string", required: true },
          live: { type: "boolean", required: true },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: `已向 worker ${value.childId} 追加消息（${value.live ? "运行中 steer" : "续聊唤醒"}）· 题 ${value.challenge} · cwd ${value.cwd}`,
        },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent) throw new Error("muteki_continue 需要一个调用者 agent（exec.agent 为空）");
      const subagents = ctx.get("subagents");
      if (!subagents || typeof subagents.sendMessage !== "function") {
        throw new Error("muteki_continue 需要支持 sendMessage 的 subagents 服务，但当前 scope 不可用");
      }
      const childId = String(args.child_id || "").trim();
      if (!childId) throw new Error("muteki_continue 需要 child_id");
      const message = String(args.message || "").trim();
      if (!message) throw new Error("muteki_continue 需要非空 message");
      const known = knownWorkers.get(childId);
      const cwd = args.cwd || known?.cwd || (await sessionCwd(parent, exec.signal)) || process.cwd();
      const bo = boardOpts(parent);
      const challenge =
        String(args.challenge || known?.challenge || "").trim() || currentChallenge(cwd, bo);
      const cbo = boardOpts(parent, challenge);
      const { state: quota, overrideNote } = await ensureQuota(challenge, args, exec, cwd, false, cbo);
      if (!quota.ok) {
        throw new Error(`muteki_continue ${quotaMessage(challenge, quota)}${overrideNote ? ` ${overrideNote}` : ""}`);
      }
      const role = known?.role || "solver";
      const live = liveWorkers.has(childId);
      // 先记成本归因（冷唤醒时 subagent/start 可能比 sendMessage 返回更早）。
      if (!workerStarts.has(childId)) workerStarts.set(childId, Date.now());
      workerChallenge.set(childId, challenge);
      let waiter = null;
      if (!live) {
        waiter = new Promise((resolve) => resumedResolvers.set(childId, resolve));
      }
      armWatch(cwd, challenge, cbo);
      const text = message + "\n\n## 预算（软收敛，硬闸仍会拦）\n" + budgetLine(challenge) + pinBlock(challenge);
      let messageId;
      try {
        messageId = await subagents.sendMessage(parent, childId, [{ type: "text", text }], {
          signal: exec.signal,
        });
      } catch (err) {
        if (!live) {
          resumedResolvers.delete(childId);
          workerStarts.delete(childId);
          workerChallenge.delete(childId);
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`续聊 worker ${childId} 失败：${reason}（worker 可能已不可恢复，可改用 muteki_dispatch 新建）`);
      }
      if (!live && waiter) {
        const pseudo = { childId, name: childId, result: waiter };
        trackWorker(pseudo, parent, challenge, cwd, {
          role,
          taskId: known?.taskId,
          autoReopen: false,
        });
      }
      recordRun(challenge);
      return {
        kind: "continue",
        childId,
        messageId: String(messageId || ""),
        cwd,
        challenge,
        live,
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "muteki_tick",
    description:
      "驱动一轮 Muteki 调度：从黑板任务队列取最高优先级的 open 任务（最多 limit 个），" +
      "原子认领后各派一个全新上下文的子代理执行，返回派单结果。子代理结束后会把结论写回黑板并把任务标 done。" +
      "派出的 worker 受首解硬 cancel 保护：本题出现新 flag 时自动中断解题 worker；标题以 [writeup] 开头的录制任务豁免、继续后台跑（用户中断时仍全部收束；bulk 除外）。",
    parameters: {
      limit: {
        type: "number",
        description: "本轮最多派几个任务，1-4，默认 2。",
      },
      cwd: {
        type: "string",
        description: "黑板工作目录（决定用哪个工作区的 board.db）。省略时用会话工作目录（与子代理默认同源）。",
      },
      ...overrideParams,
      provider: {
        type: "string",
        description: "子代理 LLM provider id（与 model 同时提供才生效）。",
      },
      model: {
        type: "string",
        description: "子代理 model id（与 provider 同时提供才生效）。",
      },
      reasoning_effort: {
        type: "string",
        description: "子代理思考强度 id（requires provider + model）。",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", required: true, const: "tick" },
          cwd: { type: "string", required: true },
          challenge: { type: "string", required: true },
          dispatched: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                taskId: { type: "number", required: true },
                childId: { type: "string", required: true },
                name: { type: "string", required: true },
                role: { type: "string", required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text:
            `题 ${value.challenge} · cwd ${value.cwd}\n` +
            (value.dispatched.length
              ? `本轮派发 ${value.dispatched.length} 个任务：` +
                value.dispatched.map((item) => `t${item.taskId}→${item.name}（${item.childId}）`).join("、")
              : "任务队列里没有可派发的 open 任务。") +
            writeupHint(),
        },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent) throw new Error("muteki_tick 需要一个调用者 agent（exec.agent 为空）");
      const subagents = ctx.get("subagents");
      if (!subagents) throw new Error("muteki_tick 需要 subagents 服务，但当前 scope 不可用");
      const cwd = args.cwd || (await sessionCwd(exec.agent, exec.signal)) || process.cwd();
      const bo = boardOpts(parent);
      const challenge = currentChallenge(cwd, bo);
      const cbo = boardOpts(parent, challenge);
      const limit = Math.max(1, Math.min(4, args.limit ?? 2));
      // 与 muteki_run 一致：先回收上次中断/崩溃后卡在 claimed 的任务，否则手动 tick 会看到空队列。
      try {
        reclaimOrphanOwned(parent, cwd, challenge);
        runBoard(["task", "reclaim", "--minutes", "30"], cwd, cbo);
      } catch {
        /* 没有卡住的任务时这条命令只打印提示，不影响派单 */
      }
      const tasks = openTasks(cwd, cbo).slice(0, limit);
      if (tasks.length === 0) return { kind: "tick", dispatched: [], cwd, challenge };

      const context = runBoard(["context"], cwd, cbo);
      const contextText = context.out.slice(0, 6000);

      const dispatched = [];
      for (const task of tasks) {
        const { state } = await ensureQuota(challenge, args, exec, cwd, false, cbo);
        if (!state.ok) break;
        const cap = capacityInfo(parent);
        if (cap && cap.running >= cap.limit) break; // 宿主容量已满：本轮先派到这里
        let activation = null;
        try {
          activation = await dispatchTask(task, parent, exec, cwd, args, contextText, challenge);
        } catch (err) {
          if (isCapacityError(err)) break;
          throw err;
        }
        if (!activation) continue;
        dispatched.push({
          taskId: task.id,
          childId: activation.childId,
          name: activation.name,
          role: roleOfTask(task),
        });
      }
      return { kind: "tick", dispatched, cwd, challenge };
    },
  }));

  ctx.tools.register(defineTool({
    name: "muteki_run",
    description:
      "自动循环驱动 Muteki 蜂群：反复从任务队列认领 open 任务并派子代理，等这一批完成后检查黑板，" +
      "队列空、出现 flag、超时、额度用尽、用户中断（interrupted）或连续多轮无进展（stagnation）就停止，返回 stoppedReason、quota 明细与 resumeAt。" +
      "首解时只中断解题 worker（标题以 [writeup] 开头的录制任务豁免、继续后台跑）；用户中断时全部收束（含录制 worker）；收束结果见 hardCancel（含 exempted）；hardCancelOnFlag=false 可关首解收束。" +
      "mode=bulk 时改走靶场批量路径：完成驱动并发池（tier lite/standard/max = 池 4/8/16），任一 worker 结束立刻补派，" +
      "flag 按题归属、不做全局首解 cancel、无停滞熔断；整批题共用一个 challenge，适合一次打几十上百道独立题。" +
      "派单速率用令牌桶（开局可突发 burstRuns 个，之后按 maxRunsPerHour 回填）；" +
      "onQuota=wait 时令牌不足会等回填（最多 maxWaitMinutes），attended 下也可带 override_quota=true 显式越过速率限制（留痕，不越过成本/整题总闸）。" +
      "适合「给一批任务，自己跑到出结果」。",
    parameters: {
      challenge: {
        type: "string",
        description:
          "本轮题名（如 web-8080）。开工前会执行 board.py use 切到这道题，" +
          "旧题的 fact/deadend/task/flag 全部不可见，不会污染本轮首解判定。" +
          "省略时自动生成 run-<时间戳>。",
      },
      max_minutes: {
        type: "number",
        description: "最长运行分钟数，默认 20，上限 120。",
      },
      max_rounds: {
        type: "number",
        description: "最多轮数，默认 10，上限 50。",
      },
      limit: {
        type: "number",
        description: "每轮最多并行派几个子代理，1-4，默认 2；mode=bulk 时为并发池上限 1-16（省略按 tier）。",
      },
      cwd: {
        type: "string",
        description: "黑板工作目录（决定用哪个工作区的 board.db）。省略时用会话工作目录（与子代理默认同源）。",
      },
      ...overrideParams,
      provider: {
        type: "string",
        description: "子代理 LLM provider id（与 model 同时提供才生效）。",
      },
      model: {
        type: "string",
        description: "子代理 model id（与 provider 同时提供才生效）。",
      },
      reasoning_effort: {
        type: "string",
        description: "子代理思考强度 id（requires provider + model）。",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", required: true, const: "run" },
          challenge: { type: "string", required: true },
          rounds: { type: "number", required: true },
          dispatched: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                taskId: { type: "number", required: true },
                childId: { type: "string", required: true },
                name: { type: "string", required: true },
                role: { type: "string", required: true },
              },
            },
          },
          flags: {
            type: "array",
            required: true,
            items: { type: "string" },
          },
          stoppedReason: { type: "string", required: true },
          quota: quotaSchema,
          resumeAt: { type: "number" },
          waitedMs: { type: "number" },
          overridden: { type: "boolean" },
          overrideRequested: { type: "boolean" },
          overrideNote: { type: "string" },
          stagnantRounds: { type: "number" },
          // 生效每轮并发（attended，clamp 1-4）；bulk 不返回此键
          limit: { type: "number" },
          // 首解即报：是否解出 flag + 给主会话的下一步提示（跳过 review 直接报 flag）
          solved: { type: "boolean" },
          advice: { type: "string" },
          // 首解/用户中断时发出的 worker 收束（覆盖 tick/dispatch 派出的活 worker）；
          // 首解时 exempted = 被豁免、继续后台跑的 [writeup] 录制 worker（用户中断时恒为空）
          hardCancel: {
            type: "object",
            additionalProperties: false,
            properties: {
              cancelled: { type: "number", required: true },
              errors: { type: "array", required: true, items: { type: "string" } },
              exempted: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    childId: { type: "string", required: true },
                    taskId: { type: "number" },
                    challenge: { type: "string" },
                  },
                },
              },
            },
          },
          bulk: {
            type: "object",
            additionalProperties: false,
            properties: {
              poolSize: { type: "number", required: true },
              peakPool: { type: "number", required: true },
              solved: { type: "number", required: true },
              dropped: { type: "number", required: true },
            },
          },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text:
            `muteki_run 结束（题 ${value.challenge}，${value.stoppedReason}）：` +
            (value.bulk ? `${value.rounds} 次派单，` : `${value.rounds} 轮，`) +
            `派发 ${value.dispatched.length} 个子代理` +
            (value.bulk ? "" : `，每轮上限 ${value.limit}`) +
            (value.bulk
              ? `\n批量模式：并发池 ${value.bulk.poolSize}（峰值 ${value.bulk.peakPool}），按题归属 flag ${value.bulk.solved} 个，重试耗尽放弃 ${value.bulk.dropped} 题`
              : "") +
            (value.dispatched && value.dispatched.length
              ? "\n子代理 childId：" +
                value.dispatched.slice(0, 20).map((item) => `t${item.taskId}→${item.name}（${item.childId}）`).join("、") +
                (value.dispatched.length > 20 ? `… 等 ${value.dispatched.length} 个` : "")
              : "") +
            (value.flags.length ? `，本轮新 flag：${value.flags.join(", ")}` : "") +
            (value.waitedMs ? `，等令牌 ${Math.round(value.waitedMs / 1000)}s` : "") +
            (value.overrideRequested
              ? value.overridden
                ? "，人工授权已越过速率限制（已留痕）"
                : "，人工授权已留痕（本轮令牌充足，未实际放宽）"
              : "") +
            (value.stagnantRounds ? `，连续 ${value.stagnantRounds} 轮无新增 fact/flag` : "") +
            (value.stoppedReason === "stagnation"
              ? "\n已写一条 review（kind=gap）：先 board.py review list --status open 看意见，再决定换方向还是换引擎，不要原样重跑。"
              : "") +
            (value.stoppedReason === "interrupted"
              ? "\n被用户中断而停止（不是额度用尽）；未做完的任务已释放回队列，可再跑一次 muteki_run 继续。"
              : "") +
            (value.stoppedReason === "capacity"
              ? "\n宿主活跃子代理并发已满（maxActiveSubagents），本轮未派满就停了；等其它子代理结束后再跑一次 muteki_run。"
              : "") +
            (value.hardCancel
              ? value.stoppedReason === "interrupted"
                ? `
用户中断收束：已中断 ${value.hardCancel.cancelled} 个在跑 worker（含 tick/dispatch 派出的）` +
                  (value.hardCancel.errors.length ? `；${value.hardCancel.errors.length} 个失败已留痕 subagents.jsonl` : "")
                : `
首解硬收束：已中断 ${value.hardCancel.cancelled} 个解题 worker（含 tick/dispatch 派出的）` +
                  (value.hardCancel.exempted && value.hardCancel.exempted.length
                    ? `；豁免 ${value.hardCancel.exempted.length} 个 [writeup] 录制 worker 继续在后台运行（不随首解中断）`
                    : "") +
                  (value.hardCancel.errors.length ? `；${value.hardCancel.errors.length} 个失败已留痕 subagents.jsonl` : "")
              : "") +
            (value.advice ? `\n${value.advice}` : "") +
            (value.quota
              ? `\n额度（${value.quota.mode}，成本口径 ${value.quota.costBasis}）：令牌 ${value.quota.tokens}/${value.quota.burstRuns}` +
                `（回填 ${value.quota.runsPerHour} 次/h，${value.quota.onQuota}）；` +
                `整题 ${value.quota.runsTotal}/${value.quota.runsPerChallenge} 次、` +
                `$${value.quota.costTotal}/${value.quota.costPerChallenge}；` +
                `每小时成本 $${value.quota.costHour}/${value.quota.costPerHour}` +
                (value.quota.limitHit ? `（命中 ${value.quota.limitHit}）` : "")
              : "") +
            (value.overrideNote ? `\n${value.overrideNote}` : "") +
            (value.resumeAt
              ? `\n约 ${new Date(value.resumeAt).toLocaleTimeString()} 回填出下一个令牌；要继续可再跑一次 muteki_run，或带 override_quota=true（仅 attended、只越过速率限制）。`
              : "") +
            writeupHint(),
        },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent) throw new Error("muteki_run 需要一个调用者 agent（exec.agent 为空）");
      const subagents = ctx.get("subagents");
      if (!subagents) throw new Error("muteki_run 需要 subagents 服务，但当前 scope 不可用");
      const cwd = args.cwd || (await sessionCwd(exec.agent, exec.signal)) || process.cwd();
      const limit = Math.max(1, Math.min(4, args.limit ?? 2));
      const maxRounds = Math.max(1, Math.min(50, args.max_rounds ?? 10));
      const maxMs = Math.max(1, Math.min(120, args.max_minutes ?? 20)) * 60_000;
      const started = Date.now();

      // 按题隔离：开工前切到本轮题名，旧题数据全部不可见；
      // 再快照现有 flag 作为 baseline，只有本轮新出现的 flag 才算首解。
      const challenge =
        String(args.challenge || "").trim() ||
        `run-${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}`;
      // use 只写本会话自己的当前题（MUTEKI_SESSION_ID=主控会话 id）+ 全局兜底，多会话互不串题。
      const used = runBoard(["use", challenge], cwd, boardOpts(parent));
      if (used.status !== 0) {
        throw new Error(`切换题名 ${challenge} 失败：${used.out.slice(0, 200)}`);
      }
      const bo = boardOpts(parent, challenge);
      // bulk（靶场批量）：完成驱动并发池，与单题攻坚的轮同步循环是两条路径。
      if (resolveLimits(cfg()).mode === "bulk") {
        return await runBulk(args, exec, parent, cwd, challenge, started);
      }
      const baseline = new Set(solveFlags(cwd, bo).map(flagValue));
      const freshFlags = () =>
        solveFlags(cwd, bo).filter((flag) => !baseline.has(flagValue(flag)));
      // 检测到新 flag 的同时落账 flags.jsonl（工作台横幅即时可见）；
      // seen 与哨兵/bulk 共用，同一条 flag 不会重复落账。rejected 补状态更新行。
      const alertFlags = () => {
        const rows = freshFlags();
        recordRejected(challenge, knownFlags(cwd, bo), seenFor(challenge));
        recordNewFlags(challenge, rows, seenFor(challenge));
        // 同步哨兵 baseline：run 自己已报过的 flag 不再被 watchTick 下一拍当成「新旗」再判一次
        // （豁免的 writeup worker 还在跑时 watchTimer 不会停，原来这里会多调一次 cancelOnFlag，
        //  留下重复的 flag-cancel 留痕 / 对已收束 worker 再 interrupt 一遍）。
        if (watchChallenge === challenge && watchBaseline) {
          for (const f of rows) watchBaseline.add(flagValue(f));
        }
        return rows.map(flagValue);
      };

      const dispatched = [];
      let rounds = 0;
      let stoppedReason = "empty";
      let hardCancel = null;
      let waitedMs = 0;
      let overridden = false;
      let overrideNote = "";
      let overrideRequested = false;
      const limits = resolveLimits(cfg());
      let progress = progressSnapshot(cwd, bo);
      let stagnantRounds = 0;

      // 开工前回收「中断/崩溃后卡在 claimed」的任务：本 owner 且不在 live 里的立即 reopen + 老的 30 分钟 reclaim。
      try {
        reclaimOrphanOwned(parent, cwd, challenge);
        runBoard(["task", "reclaim", "--minutes", "30"], cwd, bo);
      } catch {
        /* 没有卡住的任务时这条命令只打印提示，不影响派单 */
      }

      try {
        while (rounds < maxRounds) {
        if (Date.now() - started > maxMs) {
          stoppedReason = "timeout";
          break;
        }
        const gate = await ensureQuota(challenge, args, exec, cwd, true, bo);
        waitedMs += gate.waitedMs;
        overridden = overridden || gate.overridden;
        overrideNote = gate.overrideNote || overrideNote;
        overrideRequested = overrideRequested || gate.overrideRequested;
        // 等令牌期间被用户中断：如实报 interrupted，不要伪装成额度用尽（budget）。
        if (exec.signal?.aborted) {
          stoppedReason = "interrupted";
          break;
        }
        if (!gate.state.ok) {
          stoppedReason = "budget";
          break;
        }
        // 批间/等令牌期间哨兵可能已报首解：别往已解出的题再派新单。
        if (alertFlags().length > 0) {
          hardCancel = cancelOnFlag();
          stoppedReason = "flag";
          break;
        }
        // 本轮批次内的额度判定：人工授权只放宽「派单令牌」，成本与整题总闸照常拦。
        const roundQuotaOk = () => {
          const state = quotaState(challenge);
          if (state.ok) return true;
          return gate.rateBypassed && state.hits.every((hit) => hit.limit === "tokens");
        };
        const tasks = openTasks(cwd, bo).slice(0, limit);
        if (tasks.length === 0) {
          stoppedReason = "empty";
          break;
        }

        rounds += 1;
        const context = runBoard(["context"], cwd, bo);
        const contextText = context.out.slice(0, 6000);
        const batch = [];
        let capacityBlocked = false;
        for (const task of tasks) {
          if (!roundQuotaOk()) break;
          // 宿主活跃子代理容量（树共享）：到顶就等到有槽位（不超过本轮 max_minutes）或中断。
          const cap = capacityInfo(parent);
          if (cap && cap.running >= cap.limit) {
            if (!(await waitForCapacity(parent, exec, started + maxMs))) {
              capacityBlocked = true;
              break;
            }
          }
          let activation = null;
          try {
            activation = await dispatchTask(
              task,
              parent,
              exec,
              cwd,
              args,
              contextText,
              challenge,
              // run 自己会在 finally 统一 reopen 未完成任务；轮间不自动 reopen，
              // 否则 worker 没标 done 的任务会在同一轮多轮循环里被反复重派、饿死后面的任务。
              { remainingMs: Math.max(0, maxMs - (Date.now() - started)), autoReopen: false },
            );
          } catch (err) {
            if (isCapacityError(err)) {
              capacityBlocked = true;
              break;
            }
            throw err;
          }
          if (!activation) continue;
          batch.push({ task, activation });
          dispatched.push({
            taskId: task.id,
            childId: activation.childId,
            name: activation.name,
            role: roleOfTask(task),
          });
        }
        if (batch.length === 0) {
          if (capacityBlocked) {
            stoppedReason = exec.signal?.aborted ? "interrupted" : "capacity";
            break;
          }
          stoppedReason = "empty";
          break;
        }

        // 等这一批：正常完成、任一子代理写回 flag（首解硬 cancel）、或用户中断。
        let batchDone = false;
        const resultsPromise = Promise.allSettled(batch.map((item) => item.activation.result)).then(() => {
          batchDone = true;
        });
        const flagPromise = (async () => {
          // 首解即报开启时把探测加密到 1s，让横幅/收束更快跟上 worker 写回
          const interval = cfg().flagAlert ? 1000 : 2000;
          while (!batchDone) {
            await sleep(interval);
            if (exec.signal?.aborted) return "aborted";
            if (alertFlags().length > 0) return "flag";
          }
          if (exec.signal?.aborted) return "aborted";
          return alertFlags().length > 0 ? "flag" : "done";
        })();
        runPolling += 1;
        let winner;
        try {
          winner = await Promise.race([
            resultsPromise.then(() => "done"),
            flagPromise,
          ]);
        } finally {
          runPolling -= 1;
        }
        if (winner === "aborted" || exec.signal?.aborted) {
          // 用户中断也要把在跑 worker 收掉，否则它们继续烧额度、收束消息反复唤醒主会话。
          hardCancel = cancelAllWorkers("interrupted");
          stoppedReason = "interrupted";
          break;
        }
        if (winner === "flag") {
          // 中断范围是全部活 worker（含 tick/dispatch 派出的），不只是本批。
          hardCancel = cancelOnFlag();
          stoppedReason = "flag";
          break;
        }

        const flags = alertFlags();
        if (flags.length > 0) {
          hardCancel = cancelOnFlag();
          stoppedReason = "flag";
          break;
        }
        if (Date.now() - started > maxMs) {
          stoppedReason = "timeout";
          break;
        }
        // 停滞熔断：连续 N 轮没有新增带证据 fact / flag 就停下来找人，
        // 而不是继续烧派单额度去重试同一条死路。硬题该被「没进展」拦，不该被「次数」拦。
        const nowProgress = progressSnapshot(cwd, bo);
        if (nowProgress.factId > progress.factId || nowProgress.flagCount > progress.flagCount) {
          progress = nowProgress;
          stagnantRounds = 0;
        } else {
          stagnantRounds += 1;
          if (limits.stagnationLimit > 0 && stagnantRounds >= limits.stagnationLimit) {
            stoppedReason = "stagnation";
            try {
              runBoard(
                [
                  "review", "add", "--kind", "gap",
                  "--note",
                  `连续 ${stagnantRounds} 轮派单没有新增带证据的 fact 或 flag（只产出 observation / deadend，或什么都没写）。` +
                    "建议人工换思路：核对 deadend 是否已覆盖当前方向、是否缺入口/凭据/原语，或换异构引擎（muteki_cli）打一遍。",
                ],
                cwd,
                bo,
              );
            } catch {
              /* 写复核意见失败不影响收束 */
            }
            break;
          }
        }

        // 额度不在这里判：回到循环顶部由 ensureQuota 统一处理（onQuota=wait 时会等令牌回填）。
        // 若在这里直接 budget 停掉，刚派完一批就退出，等待机制永远没机会生效。
        await sleep(500);
      }

      if (rounds >= maxRounds && stoppedReason === "empty") {
        const tasks = openTasks(cwd);
        if (tasks.length > 0) stoppedReason = "rounds";
      }

      const exitQuota = quotaState(challenge);
      const tokenHit = exitQuota.hits.find((hit) => hit.limit === "tokens");
      return {
        kind: "run",
        challenge,
        rounds,
        // 生效的每轮并发（args.limit 已 clamp 到 1-4）。报出来避免把
        // 「多轮累计派发数」误读成「同时并行数」。
        limit,
        dispatched,
        flags: freshFlags().map(flagValue),
        solved: stoppedReason === "flag",
        // 首解即报：提示主会话别等 review，立刻报 flag / 提交（比赛抢速度）；
        // 有豁免的 [writeup] 录制 worker 在后台跑时走两段式交付（先报 flag 开下一题，录像完成再 build + 说已交付）。
        ...(cfg().flagAlert && stoppedReason === "flag"
          ? {
              advice:
                "首解即报：已解出 flag，立即向用户报出 flag 值并提交（有平台提交能力则提交），跳过 review。" +
                (hardCancel?.exempted?.length
                  ? "不要等 writeup，也不要现在说「已交付」：豁免的录制 worker 仍在后台跑；你可以直接开始下一题。收到它的完成通知后，对那道题执行 board.py writeup build --challenge <旧题名> --out <目标 docx>，验证后再向用户说已交付。"
                  : ""),
            }
          : {}),
        stoppedReason,
        quota: quotaSummary(exitQuota),
        resumeAt: tokenHit ? Date.now() + (tokenHit.waitMs || 0) : 0,
        waitedMs,
        overridden,
        overrideRequested,
        overrideNote,
        stagnantRounds,
        // 首解/中断时实际发出的 worker 收束（含 tick/dispatch 派出的）；errors 非空=有中断失败留痕
        ...(hardCancel ? { hardCancel } : {}),
      };
      } finally {
        // 无论正常结束、超时还是被用户中断，都把本轮「派出但没做完」的任务
        // 释放回 open，避免任务卡死在 claimed 让下一轮 muteki_run 取到空队列。
        // 例外：首解收束时豁免的 [writeup] 录制 worker 仍在后台跑（还挂在 liveWorkers 上）——
        // 它的任务保持 claimed，不 reopen，免得被后续派单重复认领。
        const exemptIds = new Set((hardCancel?.exempted || []).map((x) => x.childId));
        for (const item of dispatched) {
          if (exemptIds.has(item.childId) && liveWorkers.has(item.childId)) continue;
          try {
            runBoard(["task", "reopen", String(item.taskId)], cwd, bo);
          } catch {
            /* 已完成（done）的任务 reopen 会失败，属正常 */
          }
        }
      }
    },
  }));

  ctx.tools.register(defineTool({
    name: "muteki_review",
    description:
      "起一个只读 Reviewer 子代理审当前黑板：质疑没有证据的结论、指出重复、找验证缺口，" +
      "并把意见写回黑板（review add）。它不碰目标、不执行攻击命令；审完返回本次新增意见。",
    parameters: {
      cwd: {
        type: "string",
        description: "黑板工作目录（决定审哪个工作区），默认当前进程目录。",
      },
      focus: {
        type: "string",
        description: "可选：本次重点审什么，例如「只看 web 链路的事实是否真有证据」。",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", required: true, const: "review" },
          childId: { type: "string", required: true },
          name: { type: "string", required: true },
          created: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "number", required: true },
                kind: { type: "string", required: true },
                note: { type: "string", required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: value.created.length
            ? `Reviewer 写了 ${value.created.length} 条意见：` +
              value.created.map((item) => `r${item.id}[${item.kind}]`).join("、")
            : "Reviewer 没有发现需要记录的问题。",
        },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent) {
        throw new Error("muteki_review 需要一个调用者 agent（exec.agent 为空）");
      }
      const subagents = ctx.get("subagents");
      if (!subagents) {
        throw new Error("muteki_review 需要 subagents 服务，但当前 scope 不可用");
      }
      const cwd = args.cwd || (await sessionCwd(exec.agent, exec.signal)) || process.cwd();
      const bo = boardOpts(parent);
      const challenge = currentChallenge(cwd, bo);
      const cbo = boardOpts(parent, challenge);
      const before = new Set(openReviewIds(cwd, cbo));
      const board = runBoard(["context"], cwd, cbo);
      const boardText = board.out.slice(0, 8000);
      const focus = args.focus ? `4. 本次重点：${args.focus}\n` : "";
      const psCh = String(challenge || "default").replace(/'/g, "''");
      const pin = `$env:MUTEKI_CHALLENGE='${psCh}';`;

      const prompt = fillCmd(`你是 Muteki 蜂群的 Reviewer（只读审图者）。
你只审黑板上的结论，不接触目标、不执行攻击命令、不修改黑板以外的任何东西。

当前题：${challenge}（黑板已按题隔离；只审这道题，不要引入旧题的结论）
每条 board.py 命令前先钉死本题：\`${pin}\`（或带 --challenge ${challenge}）。绝对不要运行 board.py use。

## 当前黑板
${boardText}

## 你的职责
1. 质疑证据不足：observation 被当结论用、fact 的证据与内容对不上、来源不明。
2. 指出重复：同一结论换了措辞写了两遍（指出 target）。
3. 找验证缺口：哪些结论只是猜测、哪些方向没被测过、哪些 flag 候选没验证。
${focus}
## 输出方式（必须用命令行写回黑板，不能只写在回复里）
每条意见一条命令（命令前都带 ${pin}）：
${pin} & {{PYTHON}} {{BOARD}} review add --kind challenge --target f3 --note "<具体质疑>"
${pin} & {{PYTHON}} {{BOARD}} review add --kind merge --target f5 --note "<与 f4 重复>"
${pin} & {{PYTHON}} {{BOARD}} review add --kind gap --note "<缺什么验证>"
最多 6 条；没有问题就不要写。完成后回复一句：写了 N 条复核意见。`);

      let activation;
      try {
        activation = await startActivationSafe(subagents, {
          provider: "spawn",
          label: "review",
          prompt: [{ type: "text", text: prompt }],
          parent,
          signal: exec.signal,
          delivery: "parent",
          cwd,
        }, workerPresetFor("solver"));
      } catch (err) {
        if (isCapacityError(err)) {
          const cap = capacityInfo(parent);
          throw new Error(`子代理并发已满${cap ? `（${cap.running}/${cap.limit}）` : ""}：等现有子代理结束后再运行 muteki_review。`);
        }
        throw err;
      }

      rememberWorker(activation.childId, { cwd, challenge, role: "solver" });
      try {
        await activation.result;
      } catch {
        /* 审图失败也要把已经写进去的意见带回来 */
      }

      const created = openReviewIds(cwd, cbo)
        .filter((id) => !before.has(id))
        .map((id) => {
          const row = reviewRow(cwd, id, cbo);
          return { id, kind: row?.kind || "gap", note: row?.note || "" };
        });

      return { kind: "review", childId: activation.childId, name: activation.name, created };
    },
  }));

  // ── muteki_cli：用本地 Claude Code CLI 跑一个异构 Step ────────────────────
  ctx.tools.register(defineTool({
    name: "muteki_cli",
    description:
      "用本地 Claude Code CLI（独立 config-worker 配置、DeepSeek 后端、无插件无记忆）跑一个自包含 Step，" +
      "返回它的最终输出与本次花费。用于与 DSH 子代理做异构竞速：同一道题让不同引擎各打一遍，" +
      "结论仍写回同一块黑板。注意它是独立进程，不占 subagents 席位。",
    parameters: {
      prompt: {
        type: "string",
        required: true,
        description:
          "完整自包含的任务。必须告诉它：先用 context 命令读黑板（命令绝对路径见 muteki-board 技能）、只推进这一条、" +
          "结论用 fact --artifact 写回、结束后 task done。",
      },
      cwd: { type: "string", description: "工作目录（决定黑板库与附件位置），默认当前目录。" },
      timeout_minutes: {
        type: "number",
        description: "超时分钟数，默认 5，范围 1-30。",
      },
      model: { type: "string", description: "可选：传给 claude 的模型 id，默认由 config-worker 决定（deepseek-flash）。" },
      ...overrideParams,
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          kind: { type: "string", required: true, const: "cli" },
          exitCode: { type: "number", required: true },
          result: { type: "string", required: true },
          costUsd: { type: "number", required: true },
          stopped: { type: "string", required: true },
          ms: { type: "number", required: true },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: [
            `muteki_cli 结束（已调用 Claude Code CLI）：exit ${value.exitCode}，花费 $${value.costUsd.toFixed(4)}，状态 ${value.stopped}，耗时 ${value.ms}ms。`,
            value.result ? `输出：\n${value.result.slice(0, 400)}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const cwd = args.cwd || (await sessionCwd(exec.agent, exec.signal)) || process.cwd();
      const bo = boardOpts(exec.agent);
      const challenge = currentChallenge(cwd, bo);
      const cbo = boardOpts(exec.agent, challenge);
      const { state: quota, overrideNote } = await ensureQuota(challenge, args, exec, cwd, false, cbo);
      if (!quota.ok) {
        throw new Error(
          `muteki_cli ${quotaMessage(challenge, quota)}${overrideNote ? ` ${overrideNote}` : ""}`,
        );
      }
      if (!existsSync(config.claudeBin)) {
        throw new Error(`找不到 Claude Code CLI：${config.claudeBin}`);
      }
      const timeoutMs = Math.max(1, Math.min(30, args.timeout_minutes ?? 5)) * 60_000;
      const prompt = String(args.prompt || "").slice(0, 24_000);
      const argv = ["-p", prompt, "--output-format", "json"];
      if (args.model) argv.push("--model", String(args.model));

      const startedAt = Date.now();
      // 必须异步执行：spawnSync 会同步阻塞整个 DSH 主进程（Electron 单线程），
      // 上一版在 CLI 长时间不返回时表现为 UI 卡死、看不到结果、最终被强制重启。
      const run = await new Promise((resolve) => {
        execFile(
          config.claudeBin,
          argv,
          {
            cwd,
            encoding: "utf8",
            timeout: timeoutMs,
            windowsHide: true,
            maxBuffer: 32 * 1024 * 1024,
            killSignal: "SIGKILL",
            env: { ...process.env, CLAUDE_CONFIG_DIR: config.claudeConfigDir, NO_COLOR: "1" },
          },
          (error, stdout, stderr) => {
            resolve({
              error,
              stdout,
              stderr,
              status: error ? (typeof error.code === "number" ? error.code : 1) : 0,
            });
          },
        );
      });

      if (
        run.error &&
        run.error.code !== "ETIMEDOUT" &&
        run.error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
      ) {
        throw new Error(`claude 启动失败：${run.error.message}`);
      }

      const stdout = `${run.stdout || ""}`.trim();
      const stderr = `${run.stderr || ""}`.trim();
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = null;
      }
      const text = String(parsed?.result ?? parsed?.content ?? stdout ?? "").trim();
      const costUsd = Number(parsed?.total_cost_usd ?? parsed?.cost_usd ?? 0) || 0;
      const timedOut = Boolean(run.error && (run.error.killed || run.error.code === "ETIMEDOUT"));
      const stopped = timedOut ? "timeout" : run.status === 0 ? "completed" : "error";
      recordCost(costUsd, "claude-cli", challenge, {
        basis: "estimate-anthropic",
        ms: Date.now() - startedAt,
      });
      recordRun(challenge);
      try {
        mkdirSync(config.storageDir, { recursive: true });
        appendFileSync(
          join(config.storageDir, "cli.jsonl"),
          JSON.stringify({
            ts: Date.now(),
            ms: Date.now() - startedAt,
            exitCode: typeof run.status === "number" ? run.status : 1,
            costUsd,
            stopped,
            prompt: prompt.slice(0, 120),
          }) + "\n",
        );
      } catch {
        // 日志写失败不影响主结果
      }

      if (stopped === "error" && !text && stderr) {
        throw new Error(`claude 执行失败（exit ${run.status}）：${stderr.slice(0, 1500)}`);
      }

      return {
        kind: "cli",
        exitCode: typeof run.status === "number" ? run.status : 1,
        result: text.slice(0, 4000),
        costUsd,
        stopped,
        ms: Date.now() - startedAt,
      };
    },
  }));
}
