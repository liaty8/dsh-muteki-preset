# muteki-orchestrator

给 DSH agent 提供「程序化派单」能力：主控 agent 不再靠自然语言让子代理干活，而是调用工具把任务派给全新上下文的子代理，并等结果、回收任务、记账。

## 提供的工具

| 工具 | 作用 | 主要参数 |
|---|---|---|
| `muteki_dispatch` | 手动派一个 Step | `prompt`（必填）、`name`、`lane`、`lane_ttl`、`provider`、`model`、`reasoning_effort`、`cwd`、`override_quota`、`override_reason` |
| `muteki_tick` | 开工先回收卡住的 claimed 任务，再从黑板任务队列取 1–4 条批量派一轮 | `limit`（1–4）、`cwd`、`provider`、`model`、`override_quota` |
| `muteki_run` | 自动循环：切题 → 回收卡住任务 → 取队列 → 派单 → 等结果 → 查 flag / 查进展 → 直到空/flag/超时/额度/容量(`capacity`)/停滞 | `limit`、`max_rounds`、`max_minutes`、`challenge`、`cwd`、`provider`、`model`、`override_quota`、`override_reason` |
| `muteki_review` | 起一个只读 Reviewer 审黑板，意见写回 review 表 | `cwd`、`focus` |
| `muteki_cli` | 把 Step 交给本地 Claude Code CLI（独立进程、异步、不占子代理席位） | `prompt`、`cwd`、`timeout_minutes`（1–30）、`model`、`override_quota` |
| `muteki_continue` | 续聊一个之前派出的 worker（同一子会话上下文 / 冷恢复），用于 Review 返工、补充证据、写题补录；运行中作为 steer | `child_id`（必填）、`message`（必填）、`cwd`、`challenge`、`override_quota` |

**worker 子预设（DSH 0.4）**：派单传 `agentPreset: muteki-worker`（writeup 角色用 `muteki-writeup`），worker 不继承主控 persona 与 `muteki_*`/子代理工具（结构上不能递归派单）；老宿主不支持 `agentPreset` 时自动回落继承主预设并留痕 `preset-fallback`。配置 `workerPreset` / `writeupPreset` 可改 id 或置空关闭。

**宿主并发容量**：DSH 0.4 的 `maxActiveSubagents` 默认 8（每棵子代理树共享，profile 可配更高）。派单前用 `capacityOf(parent)` 检查：bulk 满员等池里完成腾位；`ACTIVATION_LIMIT_REACHED` 竞态回收任务后等待重派；attended 等槽位（不超过 `max_minutes`）；tick 本轮少派；手动 `dispatch`/`review` 给明确错误。

**认领与收尾**：`task add --lane <lane>` 的任务派单时自动 claim（owner 带 task id 防同主控续约冲突）/完成自动 release；claim 后 `startActivation` 失败自动 reopen 并释放 lane；attended/tick worker 结束未 done 自动 reopen（run 内部轮间不自动 reopen，由 run `finally` 统一释放）；run/tick 开工先立即回收本会话 owner 名下不在活跃列表的孤儿 claimed，再跑 30 分钟 reclaim 兜底。

## 安装

插件必须放在 preset 的 `plugins` 列表内（agent scope），这样 `subagents.startActivation` 的 exact-live-parent 校验才能通过。

```powershell
# 1) 复制到 profile 根目录（不进 node_modules：pnpm 不会移走，插件页也不会误报「未生效」）
$p = "$env:DSH_HOME\profiles\desktop"
Copy-Item .\plugin-v13.mjs "$p\muteki-orchestrator.mjs" -Force

# 2) 在 preset 的 plugins 里加一行（用相对路径）
- id: muteki-orchestrator
  name: ./muteki-orchestrator.mjs
  config:
    python: 'python'
    boardPy: '%USERPROFILE%\\.dsh-muteki\\board.py'
    storageDir: '%USERPROFILE%\\.dsh-muteki\\artifacts'
    mode: attended          # 人主导；无人值守 / 定时任务改 unattended
    hardCancelOnFlag: true
    claudeBin: 'claude'
    claudeConfigDir: ''
    enabled: true
```

## 配置

| 配置 | 默认 | 说明 |
|---|---|---|
| `python` | `python` | 调 board.py 的解释器 |
| `boardPy` | `~/.dsh-muteki/board.py` | 黑板脚本路径 |
| `storageDir` | `~/.dsh-muteki/artifacts` | 证据与账本：`runs.json`、`costs.json`、`totals.json`、`buckets.json`、`overrides.jsonl`、`subagents.jsonl`、`cli.jsonl` |
| `mode` | `attended` | `attended`=人主导单题攻坚（额度宽、给突发、可等待）；`unattended`=无人值守/定时任务（额度紧、不等待）；`bulk`=靶场批量（完成驱动并发池，见下节） |
| `tier` | `standard` | 仅 bulk 生效：`lite` / `standard` / `max` 三档（池 4/8/16） |
| `poolSize` | 按 tier | bulk 并发池上限（同时活跃 worker 数），1–32；宿主自身的活跃子代理上限仍然生效 |
| `maxRunsPerHour` | 按 mode | 派单令牌的**每小时回填速率**；attended 40 / unattended 12 |
| `burstRuns` | 按 mode | **令牌桶容量**=开局可一次性派多少单；attended 60 / unattended 12 |
| `onQuota` | 按 mode | `muteki_run` 令牌不足时 `wait`（等回填）/ `stop`（立即停）；attended wait / unattended stop |
| `maxWaitMinutes` | 按 mode | `onQuota=wait` 时单次最长等待分钟数；attended 10 / unattended 0 |
| `stagnationLimit` | 按 mode | 连续多少轮无新增带证据 fact/flag 就停并写 review gap；attended 5 / unattended 3；**0=关闭** |
| `workerUsdPerMinute` | `0.1` | DSH 子代理墙钟兜底估算（Anthropic 标价口径，token 投影不可用时才用）；**0=不估 worker 成本** |
| `workerPreset` / `writeupPreset` | `muteki-worker` / `muteki-writeup` | worker 子预设 id；置空则继承主预设 |
| `tokenUsdPerMillionInput` / `Output` / `CacheRead` / `CacheWrite` | `0.28` / `0.42` / `0.028` / `0.28` | 真实 token 计量（`basis: token-usage`）的实际口径美元/百万 tokens 费率 |
| `estimateToActual` | `0.1` | 估算口径 → 真实账单口径的换算系数（接 DeepSeek 约 1/10） |
| `costBasis` | `estimate` | 成本闸门比哪个口径：`estimate`（默认）/ `actual`（选 actual 时上限应调低约 10 倍） |
| `maxCostUsdPerHour` | 按 mode | **每题**每小时成本上限（美元，估算口径）；attended 15 / unattended 5 |
| `maxRunsPerChallenge` | 按 mode | **整题累计**派单总闸，不随小时重置；attended 300 / unattended 100 |
| `maxCostUsdPerChallenge` | 按 mode | **整题累计**成本总闸（美元）；attended 50 / unattended 15 |
| `hardCancelOnFlag` | `true` | 出现本轮新 flag 后中断解题子代理（标题 `[writeup]` 开头 / `role: "writeup"` 的录制 worker 豁免、继续后台跑；用户中断时全部收束） |
| `flagAlert` | `false` | 首解即报（抢速度）：新 flag 落账 `flags.jsonl` 供工作台横幅即时显示；attended 同时把 flag 探测加密到 1s，并在 run 返回 `solved` + `advice`（提示主会话跳过 review 直接报 flag）。可被工作台运行时覆盖 |
| `writeup` | `false` | 写题模式（可被工作台「Writeup 录制」开关运行时覆盖）：worker / muteki_dispatch 提示词追加录制要求——关键节点优先用 DSH 电脑操控 `cua_run_code` 截窗口图，不可用退回 ego 浏览器 `ego_screenshot` / chrome-use，再用 `board.py writeup add` 记入时间线；run/tick/dispatch 返回附「写题模式已开」提示，主控收尾 `board.py writeup build` 拼成带图 Word 题解 `writeup-<题>.docx`（截图内嵌、正文四号；`--format md` 出 Markdown）。bulk 批量模式共用题名，不追加 |
| `claudeBin` | `claude` | Claude Code CLI 路径 |
| `claudeConfigDir` | 空 | 干净配置目录（建议单独一份，无插件无记忆） |
| `enabled` | `true` | 总开关 |

四个额度字段**省略即用 mode 预设**，显式写出的值优先（老配置里写死的 `12` / `3` 仍然被尊重，不会被预设悄悄改掉）。

**运行时覆盖层**：`storageDir/settings.json`（由 muteki-workbench 工作台写入）优先级**高于** patch config，
下一次额度判定即生效、不用重启 DSH；白名单键与配置字段同名（另含 `tier`/`poolSize`/`autoOpenPane`），
删除文件即收回覆盖。没装工作台时该文件不存在，行为与从前完全一致。

## bulk 靶场批量模式

单题攻坚的形状（每轮 ≤4 个 worker、等整批最慢者、全局首解 cancel、停滞熔断）打**几十上百道独立题**的靶场是错的形状：编排轮次多、席位空转、第一个 flag 就把整批停掉。`mode: bulk` 换一条路径：

- **完成驱动并发池**：任一 worker 结束立刻补派下一个 open 任务，不等整批最慢者；池上限按 tier（`limit` 参数可临时覆盖，1–16）。
- **flag 按题归属**：整批共用一个 challenge，每个 worker 派单前快照 flag baseline，结束时差集归到该题；**不做全局首解 cancel**，worker 提示词也屏蔽了「图中已有 flag 就结束」的共享捷径。
- **首解即报（`flagAlert`，可选）**：开启后 run 级 baseline + 1s 旗标守望，worker 写回 flag 的瞬间就落账 `flags.jsonl`（工作台横幅即时显示），**不等该 worker 跑完、也不等整批收束**；run 返回 `solved` + `advice` 提示主会话先报已解出的 flag / 提交、跳过 review，剩余 open 任务如需继续再 run。bulk 仍不全局停——别的题还要打。
- **无停滞熔断**；worker 没自己标 done 的任务最多重试一次，再失败 `task drop`（返回值 `bulk.dropped` 计数）。
- 收束条件：队列抽干且池空（`empty`）、额度（`budget`）、超时（`max_minutes` 默认 120）、用户中断（`interrupted`）。`max_rounds` 在 bulk 下不生效。
- 返回值多一个 `bulk` 明细：`poolSize` / `peakPool` / `solved`（按题归属的 flag 数）/ `dropped`。

| tier | 并发池 | 令牌桶 / 回填 | 成本墙（每小时 / 整批） | 整批派单总闸 |
|---|---|---|---|---|
| `lite` | 4 | 60 / 60 次/h | $10 / $30 | 600 |
| `standard` | 8 | 120 / 120 次/h | $25 / $80 | 1200 |
| `max` | 16 | 240 / 240 次/h | $60 / $200 | 2400 |

用法：配置切 `mode: bulk`（重启 DSH），`board.py use <靶场名>` 后**一题一条 task**（detail 自包含：目标地址/端口、预期证据、停止边界），然后一次 `muteki_run` 跑到队列抽干。注意并发上限最终受宿主活跃子代理数限制，max 档在小席位机器上跑不满。单道硬题深度攻坚仍用 `attended`，两种模式共存。

## 额度闸门

`muteki_dispatch` / `muteki_tick` / `muteki_run` / `muteki_cli` 四个派单入口共用同一套判定（`quotaState`），不会再出现「dispatch 拦、run 不拦」的口径分叉。`muteki_review` 是只读审图，不派单也不记账，**不计入额度**。命中任一上限即拒派 / 停止：

| 上限 | 账本 | 恢复方式 |
|---|---|---|
| 派单令牌（桶容量 `burstRuns`，回填 `maxRunsPerHour`/h） | `buckets.json` | 时间过去就持续回填；`onQuota=wait` 时 run 会自动等 |
| 每小时成本 | `costs.json`（滚动 1h，保留 24h） | 等窗口滚动 |
| 整题累计派单 | `totals.json`（**不清理**） | 换一道新题，或调高配置 |
| 整题累计成本 | `totals.json`（**不清理**） | 换一道新题，或调高配置 |

**为什么是令牌桶而不是滚动小时窗口**：滚动窗口是悬崖——打满 12 次后最坏要干等 60 分钟才腾出 1 个额度，而 `muteki_run` 直接返回，人不在就干等。令牌桶把速率限制变成「容量 + 回填」：开局能一口气派 `burstRuns` 个把 recon 与第一轮 exp 全铺出去，之后按 `maxRunsPerHour` 持续供给。硬题的派单本来就是前密后疏。

**等待与越过**：

- `onQuota: wait` **只作用于 `muteki_run` 的循环**（最多 `maxWaitMinutes`，等不到就停并给 `resumeAt`）。`dispatch` / `tick` / `cli` 立即返回错误，不阻塞界面。
- `override_quota=true` + `override_reason="..."`：**仅 `mode: attended`**，显式授权越过本轮**速率**限制。
  **只要人显式表了态就留痕**——不管令牌是否真的不足、授权是否被拒，都会往黑板写一条 observation（无证据，不算事实）
  并记 `overrides.jsonl`（带 `allowed` / `needed` / `blockedBy`）。令牌本来就够时 `overridden=false`、
  `overrideNote` 说明「未实际放宽，仅记录授权」，但痕迹照样留下。
- **成本上限与整题总闸越不过去**，`override_quota` 对它们无效；撞上时 run 会优雅收束（`stoppedReason: "budget"` + `overrideNote` 说明原因），而不是整个工具报错。
- 等令牌期间被用户中断（`exec.signal`）时，run 以 `stoppedReason: "interrupted"` 收束，不会伪装成 `budget`；未做完的任务照常释放回队列。
- 批次内也照常判定：override 只放宽令牌，一轮里派到整题总闸就停。

为什么要有整题总闸：每小时上限防的是「短时间失控」，但一道硬题连打八小时照样能烧穿预算——以前没有任何东西拦得住。`totals.json` 按题累计、跨小时不清零，切回旧题继续累计，换新题从 0 开始。

`muteki_run` 的返回值带 `quota` 明细（`mode`、`costBasis`、`tokens`/`burstRuns`/`runsPerHour`/`onQuota`/`maxWaitMinutes`、
`runsHour`、`runsTotal`/`runsPerChallenge`、`costHour`/`costPerHour`、`costTotal`/`costPerChallenge`、`limitHit`），
外加 `resumeAt`（下一个令牌回填时刻）、`waitedMs`、`overridden`、`overrideNote`、`stagnantRounds`。
`stoppedReason: "budget"` 时看 `limitHit` 就知道命中的是哪一条闸。

## 成本口径

账本里每条成本都带 `basis`，两种引擎都记：

| 来源 | basis | 怎么算 |
|---|---|---|
| `muteki_cli` | `estimate-anthropic` | Claude Code 上报的 `total_cost_usd`（按 Anthropic 标价估算） |
| DSH 子代理 | `token-usage` | DSH 0.4 的 `tokenUsage` 会话投影 × 可配 token 费率（uncachedInput / output / cacheRead / cacheWrite）；写题 worker 空等不虚高，并留痕 `worker-cost` |
| DSH 子代理（兜底） | `estimate-time` | 投影不可用时墙钟分钟数 × `workerUsdPerMinute`（默认 0.1） |
| DSH 子代理（将来带 usage 时） | `actual` | 事件里直接给出 `costUsd` / `total_cost_usd` 时采用真实值 |

**为什么 worker 只能按时间估**：已核对 DSH 0.2.2-rc.3 的类型定义——`subagent/end` 的 payload 是
`runInfo`（runId / provider / parentSessionId / id / local）+ `stopReason` + `lastAssistantMessage`（`ContentBlock[]`），
**不带 token usage**；`ContentBlock` 的七种类型里也没有 usage 字段。所以拿不到真实 token，只能估，并如实标注。
若事件里出现 `usage.inputTokens/outputTokens`，会一并记进 `tokens` 字段供将来按 token 计价；出现 `costUsd` 则直接改用 `actual`。

每条成本同时存两个口径：

- `usdEstimate`：Anthropic 标价口径（`usd` 字段保留同值，兼容老账本）；
- `usdActual`：`usdEstimate × estimateToActual`（默认 0.1，接 DeepSeek 时约 1/10）。

`costBasis` 决定**闸门比哪一个**，默认 `estimate`。老账本只有 `usd` 字段也能读：estimate 口径直接用，actual 口径按系数换算。

归因原则：`subagent/end` 只带 childId、不带题名，所以派单时先按 FIFO 挂一个待归属的题，`start` 事件认领、拿到 childId 后权威覆盖；**归因不了就不记账**——宁可少记，也不把花费算到别的题头上。

## 停滞熔断

硬题真正的风险不是派单多，是**同一条死路换个说法反复试**。次数上限只能间接拦，代价是把有效工作一起拦了。所以 `muteki_run` 每轮结束后直接测进展：

- 进展 = 「最新**带证据** fact 的 id 前进」或「flag 条数增加」；
- **observation 与 deadend 不算进展**（排除方向有价值，但连续几轮只在排除方向，说明该换入口了）；
- 连续 `stagnationLimit` 轮无进展 → `stoppedReason: "stagnation"`，并写一条 `review --kind gap`，
  提示人工核对 deadend 覆盖面、是否缺入口/凭据/原语、或换 `muteki_cli` 异构打一遍；
- `stagnationLimit: 0` 关闭熔断；返回值里的 `stagnantRounds` 始终如实计数。

首解优先：flag 一出现就按 `flag` 收束，不会被误判成停滞。

**前提：队列里得有足够任务。** 每轮只取 `limit` 条，队列先空就会先以 `stoppedReason: "empty"` 停止——
只放 3 条任务时永远走不到 5 轮停滞。要实测熔断，队列里至少要有 `stagnationLimit × limit` 条任务。

## 依赖

- `board/board.py`（黑板）：`muteki_tick` / `muteki_run` 要靠它读写任务与 flag；
- 可选 `muteki-core`：没有它也能派单，但 `fact --artifact` 会拿不到证据 id。

## 本地测试（不需要进 DSH）

`tests/test_orchestrator.mjs` 用 mock ctx + mock subagents 驱动**真实插件代码**，黑板侧调**真实 board.py**（子进程），
所以额度闸门、停止条件、首解硬 cancel、任务回收这些逻辑都能在本地回归：

```bash
DSH_NODE_MODULES=<你的 DSH home>/profiles/desktop/node_modules \
  node --test tests/test_orchestrator.mjs
```

- 依赖 DSH profile 的 `node_modules`（插件 import 了 `@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-tools`）；找不到就全部 **skip**，不算失败。
- 脚手架用 junction 把依赖接进临时目录，清理时先 unlink，**不会递归删到 DSH 的依赖**。
- 负向对照：`MUTEKI_TEST_PLUGIN=<旧版插件路径>` 可以用同一套用例证明缺陷确实存在。
- 用例必须**串行**（脚手架会临时改进程环境变量），不要加 `--test-concurrency`。
- 解释器默认 `python`，可用 `MUTEKI_TEST_PYTHON` 指定。

## 注意

1. **不要用 `install_bundle`**：它会跑一次完整 pnpm install，可能替换原生模块导致宿主崩溃；直接改 profile 的 `cordis.patch.yml` 即可。
2. **插件放 preset 内**：放 profile 全局 insert 会报 `UNAUTHORIZED`（插件工具不在 agent scope，拿不到 exact live parent）。
3. **改代码要换文件名**：ESM 有模块缓存，热加载按 URL 判断；改完把入口改成新文件名并在 `package.json` 里同步。
4. `muteki_cli` 用异步 `execFile`；不要改回 `spawnSync`，否则会卡死 DSH 桌面端。
