/**
 * muteki-orchestrator 回归测试（node:test，无需第三方测试框架）。
 *
 * 运行：
 *   DSH_NODE_MODULES=<你的 DSH home>/profiles/desktop/node_modules \
 *     node --test tests/test_orchestrator.mjs
 *
 * 找不到 DSH 依赖时全部 skip（不算失败），这样没有 DSH 的机器也能跑 Python 那套测试。
 * 注意：脚手架会临时改进程环境变量，用例必须**串行**跑（node --test 顶层默认串行，
 * 不要加 --test-concurrency）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import {
  createHarness,
  readJson,
  writeJson,
  SKIP_REASON,
} from "./orchestrator_harness.mjs";

const withHarness = async (options, fn) => {
  const harness = await createHarness(options);
  try {
    await fn(harness);
  } finally {
    harness.cleanup();
  }
};

// ── 额度预设与显式覆盖（v1.6.0）──────────────────────────────────────────

const FLAG_AID = "aflag0001-000000";

test("resolveLimits: attended / unattended 两套预设", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    const { resolveLimits, PRESETS } = h.mod;
    assert.deepEqual(resolveLimits({ mode: "attended" }), {
      mode: "attended",
      tier: "standard",
      poolSize: 3,
      runsPerHour: 40,
      costPerHour: 15,
      runsPerChallenge: 300,
      costPerChallenge: 50,
      burstRuns: 60,
      onQuota: "wait",
      maxWaitMinutes: 10,
      stagnationLimit: 5,
    });
    assert.deepEqual(resolveLimits({ mode: "unattended" }), {
      mode: "unattended",
      tier: "standard",
      poolSize: 3,
      runsPerHour: 12,
      costPerHour: 5,
      runsPerChallenge: 100,
      costPerChallenge: 15,
      burstRuns: 12,
      onQuota: "stop",
      maxWaitMinutes: 0,
      stagnationLimit: 3,
    });
    assert.equal(PRESETS.attended.burstRuns > PRESETS.attended.runsPerHour, true);
    assert.equal(PRESETS.unattended.burstRuns, PRESETS.unattended.runsPerHour);
  });
});

test("resolveLimits: 缺省/非法 mode 回落 attended，显式数值优先", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    const { resolveLimits } = h.mod;
    assert.equal(resolveLimits({}).mode, "attended");
    assert.equal(resolveLimits({ mode: "bogus" }).mode, "attended");
    assert.equal(resolveLimits({ mode: "unattended", maxRunsPerHour: 3 }).runsPerHour, 3);
    assert.equal(resolveLimits({ maxCostUsdPerChallenge: 7.5 }).costPerChallenge, 7.5);
    assert.equal(resolveLimits({ burstRuns: 5 }).burstRuns, 5);
    assert.equal(resolveLimits({ onQuota: "stop" }).onQuota, "stop");
    assert.equal(resolveLimits({ onQuota: "bogus" }).onQuota, "wait");
    assert.equal(resolveLimits({ maxWaitMinutes: 0 }).maxWaitMinutes, 0);
    assert.equal(resolveLimits({ maxWaitMinutes: -3 }).maxWaitMinutes, 10);
    for (const bad of [0, -1, NaN, "12", null]) {
      assert.equal(resolveLimits({ maxRunsPerHour: bad }).runsPerHour, 40, `非法值 ${bad}`);
      assert.equal(resolveLimits({ burstRuns: bad }).burstRuns, 60, `非法值 ${bad}`);
    }
  });
});

test("Config: mode 有默认值，四个额度字段可省略", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    const resolved = h.mod.Config({});
    assert.equal(resolved.mode, "attended");
    assert.equal(resolved.maxRunsPerHour, undefined);
    assert.equal(resolved.maxCostUsdPerHour, undefined);
    assert.equal(resolved.maxRunsPerChallenge, undefined);
    assert.equal(resolved.maxCostUsdPerChallenge, undefined);
    assert.equal(h.mod.Config({ mode: "unattended" }).mode, "unattended");
    assert.throws(() => h.mod.Config({ mode: "bogus" }));
    // 老配置（写死 12 / 3）仍然被尊重，不会被预设悄悄改掉
    const legacy = h.mod.Config({ maxRunsPerHour: 12, maxCostUsdPerHour: 3 });
    assert.equal(h.mod.resolveLimits(legacy).runsPerHour, 12);
    assert.equal(h.mod.resolveLimits(legacy).costPerHour, 3);
  });
});

// ── 四个闸门都走同一套判定 ────────────────────────────────────────────────

test("dispatch: 令牌耗尽后拒派，报错点名令牌与回填", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 2, maxRunsPerHour: 1, maxRunsPerChallenge: 100 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await h.call("muteki_dispatch", { prompt: "第二步" });
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "第三步" }),
      /派单令牌 0\/2/,
    );
    assert.equal(h.activations.length, 2);
  });
});

test("dispatch: 整题总闸命中后拒派（小时额度还很宽）", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { maxRunsPerHour: 100, maxRunsPerChallenge: 2 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await h.call("muteki_dispatch", { prompt: "第二步" });
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "第三步" }),
      /整题累计派单 2\/2/,
    );
  });
});

test("totals: 小时窗口滚过去后整题总闸仍然生效", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { maxRunsPerHour: 100, maxRunsPerChallenge: 2 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await h.call("muteki_dispatch", { prompt: "第二步" });
    h.ageLedger(h.ledger("runs.json"), 2 * 3600_000);
    const totals = readJson(h.ledger("totals.json"), {});
    assert.equal(totals.default.runs, 2);
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "第三步" }),
      /整题累计派单/,
    );
  });
});

test("totals: 按题独立，换题不继承旧题总闸", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { maxRunsPerHour: 100, maxRunsPerChallenge: 1 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "旧题第一步" });
    await assert.rejects(() => h.call("muteki_dispatch", { prompt: "旧题第二步" }));
    h.board(["use", "web-new"]);
    await h.call("muteki_dispatch", { prompt: "新题第一步" });
    const totals = readJson(h.ledger("totals.json"), {});
    assert.equal(totals.default.runs, 1);
    assert.equal(totals["web-new"].runs, 1);
  });
});

test("tick: 令牌只够一个时本轮只派一个", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 1, maxRunsPerHour: 1 } }, async (h) => {
    h.seedTask("任务一");
    h.seedTask("任务二");
    const out = await h.call("muteki_tick", { limit: 3 });
    assert.equal(out.dispatched.length, 1);
  });
});

test("cli: 整题成本总闸命中后拒跑（小时成本为 0）", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { maxCostUsdPerHour: 100, maxCostUsdPerChallenge: 5 } }, async (h) => {
    writeJson(h.ledger("costs.json"), [
      { ts: Date.now() - 3 * 3600_000, usd: 5, engine: "claude-cli", challenge: "default" },
    ]);
    writeJson(h.ledger("totals.json"), { default: { runs: 0, usd: 5 } });
    await assert.rejects(
      () => h.call("muteki_cli", { prompt: "异构一步" }),
      /整题累计成本\(\$\) 5\/5/,
    );
  });
});

// ── muteki_run：停止原因与额度明细 ────────────────────────────────────────

test("run: 额度用尽 → stoppedReason=budget，并带 quota 明细", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { maxRunsPerHour: 100, maxRunsPerChallenge: 1 } }, async (h) => {
    h.board(["use", "t-budget"]);
    h.seedTask("任务一");
    h.seedTask("任务二");
    const out = await h.call("muteki_run", { challenge: "t-budget", limit: 1, max_rounds: 5 });
    assert.equal(out.stoppedReason, "budget");
    assert.equal(out.dispatched.length, 1);
    assert.equal(out.quota.mode, "attended");
    assert.equal(out.quota.runsTotal, 1);
    assert.equal(out.quota.runsPerChallenge, 1);
    assert.equal(out.quota.limitHit, "runsPerChallenge");
  });
});

test("run: unattended 模式预设更紧，quota 里能看出来", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { mode: "unattended", maxRunsPerChallenge: 1 } }, async (h) => {
    h.board(["use", "t-unattended"]);
    h.seedTask("任务一");
    const out = await h.call("muteki_run", { challenge: "t-unattended", limit: 1 });
    assert.equal(out.quota.mode, "unattended");
    assert.equal(out.quota.runsPerHour, 12);
    assert.equal(out.quota.costPerHour, 5);
    assert.equal(out.quota.costPerChallenge, 15);
  });
});

test("run: 队列空 → empty（回归，额度改造没破坏正常停止）", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    const out = await h.call("muteki_run", { challenge: "t-empty", limit: 2 });
    assert.equal(out.stoppedReason, "empty");
    assert.equal(out.dispatched.length, 0);
    assert.equal(out.quota.limitHit, "");
  });
});

test("run: worker 写回 flag → 首解即停（回归）", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      worker: async ({ board }) => {
        board(["flag", "flag{test}", "--source", "mock-worker", "--artifact", FLAG_AID]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-flag"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", { challenge: "t-flag", limit: 1, max_rounds: 5 });
      assert.equal(out.stoppedReason, "flag");
      assert.deepEqual(out.flags, ["flag{test}"]);
    },
  );
});

test("flagAlert: 首解即报返回 advice 且 flags.jsonl 留痕；关闭时无 advice 但仍留痕", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      worker: async ({ board }) => {
        board(["flag", "flag{alert}", "--source", "mock-worker", "--artifact", FLAG_AID]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-alert"]);
      h.seedTask("任务一");
      writeJson(h.ledger("settings.json"), { flagAlert: true });
      const out = await h.call("muteki_run", { challenge: "t-alert", limit: 1, max_rounds: 5 });
      assert.equal(out.stoppedReason, "flag");
      assert.equal(out.solved, true);
      assert.match(out.advice, /跳过 review/);
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
      assert.ok(lines.some((r) => r.value === "flag{alert}" && r.challenge === "t-alert"));
    },
  );
  await withHarness(
    {
      worker: async ({ board }) => {
        board(["flag", "flag{off}", "--source", "mock-worker", "--artifact", FLAG_AID]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-alert-off"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-alert-off", limit: 1, max_rounds: 5 });
      assert.equal(out.stoppedReason, "flag");
      assert.equal(out.advice, undefined, "flagAlert 默认关时不应给 advice");
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
      assert.ok(lines.some((r) => r.value === "flag{off}"), "留痕不依赖开关");
    },
  );
});

test("run: 中断后 claimed 任务被释放回 open（回归）", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { maxRunsPerChallenge: 1 } }, async (h) => {
    h.board(["use", "t-reopen"]);
    h.seedTask("任务一");
    h.seedTask("任务二");
    await h.call("muteki_run", { challenge: "t-reopen", limit: 1 });
    const open = JSON.parse(h.board(["task", "list", "--status", "open", "--json"]).stdout);
    assert.equal(open.length, 2);
  });
});

// ── 令牌桶：突发 + 回填（v1.7.0）──────────────────────────────────────────

test("bucket: 开局可一次性派满突发额度，哪怕远超每小时速率", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { burstRuns: 5, maxRunsPerHour: 1, maxRunsPerChallenge: 100 } },
    async (h) => {
      for (let i = 0; i < 5; i += 1) {
        await h.call("muteki_dispatch", { prompt: `突发第 ${i + 1} 步` });
      }
      assert.equal(h.activations.length, 5);
      await assert.rejects(() => h.call("muteki_dispatch", { prompt: "第六步" }), /派单令牌/);
    },
  );
});

test("bucket: 时间过去后按速率回填，不用等满一小时", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 2, maxRunsPerHour: 60 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await h.call("muteki_dispatch", { prompt: "第二步" });
    await assert.rejects(() => h.call("muteki_dispatch", { prompt: "第三步" }));
    // 60 次/小时 = 1 个/分钟；把桶的时间戳往回拨 60 秒，等价于等了一分钟
    const buckets = readJson(h.ledger("buckets.json"), {});
    buckets.default.updated -= 60_000;
    writeJson(h.ledger("buckets.json"), buckets);
    await h.call("muteki_dispatch", { prompt: "第三步" });
    assert.equal(h.activations.length, 3);
  });
});

test("run: onQuota=wait 会等令牌回填并继续派下一轮", { skip: SKIP_REASON }, async () => {
  await withHarness(
    // 回填放慢到 10s/枚：首轮含收尾扫板等耗时，3600/h（1s/枚）会与首轮耗时竞态导致偶发 waitedMs=0。
    { config: { burstRuns: 1, maxRunsPerHour: 360, maxWaitMinutes: 1, maxRunsPerChallenge: 100 } },
    async (h) => {
      h.board(["use", "t-wait"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", { challenge: "t-wait", limit: 1, max_rounds: 5 });
      assert.equal(out.dispatched.length, 2);
      assert.equal(out.rounds, 2);
      assert.ok(out.waitedMs > 0, `应当等过令牌，实际 waitedMs=${out.waitedMs}`);
      assert.equal(out.quota.onQuota, "wait");
      assert.equal(out.stoppedReason, "empty");
    },
  );
});

test("run: unattended 默认 stop，绝不自作主张等待", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { mode: "unattended", burstRuns: 1, maxRunsPerHour: 60, maxRunsPerChallenge: 100 } },
    async (h) => {
      h.board(["use", "t-nowait"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", { challenge: "t-nowait", limit: 1, max_rounds: 5 });
      assert.equal(out.stoppedReason, "budget");
      assert.equal(out.waitedMs, 0);
      assert.equal(out.dispatched.length, 1);
      assert.equal(out.quota.onQuota, "stop");
      assert.equal(out.quota.limitHit, "tokens");
      assert.ok(out.resumeAt > Date.now(), "应当给出下一个令牌的回填时刻");
    },
  );
});

test("run: 等待被 maxWaitMinutes 封顶，等不到就停并给 resumeAt", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { burstRuns: 1, maxRunsPerHour: 1, maxWaitMinutes: 0.03, maxRunsPerChallenge: 100 } },
    async (h) => {
      h.board(["use", "t-cap"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", { challenge: "t-cap", limit: 1, max_rounds: 5 });
      assert.equal(out.stoppedReason, "budget");
      assert.ok(out.waitedMs >= 1000 && out.waitedMs <= 6000, `waitedMs=${out.waitedMs}`);
      assert.ok(out.resumeAt > Date.now());
    },
  );
});

// ── 显式越过额度（只越过速率，钱的闸不动）─────────────────────────────────

test("override_quota: attended 下越过令牌并留痕", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 1, maxRunsPerHour: 1 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await assert.rejects(() => h.call("muteki_dispatch", { prompt: "第二步" }));
    await h.call("muteki_dispatch", { prompt: "第二步", override_quota: true, override_reason: "人在看着，硬题要连打" });
    assert.equal(h.activations.length, 2);
    assert.match(h.board(["search", "额度越过"]).stdout, /额度越过/);
    const raw = readFileSync(h.ledger("overrides.jsonl"), "utf8");
    assert.match(raw, /人在看着，硬题要连打/);
    assert.equal(raw.trim().split("\n").length, 1);
  });
});

test("override_quota: unattended 下直接拒绝", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { mode: "unattended", burstRuns: 1, maxRunsPerHour: 1 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "第二步", override_quota: true }),
      /只在 mode=attended/,
    );
  });
});

test("override_quota: 不能越过整题派单总闸", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 100, maxRunsPerChallenge: 1 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "第二步", override_quota: true }),
      /不能越过成本\/整题总闸/,
    );
  });
});

test("override_quota: 不能越过成本总闸", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 100, maxCostUsdPerChallenge: 1 } }, async (h) => {
    writeJson(h.ledger("totals.json"), { default: { runs: 0, usd: 1 } });
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "第一步", override_quota: true }),
      /不能越过成本\/整题总闸/,
    );
    assert.equal(h.activations.length, 0);
  });
});

test("run: override 放宽令牌，但整题总闸在批次内照常拦", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { burstRuns: 100, maxRunsPerHour: 1, maxRunsPerChallenge: 2 } },
    async (h) => {
      h.board(["use", "t-midcap"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      h.seedTask("任务三");
      const out = await h.call("muteki_run", {
        challenge: "t-midcap",
        limit: 3,
        max_rounds: 5,
        override_quota: true,
      });
      assert.equal(out.dispatched.length, 2);
      assert.equal(out.stoppedReason, "budget");
      assert.equal(out.quota.limitHit, "runsPerChallenge");
      assert.match(out.overrideNote, /不能越过成本\/整题总闸/);
    },
  );
});

test("run: unattended 下带 override_quota 不会炸，优雅停并说明原因", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { mode: "unattended", burstRuns: 1, maxRunsPerHour: 1, maxRunsPerChallenge: 100 } },
    async (h) => {
      h.board(["use", "t-unattended-override"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", {
        challenge: "t-unattended-override",
        limit: 1,
        max_rounds: 5,
        override_quota: true,
      });
      assert.equal(out.stoppedReason, "budget");
      assert.equal(out.overridden, false);
      assert.match(out.overrideNote, /只在 mode=attended/);
    },
  );
});

test("run: override_quota 让本轮继续，并标记 overridden", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { burstRuns: 1, maxRunsPerHour: 1, maxWaitMinutes: 0, maxRunsPerChallenge: 100 } },
    async (h) => {
      h.board(["use", "t-override"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", {
        challenge: "t-override",
        limit: 1,
        max_rounds: 5,
        override_quota: true,
        override_reason: "人工授权连打",
      });
      assert.equal(out.dispatched.length, 2);
      assert.equal(out.overridden, true);
      assert.equal(out.stoppedReason, "empty");
    },
  );
});

// ── 停滞熔断（v1.8.0）─────────────────────────────────────────────────────

test("stagnation: 连续 N 轮无新增 fact/flag → 停并写 review gap", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { stagnationLimit: 2, burstRuns: 100, maxRunsPerHour: 100 } },
    async (h) => {
      h.board(["use", "t-stagnant"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      h.seedTask("任务三");
      const out = await h.call("muteki_run", { challenge: "t-stagnant", limit: 1, max_rounds: 6 });
      assert.equal(out.stoppedReason, "stagnation");
      assert.equal(out.stagnantRounds, 2);
      assert.equal(out.dispatched.length, 2);
      const reviews = JSON.parse(h.board(["review", "list", "--status", "open", "--json"]).stdout);
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0].kind, "gap");
      assert.match(reviews[0].note, /连续 2 轮/);
    },
  );
});

test("stagnation: 每轮都有新 fact 就不熔断，跑到队列空", { skip: SKIP_REASON }, async () => {
  const aid = "atest0001-000000";
  let n = 0;
  await withHarness(
    {
      config: { stagnationLimit: 2, burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        n += 1;
        board(["fact", `进展${n}`, `第 ${n} 步拿到可复用结论`, "--artifact", aid]);
      },
    },
    async (h) => {
      h.makeArtifact(aid, "worker output");
      h.board(["use", "t-progress"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      h.seedTask("任务三");
      const out = await h.call("muteki_run", { challenge: "t-progress", limit: 1, max_rounds: 6 });
      assert.equal(out.stoppedReason, "empty");
      assert.equal(out.stagnantRounds, 0);
      assert.equal(out.dispatched.length, 3);
    },
  );
});

test("stagnation: 只写 observation 不算进展", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { stagnationLimit: 2, burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        board(["fact", "推测", "还没证实，不能当结论"]);
      },
    },
    async (h) => {
      h.board(["use", "t-obs"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", { challenge: "t-obs", limit: 1, max_rounds: 6 });
      assert.equal(out.stoppedReason, "stagnation");
    },
  );
});

test("stagnation: 只写 deadend 不算进展", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { stagnationLimit: 2, burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        board(["deadend", "又排除一个方向", "--tested", "范围", "--observed", "结果"]);
      },
    },
    async (h) => {
      h.board(["use", "t-dead"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", { challenge: "t-dead", limit: 1, max_rounds: 6 });
      assert.equal(out.stoppedReason, "stagnation");
    },
  );
});

test("stagnation: limit=0 关闭熔断", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { stagnationLimit: 0, burstRuns: 100, maxRunsPerHour: 100 } },
    async (h) => {
      h.board(["use", "t-off"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      h.seedTask("任务三");
      const out = await h.call("muteki_run", { challenge: "t-off", limit: 1, max_rounds: 6 });
      assert.equal(out.stoppedReason, "empty");
      assert.equal(out.dispatched.length, 3);
      assert.equal(out.stagnantRounds, 3);
    },
  );
});

test("stagnation: 出现 flag 时首解优先，不误判停滞", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { stagnationLimit: 1, burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        board(["flag", "flag{test}", "--source", "mock-worker", "--artifact", FLAG_AID]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-flagwin"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-flagwin", limit: 1, max_rounds: 6 });
      assert.equal(out.stoppedReason, "flag");
      assert.deepEqual(out.flags, ["flag{test}"]);
    },
  );
});

// ── 成本口径与 DSH worker 花费记账（v1.9.0）───────────────────────────────

const costsOf = (h) => readJson(h.ledger("costs.json"), []) || [];

// ── 显式授权一律留痕（v1.9.3）─────────────────────────────────────────────

const overrideLines = (h) =>
  readFileSync(h.ledger("overrides.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((x) => JSON.parse(x));

test("override: 令牌充足时显式授权也留痕，并说明未实际放宽", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 60 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "一步", override_quota: true, override_reason: "人在看着，先表个态" });
    assert.equal(h.activations.length, 1);
    assert.match(h.board(["search", "额度越过"]).stdout, /额度越过（人工授权）/);
    assert.match(h.board(["search", "未实际放宽"]).stdout, /未实际放宽/);
    const rows = overrideLines(h);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].allowed, true);
    assert.equal(rows[0].needed, false);
    assert.equal(rows[0].reason, "人在看着，先表个态");
  });
});

test("override: unattended 下的授权尝试被拒但仍留痕", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { mode: "unattended", burstRuns: 1, maxRunsPerHour: 1 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "第二步", override_quota: true, override_reason: "试试" }),
      /只在 mode=attended/,
    );
    const rows = overrideLines(h);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].allowed, false);
    assert.equal(rows[0].blockedBy, "mode");
    assert.match(h.board(["search", "额度越过被拒"]).stdout, /额度越过被拒/);
  });
});

test("override: 撞上整题总闸时授权被拒但仍留痕", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 100, maxRunsPerChallenge: 1 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "第一步" });
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "第二步", override_quota: true }),
      /不能越过成本\/整题总闸/,
    );
    const rows = overrideLines(h);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].allowed, false);
    assert.equal(rows[0].blockedBy, "runsPerChallenge");
  });
});

test("override: run 区分「请求过授权」与「真的放宽了」", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 100, maxRunsPerHour: 100 } }, async (h) => {
    h.board(["use", "t-idle-override"]);
    h.seedTask("任务一");
    const out = await h.call("muteki_run", {
      challenge: "t-idle-override", limit: 1, max_rounds: 3,
      override_quota: true, override_reason: "全程令牌充足",
    });
    assert.equal(out.overrideRequested, true);
    assert.equal(out.overridden, false);
    assert.match(out.overrideNote, /未实际放宽/);
    assert.equal(overrideLines(h)[0].needed, false);
  });
});

test("run: 文本渲染把「请求过授权」与「真的放宽了」都说清楚", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 100, maxRunsPerHour: 100 } }, async (h) => {
    h.board(["use", "t-render"]);
    h.seedTask("任务一");
    const out = await h.call("muteki_run", {
      challenge: "t-render", limit: 1, max_rounds: 2,
      override_quota: true, override_reason: "渲染验证",
    });
    const tool = h.tools.get("muteki_run");
    const text = tool.output.render({}, out).map((x) => x.text).join("\n");
    assert.match(text, /人工授权已留痕（本轮令牌充足，未实际放宽）/);
    assert.match(text, /成本口径 estimate/);
    assert.equal(out.overrideRequested, true);
    assert.equal(out.overridden, false);
  });
});

test("cost: DSH worker 结束后按墙钟估算入账，并归到正确的题", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { workerUsdPerMinute: 6 }, workerDelayMs: 120 },
    async (h) => {
      h.board(["use", "t-cost"]);
      await h.call("muteki_dispatch", { prompt: "花点时间的一步" });
      await h.activations[0].result;
      const rows = costsOf(h).filter((x) => x.engine === "dsh-subagent");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].challenge, "t-cost");
      assert.equal(rows[0].basis, "estimate-time");
      assert.ok(rows[0].usdEstimate > 0, "应当估出正数成本");
      assert.ok(rows[0].ms >= 100, `应当记录墙钟耗时，实际 ${rows[0].ms}`);
      assert.ok(Math.abs(rows[0].usdActual - rows[0].usdEstimate * 0.1) < 1e-6);
      const totals = readJson(h.ledger("totals.json"), {});
      assert.ok(totals["t-cost"].usdEstimate > 0);
    },
  );
});

test("cost: estimateToActual 可配，actual 跟着换算", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { workerUsdPerMinute: 60, estimateToActual: 0.2 }, workerDelayMs: 80 },
    async (h) => {
      await h.call("muteki_dispatch", { prompt: "一步" });
      await h.activations[0].result;
      const row = costsOf(h).find((x) => x.engine === "dsh-subagent");
      assert.ok(row.usdEstimate > 0);
      assert.ok(Math.abs(row.usdActual - row.usdEstimate * 0.2) < 1e-6);
    },
  );
});

test("cost: workerUsdPerMinute=0 时不估 worker 成本", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { workerUsdPerMinute: 0 }, workerDelayMs: 60 }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "一步" });
    await h.activations[0].result;
    assert.equal(costsOf(h).filter((x) => x.engine === "dsh-subagent").length, 0);
  });
});

test("cost: 事件带 costUsd 时记 actual，带 usage 时保留 tokens", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: {}, endInfo: { costUsd: 0.5 } }, async (h) => {
    await h.call("muteki_dispatch", { prompt: "一步" });
    await h.activations[0].result;
    const row = costsOf(h).find((x) => x.engine === "dsh-subagent");
    assert.equal(row.basis, "actual");
    assert.equal(row.usdEstimate, 0.5);
  });
  await withHarness(
    { config: {}, endInfo: { usage: { inputTokens: 1000, outputTokens: 200 } }, workerDelayMs: 60 },
    async (h) => {
      await h.call("muteki_dispatch", { prompt: "一步" });
      await h.activations[0].result;
      const row = costsOf(h).find((x) => x.engine === "dsh-subagent");
      assert.equal(row.basis, "estimate-time");
      assert.deepEqual(row.tokens, { input: 1000, output: 200 });
    },
  );
});

test("cost: 归因不了的 end 事件不入账（宁可少记，不算到别的题头上）", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    h.emit("subagent/end", { id: "unknown-child", stopReason: "completed" });
    assert.equal(costsOf(h).length, 0);
  });
});

test("cost: costBasis=actual 时闸门按真实口径判定", { skip: SKIP_REASON }, async () => {
  const entry = { ts: Date.now(), usd: 10, usdEstimate: 10, usdActual: 1, engine: "claude-cli", challenge: "default" };
  await withHarness({ config: { costBasis: "actual", maxCostUsdPerHour: 2 } }, async (h) => {
    writeJson(h.ledger("costs.json"), [entry]);
    await h.call("muteki_dispatch", { prompt: "真实口径还没超" });
    assert.equal(h.activations.length, 1);
  });
  await withHarness({ config: { costBasis: "estimate", maxCostUsdPerHour: 2 } }, async (h) => {
    writeJson(h.ledger("costs.json"), [entry]);
    await assert.rejects(() => h.call("muteki_dispatch", { prompt: "估算口径已超" }), /每小时成本/);
  });
});

test("cost: 老账本只有 usd 字段也能读，actual 口径按系数换算", { skip: SKIP_REASON }, async () => {
  const legacy = [{ ts: Date.now(), usd: 5, engine: "claude-cli", challenge: "default" }];
  await withHarness({ config: { maxCostUsdPerHour: 3 } }, async (h) => {
    writeJson(h.ledger("costs.json"), legacy);
    await assert.rejects(() => h.call("muteki_dispatch", { prompt: "一步" }), /每小时成本/);
  });
  await withHarness(
    { config: { costBasis: "actual", estimateToActual: 0.1, maxCostUsdPerHour: 1 } },
    async (h) => {
      writeJson(h.ledger("costs.json"), legacy);
      await h.call("muteki_dispatch", { prompt: "换算后 0.5 < 1，可派" });
      assert.equal(h.activations.length, 1);
    },
  );
});

test("cost: worker 花费计入整题成本总闸", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { workerUsdPerMinute: 6000, maxCostUsdPerChallenge: 0.01, burstRuns: 100, maxRunsPerHour: 100 },
      workerDelayMs: 100,
    },
    async (h) => {
      await h.call("muteki_dispatch", { prompt: "第一步" });
      await h.activations[0].result;
      await assert.rejects(
        () => h.call("muteki_dispatch", { prompt: "第二步" }),
        /整题累计成本/,
      );
    },
  );
});

test("cost: run 的 quota 明细带 costBasis", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { costBasis: "actual" } }, async (h) => {
    const out = await h.call("muteki_run", { challenge: "t-basis", limit: 1 });
    assert.equal(out.quota.costBasis, "actual");
  });
});

// ── 只读审查修复（v1.10.1）────────────────────────────────────────────────

test("worker 提示词：黑板命令全部带绝对路径，不留裸 board.py", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    h.board(["use", "t-prompt"]);
    h.seedTask("侦察");
    await h.call("muteki_tick", {});
    assert.equal(h.activations.length, 1);
    const prompt = h.activations[0].opts.prompt[0].text;
    const prefix = `${h.config.python} ${h.config.boardPy}`;
    for (const sub of ["context", "artifact list", "deadend", "flag", "task done"]) {
      assert.ok(prompt.includes(`${prefix} ${sub}`), `缺少绝对路径命令：${sub}`);
    }
    assert.ok(!/`board\.py\s/.test(prompt), "提示词里仍有裸 board.py 命令");
    assert.ok(!prompt.includes("{{"), "模板占位符应当已被 fillCmd 替换");
  });
});

test("tick: 开工先回收卡住的 claimed 任务，不再看到空队列", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    h.board(["use", "t-reclaim"]);
    h.seedTask("卡住的任务");
    h.board(["task", "claim", "1", "--owner", "ghost"]);
    // 把认领时间拨回 40 分钟前（reclaim 阈值 30 分钟），模拟上一个会话中断。
    execFileSync(
      h.config.python,
      [
        "-c",
        "import sqlite3; c = sqlite3.connect('.muteki-board/board.db'); " +
          "c.execute(\"UPDATE tasks SET updated_at = datetime('now','localtime','-40 minutes') WHERE id=1\"); " +
          "c.commit()",
      ],
      { cwd: h.ws },
    );
    const out = await h.call("muteki_tick", {});
    assert.equal(out.dispatched.length, 1);
    assert.equal(out.dispatched[0].taskId, 1);
  });
});

test("run: 等令牌期间被用户中断 → interrupted 而不是 budget", { skip: SKIP_REASON }, async () => {
  const signal = { aborted: false };
  await withHarness(
    {
      config: { burstRuns: 1, maxRunsPerHour: 1, maxWaitMinutes: 1, maxRunsPerChallenge: 100 },
      // 第一个 worker 干活时用户按下中断；第二轮撞上令牌不足进入等待。
      worker: async () => {
        signal.aborted = true;
      },
    },
    async (h) => {
      h.exec.signal = signal;
      h.board(["use", "t-int"]);
      h.seedTask("任务一");
      h.seedTask("任务二");
      const out = await h.call("muteki_run", { challenge: "t-int", limit: 1, max_rounds: 5 });
      assert.equal(out.stoppedReason, "interrupted");
      assert.equal(out.dispatched.length, 1);
      const text = h.tools
        .get("muteki_run")
        .output.render({}, out)
        .map((block) => block.text)
        .join("\n");
      assert.match(text, /被用户中断/);
      assert.ok(!/额度用尽/.test(text.split("\n")[0]), "首行不应把中断说成额度问题");
    },
  );
});

// ── bulk 靶场批量模式（完成驱动并发池）─────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const taskIdOf = (name) => name.match(/t(\d+)$/)?.[1];

test("resolveLimits: bulk 三档预设与显式覆盖", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    const { resolveLimits, BULK_TIERS } = h.mod;
    const lite = resolveLimits({ mode: "bulk", tier: "lite" });
    assert.equal(lite.poolSize, 4);
    assert.equal(lite.runsPerHour, 60);
    assert.equal(lite.costPerHour, 10);
    assert.equal(lite.stagnationLimit, 0);
    assert.equal(lite.onQuota, "wait");
    const std = resolveLimits({ mode: "bulk" });
    assert.equal(std.tier, "standard");
    assert.equal(std.poolSize, 8);
    assert.equal(std.costPerChallenge, 80);
    const max = resolveLimits({ mode: "bulk", tier: "max" });
    assert.equal(max.poolSize, 16);
    assert.equal(max.runsPerHour, 240);
    assert.equal(resolveLimits({ mode: "bulk", tier: "bogus" }).tier, "standard");
    assert.equal(resolveLimits({ mode: "bulk", poolSize: 6 }).poolSize, 6);
    assert.equal(resolveLimits({ mode: "bulk", poolSize: 99 }).poolSize, 32);
    assert.equal(BULK_TIERS.max.costPerHour, 60);
    // 非 bulk 模式不受 tier 影响
    assert.equal(resolveLimits({ mode: "attended", tier: "max" }).poolSize, 3);
  });
});

test("bulk: 并发池打满 tier 上限，队列抽干后收束", { skip: SKIP_REASON }, async () => {
  let active = 0;
  let peak = 0;
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite" },
      worker: async ({ name, board }) => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(120);
        board(["task", "done", taskIdOf(name)]);
        active -= 1;
      },
    },
    async (h) => {
      h.board(["use", "t-bulk"]);
      for (let i = 1; i <= 8; i += 1) h.seedTask(`题${i}`);
      const out = await h.call("muteki_run", { challenge: "t-bulk" });
      assert.equal(out.stoppedReason, "empty");
      assert.equal(out.dispatched.length, 8);
      assert.equal(out.bulk.poolSize, 4);
      assert.equal(out.bulk.peakPool, 4);
      assert.equal(peak, 4);
      assert.equal(out.bulk.dropped, 0);
      const list = h.board(["task", "list", "--status", "all"]).stdout;
      assert.ok(!/\[open\]|\[claimed\]/.test(list), "全部任务应当 done");
    },
  );
});

test("bulk: 完成驱动——快 worker 结束立刻补位，不等慢 worker", { skip: SKIP_REASON }, async () => {
  const starts = {};
  const ends = {};
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite" },
      worker: async ({ name, board }) => {
        const id = taskIdOf(name);
        starts[id] = Date.now();
        await sleep(id === "1" ? 600 : 60);
        board(["task", "done", id]);
        ends[id] = Date.now();
      },
    },
    async (h) => {
      h.board(["use", "t-bulk-pipe"]);
      for (let i = 1; i <= 4; i += 1) h.seedTask(`题${i}`);
      const out = await h.call("muteki_run", { challenge: "t-bulk-pipe", limit: 2 });
      assert.equal(out.stoppedReason, "empty");
      assert.equal(out.dispatched.length, 4);
      assert.ok(starts["3"] < ends["1"], "t3 应当在慢 worker t1 结束前就补位开工");
      assert.ok(out.bulk.peakPool <= 2);
    },
  );
});

test("bulk: flag 按题归属，不触发全局首解停摆", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite" },
      worker: async ({ name, board }) => {
        const id = taskIdOf(name);
        if (id === "1") {
          board(["flag", "flag{bulk-one}", "--source", "测试", "--artifact", FLAG_AID]);
        } else {
          await sleep(200);
        }
        board(["task", "done", id]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-bulk-flag"]);
      h.seedTask("题一");
      h.seedTask("题二");
      const out = await h.call("muteki_run", { challenge: "t-bulk-flag" });
      assert.equal(out.stoppedReason, "empty", "bulk 不应因第一个 flag 全局停");
      assert.equal(out.dispatched.length, 2);
      assert.equal(out.bulk.solved, 1);
      assert.deepEqual(out.flags, ["flag{bulk-one}"]);
    },
  );
});

test("bulk+flagAlert: 旗标守望落账 + 返回 advice 提示先报 flag 跳过 review", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite", flagAlert: true },
      worker: async ({ name, board }) => {
        const id = taskIdOf(name);
        if (id === "1") {
          board(["flag", "flag{bulk-alert}", "--source", "测试", "--artifact", FLAG_AID]);
        } else {
          await sleep(200);
        }
        board(["task", "done", id]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-bulk-alert"]);
      h.seedTask("题一");
      h.seedTask("题二");
      const out = await h.call("muteki_run", { challenge: "t-bulk-alert" });
      assert.equal(out.stoppedReason, "empty", "bulk 不因首解全局停");
      assert.equal(out.bulk.solved, 1);
      assert.equal(out.solved, true);
      assert.match(out.advice, /跳过 review/);
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
      assert.ok(lines.some((r) => r.value === "flag{bulk-alert}" && r.challenge === "t-bulk-alert"));
    },
  );
});

test("run: 返回体顶层键与 bulk 子键都在 output schema 声明（防 schema/实现漂移）", { skip: SKIP_REASON }, async () => {
  const checkKeys = (h, out) => {
    const props = h.tools.get("muteki_run").output.schema.properties;
    for (const k of Object.keys(out)) assert.ok(props[k], `未声明的返回键：${k}`);
    if (out.bulk) {
      const bp = props.bulk.properties;
      for (const k of Object.keys(out.bulk)) assert.ok(bp[k], `未声明的 bulk 键：${k}`);
    }
  };
  await withHarness(
    {
      worker: async ({ board }) => {
        board(["flag", "flag{schema-a}", "--source", "t", "--artifact", FLAG_AID]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-schema-a"]);
      h.seedTask("一");
      writeJson(h.ledger("settings.json"), { flagAlert: true });
      const out = await h.call("muteki_run", { challenge: "t-schema-a", limit: 1, max_rounds: 3 });
      checkKeys(h, out);
      assert.equal(out.solved, true);
      assert.ok(out.advice, "flagAlert 首解应带 advice");
      assert.equal(typeof out.limit, "number", "attended 应带生效 limit");
    },
  );
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite", flagAlert: true },
      worker: async ({ name, board }) => {
        board(["flag", "flag{schema-b}", "--source", "t", "--artifact", FLAG_AID]);
        board(["task", "done", taskIdOf(name)]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-schema-b"]);
      h.seedTask("一");
      const out = await h.call("muteki_run", { challenge: "t-schema-b" });
      checkKeys(h, out);
      assert.equal(out.bulk.solved, 1);
      assert.equal(out.limit, undefined, "bulk 返回不应带 limit（limit 仅 attended）");
    },
  );
});

test("bulk: worker 不标 done 的任务最多重试一次，再失败 drop", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { config: { mode: "bulk", tier: "lite" }, worker: async () => {} },
    async (h) => {
      h.board(["use", "t-bulk-retry"]);
      h.seedTask("题一");
      h.seedTask("题二");
      const out = await h.call("muteki_run", { challenge: "t-bulk-retry" });
      assert.equal(out.stoppedReason, "empty");
      assert.equal(out.dispatched.length, 4, "每题派两次");
      assert.equal(out.bulk.dropped, 2);
      const list = h.board(["task", "list", "--status", "all"]).stdout;
      assert.ok(!/\[open\]|\[claimed\]/.test(list), "重试耗尽后应当 drop，不留 open");
    },
  );
});

test("bulk: 提示词屏蔽共享 flag 捷径；attended 的 limit 上限是 4", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite" },
      worker: async ({ name, board }) => {
        board(["task", "done", taskIdOf(name)]);
      },
    },
    async (h) => {
      h.board(["use", "t-bulk-prompt"]);
      h.seedTask("题一");
      await h.call("muteki_run", { challenge: "t-bulk-prompt" });
      const prompt = h.activations[0].opts.prompt[0].text;
      assert.match(prompt, /不要因为图中已有 flag 就结束/);
      assert.ok(!prompt.includes("如果图中已有 flag，立刻"), "bulk 不应带单题模式的共享 flag 捷径");
    },
  );
  let active = 0;
  let peak = 0;
  await withHarness(
    {
      worker: async ({ name, board }) => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(100);
        board(["task", "done", taskIdOf(name)]);
        active -= 1;
      },
    },
    async (h) => {
      h.board(["use", "t-attended-cap"]);
      for (let i = 1; i <= 6; i += 1) h.seedTask(`题${i}`);
      const out = await h.call("muteki_run", { challenge: "t-attended-cap", limit: 9 });
      assert.equal(peak, 4, "attended 单题路径 limit 夹在 4");
      assert.equal(out.bulk, undefined);
    },
  );
});
// ── 路径解析：显式 config > config.json > 内置默认（v1.13.0 market bundle 路径）──

test("resolvePaths: 显式值优先，省略回落 config.json，再回落内置默认", { skip: SKIP_REASON }, async () => {
  await withHarness({}, async (h) => {
    const { resolvePaths, readInstallConfig } = h.mod;
    const cfg = { python: "py-cfg", board_py: "B2", storage_dir: "S2" };
    // 手动安装路径：patch 显式给值，config.json 不参与（行为不变）
    const explicit = resolvePaths({ python: "py-x", boardPy: "B", storageDir: "S" }, cfg);
    assert.equal(explicit.python, "py-x");
    assert.equal(explicit.boardPy, "B");
    assert.equal(explicit.storageDir, "S");
    // market bundle 路径：patch 不带路径，回落 config.json
    const fromCfg = resolvePaths({}, cfg);
    assert.equal(fromCfg.python, "py-cfg");
    assert.equal(fromCfg.boardPy, "B2");
    assert.equal(fromCfg.storageDir, "S2");
    // config.json 也没有 → 内置默认
    const defaults = resolvePaths({}, {});
    assert.equal(defaults.python, "python");
    assert.ok(defaults.boardPy.endsWith("board.py"));
    assert.ok(defaults.storageDir.endsWith("artifacts"));
    // 空串/空白视为省略
    const blank = resolvePaths({ python: "  ", boardPy: "", storageDir: "" }, cfg);
    assert.equal(blank.python, "py-cfg");
    assert.equal(blank.boardPy, "B2");
    assert.equal(blank.storageDir, "S2");
    // 其余字段原样保留
    assert.equal(resolvePaths({ mode: "bulk", enabled: true }, cfg).mode, "bulk");
    // readInstallConfig：文件不存在/坏 JSON 都返回 {}
    assert.deepEqual(readInstallConfig(`${h.root}/definitely-missing.json`), {});
  });
});

// ── 首解硬 cancel 全覆盖（v1.13.0）：tick/dispatch 脱管 worker 也被收束 ──────────

test("hard cancel: tick 脱管 worker 写回 flag，哨兵自动收束（无需 run 在场）", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { flagAlert: true },
      worker: async ({ childId, board, cancelled }) => {
        if (childId !== "child-1") return;
        await sleep(1200);
        board(["flag", "flag{watcher}", "--source", "t", "--artifact", FLAG_AID]);
        const guard = Date.now() + 8000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-watch"]);
      h.seedTask("脱管步骤");
      const tick = await h.call("muteki_tick", { limit: 1 });
      assert.equal(tick.dispatched.length, 1);
      const rec = h.activations[0];
      await Promise.race([
        rec.result,
        sleep(8000).then(() => { throw new Error("哨兵没有在 8s 内收束脱管 worker"); }),
      ]);
      assert.ok(rec.interrupted, "哨兵应 interrupt 脱管 worker");
      assert.ok(rec.disposed, "还应发出 dispose 硬收束");
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.equal(lines.length, 1, "flag 只落账一次");
      assert.ok(lines[0].includes("flag{watcher}"));
    },
  );
});

test("hard cancel: run 首解时收束全部活 worker（含 tick 先派出的），hardCancel 报数", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { flagAlert: true },
      worker: async ({ childId, board, cancelled }) => {
        const guard = Date.now() + 8000;
        if (childId === "child-1") {
          await sleep(1500);
          board(["flag", "flag{both}", "--source", "t", "--artifact", FLAG_AID]);
        }
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-cancel-all"]);
      h.seedTask("脱管步骤");
      h.seedTask("run 批次步骤");
      await h.call("muteki_tick", { limit: 1 }); // child-1 脱管
      const out = await h.call("muteki_run", { challenge: "t-cancel-all", limit: 1 }); // child-2
      assert.equal(out.stoppedReason, "flag");
      assert.equal(out.solved, true);
      assert.ok(out.hardCancel, "run 返回应带 hardCancel 收束明细");
      assert.equal(out.hardCancel.cancelled, 2, "tick 脱管 + run 批次共 2 个都应被收束");
      assert.deepEqual(out.hardCancel.errors, []);
      assert.ok(h.activations[0].interrupted, "tick 脱管 worker 应被中断");
      assert.ok(h.activations[1].interrupted, "run 批次 worker 应被中断");
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.equal(lines.length, 1, "run 与哨兵共用去重，flag 不重复落账");
    },
  );
});

test("hard cancel: hardCancelOnFlag=false 尊重配置——不收束但仍留痕横幅", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { hardCancelOnFlag: false, flagAlert: true },
      worker: async ({ board }) => {
        await sleep(300);
        board(["flag", "flag{nocancel}", "--source", "t", "--artifact", FLAG_AID]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-nocancel"]);
      h.seedTask("步骤");
      await h.call("muteki_tick", { limit: 1 });
      await h.activations[0].result;
      await sleep(2500); // 给哨兵足够时间落账（若错误收束也会在这段时间动手）
      assert.ok(!h.activations[0].interrupted, "关闭开关后不应中断");
      assert.ok(!h.activations[0].disposed, "关闭开关后不应 dispose");
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.equal(lines.length, 1, "关开关只关收束，横幅留痕仍应落账一次");
      assert.ok(lines[0].includes("flag{nocancel}"));
    },
  );
});

test("hard cancel: interrupt 失败不再静默——errors 留痕 + dispose 兜底收束", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { flagAlert: true },
      interruptError: "UNAUTHORIZED（测试注入）",
      worker: async ({ board, cancelled }) => {
        await sleep(300);
        board(["flag", "flag{err}", "--source", "t", "--artifact", FLAG_AID]);
        const guard = Date.now() + 8000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-cancelerr"]);
      h.seedTask("步骤");
      const out = await h.call("muteki_run", { challenge: "t-cancelerr", limit: 1 });
      assert.equal(out.stoppedReason, "flag");
      assert.equal(out.hardCancel.cancelled, 1);
      assert.equal(out.hardCancel.errors.length, 1, "interrupt 失败应进 errors");
      assert.ok(out.hardCancel.errors[0].includes("UNAUTHORIZED"));
      assert.ok(h.activations[0].disposed, "interrupt 失败后 dispose 兜底仍应收束");
      const log = readFileSync(h.ledger("subagents.jsonl"), "utf8");
      assert.ok(log.includes("cancel-errors"), "失败应留痕 subagents.jsonl");
    },
  );
});

test("hard cancel: bulk 不做全局首解收束（别的题还要打）", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite", flagAlert: true },
      worker: async ({ childId, board }) => {
        if (childId === "child-1") {
          await sleep(300);
          board(["flag", "flag{bulk1}", "--source", "t", "--artifact", FLAG_AID]);
          board(["task", "done", "1"]);
        } else {
          await sleep(1500);
          board(["task", "done", "2"]);
        }
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-bulk-nocancel"]);
      h.seedTask("题一");
      h.seedTask("题二");
      const out = await h.call("muteki_run", { challenge: "t-bulk-nocancel" });
      assert.ok(out.bulk, "应走 bulk 路径");
      assert.ok(!h.activations[1].interrupted, "bulk 里慢 worker 不应被首解收束");
      assert.ok(!h.activations[1].disposed);
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.ok(lines.some((l) => l.includes("flag{bulk1}")), "bulk 不做全局收束但首解仍应留痕横幅");
    },
  );
});

test("hard cancel: muteki_dispatch 自由派单同样被哨兵收束", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { flagAlert: true },
      worker: async ({ board, cancelled }) => {
        await sleep(1200);
        board(["flag", "flag{dispatch}", "--source", "t", "--artifact", FLAG_AID]);
        const guard = Date.now() + 8000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-dispatch-watch"]);
      const out = await h.call("muteki_dispatch", { prompt: "自由步骤：背景+预期证据+停止边界" });
      assert.equal(out.kind, "activation");
      await Promise.race([
        h.activations[0].result,
        sleep(8000).then(() => { throw new Error("dispatch worker 未被哨兵收束"); }),
      ]);
      assert.ok(h.activations[0].interrupted, "dispatch 派出的 worker 应被首解收束");
      assert.ok(h.activations[0].disposed);
    },
  );
});

test("hard cancel: 工作台 settings.json 覆盖成 bulk 时，dispatch 仍留痕但不收束", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { flagAlert: true }, // patch 意图 attended，被工作台遗留覆盖压成 bulk
      worker: async ({ board, cancelled }) => {
        await sleep(300);
        board(["flag", "flag{bulkoverride}", "--source", "t", "--artifact", FLAG_AID]);
        const guard = Date.now() + 4000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      writeJson(h.ledger("settings.json"), { mode: "bulk" });
      h.board(["use", "t-bulk-override"]);
      const out = await h.call("muteki_dispatch", { prompt: "步骤：背景+证据+边界" });
      assert.equal(out.kind, "activation");
      await h.activations[0].result;
      await sleep(1500);
      assert.ok(!h.activations[0].disposed, "bulk 覆盖下不应硬收束");
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").filter(Boolean);
      assert.ok(lines.some((l) => l.includes("flag{bulkoverride}")), "bulk 覆盖下首解仍应留痕（横幅不静默失效）");
      const slog = readFileSync(h.ledger("subagents.jsonl"), "utf8");
      assert.ok(slog.includes('"kind":"watch-arm"') && slog.includes('"mode":"bulk"') && slog.includes('"cancel":"off"'), "armWatch 应落 subagents.jsonl 暴露 bulk/关收束（桌面 console 不落盘）");
    },
  );
});

test("cwd 默认: 省略 cwd 时用会话工作目录（workingDirectory），回显 cwd/challenge", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { worker: async () => {} },
    async (h) => {
      h.board(["use", "t-cwd-default"]);
      // 不经 h.call（它会注入 cwd），直接 execute 以省略 args.cwd，复现「派单没带 cwd」
      const out = await h.tools.get("muteki_dispatch").execute({ prompt: "步骤：背景+证据+边界" }, h.exec);
      assert.equal(out.cwd, h.ws, "cwd 默认应落到会话工作目录而非服务进程目录");
      assert.equal(out.challenge, "t-cwd-default", "challenge 应读会话目录的板，不是 default");
      const tick = await h.tools.get("muteki_tick").execute({ limit: 1 }, h.exec);
      assert.equal(tick.cwd, h.ws);
      assert.equal(tick.challenge, "t-cwd-default");
    },
  );
});

test("budget: 派单 prompt 注入剩余预算（软收敛），run 另带剩余分钟", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "t-budget"]);
    await h.call("muteki_dispatch", { prompt: "步骤：背景+证据+边界" });
    const free = h.activations[0].opts.prompt[0].text;
    assert.ok(free.includes("[预算]") && free.includes("整题剩"), "自由派单 prompt 应带预算软收敛行");
    h.seedTask("预算步骤");
    await h.call("muteki_run", { challenge: "t-budget", limit: 1 });
    const runPrompt = h.activations[1].opts.prompt[0].text;
    assert.ok(runPrompt.includes("[预算]") && runPrompt.includes("本轮剩余约"), "run 派单 prompt 应带剩余分钟");
  });
});

test("lessons: 上次尸检教训自动注入派单 prompt", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "t-les"]);
    mkdirSync(join(h.ws, ".muteki-board"), { recursive: true });
    writeFileSync(join(h.ws, ".muteki-board", "lessons-t-les.md"), "# lessons-t-les\n## 已排除方向\n- d1 爆破不可行\n", "utf8");
    await h.call("muteki_dispatch", { prompt: "步骤：背景+证据+边界" });
    const p = h.activations[0].opts.prompt[0].text;
    assert.ok(p.includes("上次教训") && p.includes("爆破不可行"), "派单 prompt 应自动注入上次尸检教训");
  });
});

// ── 首解门槛（防假旗，v1.14.1）─────────────────────────────────────────────

test("首解门槛: 无证据 candidate 不算首解（默认 evidence，不贴横幅不收束）", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        board(["flag", "flag{fake-noev}", "--source", "编造的"]);
      },
    },
    async (h) => {
      h.board(["use", "t-gate-noev"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-gate-noev", limit: 1, max_rounds: 1 });
      assert.notEqual(out.stoppedReason, "flag");
      assert.deepEqual(out.flags, []);
      assert.ok(!out.hardCancel, "假旗不应触发收束");
      let lines = [];
      try { lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").filter(Boolean); } catch { /* 无留痕 */ }
      assert.ok(!lines.some((l) => l.includes("flag{fake-noev}")), "无证据假旗不贴横幅");
    },
  );
});

test("首解门槛: submitted 无证据也算首解（状态推进补报）", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        const r = board(["flag", "flag{submitted}", "--source", "t"]);
        const id = r.stdout.match(/g(\d+)/)[1];
        board(["flagstatus", id, "--set", "submitted"]);
      },
    },
    async (h) => {
      h.board(["use", "t-gate-submitted"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-gate-submitted", limit: 1, max_rounds: 3 });
      assert.equal(out.stoppedReason, "flag");
      assert.deepEqual(out.flags, ["flag{submitted}"]);
    },
  );
});

test("首解门槛: rejected 带证据也不算首解", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        const r = board(["flag", "flag{decoy}", "--source", "靶场诱饵", "--artifact", FLAG_AID]);
        const id = r.stdout.match(/g(\d+)/)[1];
        board(["flagstatus", id, "--set", "rejected", "--note", "平台判错"]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "decoy output");
      h.board(["use", "t-gate-rejected"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-gate-rejected", limit: 1, max_rounds: 1 });
      assert.notEqual(out.stoppedReason, "flag");
      assert.deepEqual(out.flags, []);
    },
  );
});

test("首解门槛: accepted 档只认平台确认（带证据 candidate 不报，accepted 才报）", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { firstSolveGate: "accepted", burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        board(["flag", "flag{ev-candidate}", "--source", "t", "--artifact", FLAG_AID]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "real output");
      h.board(["use", "t-gate-acc-no"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-gate-acc-no", limit: 1, max_rounds: 1 });
      assert.notEqual(out.stoppedReason, "flag");
    },
  );
  await withHarness(
    {
      config: { firstSolveGate: "accepted", burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        const r = board(["flag", "flag{confirmed}", "--source", "t", "--artifact", FLAG_AID]);
        const id = r.stdout.match(/g(\d+)/)[1];
        board(["flagstatus", id, "--set", "accepted", "--verified-by", "平台回显 correct"]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "real output");
      h.board(["use", "t-gate-acc-yes"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-gate-acc-yes", limit: 1, max_rounds: 3 });
      assert.equal(out.stoppedReason, "flag");
      assert.deepEqual(out.flags, ["flag{confirmed}"]);
    },
  );
});

test("首解门槛: any 档保留旧行为（无证据 candidate 也报）", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { firstSolveGate: "any", burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        board(["flag", "flag{legacy}", "--source", "t"]);
      },
    },
    async (h) => {
      h.board(["use", "t-gate-any"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-gate-any", limit: 1, max_rounds: 3 });
      assert.equal(out.stoppedReason, "flag");
      assert.deepEqual(out.flags, ["flag{legacy}"]);
    },
  );
});

test("首解门槛: settings.json 覆盖 firstSolveGate 运行时生效", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        board(["flag", "flag{override-any}", "--source", "t"]);
      },
    },
    async (h) => {
      writeJson(h.ledger("settings.json"), { firstSolveGate: "any" });
      h.board(["use", "t-gate-override"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-gate-override", limit: 1, max_rounds: 3 });
      assert.equal(out.stoppedReason, "flag");
    },
  );
});

test("假旗被判错: 已贴横幅补 flag-status 行；watch-arm 记门槛", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { flagAlert: true, hardCancelOnFlag: false },
      worker: async ({ board }) => {
        const r = board(["flag", "flag{late-rej}", "--source", "t", "--artifact", FLAG_AID]);
        const id = r.stdout.match(/g(\d+)/)[1];
        await sleep(1500);
        board(["flagstatus", id, "--set", "rejected", "--note", "平台判错"]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "decoy output");
      h.board(["use", "t-gate-laterej"]);
      const out = await h.call("muteki_dispatch", { prompt: "自由步骤：背景+预期证据+停止边界" });
      assert.equal(out.kind, "activation");
      await h.activations[0].result;
      await sleep(300);
      const lines = readFileSync(h.ledger("flags.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((x) => JSON.parse(x));
      const base = lines.find((r) => r.value === "flag{late-rej}" && r.kind !== "flag-status");
      assert.ok(base, "带证据候选应先贴横幅");
      assert.equal(base.status, "candidate");
      assert.equal(base.evidence, true);
      assert.ok(lines.some((r) => r.kind === "flag-status" && r.value === "flag{late-rej}" && r.status === "rejected"), "判错后应补状态更新行");
      const arm = readFileSync(h.ledger("subagents.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((x) => JSON.parse(x)).find((r) => r.kind === "watch-arm");
      assert.equal(arm.gate, "evidence");
    },
  );
});

test("渲染: tick 回显 cwd/challenge、run 回显每轮上限（clamp 可见）", { skip: SKIP_REASON }, async () => {
  await withHarness({ config: { burstRuns: 100, maxRunsPerHour: 100 } }, async (h) => {
    h.board(["use", "t-render-echo"]);
    h.seedTask("任务一");
    const tick = await h.call("muteki_tick", {});
    const tickText = h.tools.get("muteki_tick").output.render({}, tick).map((x) => x.text).join("\n");
    assert.match(tickText, /题 t-render-echo · cwd /);
    assert.ok(tickText.includes(tick.dispatched[0].childId), "tick 渲染应带 childId（续聊用）");
    h.board(["task", "reopen", String(tick.dispatched[0].taskId)]);
    const run = await h.call("muteki_run", { challenge: "t-render-echo", limit: 5, max_rounds: 1 });
    assert.equal(run.limit, 4);
    const runText = h.tools.get("muteki_run").output.render({}, run).map((x) => x.text).join("\n");
    assert.match(runText, /每轮上限 4/);
    assert.ok(run.dispatched.every((item) => runText.includes(item.childId)), "run 渲染应列出派发子代理的 childId");
  });
});

test("lessons: 题名含路径分隔符时按净化后的文件名注入（与 board.py _safe_name 一致）", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "web/sub"]);
    mkdirSync(join(h.ws, ".muteki-board"), { recursive: true });
    writeFileSync(join(h.ws, ".muteki-board", "lessons-web_sub.md"), "# lessons-web_sub\n## 已排除方向\n- d1 爆破不可行\n", "utf8");
    await h.call("muteki_dispatch", { prompt: "步骤：背景+证据+边界" });
    const p = h.activations[0].opts.prompt[0].text;
    assert.ok(p.includes("上次教训") && p.includes("爆破不可行"), "净化后的 lessons 文件应被注入");
  });
});

test("首解 advice 不引用不存在的 muteki_submit 工具", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      config: { flagAlert: true, burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ board }) => {
        board(["flag", "flag{advice}", "--source", "t", "--artifact", FLAG_AID]);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-advice"]);
      h.seedTask("任务一");
      const out = await h.call("muteki_run", { challenge: "t-advice", limit: 1, max_rounds: 2 });
      assert.equal(out.stoppedReason, "flag");
      assert.ok(out.advice && !out.advice.includes("muteki_submit"), "advice 不应点名不存在的工具");
    },
  );
});

// ── 宿主 0.3 兼容：子代理 name 命名规则 + 起子代理失败时释放 lane ───────────────

test("dispatch: name 不合规在认领 lane 之前报错（不留孤儿认领）", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "t-name-guard"]);
    for (const bad of ["Worker_1", "1abc", "lead", "a".repeat(33), "有中文"]) {
      await assert.rejects(
        () => h.call("muteki_dispatch", { prompt: "步骤：背景+证据+边界", name: bad, lane: "target-1" }),
        /不合规/,
        `name=${bad} 应在认领前被拒`,
      );
    }
    const lanes = h.board(["lanes"]).stdout;
    assert.ok(!lanes.includes("target-1"), "不合规 name 不应留下 lane 认领");
    const ok = await h.call("muteki_dispatch", { prompt: "步骤：背景+证据+边界", name: "worker-1", lane: "target-1" });
    assert.equal(ok.kind, "activation");
  });
});

test("dispatch: startActivation 失败时释放已认领的 lane", { skip: SKIP_REASON }, async () => {
  await withHarness({ startError: "DUPLICATE_AGENT_NAME", worker: async () => {} }, async (h) => {
    h.board(["use", "t-lane-rollback"]);
    await assert.rejects(
      () => h.call("muteki_dispatch", { prompt: "步骤：背景+证据+边界", name: "worker-1", lane: "target-2" }),
      /DUPLICATE_AGENT_NAME/,
    );
    const lanes = h.board(["lanes"]).stdout;
    assert.ok(!lanes.includes("target-2"), "起子代理失败后 lane 应被释放");
    const reclaim = h.board(["claim", "target-2", "--owner", "other-agent"]);
    assert.equal(reclaim.returncode ?? reclaim.status, 0, "别的代理应能重新认领");
  });
});

// ── Writeup 录制开关（工作台 writeup=true）──────────────────────────────────

test("writeup 开关: 默认关闭不注入；settings.json writeup=true 时 worker/dispatch 提示词注入 + 返回提示", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "t-wu-off"]);
    h.seedTask("写一步");
    const tick = await h.call("muteki_tick", { limit: 1 });
    await h.activations[0].result;
    assert.ok(!h.activations[0].opts.prompt[0].text.includes("Writeup 录制"), "默认关闭不应注入 writeup 块");
    const rendered = h.tools.get("muteki_tick").output.render({}, tick).map((x) => x.text).join("\n");
    assert.ok(!rendered.includes("写题模式已开"), "默认关闭不应出现写题提示");
  });

  await withHarness({ worker: async () => {} }, async (h) => {
    writeJson(h.ledger("settings.json"), { writeup: true });
    h.board(["use", "t-wu-on"]);
    h.seedTask("写一步");
    const tick = await h.call("muteki_tick", { limit: 1 });
    await h.activations[0].result;
    const text = h.activations[0].opts.prompt[0].text;
    assert.ok(text.includes("## Writeup 录制"), "开启后 worker 提示词应带 writeup 块");
    assert.ok(text.includes("writeup add"), "应给出 writeup add 命令");
    assert.ok(text.includes("cua_run_code"), "应优先提示 DSH 电脑操控");
    assert.ok(text.includes("APP_APPROVAL_UNAVAILABLE"), "应提示 CUA 未授权时退回");
    assert.ok(text.includes("Chrome") && text.includes("Edge"), "应写清浏览器优先级 Chrome → Edge");
    assert.ok(text.includes("findApps") && text.includes("拉起") && text.includes("Ctrl+L"), "应说明浏览器没开时自己拉起 Chrome/Edge 并打开 URL");
    assert.ok(text.includes("USER_ACTIVE") && text.includes("setValue"), "应写清 USER_ACTIVE 的成因与应对");
    assert.ok(text.includes("截不全") && text.includes("鼠标指针"), "应提醒 ego 截图截不全/带指针");
    assert.ok(text.includes("ego_screenshot"), "应给出 ego 浏览器退回方案");
    assert.ok(text.includes(join(h.ws, ".muteki-board")), "ego 临时图路径应指向黑板目录");
    const rendered = h.tools.get("muteki_tick").output.render({}, tick).map((x) => x.text).join("\n");
    assert.ok(rendered.includes("写题模式已开"), "tick 返回应提示写题模式已开");
    assert.ok(rendered.includes("detail 必带题目 URL"), "tick 返回应提示录制任务 detail 必带题目 URL");

    const out = await h.call("muteki_dispatch", { prompt: "第一步：打开登录页" });
    assert.equal(out.kind, "activation");
    const p2 = h.activations[1].opts.prompt[0].text;
    assert.ok(p2.includes("第一步：打开登录页") && p2.includes("## Writeup 录制"), "dispatch 自定义 prompt 也应带 writeup 块");
    const dRendered = h.tools.get("muteki_dispatch").output.render({}, out).map((x) => x.text).join("\n");
    assert.ok(dRendered.includes("写题模式已开"), "dispatch 返回应提示写题模式已开");

    h.seedTask("再写一步");
    const run = await h.call("muteki_run", { limit: 1, max_rounds: 1 });
    const runRendered = h.tools.get("muteki_run").output.render({}, run).map((x) => x.text).join("\n");
    assert.ok(runRendered.includes("写题模式已开"), "run 返回应提示写题模式已开");
  });
});

test("writeup 开关: bulk 批量模式共用题名，不注入 writeup 块", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      worker: async ({ name, board }) => {
        board(["task", "done", String(name).replace(/^bulk-t/, "")]);
      },
    },
    async (h) => {
      writeJson(h.ledger("settings.json"), { mode: "bulk", tier: "lite", writeup: true });
      h.board(["use", "t-wu-bulk"]);
      h.seedTask("题1");
      const out = await h.call("muteki_run", { challenge: "t-wu-bulk" });
      assert.equal(out.stoppedReason, "empty");
      assert.ok(h.activations.length >= 1);
      assert.ok(!h.activations[0].opts.prompt[0].text.includes("Writeup 录制"), "bulk worker 提示词不应带 writeup 块");
    },
  );
});
// ── writeup 录制 worker 首解豁免（[writeup] 任务 / role=writeup）────────────────

test("writeup 豁免: 首解只杀解题 worker，[writeup] 录制 worker 豁免续跑、任务保持 claimed、advice 两段式", { skip: SKIP_REASON }, async () => {
  let releaseWriteup = false;
  await withHarness(
    {
      config: { flagAlert: true, burstRuns: 100, maxRunsPerHour: 100 },
      worker: async ({ name, board, cancelled }) => {
        if (String(name).startsWith("writeup-")) {
          // 录制 worker：首解后仍活着，直到测试放行才收尾
          const guard = Date.now() + 8000;
          while (!releaseWriteup && !cancelled() && Date.now() < guard) await sleep(50);
          board(["task", "done", "1"]);
          return;
        }
        await sleep(600);
        board(["flag", "flag{exempt}", "--source", "t", "--artifact", FLAG_AID]);
        const guard = Date.now() + 8000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-we-exempt"]);
      h.board(["task", "add", "[writeup] 录制关键节点截图", "--detail", "只录制不解题", "--priority", "2"]); // t1
      h.board(["task", "add", "解题：拿到 flag", "--detail", "预期证据+停止边界", "--priority", "3"]); // t2
      const out = await h.call("muteki_run", { challenge: "t-we-exempt", limit: 2 });
      assert.equal(out.stoppedReason, "flag");
      assert.equal(out.solved, true);
      assert.equal(out.dispatched.length, 2);
      const byRole = Object.fromEntries(out.dispatched.map((d) => [d.role, d]));
      assert.equal(byRole.writeup.taskId, 1, "t1（[writeup] 开头）应是 writeup 角色");
      assert.equal(byRole.solver.taskId, 2, "t2 应是 solver 角色");
      assert.equal(out.hardCancel.cancelled, 1, "首解只中断 1 个解题 worker");
      assert.equal(out.hardCancel.exempted.length, 1, "1 个 writeup 录制 worker 豁免");
      assert.equal(out.hardCancel.exempted[0].childId, byRole.writeup.childId);
      assert.equal(out.hardCancel.exempted[0].taskId, 1);
      assert.equal(out.hardCancel.exempted[0].challenge, "t-we-exempt");
      const sent = h.sentMessages.get(byRole.writeup.childId) || [];
      assert.equal(sent.length, 1, "豁免的录制 worker 应收到首解 steer 通知（不是只豁免不通知）");
      assert.equal(sent[0].senderId, "parent-test", "通知 sender 应是调用者 agent（exact live parent）");
      assert.ok(sent[0].content[0].text.includes("首解已出") && sent[0].content[0].text.includes("board.py context"), "通知文案应让它立刻读 context");
      assert.ok(sent[0].signal && typeof sent[0].signal.aborted === "boolean", "sendMessage 应带 signal");
      const writeupRec = h.activations.find((a) => a.childId === byRole.writeup.childId);
      const solverRec = h.activations.find((a) => a.childId === byRole.solver.childId);
      assert.ok(solverRec.interrupted && solverRec.disposed, "解题 worker 应被中断+dispose");
      assert.ok(!writeupRec.interrupted && !writeupRec.disposed, "录制 worker 不应被中断/dispose");
      assert.equal(writeupRec.opts.label, "writeup-t1");
      const wp = writeupRec.opts.prompt[0].text;
      assert.ok(wp.includes("专职 writeup 录制 worker"), "writeup 角色应用专用提示词");
      assert.ok(wp.includes("$env:MUTEKI_CHALLENGE='t-we-exempt'"), "提示词应带钉题环境变量示例");
      assert.ok(wp.includes("绝对不要运行 board.py use"));
      assert.ok(wp.includes("--challenge t-we-exempt"));
      assert.ok(wp.includes("task done 1"));
      assert.ok(wp.includes("cua_run_code") && wp.includes("ego_screenshot"), "仍保留截图三级退回");
      assert.ok(wp.includes("Chrome") && wp.includes("USER_ACTIVE") && wp.includes("setValue"), "录制 worker 也应带浏览器优先级与 USER_ACTIVE 应对");
      assert.ok(wp.includes("硬规则，优先级高于一切录制动作") && wp.includes("绝不解题"), "录制 worker 应有等首解硬规则");
      assert.ok(!wp.includes("单次 sleep 可以长一点"), "旧的软要求应已删除");
      assert.ok(wp.includes("⚠️") && wp.includes("一律以"), "应有详情冲突兜底声明");
      assert.ok(wp.includes("findApps") && wp.includes("拉起") && wp.includes("Ctrl+L"), "录制 worker 应说明浏览器没开时自己拉起 Chrome/Edge 并打开 URL");
      assert.ok(wp.includes("题目 URL/入口") && wp.includes("任务详情"), "录制 worker 应说明从任务详情/黑板找题目 URL");
      const sp = solverRec.opts.prompt[0].text;
      assert.ok(sp.includes("你是 Muteki 蜂群的一名 Worker"), "solver 仍用普通提示词");
      assert.ok(sp.includes("若主控可能已切题"), "solver 提示词也补了钉题提示");
      // 任务状态：writeup 仍 claimed（finally 不 reopen），solver 被 reopen 回 open
      const rows = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
      assert.equal(rows.find((r) => r.id === 1).status, "claimed", "豁免的 writeup 任务保持 claimed");
      assert.equal(rows.find((r) => r.id === 2).status, "open", "被收束的解题任务照旧 reopen");
      // 留痕：subagents.jsonl 有 flag-cancel 且带 exempted
      const slog = readFileSync(h.ledger("subagents.jsonl"), "utf8");
      const fc = slog.trim().split("\n").map((x) => JSON.parse(x)).find((r) => r.kind === "flag-cancel");
      assert.ok(fc, "应留痕 flag-cancel");
      assert.equal(fc.cancelled, 1);
      assert.equal(fc.exempted.length, 1);
      assert.equal(fc.exempted[0].childId, byRole.writeup.childId);
      const fn = slog.trim().split("\n").map((x) => JSON.parse(x)).find((r) => r.kind === "flag-notify");
      assert.ok(fn && fn.ok === true && fn.childId === byRole.writeup.childId && fn.messageId, "通知成功应留痕 flag-notify ok:true");
      // advice 两段式 + render 文案
      assert.ok(out.advice.includes("跳过 review"));
      assert.ok(out.advice.includes("不要等 writeup") && out.advice.includes("已交付") && out.advice.includes("writeup build --challenge"), "advice 应两段式提示");
      const text = h.tools.get("muteki_run").output.render({}, out).map((x) => x.text).join("\n");
      assert.ok(text.includes("首解硬收束：已中断 1 个解题 worker"), text);
      assert.ok(text.includes("豁免 1 个 [writeup] 录制 worker 继续在后台运行"), text);
      // 哨兵下一拍（1s 轮询）不应把 run 已报过的 flag 再判一次 fresh（否则多一条 flag-cancel）
      await sleep(1400);
      // 放行录制 worker：它 mark done 并正常结束
      releaseWriteup = true;
      await writeupRec.result;
      const done = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
      assert.equal(done.find((r) => r.id === 1).status, "done", "录制 worker 完成后自己标 done");
      const fcAll = readFileSync(h.ledger("subagents.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x)).filter((r) => r.kind === "flag-cancel");
      assert.equal(fcAll.length, 1, "flag-cancel 只应留一条（run 收束后哨兵不重复判同一 flag）");
    },
  );
});

test("writeup 豁免: 首解通知发送失败只留痕，不影响豁免与收束", { skip: SKIP_REASON }, async () => {
  let releaseWriteup = false;
  await withHarness(
    {
      config: { flagAlert: true, burstRuns: 100, maxRunsPerHour: 100 },
      sendMessageError: "inbox unavailable",
      worker: async ({ name, board, cancelled }) => {
        if (String(name).startsWith("writeup-")) {
          const guard = Date.now() + 8000;
          while (!releaseWriteup && !cancelled() && Date.now() < guard) await sleep(50);
          board(["task", "done", "1"]);
          return;
        }
        await sleep(150);
        board(["flag", "flag{notifyfail}", "--source", "t", "--artifact", FLAG_AID]);
        const guard = Date.now() + 8000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-we-notifyfail"]);
      h.board(["task", "add", "[writeup] 录制", "--detail", "只录制", "--priority", "2"]); // t1
      h.board(["task", "add", "解题", "--detail", "拿到 flag", "--priority", "3"]); // t2
      const out = await h.call("muteki_run", { challenge: "t-we-notifyfail", limit: 2 });
      assert.equal(out.stoppedReason, "flag", "通知失败不应影响首解收束");
      assert.equal(out.hardCancel.exempted.length, 1, "通知失败不应影响豁免");
      await sleep(30);
      const slog = readFileSync(h.ledger("subagents.jsonl"), "utf8");
      const fn = slog.trim().split("\n").map((x) => JSON.parse(x)).find((r) => r.kind === "flag-notify");
      assert.ok(fn && fn.ok === false && String(fn.error).includes("inbox unavailable"), "发送失败应留痕 flag-notify ok:false");
      releaseWriteup = true;
      const wr = h.activations.find((a) => a.opts.label.startsWith("writeup-"));
      await wr.result;
    },
  );
});

test("writeup 豁免: 哨兵 sweepWatch 路径同样只收解题 worker（tick 派出的 [writeup] 任务续跑）", { skip: SKIP_REASON }, async () => {
  let releaseWriteup = false;
  await withHarness(
    {
      config: { flagAlert: true },
      worker: async ({ name, board, cancelled }) => {
        if (String(name).startsWith("writeup-")) {
          const guard = Date.now() + 8000;
          while (!releaseWriteup && !cancelled() && Date.now() < guard) await sleep(50);
          board(["task", "done", "1"]);
          return;
        }
        await sleep(300);
        board(["flag", "flag{tickwe}", "--source", "t", "--artifact", FLAG_AID]);
        const guard = Date.now() + 8000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-tick-we"]);
      h.board(["task", "add", "[writeup] 录制", "--detail", "x", "--priority", "2"]); // t1
      h.board(["task", "add", "解题", "--detail", "y", "--priority", "3"]); // t2
      const tick = await h.call("muteki_tick", { limit: 2 });
      assert.equal(tick.dispatched.length, 2);
      assert.deepEqual(tick.dispatched.map((d) => d.role).sort(), ["solver", "writeup"]);
      const wr = h.activations.find((a) => a.opts.label.startsWith("writeup-"));
      const sr = h.activations.find((a) => !a.opts.label.startsWith("writeup-"));
      const guard = Date.now() + 8000;
      while (!sr.interrupted && Date.now() < guard) await sleep(50);
      assert.ok(sr.interrupted && sr.disposed, "哨兵应中断解题 worker");
      assert.ok(!wr.interrupted && !wr.disposed, "哨兵路径也应豁免录制 worker");
      await sleep(200);
      const slog = readFileSync(h.ledger("subagents.jsonl"), "utf8");
      const fc = slog.trim().split("\n").map((x) => JSON.parse(x)).find((r) => r.kind === "flag-cancel");
      assert.ok(fc && fc.exempted.length === 1, "哨兵路径也应留 flag-cancel 且 exempted=1");
      releaseWriteup = true;
      await wr.result;
      const rows = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
      assert.equal(rows.find((r) => r.id === 1).status, "done", "录制 worker 完成后自己标 done");
    },
  );
});

test("writeup 豁免: 用户中断不豁免——[writeup] 录制 worker 也一并收束、任务全 reopen", { skip: SKIP_REASON }, async () => {
  const signal = { aborted: false };
  await withHarness(
    {
      config: { flagAlert: true },
      worker: async ({ name, cancelled }) => {
        if (!String(name).startsWith("writeup-")) {
          await sleep(300);
          signal.aborted = true; // 模拟用户按下停止
        }
        const guard = Date.now() + 8000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.exec.signal = signal;
      h.board(["use", "t-int-we"]);
      h.board(["task", "add", "[writeup] 录制", "--detail", "x", "--priority", "2"]); // t1
      h.board(["task", "add", "解题", "--detail", "y", "--priority", "3"]); // t2
      const out = await h.call("muteki_run", { challenge: "t-int-we", limit: 2 });
      assert.equal(out.stoppedReason, "interrupted");
      assert.equal(out.hardCancel.cancelled, 2, "用户中断时解题与录制 worker 全部收束");
      assert.deepEqual(out.hardCancel.exempted, []);
      assert.ok(h.activations.every((a) => a.interrupted && a.disposed), "两个 worker 都应被中断+dispose");
      const text = h.tools.get("muteki_run").output.render({}, out).map((x) => x.text).join("\n");
      assert.ok(text.includes("用户中断收束：已中断 2 个在跑 worker"), text);
      assert.ok(!text.includes("豁免"), "interrupted 渲染不应提豁免");
      assert.equal(out.advice, undefined, "interrupted 不给首解 advice");
      const rows = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
      assert.equal(rows.find((r) => r.id === 1).status, "open");
      assert.equal(rows.find((r) => r.id === 2).status, "open");
    },
  );
});

test("writeup 豁免: muteki_dispatch role=writeup 返回 role、补钉题纪律、首解收束时豁免", { skip: SKIP_REASON }, async () => {
  let releaseWriteup = false;
  await withHarness(
    {
      config: { flagAlert: true },
      worker: async ({ childId, board, cancelled }) => {
        if (childId === "child-1") {
          const guard = Date.now() + 8000;
          while (!releaseWriteup && !cancelled() && Date.now() < guard) await sleep(50);
          return;
        }
        await sleep(300);
        board(["flag", "flag{dispwe}", "--source", "t", "--artifact", FLAG_AID]);
        const guard = Date.now() + 8000;
        while (!cancelled() && Date.now() < guard) await sleep(50);
      },
    },
    async (h) => {
      h.makeArtifact(FLAG_AID, "mock flag evidence");
      h.board(["use", "t-disp-we"]);
      const d = await h.call("muteki_dispatch", { prompt: "录关键节点截图", role: "writeup" });
      assert.equal(d.kind, "activation");
      assert.equal(d.role, "writeup");
      const prompt = h.activations[0].opts.prompt[0].text;
      assert.ok(prompt.includes("钉题纪律") && prompt.includes("$env:MUTEKI_CHALLENGE='t-disp-we'"), "role=writeup 的 dispatch 提示词应补钉题纪律");
      assert.equal(h.activations[0].opts.label, "writeup-worker");
      h.seedTask("解题任务");
      const tick = await h.call("muteki_tick", { limit: 1 });
      assert.equal(tick.dispatched[0].role, "solver");
      const sr = h.activations[1];
      const guard = Date.now() + 8000;
      while (!sr.interrupted && Date.now() < guard) await sleep(50);
      assert.ok(sr.interrupted && sr.disposed, "哨兵应中断解题 worker");
      assert.ok(!h.activations[0].interrupted && !h.activations[0].disposed, "role=writeup 的 dispatch worker 应豁免");
      const fc = readFileSync(h.ledger("subagents.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x)).find((r) => r.kind === "flag-cancel");
      assert.ok(fc && fc.exempted.length === 1 && fc.exempted[0].childId === "child-1");
      assert.ok(!("taskId" in fc.exempted[0]), "dispatch 无 taskId 时 exempted 不带 taskId");
      releaseWriteup = true;
      await h.activations[0].result;
      // 普通 dispatch 不带 role → solver
      const d2 = await h.call("muteki_dispatch", { prompt: "普通一步" });
      assert.equal(d2.role, "solver");
    },
  );
});

test("writeup 豁免: 角色只看任务标题前缀（详情里的 writeup 字样不算）", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "t-we-title"]);
    h.board(["task", "add", "写 writeup 太慢怎么办", "--detail", "[writeup] 详情里出现也不算", "--priority", "3"]);
    const tick = await h.call("muteki_tick", { limit: 1 });
    assert.equal(tick.dispatched.length, 1);
    assert.equal(tick.dispatched[0].role, "solver");
    const prompt = h.activations[0].opts.prompt[0].text;
    assert.ok(prompt.includes("你是 Muteki 蜂群的一名 Worker"));
    assert.ok(!prompt.includes("专职 writeup 录制 worker"));
  });
});

// ── v1.17.0: worker 子预设 / 容量容错 / 认领回滚 / 会话隔离 / token 计量 / 续聊 ──

test("v1.17.0: dispatch/tick/review 传 worker 子预设，writeup 用 writeup 子预设，老宿主自动回落", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "t-preset"]);
    await h.call("muteki_dispatch", { prompt: "步骤：背景+证据+边界" });
    assert.equal(h.activations[0].opts.agentPreset, "muteki-worker");
    await h.call("muteki_dispatch", { prompt: "录题", role: "writeup" });
    assert.equal(h.activations[1].opts.agentPreset, "muteki-writeup");
    await h.call("muteki_review", {});
    assert.equal(h.activations[2].opts.agentPreset, "muteki-worker");
    h.board(["task", "add", "[writeup] 录制题", "--detail", "http://x"]);
    await h.call("muteki_tick", { limit: 1 });
    assert.equal(h.activations[3].opts.agentPreset, "muteki-writeup");
  });
  await withHarness(
    {
      config: { workerPreset: "" },
      worker: async () => {},
    },
    async (h) => {
      h.board(["use", "t-preset-off"]);
      await h.call("muteki_dispatch", { prompt: "一步" });
      assert.equal(h.activations[0].opts.agentPreset, undefined, "workerPreset 置空应继承主预设");
    },
  );
  let calls = 0;
  await withHarness(
    {
      worker: async () => {},
      startActivationHook: async () => {
        calls += 1;
        if (calls === 1) {
          const err = new Error("provider does not support independent agent preset selection");
          err.code = "UNSUPPORTED_CAPABILITY";
          throw err;
        }
      },
    },
    async (h) => {
      h.board(["use", "t-preset-legacy"]);
      const out = await h.call("muteki_dispatch", { prompt: "一步" });
      assert.equal(out.kind, "activation");
      assert.equal(h.activations.length, 1);
      assert.equal(h.activations[0].opts.agentPreset, undefined, "老宿主回落不带 agentPreset");
      const log = readFileSync(h.ledger("subagents.jsonl"), "utf8");
      assert.ok(log.includes("preset-fallback"));
    },
  );
});

test("v1.17.0: bulk 遇宿主并发上限（capacityOf / ACTIVATION_LIMIT_REACHED）等槽位补位，不打断整轮", { skip: SKIP_REASON }, async () => {
  let active = 0;
  let maxActive = 0;
  await withHarness(
    {
      config: { mode: "bulk", tier: "max" },
      capacityLimit: 2,
      worker: async ({ board, name }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(80);
        active -= 1;
        board(["task", "done", taskIdOf(name)]);
      },
    },
    async (h) => {
      h.board(["use", "t-cap-bulk"]);
      for (let i = 1; i <= 4; i += 1) h.seedTask(`题${i}`);
      const out = await h.call("muteki_run", { challenge: "t-cap-bulk", limit: 4 });
      assert.equal(out.stoppedReason, "empty");
      assert.equal(out.dispatched.length, 4, "4 个任务都应在槽位释放后补派完成");
      assert.ok(maxActive <= 2, `同时活跃 worker 不应超过宿主上限 2，实际 ${maxActive}`);
      assert.equal(out.bulk.dropped, 0);
    },
  );
  // 与宿主容量竞态：startActivation 直接抛 ACTIVATION_LIMIT_REACHED，也不能把整轮炸掉
  let raced = false;
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite" },
      worker: async ({ board, name }) => board(["task", "done", taskIdOf(name)]),
      startActivationHook: async () => {
        if (raced) return;
        raced = true;
        const err = new Error("subagent limit reached (active child limit: 2)");
        err.code = "ACTIVATION_LIMIT_REACHED";
        throw err;
      },
    },
    async (h) => {
      h.board(["use", "t-cap-race"]);
      h.seedTask("一");
      h.seedTask("二");
      const out = await h.call("muteki_run", { challenge: "t-cap-race", limit: 2 });
      assert.equal(out.stoppedReason, "empty");
      assert.equal(out.dispatched.length, 2, "竞态抛错后任务应回 open 并重新补派");
      const all = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
      assert.ok(all.every((row) => row.status === "done"), "两个任务最终都应 done");
    },
  );
});

test("v1.17.0: attended 容量满时等槽位再派；dispatch 遇容量满报友好错误", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      capacityLimit: 1,
      worker: async ({ board, name }) => {
        await sleep(60);
        board(["task", "done", taskIdOf(name)]);
      },
    },
    async (h) => {
      h.board(["use", "t-cap-att"]);
      h.seedTask("一");
      h.seedTask("二");
      const out = await h.call("muteki_run", { challenge: "t-cap-att", limit: 2, max_rounds: 1, max_minutes: 1 });
      assert.equal(out.dispatched.length, 2, "容量 1 时第二个任务应等第一个结束再派");
      assert.equal(out.stoppedReason, "empty");
      const all = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
      assert.ok(all.every((row) => row.status === "done"));
    },
  );
  await withHarness(
    {
      capacityLimit: 1,
      workerDelayMs: 120,
      worker: async () => {},
    },
    async (h) => {
      h.board(["use", "t-cap-dispatch"]);
      const first = await h.call("muteki_dispatch", { prompt: "占住唯一槽位" });
      assert.equal(first.kind, "activation");
      await assert.rejects(
        () => h.call("muteki_dispatch", { prompt: "第二个", lane: "cap-lane" }),
        /子代理并发已满/,
      );
      const lanes = h.board(["lanes"]).stdout;
      assert.ok(!lanes.includes("cap-lane"), "容量满失败后 lane 应释放");
      await h.activations[0].result;
    },
  );
});

test("v1.17.0: claim 后 startActivation 失败自动 reopen + 释放 lane，不留假 claimed", { skip: SKIP_REASON }, async () => {
  let failOnce = true;
  await withHarness(
    {
      worker: async ({ board, name }) => board(["task", "done", taskIdOf(name)]),
      startActivationHook: async () => {
        if (!failOnce) return;
        failOnce = false;
        throw new Error("boom-start");
      },
    },
    async (h) => {
      h.board(["use", "t-claim-rollback"]);
      h.seedTask("会失败一次", "detail");
      await assert.rejects(() => h.call("muteki_tick", { limit: 1 }), /boom-start/);
      const rows = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
      assert.equal(rows[0].status, "open", "启动失败后任务必须回 open");
      assert.equal(rows[0].owner, null, "owner 应清空");
      const tick = await h.call("muteki_tick", { limit: 1 });
      assert.equal(tick.dispatched.length, 1, "任务应能在下一次 tick 被重新派发");
      assert.equal(tick.dispatched[0].taskId, 1);
    },
  );
});

test("v1.17.0: 同 owner 的孤儿 claimed 任务在 tick 前立即回收；worker 未 done 结束时自动 reopen", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "t-orphan"]);
    h.seedTask("孤儿任务");
    assert.equal(h.board(["task", "claim", "1", "--owner", "parent-test"]).status, 0);
    // 模拟中断留下的 claimed：tick 前不必等 30 分钟 reclaim，直接 reopen 并派发
    const tick = await h.call("muteki_tick", { limit: 1 });
    assert.equal(tick.dispatched.length, 1);
    assert.equal(tick.dispatched[0].taskId, 1);
    await h.activations[0].result;
    await sleep(20);
    // worker 没标 done：attended/tick 收尾自动 reopen（不是一直 claimed）
    const rows = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
    assert.equal(rows[0].status, "open", "worker 结束未标 done 应自动 reopen");
  });
});

test("v1.17.0: task add --lane 派单自动认领/释放，同 lane 任务串行执行", { skip: SKIP_REASON }, async () => {
  let current = 0;
  let maxSame = 0;
  await withHarness(
    {
      config: { mode: "bulk", tier: "lite", poolSize: 2 },
      worker: async ({ board, name }) => {
        current += 1;
        maxSame = Math.max(maxSame, current);
        await sleep(80);
        current -= 1;
        board(["task", "done", taskIdOf(name)]);
      },
    },
    async (h) => {
      h.board(["use", "t-lane-serial"]);
      h.board(["task", "add", "打接口-1", "--detail", "d", "--lane", "api-1"]);
      h.board(["task", "add", "打接口-2", "--detail", "d", "--lane", "api-1"]);
      const out = await h.call("muteki_run", { challenge: "t-lane-serial", limit: 2 });
      assert.equal(out.dispatched.length, 2, "两个同 lane 任务都应最终派发");
      assert.equal(maxSame, 1, "同 lane 两个任务不能并发");
      const all = JSON.parse(h.board(["task", "list", "--status", "all", "--json"]).stdout);
      assert.ok(all.every((row) => row.status === "done"));
      assert.ok(!h.board(["lanes"]).stdout.includes("api-1"), "worker 结束后 lane 应自动释放");
    },
  );
});

test("v1.17.0: 会话级当前题隔离——另一会话切题不影响本会话 tick/run 读写的题", { skip: SKIP_REASON }, async () => {
  await withHarness(
    { worker: async ({ board, name }) => board(["task", "done", taskIdOf(name)]) },
    async (h) => {
      // 主控（parent-test）先跑一次 muteki_run 只为了写入本会话 current_challenge=t-mine
      await h.call("muteki_run", { challenge: "t-mine", max_rounds: 1, max_minutes: 1 });
      h.seedTask("我的任务"); // 无会话环境 → 全局当前题此时仍是 t-mine
      // 另一个会话把全局当前题切成 t-other
      process.env.DSH_SESSION_ID = "other-session";
      try {
        h.board(["use", "t-other"]);
      } finally {
        delete process.env.DSH_SESSION_ID;
      }
      assert.equal(h.board(["current"]).stdout.trim(), "t-other", "全局当前题已被别的会话切走");
      const tick = await h.call("muteki_tick", { limit: 1 });
      assert.equal(tick.challenge, "t-mine", "本会话应读自己的 current_challenge");
      assert.equal(tick.dispatched.length, 1, "应派发 t-mine 队列里的任务，而不是 t-other");
      assert.equal(tick.dispatched[0].taskId, 1);
      // worker 提示词钉死本题
      const prompt = h.activations[0].opts.prompt[0].text;
      assert.ok(prompt.includes("$env:MUTEKI_CHALLENGE='t-mine';"), "worker 提示词应钉死题名");
    },
  );
});

test("v1.17.0: 真实 token 计量——sessionProjections.tokenUsage 计入 token-usage 成本，不再按墙钟", { skip: SKIP_REASON }, async () => {
  await withHarness(
    {
      workerDelayMs: 80,
      worker: async () => {},
      tokenUsage: {
        uncachedInputTokens: 1000000,
        outputTokens: 1000000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    async (h) => {
      h.board(["use", "t-token"]);
      await h.call("muteki_dispatch", { prompt: "一步" });
      await h.activations[0].result;
      await sleep(20);
      const row = costsOf(h).find((x) => x.engine === "dsh-subagent");
      assert.ok(row, "应写入 dsh-subagent 成本行");
      assert.equal(row.basis, "token-usage");
      assert.ok(Math.abs(row.usdActual - 0.7) < 1e-9, `1M 输入 + 1M 输出应按默认费率 0.28+0.42=0.70，实际 ${row.usdActual}`);
      assert.ok(Math.abs(row.usdEstimate - 7.0) < 1e-6, "estimate 口径按 estimateToActual=0.1 反推");
      assert.equal(row.tokens.input, 1000000);
      assert.equal(row.tokens.output, 1000000);
      const wc = readFileSync(h.ledger("subagents.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .find((r) => r.kind === "worker-cost");
      assert.ok(wc && wc.basis === "token-usage" && wc.tokens.output === 1000000);
    },
  );
  // 投影为空/全 0 → 回落墙钟估算（老宿主不变）
  await withHarness(
    {
      workerDelayMs: 60,
      worker: async () => {},
      tokenUsage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    async (h) => {
      h.board(["use", "t-token-fallback"]);
      await h.call("muteki_dispatch", { prompt: "一步" });
      await h.activations[0].result;
      await sleep(20);
      const row = costsOf(h).find((x) => x.engine === "dsh-subagent");
      assert.equal(row.basis, "estimate-time", "无 token 投影时回落墙钟估算");
    },
  );
});

test("v1.17.0: muteki_continue 续聊已结束 worker（冷恢复语义）与运行中 steer", { skip: SKIP_REASON }, async () => {
  await withHarness({ worker: async () => {} }, async (h) => {
    h.board(["use", "t-continue"]);
    const d = await h.call("muteki_dispatch", { prompt: "第一步" });
    await h.activations[0].result;
    await sleep(10);
    const c = await h.call("muteki_continue", { child_id: d.childId, message: "按 review 意见返工" });
    const props = h.tools.get("muteki_continue").output.schema.properties;
    for (const k of Object.keys(c)) assert.ok(props[k], `未声明的返回键：${k}`);
    assert.equal(c.kind, "continue");
    assert.equal(c.live, false);
    assert.equal(c.challenge, "t-continue");
    const msgs = h.sentMessages.get(d.childId);
    assert.equal(msgs.length, 1);
    const text = msgs[0].content[0].text;
    assert.ok(text.includes("按 review 意见返工"));
    assert.ok(text.includes("$env:MUTEKI_CHALLENGE='t-continue';"), "续聊消息也应钉死本题");
    assert.ok(text.includes("[预算]"));
    // 唤醒后的下一轮 subagent/end 会结束 pseudo 跟踪
    h.emit("subagent/end", { id: d.childId, stopReason: "completed" });
    await sleep(10);
  });
  await withHarness({ workerDelayMs: 150, worker: async () => {} }, async (h) => {
    h.board(["use", "t-continue-live"]);
    const d = await h.call("muteki_dispatch", { prompt: "长一点的一步" });
    const c = await h.call("muteki_continue", { child_id: d.childId, message: "中途补充要求" });
    assert.equal(c.live, true, "worker 仍在跑时应作为 steer 投递");
    const msgs = h.sentMessages.get(d.childId);
    assert.ok(msgs.some((m) => m.content[0].text.includes("中途补充要求")));
    await h.activations[0].result;
  });
});
