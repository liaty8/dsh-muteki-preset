---
name: muteki-board
description: Muteki 黑板协议：读写工作区级作战事实图（fact / dead-end / flag / observation）与资源认领，让同一题目的多个会话与子代理共享已证实结论、避免重复踩坑。CTF、授权渗透、长链排查时使用。
whenToUse: 开始一个需要多步探测的 CTF/攻防任务前；派子代理前；任务收束前；发现又想去试一个之前试过的方向时。
---

# Muteki 黑板

黑板是一个工作区级的 append-only 事实图（SQLite）。它只记四类东西：

- **fact** —— 被真实工具输出支持、可被后续步骤直接引用的结论（必须挂 `--artifact`）；
- **observation** —— 还没被工具证实的推测/观察（`fact` 不带 `--artifact` 时自动落这里，禁止当结论传给下一步）；
- **deadend** —— 被实测排除的方向（测了什么、实际看到什么）；
- **flag** —— 从真实回显里拿到的 flag，带证据 id 与验证状态（candidate / submitted / accepted / rejected）。

推算、经验、猜测**不进事实区**。这是这套流程唯一真正重要的纪律：假事实一旦被下一个 worker 当成已知条件，整条链会连锁跑偏。

数据库位置：当前工作目录的 `.muteki-board/board.db`（可用环境变量 `MUTEKI_BOARD_DB` 覆盖）。同一个题目目录下的所有会话、所有子代理共享同一个库。

## 证据门（muteki-core 插件）

DSH 里的 `muteki-core` 插件会监听每一次真实工具调用，把「工具名 + 参数 + 输出」落盘成证据，并给一个 id（形如 `a1x2y3z4-8f2a`）。`fact` / `deadend` 用 `--artifact <id>` 引用它（`flag` 也支持，可选但强烈建议）：

- id 不存在或对应文件丢了 → board.py 直接拒写（退出码 2）；
- 不带 `--artifact` → 记为 observation，`context` 会把它单独列在「未证实观察」，提醒不要当结论；
- 一个结论可以挂多个 `--artifact`（重复传参或空格/逗号分隔）。
- **可选相关性校验 `--quote "<原文片段>"`**（可重复）：要求该片段真实出现在所引证据的内容里。
  `fact` 未命中 → **降级为 observation** 并说明原因；`deadend` 未命中 → **拒写（exit 2）**，因为死路必须是实测排除。
  不带 `--quote` 时行为与旧版完全一致（只校验 id 存在）。注意：证据被截断时（超大输出），
  落在截断部分的片段会校验不到——这时改用更靠前的片段，或等完整输出落盘能力（路线图 C3）。

证据库目录优先级：`MUTEKI_ARTIFACT_DIR` 环境变量 > 安装配置 `~/.dsh-muteki/config.json` 的 `storage_dir` > 内置默认 `~/.dsh-muteki/artifacts`。索引文件为该目录下的 `index.jsonl`，**必须与 muteki-core 插件的 `artifactDir` 一致**，否则证据门找不到 id。配置文件由 `install.ps1` 生成，可用 `MUTEKI_CONFIG` 指向别处。

## 资源认领

同一个目标同时只允许一个执行者。开工前先认领一个 lane（名字自取，如 `web-login`、`pwn-heap`、`target-10.0.0.5`）：

- 认领成功 → 独占该 lane，到期自动释放；
- 已被别人占用 → board.py 拒绝并显示持有者与剩余时间，换 lane 或等过期；
- 只有持有者能释放（或等它过期）。

## 按题隔离（题名 challenge）

黑板按题名隔离：fact / deadend / flag / task / review / claim 都带一个 `challenge` 字段，默认只读写「当前题」。上一题留下的 flag、事实、死路、任务不会出现在新题里，也不会被误当成本轮首解。

- 开工先切题：`board.py use web-8080`（题名自取，如 `web-8080`、`pwn-heap-1`）；
- 查看当前题：`board.py current`；
- **会话级当前题**：`use` 写入的是本会话自己的当前题（`DSH_SESSION_ID` / 编排器传入的 `MUTEKI_SESSION_ID`），并更新全局键兜底；多个会话共用同一工作区时互不串题。没有会话环境变量的手动 CLI 读全局键。
- 跨题回看：`context --all` / `task list --all` / `review list --all` / `stats --all`；
- **归属迁移**：旧题或 `legacy` 里属于本题的记录用 `adopt` 迁过来（默认迁到当前题，`--challenge` 指定目标）。
  当前题为空而其他题有数据时，`context` 顶部会给出提示与迁移命令，避免已解出的成果「看起来消失了」。
- `muteki_run` 开工前会自动 `use` 到本轮题名（`challenge` 参数可指定，省略则生成 `run-<时间戳>`），并且只把「开工之后新出现的 flag」当作首解。

环境变量 `MUTEKI_CHALLENGE` 可覆盖当前题名（优先级最高）。**worker 的 shell 工具带的是子会话自己的 `DSH_SESSION_ID`，不能依赖「当前题」**：所有 worker 提示词都要求每条 `board.py` 命令先 `$env:MUTEKI_CHALLENGE='<题名>';`（或带 `--challenge`），绝对不要运行 `board.py use`。

## 任务队列（意图）

`task` 是主控与子代理之间的待办队列：主控用 `task add` 建任务，`muteki_tick` 或子代理用 `task claim` 原子认领，完成后 `task done`。

```powershell
{{PYTHON}} {{BOARD_PY}} task add "复现登录注入" --detail "背景 + 预期证据 + 停止边界" --priority 3
{{PYTHON}} {{BOARD_PY}} task list --status open
{{PYTHON}} {{BOARD_PY}} task claim 1 --owner worker-a
{{PYTHON}} {{BOARD_PY}} task done 1
```

priority：1 低 / 2 中 / 3 高。`task claim` 只在 open 状态成功，抢不到直接报错，不要重试同一任务。

`task add ... --lane <lane>`（可选）：这条任务派单时编排器会先自动认领该 lane（同 lane 已被占用就跳过本任务、保持 open），worker 结束自动 release；适合「同一目标同时只允许一个执行者」的互斥任务。

被用户中断、子代理已经不在了，任务却还卡在 `claimed` 时，用 `task reopen <id>` 或 `task reclaim --minutes 30` 把它们释放回 `open`。`muteki_run` / `muteki_tick` 开工时会自动：① 把本会话 owner 名下、但不在本进程活跃 worker 列表里的 claimed 任务立即 `reopen`（孤儿认领回收）；② 再跑一次 `task reclaim --minutes 30`（老任务兜底）。worker 认领任务后若启动失败会自动 reopen 并释放 lane；attended/tick 派出的 worker 结束时若没标 `done` 也会自动 reopen（`muteki_run` 正常/异常结束时同样释放本轮没做完的任务）。bulk 仍按重试逻辑（未 done 重试一次后 drop）。

## 派子代理（muteki_run / muteki_tick / muteki_dispatch / muteki_review / muteki_cli / muteki_continue）

**开局门槛**：拿到新题先 `board.py use <题名>` 切到干净题，再 `task add` 拆成至少 2 条有界 Step，然后 `muteki_run`；不要绕过队列自己单干到结束（只有队列空、收尾核对时可以自己做）。`muteki_run` 会自动切题并只认「开工后新出现的 flag」，所以上一题残留的 flag 不会让它一开工就误停。

在 Muteki 蜂群预设下，`muteki_run` 是最省事的一个：给它轮数或分钟上限，它自动反复「取 open 任务 → 原子认领 → 派子代理 → 等这批完成 → 查黑板」，直到队列空、出现 flag、超时、额度用尽或连续多轮无进展。出现 flag 时会立即中断同批其余子代理（首解硬 cancel，不陪跑）。

返回值要看这几个字段：

- `stoppedReason`：`empty` / `flag` / `timeout` / `budget` / `rounds` / `stagnation` / `interrupted` / `capacity`；
- `quota.limitHit`：命中哪条闸（`tokens` / `costPerHour` / `runsPerChallenge` / `costPerChallenge`）；`quota.costBasis`：成本口径（`estimate` / `actual`）；
- `resumeAt`：下一个令牌回填的时刻；`waitedMs`：本轮等过多久；
- `stagnantRounds`：连续几轮没有新增带证据 fact / flag；
- `overridden` / `overrideRequested` / `overrideNote`：本轮是否真的放宽了速率限制、是否请求过人工授权、以及授权为什么没生效。

额度规则（按题独立，`mode` 决定预设，显式配置优先）：

- **派单速率用令牌桶**：`attended`（人主导，默认）桶容量 60、按 40 次/小时回填，令牌不足时自动等（最多 10 分钟）；`unattended`（无人值守）桶容量 12、按 12 次/小时回填，不足立即停、绝不等待。
- **成本闸**：attended $15/小时、整题 $50；unattended $5/小时、整题 $15。**整题派单总闸**：attended 300 / unattended 100。
- 每小时成本上限等窗口滚动就恢复；**整题总闸不随时间恢复、也不能被越过**——打满就 `task drop` 放弃该题、`use` 切到新题（新题从满额度开始），或让人调高配置。
- 人在看着时可带 `override_quota=true`（仅 attended）显式授权越过本轮速率限制。**只要表了态就留痕**：不管令牌够不够、授权是否被拒，都会写一条 observation + `overrides.jsonl`（带 `allowed`/`needed`/`blockedBy`）；令牌本来就够时 `overridden=false`、`overrideNote` 说明「未实际放宽，仅记录授权」。成本与总闸越不过去。

**停滞熔断**：进展只认「新增带证据的 fact」或「新增 flag」，observation 与 deadend 不算。连续 `stagnationLimit` 轮（attended 5 / unattended 3，0=关闭）无进展会写一条 `review --kind gap` 并停下等人换思路——**这时不要原样重跑，先 `review list --status open` 看意见**，再决定换方向、换入口还是换 `muteki_cli` 异构打一遍。注意前提是队列里有足够任务：每轮只取 `limit` 条，**队列先空会先以 `empty` 停止**，所以只放 3 条任务时看不到 5 轮停滞。

`muteki_tick` 只驱动一轮调度：开工先回收卡在 claimed 的任务（与 `muteki_run` 一致），再从任务队列取最高优先级的 open 任务（limit 1-4），原子认领后各派一个全新上下文的子代理，立即返回。宿主活跃子代理容量（`maxActiveSubagents`，默认 8，可在 profile 配置更高）到顶时会少派/等待，不会把整轮打崩。

`muteki_continue`：续聊一个之前派出的 worker（同一子会话上下文 / 宿主冷恢复），用于 Review 返工、补充证据或写题补录；参数 `child_id`（派单返回的 childId）、`message`，可选 `cwd`/`challenge`（默认沿用该 worker 上次派单的 cwd/题名）。worker 仍在跑时作为 steer 注入下一步；已结束则唤醒同一上下文继续。消耗 1 次派单令牌并记账；worker 不可恢复时改派新 worker。

worker 默认使用独立子预设 `muteki-worker`（写题录制用 `muteki-writeup`，可在插件配置 `workerPreset`/`writeupPreset` 修改或置空关闭；老宿主不支持 `agentPreset` 时自动回落继承主预设）：不含 `muteki_*` 编排工具与子代理工具，不能递归派单，省掉主控 persona 与工具 schema。

**批量靶场（mode=bulk）**：一次打几十上百道独立题时把配置切 `mode: bulk`（tier `lite/standard/max` = 并发池 4/8/16，改完重启 DSH）。`use <靶场名>` 后**一题一条 task**（detail 自包含：目标地址/端口、预期证据、停止边界），一次 `muteki_run` 跑到队列抽干：完成驱动池——任一 worker 结束立刻补位，不等整批最慢者；flag 按题归属，**不做全局首解停摆**；无停滞熔断；worker 没标 done 的任务重试一次后 drop。`limit` 可临时覆盖池上限（1-16），`max_rounds` 不生效，`max_minutes` 默认 120。返回值带 `bulk` 明细（poolSize/peakPool/solved/dropped）。单道硬题深度攻坚仍用 attended。

`muteki_review` 起一个**只读 Reviewer 子代理**审图：质疑没有证据的结论、指出重复、找验证缺口，意见写回黑板（`review list` 能看到）。它不碰目标、不执行攻击命令，也**不计入额度**（不派单、不记账），适合在一个阶段结束或准备交 flag 前跑一次。

`muteki_cli` 把同一个 Step 交给**本地 Claude Code CLI**（独立 `config-worker` 配置：空插件、无记忆、bypassPermissions、DeepSeek 后端）跑，返回它的最终输出与本次花费。它是独立进程，不占 DSH 的子代理席位，适合做真正的跨引擎异构竞速：同一道题让 DSH 子代理与 CC 各打一遍，结论都写回同一块黑板。注意 CLI 是异步调用（默认 5 分钟超时，不阻塞界面，但工具会一直等到它结束），prompt 里要写清「先读黑板、只做这一条、用 board.py 写回、结束 task done」。

也可以手动 `muteki_dispatch` 派单个 Step。子代理是全新上下文，**看不到当前会话**，所以 prompt 必须自包含：

- 背景：题面/目标/已知条件；
- 要回答的问题：这一步只取哪一条信息；
- 预期证据：看到什么算成功；
- 停止边界：试到什么程度就停（次数、耗时、范围）。

参数：`prompt`（必填）、`name`、`lane`（先认领资源，认领失败就不派单）、`lane_ttl`、`provider`/`model`/`reasoning_effort`（指定不同模型做异构竞速）、`cwd`（决定用哪个工作区黑板）、`override_quota`/`override_reason`（仅 attended，显式越过本轮派单速率限制并留痕；成本与整题总闸越不过去）。`muteki_tick` / `muteki_run` / `muteki_cli` 同样支持 `override_quota`。

派单额度由 orchestrator 的 `mode` 决定预设（`attended` 桶容量 60、回填 40 次/小时、整题 300 次；`unattended` 桶容量 12、回填 12 次/小时、整题 100 次），显式配置的 `burstRuns` / `maxRunsPerHour` / `maxRunsPerChallenge` 优先，**按题独立**。令牌桶记在 `buckets.json`，整题累计记在 `totals.json`（不清理），每小时派单流水记在 `runs.json`（滚动窗口，供复盘）。子代理的启动/结束会记到 `{{STORAGE_DIR}}\subagents.jsonl`。

成本上限按题独立，两种引擎都记账：`muteki_cli` 记 Claude Code 上报的 `total_cost_usd`（`basis: estimate-anthropic`）；DSH 子代理在结束时优先读 DSH 0.4 的 `tokenUsage` 会话投影（uncachedInput、output、cacheRead、cacheWrite，整段 session 累计）按 token 计价（`basis: token-usage`，写题 worker 空等首解不再按墙钟虚高），token 投影不可用时回落墙钟时间 × `workerUsdPerMinute`（默认 0.1/分钟，`basis: estimate-time`）。token 费率默认按 DeepSeek 公开价近似（输入 $0.28/M、输出 $0.42/M、缓存命中 $0.028/M、缓存写入 $0.28/M；可配 `tokenUsdPerMillionInput` 等）。每条成本同时存 `usdEstimate` 与 `usdActual`（× `estimateToActual`，默认 0.1），`costBasis` 决定闸门比哪个（默认 estimate）。**本题**每小时超过 `maxCostUsdPerHour`（attended $15 / unattended $5），或整题累计超过 `maxCostUsdPerChallenge`（attended $50 / unattended $15），`muteki_cli` 与 `muteki_run` 都以 `budget` 停止派单。每小时成本上限等窗口滚动恢复，整题总闸只能换题或调高配置。

## 命令

脚本路径固定：`{{BOARD_PY}}`

```powershell
# 开工先读：flag、已证实事实、未证实观察、进行中的认领、已排除方向、任务队列、待处理复核
{{PYTHON}} {{BOARD_PY}} context

# 给子代理或上游消费时限定字符预算（输出总长含提示行与末尾换行，保证 ≤ N；不会静默丢内容）
# 预算很小时会先压缩提示行、再压缩头部路径（标注「头部已压缩」），仍放不下才硬截留「…」；要全量用 --json
{{PYTHON}} {{BOARD_PY}} context --budget 6000

# 只看指定段落、自定义顺序（默认 flags,deadends,facts,tasks,reviews,observations,claims,superseded）
{{PYTHON}} {{BOARD_PY}} context --section deadends,facts,tasks

# 切题 / 看当前题（按题隔离：上一题的记录默认不可见；--all 才跨题）
{{PYTHON}} {{BOARD_PY}} use web-8080
{{PYTHON}} {{BOARD_PY}} current
{{PYTHON}} {{BOARD_PY}} context --all

# 把旧题/legacy 里属于本题的记录迁到当前题（可逗号分隔；--challenge 指定目标题）
{{PYTHON}} {{BOARD_PY}} adopt f1,d3,g1
{{PYTHON}} {{BOARD_PY}} adopt f9 --challenge web-8080

# 认领资源（手动 claim 默认 600 秒；muteki_dispatch 的 lane_ttl 默认 900 秒；--ttl 调时长）
{{PYTHON}} {{BOARD_PY}} claim web-login --ttl 900 --note "SQL 注入验证"
{{PYTHON}} {{BOARD_PY}} release web-login
{{PYTHON}} {{BOARD_PY}} lanes

# 任务队列：建待办（可带 --lane 互斥）/ 认领 / 完成
{{PYTHON}} {{BOARD_PY}} task add "复现登录注入" --detail "预期证据 + 停止边界" --priority 3 --lane web-login
{{PYTHON}} {{BOARD_PY}} task list --status open
{{PYTHON}} {{BOARD_PY}} task claim 1 --owner worker-a
{{PYTHON}} {{BOARD_PY}} task done 1

# 查最近捕获的工具证据（拿 --artifact 要用的 id）
{{PYTHON}} {{BOARD_PY}} artifact list --limit 20
{{PYTHON}} {{BOARD_PY}} artifact show a1x2y3z4-8f2a

# 复核意见（Reviewer 写回；查看 / 关闭）
{{PYTHON}} {{BOARD_PY}} review add --kind gap --note "缺什么验证" --target f3
{{PYTHON}} {{BOARD_PY}} review list --status open
{{PYTHON}} {{BOARD_PY}} review resolve 1

# 记一条带证据的事实（只写本步增量，不复述已知内容）
{{PYTHON}} {{BOARD_PY}} fact "标题一句话" "增量结论 + 适用范围" --artifact a1x2y3z4-8f2a --evidence "补充说明（可选）"

# 加强版：要求结论的关键原文真的出现在证据里（未命中会自动降级为观察）
{{PYTHON}} {{BOARD_PY}} fact "延时注入成立" "sleep 6 实测 6.13s" --artifact a1x2y3z4-8f2a --quote "time=6.127874"

# 还没证实的推测：不带 --artifact，会记为 observation
{{PYTHON}} {{BOARD_PY}} fact "待验证" "目前只看到 X，不能确认 Y"

# 推翻旧事实时
{{PYTHON}} {{BOARD_PY}} fact "标题" "新结论与修正依据" --artifact aXXXX --supersedes 3

# 记死路：被测方向 + 范围 + 实际观察（三者缺一不可）
{{PYTHON}} {{BOARD_PY}} deadend "为什么排除" --tested "测了什么、什么范围" --observed "实际看到什么" --artifact aXXXX

# 拿到 flag 立刻记，保留原始值，并绑定真实回显的证据 id
{{PYTHON}} {{BOARD_PY}} flag "flag{...}" --source "从哪个响应/文件来的" --artifact aXXXX

# flag 验证状态机：candidate（候选）→ submitted（已提交）→ accepted / rejected（平台判定）
# 先无证据登记、后补证据：同题同值再带 --artifact 会补绑证据（提示「已补证据」），首解门槛随即可认
{{PYTHON}} {{BOARD_PY}} flagstatus 1 --set submitted
{{PYTHON}} {{BOARD_PY}} flagstatus 1 --set accepted --verified-by "平台回显 correct"
{{PYTHON}} {{BOARD_PY}} flagstatus 1 --set rejected --note "平台判错，回到证据复核"

# 检索 / 细读 / 统计
{{PYTHON}} {{BOARD_PY}} search "关键词"
{{PYTHON}} {{BOARD_PY}} read f3
{{PYTHON}} {{BOARD_PY}} fact list                 # 列出事实与观察（显式标 [事实]/[观察]；--level fact 只看事实）
{{PYTHON}} {{BOARD_PY}} stats

# 血缘（攻击链）：记录「这条结论/flag 是怎么推出来的」
{{PYTHON}} {{BOARD_PY}} link f2 f1 --kind derived_from   # f2 由 f1 推出
{{PYTHON}} {{BOARD_PY}} link g1 f2 --kind proves         # f2 证明 g1
{{PYTHON}} {{BOARD_PY}} link f3 d1 --kind disproves      # d1 死路排除 f3
{{PYTHON}} {{BOARD_PY}} chain g1                         # 吐 g1 的血缘攻击链

# 尸检教训：report 会自动写 lessons-<题>.md；也可手动生成/查看，下次派单自动注入
{{PYTHON}} {{BOARD_PY}} lessons
{{PYTHON}} {{BOARD_PY}} lessons --print-only

# 复盘报告：默认 Markdown（内部复盘/尸检用；对外的带图题解用 writeup build），--json 供插件消费；--challenge / --all 指定范围
{{PYTHON}} {{BOARD_PY}} report
{{PYTHON}} {{BOARD_PY}} report --json

# 写题模式（Writeup 录制）：关键步骤 + 真实截图 → 带图的 Word 题解 writeup-<题>.docx（工作台「Writeup 录制」开关）
{{PYTHON}} {{BOARD_PY}} writeup add "打开登录页" "访问 http://… 看到登录框，用户名/密码两个输入框" --image <截图路径> --url "http://…"
{{PYTHON}} {{BOARD_PY}} writeup list
{{PYTHON}} {{BOARD_PY}} writeup show w1
{{PYTHON}} {{BOARD_PY}} writeup del w1
{{PYTHON}} {{BOARD_PY}} writeup build --intro "一句话导语"
```

**首解门槛（防假旗）**：编排器的首解判定（横幅 + 硬收束 + run `stoppedReason=flag`）读 flag 的**证据与验证状态**，不只值：默认 `firstSolveGate=evidence`——绑了 `--artifact` 证据、或状态推进到 submitted/accepted 才算首解；`accepted` 只认平台确认（连靶场诱饵也防）；`any` 保留旧行为。**rejected 在三档下都不算首解**；已贴横幅的旗标被判错时 `flags.jsonl` 补一行 `flag-status`，工作台灰显「平台判错」。无证据的 candidate 假旗不贴不收束；状态推进后（补证据 / submitted / accepted）下一次扫描补报，真旗不会漏。门槛在工作台「首解门槛（防假旗）」切换，或写 settings.json 的 `firstSolveGate`。

`search` 覆盖 fact / deadend / flag / **task / review**（按题隔离，`--all` 跨题）；`read` 同样按题隔离——别题的记录读不到（exit 1，「没有 f1」），跨题回看用 `context --all` / `report --all`。
`read` 支持 `f3` / `d2` / `g1` / `r1` / **`t2`** / **`w1`** / `a<证据id>`，输出该条记录的全部字段；若该记录有血缘边会附 `lineage:` 段。`chain <id>` 双向吐攻击链（限深防环、同边只打印一次）。`link` 的 kind 仅 `derived_from` / `proves` / `disproves`，src/dst 必须存在且属当前题，重复边幂等不重记。`lessons` 生成/查看本题尸检教训（死路/复核/flag/可复用结论），`report` 也会自动写一份，下次派单自动注入。文件名按题名净化（路径分隔符与 `..` 变 `_`，限 64 字），编排器用同一规则读取。

id 前缀：`f`=fact/observation、`d`=deadend、`g`=flag、`t`=task、`r`=review、`a`=artifact、`w`=writeup 步骤。

**写操作也接受带前缀的 id**：`task done t1` 等价于 `task done 1`，`task claim/drop/reopen t1`、`flagstatus g1`、`review resolve r1` 同理。前缀必须与命令匹配（给 task 传 `g1` 会 exit 2），不会静默当成另一条记录。照着 `task list` / `read` 显示的样子抄即可。

## Writeup（写题模式）

工作台「Writeup 录制」开关打开后，编排器会在每次派单的 worker 提示词里追加录制要求（`muteki_dispatch` 的自定义 prompt 也一样；bulk 批量模式共用题名，不追加）。产出一份**像人写的**带图题解——不是把前端/HTML 抓下来贴进文档——按操作顺序写「用了什么方法 → 在 URL / 输入框填了什么 → 到了什么页面、看到什么 → 截一张图」。

**截图从哪来（按优先级，前一种不可用才换下一种）**

题目 URL/入口：主控建 `[writeup]` 录制任务时写进 detail（必带）；录制 worker 在任务详情里找，其次从 `context` 的 fact/flag 里找，都没有就向主控（lead）发消息问入口。

1. **DSH 电脑操控（首选）**：工具 `cua_run_code`（程序里全局 `cua`）。`cua.listApps()` / `cua.getApp("<应用名或 id>")` → `await app.getWindows()` → `await app.getWindow(windowId)` → `await win.getScreenshot()` 得到 `shot`（`shot.path` 指向真实附件图片，另有 `width/height`）；`inspect(shot)` 给模型看，`inspect(shot.path)` 打路径。浏览器优先 **Chrome**（名字 `chrome`），没有再选 **Edge**（`Microsoft Edge` / `MSEdge`）；`listApps` 的 id 原样传给 `getApp`（别自己拼）。**浏览器没开（`listApps` 看不到 Chrome/Edge）就自己拉起**：`findApps("Chrome")`（没有再 `"Edge"`）→ 用返回的 id 走 `getApp` 启动（Chrome/Edge 已授权可直接拉起，等几秒再 `getWindows`）→ 地址栏（Ctrl+L）打开题目 URL；一个拉不起来换另一个，两个都拉不起来才退 ego。窗口最小化时 `isOnScreen=false`、bounds 可能是负坐标，先 `await win.show()` 还原。报 `USER_ACTIVE`（桌面 500ms 内有键鼠输入、`typeText`/`paste`/`scroll` 最多等 1000ms 仍等不到静默、动作未派发）**不是权限错**：停几秒重试一次；仍不行该输入改走窗口级 `win.setValue(id, "文本")` / `win.invoke(id)`（先 `await win.getAccessibilityTree()` 找元素 id）；还不行换另一个浏览器（Chrome↔Edge）同法试一次，不要对同一输入反复重试。两个浏览器都拉不起/用不了，或受委派子代理沿用根会话授权时未授权报 `APP_APPROVAL_UNAVAILABLE`（还有 `MODEL_DOES_NOT_SUPPORT_IMAGES`）——不要反复重试，换第 2 种（或让主控先在主会话里授权该应用）。
2. **ego 浏览器（最后手段）**：`ego_navigate` / `ego_click` / `ego_fill` 操作页面；`ego_screenshot({ path: "<工作目录>\\.muteki-board\\ego-<名>.png", inline: false })` 把 PNG 存进黑板目录。注意 ego 截图常截不全整个浏览器窗口，还会截到操控时的鼠标指针把图污染——只在 CUA 不可用时才用。
3. **chrome-use（再退回）**：`chrome_*` 工具操作 + `chrome_screenshot` 存文件。
4. 都不可用 / 截图失败：照样 `writeup add` 只记文字，不要因为截不到图卡住做题。

**记一步**：`writeup add "<小标题>" "<说明>" --image <截图路径> [--url <URL>]`
- `--image` 可重复（同一步多张图）；图片必须真实存在且是图片（PNG/JPEG/WebP/GIF，按文件头识别，CUA 附件无扩展名也能收）；文件会复制进 `.muteki-board/writeup-<题>/img/w<id>-<slug>.<ext>` 并改名，源图若在黑板目录里是临时文件会被清掉。
- 记的是**关键节点**：入口页、输入/发送载荷、回显/报错、拿到 flag 的页面。失败尝试不用逐条记，写题解时一句带过即可。
- 写错的步骤 `writeup del w3` 删掉（连同它的图）。

**像人写的题解（写作准则）**

- 按真实操作顺序写，一步一个动作，标题就是这一步在干什么（「打开登录页」「布尔盲注跑 admin 密码」「上传一句话拿 shell」），别用「步骤一」「第一步：信息收集」这类模板腔。
- 写**动作 → 结果**，不是页面元素清单：说清你试了什么、填了什么、为什么这么试、回显/结论是什么；不要把每个输入框的占位符、按钮颜色、布局逐一罗列（除非它正是漏洞的关键）。
- 写**真实输入**：URL、表单里填的值、payload、命令、看到的回显；让读者照着能复现。
- 不要贴整页 HTML / 源码 dump / 抓取的前端文本；需要引用代码或回显时只截关键几行放进代码块。
- 正文支持简单格式：`行内代码`（Word 里等宽字）、**加粗**、``` 围栏代码块（灰底代码块）——build 会渲染掉反引号，不会原样出现。
- 不要「作为 AI」「综上所述」「首先/其次/最后」这类套话；用做题人的口吻，比如「先试了 admin/admin，不行；抓包看到 …，改成 … 就进去了」。
- 每张截图前后要有一句话说明它是什么，别把图直接丢在那里。
- `--url` 填这一步所在页面地址（可选；正文里已经写了这个 URL 时 build 不重复出单独一行）。

**拼题解**：`writeup build [--title "xx Writeup"] [--intro "一句导语"] [--out 路径] [--format docx|md]`
- 默认输出 **Word 文档** `.muteki-board/writeup-<题>.docx`（人写 writeup 的成品形态）：A4 版式，**正文四号（14pt）**，大标题居中，每步 `N. 标题` 走 Word 标题 1（导航窗格可见大纲），可选 URL 行，正文段落（`行内代码` / **加粗** / 围栏代码块），截图按页宽内嵌居中（高图封顶 19cm），图下自动图注「图 N 标题」，文末 `Flag` 小节等宽字体。`--out` 可指到别处（如桌面）；`--out x.md` 自动按 Markdown 出。
- `--format md` 输出 Markdown 版 `.muteki-board/writeup-<题>.md`（图片用相对链接；正文里已写 URL 不重复出 URL 行）。
- `build` 可反复跑（按 `writeup_steps` 当前内容重建）；要改文案/删步骤改完重跑即可，手改输出文件会被下次 build 覆盖。

## 什么时候写

- 拿到一个**可复用的**入口、凭据、原语、可读数据的通道 → 先跑 `artifact list` 找到刚才那次工具调用的证据 id，再 `fact --artifact`，写清怎么接着用、怎么确认它还活着。
- 只成功过一次的路径，不要写成默认入口。
- 有限实验排除了一个明确假设 → `deadend --artifact`，写清测试范围与实际观察；「没跑通」不是死路，「测了 X 得到 Y」才是。
- 超时、取消、没跑完 → 不写 fact、不写 deadend，如实说明这一步没有结论。
- 提交 flag 前优先确认它来自真实回显，并用 `--artifact` 把那次回显绑上；`flag` 不带证据仍能记录（向后兼容），但会提示「未绑定证据」，且无法与证据库核对。
- flag 有状态：`candidate`（候选）→ `submitted`（已提交平台）→ `accepted` / `rejected`（平台判定）。用 `flagstatus <id> --set <状态>` 推进，`--verified-by` 写判定依据、`--note` 写判定链（例如「与公开 writeup 同值，但已由目标回连实时取证」）。平台判错时标 `rejected`，回到黑板记录里找原始输出复核，不要直接删条目。

## 与子代理配合

派子代理时：

1. 先 `context` 读黑板，把当前事实、observation、死路整理成一小段交给子代理（只给它那一步需要的，不要塞整段对话）；
2. 给每个子代理分配不同的 lane 并在派发前 claim；同一时间不要有两个子代理做同一个探测；
3. 子代理回报后，带证据的部分用 `fact --artifact` 写进黑板，其余标注为观察；谁先拿到可验证结果就保留谁。

## 收束

任务结束时先跑 `report` 拿到结构化复盘（概览计数、flag 与验证状态、已证实事实、已排除方向、任务完成情况、复核意见、时间线、本题派单次数与 CLI 成本），再在此基础上用一段话总结：已证实的事实（引用 f 编号）、已排除的方向（d 编号）、还缺什么、下一步最值得做什么。不要为了填满黑板而制造条目。
