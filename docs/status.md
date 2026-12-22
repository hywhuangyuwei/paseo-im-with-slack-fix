# paseo-im 当前状态手册（Status Handbook）

> EN summary: all three flagship channels (QQ / Telegram / WeChat) are live-verified and bridged to one agent session. This file is the living handbook — channel states, defect fix index with commit map, no-human acceptance commands, backlog. Pitfall details live in `docs/gotchas.md`.

> 三通道实机在线的活文档：通道状态、缺陷修复索引（commit 对照）、自测/验收命令、待办清单。
> 变更后更新本文件；踩坑细节一律沉淀到 `docs/gotchas.md`，本文只放「是什么/怎么验/还欠什么」。

## 1. 通道状态（实机验收截止 2026-11-08）

| 渠道 | 连接 | 状态 | 绑定去向 | 备注 |
| --- | --- | --- | --- | --- |
| QQ | PaseoImQqBot | ✅ 在线 | 共同对话 agent | 官方 WS 长连接，断线 RESUME；实机收发/去重/准入/去向全通过 |
| Telegram | PaseoImTgBot | ✅ 在线 | 共同对话 agent（共享历史） | IPv6 黑洞修复后长轮询稳定；偶发 fetch failed 为瞬时抖动自动重试 |
| 微信 | PaseoWeChatBot | ✅ 在线 | 共同对话 agent（共享历史） | iLink 扫码配对实机闭环；二维码本地 PNG 生成；仅私聊 |
| 其余 9 渠道 | — | 适配器/单测齐备 | — | 实机联调待凭据，按 `docs/channel-test-matrix.md` K 清单逐渠道验收 |

会话绑定现状（`connections/<id>/state.json` 的 conversations）：QQ/TG/微信 DM 均指向共同对话 agent（target-agent）。修改去向请走 App「连接详情 → 消息去向」保存——save 时自动把跟随旧 agent 的会话绑定迁移/矫正（gotchas §5.8），无需手动清理。

### 2026-11-14 本机 Slack / IM 管理面修复

- Slack 每次 Socket Mode `hello` 均上报就绪，重连后恢复 ready/running 并清除旧 lastError；旧适配器及停止后的回调不可污染当前连接。
- IM「已关联会话」及已有聊天候选只展示当前未归档 agent；closed 但未归档的仍保留。目录完整分页，先过滤再截取最近 50 条；仅过滤展示，不删除历史路由状态。
- 验证：`tests/manager.test.ts` 与 Slack 重连回归；线上重载/RPC 结果见 `docs/webui-acceptance.md`。

### 运维维护分类：Slack dm 闲置 agent 归档

- 新增 `maintenance/agent-archive/`，接管原仓库外的归档脚本、cron 入口和独立测试；说明见 [maintenance/README.md](../maintenance/README.md)。
- 筛选修正为 **agent 标题**（`paseo ls` 的名称）不区分大小写同时包含 `Slack` 与 `dm`；连接仅要求 `channel=slack`，支持多个连接分别检查，并保留 `im/connection`、`im/conversation` 标签校验。中途改名会在归档前重新检查。
- 保留 24 小时闲置阈值、运行状态/未完成投递/后台续跑/澄清问题/显式绑定保护、操作前复查和无 `--force`。attention 标记、原因和时间不再作为筛选项；带待关注标记的 agent 也可能被归档。归档后旧工作区线程会新建 agent，历史文件保留。
- cron 每天 20:10 UTC（北京时间次日 04:10），运行路径迁到本仓库；锁与日志仍留仓库外。安装插件不自动注册定时任务。
- 归档 fixture 纳入默认 Slack 相关 `npm test`，含不带 dm 的连接名、标题匹配/排除、标签隔离、24 小时阈值与归档前改名回归；子进程测试使用合成配置和 fake CLI，不接触生产归档。初次标题筛选修复的历史验证：默认 98/98 通过，生产 dry-run 为 `connections=1 agents=4 matched=2 eligible=0`；见 gotchas §11。
- 2026-11-22 按用户要求去掉 attention 筛选，回归覆盖 `finished`/`error`/`permission` 和无效或最近的 attention 时间，以及其余保护仍生效。修改前后 typecheck 与默认测试各 134/134 通过；修改后 package/runtime、脱敏和文档链接守卫通过。首次修改后默认测试有一个 Slack fixture 清理临时目录时报 `ENOTEMPTY`，重跑全套通过。实机仅 dry-run：`connections=1 agents=22 matched=18 eligible=12`，未手动归档；候选数量随实时状态变化。根因与边界见 gotchas §14。Agent participation: autonomous；model: `nv-openrouter/openai/gpt-6.1-terra`。

### 默认测试范围：仅 Slack 相关

- `npm test` 只运行 Slack 适配器、共享桥接/后台续跑/连接管理/权限/队列/路由迁移/状态持久化/文本分段和 Slack dm 归档维护测试，不执行其他渠道适配器测试。
- 原全渠道及维护测试保留为 `npm run test:all`，仅按需显式执行；默认不需要 iMessage 的 Node 22 定时器兼容 preload。类型检查仍覆盖 server/client。
- 验证：无兼容 preload 的默认 `npm test` 98/98 通过（0 失败、0 取消）；typecheck、check:package、check:runtime 及 diff 空白检查通过。本轮未运行全渠道测试。

### Thread 模型命令 `!m`（2026-11-16 已部署，真实 Slack 消息端到端未测）

| 能力 | 状态 | 范围 / 验证 |
| --- | --- | --- |
| `!m` 模糊选择 Pi 模型 | ✅ 回归通过，已部署 | 首行命令；裸 `!m` 只读显示当前/新会话默认模型；带参数按ID/名称分词包含匹配，唯一命中才切换，歧义列候选 |
| 当前 thread 后续沿用 / 新 thread 隔离 | ✅ 回归通过，已部署 | 只改工作区创建的独占 Pi agent，不改路由 profile；固定/共享 agent 拒绝 |
| 无正文只切模型 / 切换回执 | ✅ 回归通过，已部署 | 无模型生成；有正文先回执再创建进度占位并发送正文，确保 `edit`/`stream` 渠道切换回执始终先于响应消息，失败不静默降级 |
| 忙时队列 / 重载防重 / 超时补发 | ✅ 回归通过，已部署 | 带参数切换等前轮结束；持久化解析结果与 applied/notified，派发 identity 回查；补发只读本命令结果 |
| 裸 `!m` 优先只读回复 | ✅ 回归及独立 Pi 验收通过，已热重载 | 独立 `model-query` 队列，不等当前模型回答；查询时的实际模型/新会话默认；重载不挤掉未完成模型任务 |

- 使用说明与边界见 `README.md`「Thread 内切换 Pi 模型」。
- 后续小功能：裸 `!m` 查询当前模型（尚无 agent 则显示新会话默认），不发现目录、不创建 agent、不切换或生成；已有/共享聊天也允许只读查询。仅类型检查及模型相关 23/23 定向测试，真实 Pi 裸查询和热重载后 Slack 健康检查通过，未运行大套件。
- 拉取维护工具前验证通过：修改前 450 项、修改后 470 项测试全绿（新增 20 项）；双侧 typecheck、`check:package`、`check:runtime` 与 `git diff --check` 均通过。
- 两组 `!m` 回归已加入默认 `npm test` 的 Slack 相关测试清单，也可单独运行 `node --test tests/model-command.test.ts tests/model-bridge.test.ts`；全部渠道入口为 `npm run test:all`。
- 本机 Paseo 0.15.4 热重载成功，插件 enabled/running；重载后 im.list=12 渠道、Pi choices 可用，Slack running/ready=true、lastError=null、im.test=true。未重启 daemon，未修改归档定时任务。
- 默认门禁 118/118 通过；真实 Pi 使用独立测试 agent 验证模型切换读回、同 thread 复用、新 thread 默认隔离及纯命令无生成，验收 agent 已归档。未修改现有 IM 聊天模型，未发送真实 Slack 用户消息；详情见 `docs/webui-acceptance.md` 的本轮记录。

### IM 连接的新会话默认模型

| 能力 | 状态 | 范围 / 验证 |
| --- | --- | --- |
| `!m 关键词 default` | ✅ 已热重载，独立 Pi 验收通过 | 仅连接 operator 可用；持久化更新连接默认 Pi 工作区的模型 ID，不改既有会话、显式路由或全局设置。 |

- 单独发送，不接受正文。配置写入使用连接 revision 乐观锁，配置已变更时旧命令（包括重载恢复）不能覆盖新值。裸 `!m` 在未创建 agent 的新 thread 显示更新后的默认模型。
- 合入远端后，双侧 typecheck、默认测试 171/171、Registry 测试 4/4、package/runtime 检查及脱敏/文档链接守卫通过。独立 Pi 验收确认新会话使用新默认、既有会话不变；本机热重载后 Slack 健康检查通过，未进行真实 Slack 消息端到端验收。见 `docs/webui-acceptance.md`。
- Agent participation: autonomous (deployment/push authorized by user); model: `nv-infer/openai/openai/gpt-6.2-sol`.

### 2026-11-17 同 Thread 跨轮后台续跑 `pendingTasks` 交接修复

- 保持每会话最多单个活跃 `followup` watcher 的不变量；同会话同 `agentId` 的新消息完成首轮投递时，先将前序 `followup` 追平至新消息 `after` 游标，再将未消费的 `pendingTasks` 交接给新 Job 并清空旧 `followup`。
- 不向 Agent 发送 prompt 的纯 `!m` 命令及派发前校验失败的请求不打断现有 `followup`。
- 验证：默认门禁 `npm run typecheck && npm test` 125/125 通过（新增 4 项跨轮交接/游标追平/裸 `!m` 不打断用例），`check:package`、`check:runtime`、脱敏/链接守卫与 `git diff --check` 通过；本机 `paseo plugin reload paseo-im` 热重载后 `im.list=12`、Slack `running/ready=true`、`lastError=null`、`im.test=true`。详情见 gotchas §8。

### 裸 `!m` 不等待正在生成的模型回复（本轮）

- 首行裸 `!m`（无关键词、无正文）走独立只读队列；不查询 catalog、不创建/切换 agent、不发送 prompt，也不打断原任务及后台 `followup`。
- 带参数切换及普通消息仍按原顺序执行；查询显示当前实际模型，不将已排队但未执行的切换说成已生效。
- 同 thread 的重载恢复分别选取最新模型任务与最新裸查询，防止查询覆盖原任务。
- 验证：修改前默认门禁 125/125；新增回归在旧代码复现 3 个预期失败（查询阻塞、恢复阻塞、恢复挤掉原任务）。修复后双侧 typecheck 与默认测试 130/130、模型命令/桥接/状态恢复定向测试 35/35 全绿，package/runtime、脱敏/文档链接守卫与 `git diff --check` 通过。文档守卫初次命令误写为 `check-doc-links.mjs`，已以正确的 `check-docs-links.mjs` 补跑通过；不是代码测试失败。用户随后授权 reload and push：已通过 `paseo plugin reload paseo-im --json` 热重载，无 daemon 重启；`im.list=12`、Pi choices 可用、Slack running/ready=true、lastError=null、im.test=true。独立 Pi agent + recorder channel 验证裸查询在普通会话队列释放前投递，无模型生成、无真实 Slack 消息，三个自建验收 agent 已归档；提交/推送获用户授权。根因与回归见 gotchas §12，验收边界见 `docs/webui-acceptance.md`。
- Agent participation: autonomous (deployment/push authorized by user); model: `nv-infer/azure/openai/gpt-6.1-sol`。

### `!m` 切换回执始终先于响应消息（2026-11-17）

- 修复在 `progress: "edit"`（如 Slack）或 `progress: "stream"` 渠道发送 `!m 关键词\n正文` 时，`deliver()` 提前创建 `⏳ 正在处理…` 进度占位并在回复完成后原位覆写为模型响应，导致响应消息排在 `✅` 模型切换回执之前的问题。
- 对 `!m` 命令不在 `deliver()` 入口预建进度占位：纯切换与裸查询直接单条回发，无多余占位；带正文的 `!m` 在模型切换确认且 `✅` 回执发出后才启动 `ProgressSink`（含 `dispatch === "sent"` 重载恢复路径）。
- 验证：修改前新增 `edit`/`stream` 进度模式回归复现首条消息被覆写为模型回复；修复后双侧 `npm run typecheck`、默认 `npm test` 131/131（模型定向 36/36）、`check:package`、`check:runtime`、脱敏与文档链接守卫及 `git diff --check` 全绿。用户授权 reload/push 后执行 `paseo plugin reload paseo-im --json` 热重载成功（`enabled=true`、`status=running`），`verify-plugin.mjs` 确认 `im.list=12`、Pi choices 可用、Slack `running/ready=true`、`lastError=null`、`im.test=true`；`verify-live.mjs` 独立 Pi 验收通过并归档 3 个自建验收 agent。详情见 gotchas §13 与 `docs/webui-acceptance.md`。
- Agent participation: autonomous (deployment/push authorized by user); model: `nv-infer/gcp/google/gemini-4-argon`。

### Slack 原生任务状态流（Plan / Task Card）与工作生命周期 Emoji（`feat/pi-model-command` 分支）

- 新增 [server/task-steps.ts](../server/task-steps.ts)，从 Paseo 投影时间线提取 `tool_call`、`reasoning`、`compaction`、`todo` 步骤，生成简洁原生英文标题与状态（`in_progress` / `complete` / `error`），文件 `read`/`write`/`edit` 步骤直接标注行数/增删行数（不展示具体起始行号，也不泄露原始文件内容或大段 stdout），并复用同一次分页扫描提供阶段边界与步骤切片；Plan 卡片标题统一采用耗时前置与 `·` 分隔（如 `12s · 3 Steps (Read×2, Shell×1) · Edit task-steps.ts`、`18s · 3 Steps (Read×2, Shell×1)`），超过 3 类动作按次数取前 3 并以 `…` 省略（含 `Bg` / `Shell` 标签，不计 `Thinking`/`todo` 与错误计数，完成态无 `Done` 前缀）。
- [SlackAdapter](../server/channels/slack/index.ts) 新增 `startTaskStream` / `updateTaskStream` / `finishTaskStream`（`chat.startStream(task_display_mode: "plan")` + `chat.appendStream(chunks)` + `chat.stopStream(chunks)`，按需附带 `recipient_team_id` / `recipient_user_id`，不与顶层 `markdown_text` 混传；含 8.5 分钟超时与 48 步上限主动切流，原生流不可用时自动降级回 `⏳` 占位 + `chat.update`）。
- [SlackAdapter](../server/channels/slack/index.ts) 开启 `reactions: true`，实现 `addReaction` / `removeReaction`（`reactions.add` / `reactions.remove`，幂等忽略 `already_reacted` / `no_reaction`，缺失 `reactions:write` 给出明确提示）。
- [ProgressSink](../server/progress.ts) 与 [Bridge](../server/bridge.ts) 接入 2 秒步进轮询（仅步骤或 5 秒耗时变化时写入）、阶段性回复封口当前 Plan 卡片并无缝续开下一张卡片（续开标题同步采用 `${elapsedSeconds}s · Continuing...`）、最终回答直接合入末张卡片 `stopStream`（无步骤直出答复省略空 Plan 标题）；任务开始时给触发用户消息贴 `eyes`（👀），完成换成 `white_check_mark`（✅），失败换成 `x`（❌），超时进入 deferred 保留 `eyes` 至补发完成再换 `white_check_mark`；纯 `!m` 查询/切换不贴 Emoji，反应接口失败不阻断回复送达。
- 验证：新增 [tests/task-steps.test.ts](../tests/task-steps.test.ts)、[tests/task-stream-bridge.test.ts](../tests/task-stream-bridge.test.ts) 与 [tests/channels/slack.test.ts](../tests/channels/slack.test.ts) 4 项单测并纳入默认 `npm test`（双侧 `npm run typecheck`、`npm test` 206/206、`check:package`、`check:runtime`、脱敏与文档链接守卫、`git diff --check` 全绿）。

### Slack 后台完成通知与续跑卡片

- 原轮保留后台通知之前的步骤和正文；任务归属匹配后，在同一 thread 展示后台终态、退出码、续跑工具步骤和全部模型阶段正文，不再只回发最后一条。无模型正文也可显示；原生流不可用时回退文本。详见 gotchas §8.1。

### Paseo 对话移交 Slack 接管（`/slack` 与 `!detach`，2026-12-09）

- 新增 Paseo UI 会话内 `/slack` 斜杠命令（[index.client.tsx](../index.client.tsx)、[shared/handoff.ts](../shared/handoff.ts)）与 `im.handoff` RPC（[shared/contracts.ts](../shared/contracts.ts)），支持将任意 workspace / `cwd` 的非 Slack Paseo 对话移交已启用的 Slack 连接（默认向 `policy.operators[0]` 发起 DM，支持 `/slack new` 强制新开 thread 与 `/slack <连接名>` 指定连接）。
- [server/handoff.ts](../server/handoff.ts) 从时间线尾部过滤工具/思考/压缩条目并聚合分片消息，提取最近 3 条 `user_message` / `assistant_message`，以 `👤` / `🤖` 前缀展示首部 90 字符的接管卡片；[SlackAdapter](../server/channels/slack/index.ts) 新增 `openDirectChat`（需 `im:write` scope）与 `rememberThread`。
- [Manager.handoff](../server/manager.ts) 持久化写入 `Registry.bindings`（递增 `revision`）并同步更新运行态 `StateStore.conversations`；若触发时原对话 `activeTurn` 正在运行，通过 [Bridge.observeHandoffTurn](../server/bridge.ts) 等待本轮结束并将结果发往该 Slack thread（不注册 `followup`），之后维持“Paseo 侧静默、Slack 侧续聊”的既有边界；Slack thread 内支持 `!detach` 立即中止观测并解除绑定。
- 验证：新增 [tests/handoff.test.ts](../tests/handoff.test.ts) 与 Slack `openDirectChat` / `rememberThread` 单测，加入默认 `npm test`。

### `!m` 临时推理强度支持（`!m <XXX> <effort>` / `!m <effort>`）

- [server/model-command.ts](../server/model-command.ts) 支持原生推理强度等级（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`）解析与按模型 `thinkingOptions` 校验，支持 `!m <模型> <effort>`、`!m <effort>` 与 `!m [模型] <effort> default`；裸 `!m` 查询在已有推理强度时一并展示`（推理：<level>）`。
- [server/daemon.ts](../server/daemon.ts)、[server/manager.ts](../server/manager.ts)、[server/routing.ts](../server/routing.ts)、[server/state-store.ts](../server/state-store.ts)、[server/registry.ts](../server/registry.ts) 与 [server/bridge.ts](../server/bridge.ts) 接入 `setAgentThinkingOption`、首条消息直接创建 `thinkingOptionId`、`!m ... default` 持久化连接默认 `thinkingOptionId` 并刷新 Slack Dashboard。
- [server/pi-model-extension.ts](../server/pi-model-extension.ts) 同步支持 Pi 原生 `getThinkingLevel` / `setThinkingLevel` 与 `reasoning`/`thinkingLevelMap` 支持等级校验。

### Pi 扩展版 `!m` 与统一精简切换提示（`feat/pi-model-command` 分支）

- 新增 `server/pi-model-extension.ts`（并在 `package.json` 声明 `pi.extensions`），通过 `pi.on("input")` 拦截首行 `!m`，使非 IM 的 Paseo / Pi 会话同样支持裸 `!m` 查询、`!m 关键词` 纯切换及 `!m 关键词\n正文` 当轮切换。
- 精简并统一 IM 桥接（`server/bridge.ts`）与 Pi 扩展（`server/pi-model-extension.ts`）的切换提示为 `formatModelSwitchNotice(modelId)`：`✅ 已切换模型：<modelId>`。

### 精简 IM 会话标题格式（2026-12-07）

- 为工作区新建的 IM 会话生成精简可读的标题，替代原本过长的 `${config.name} · ${conversationKey}`：
  - `server/bridge.ts` 在首次创建 agent 时通过 `buildConversationTitle` 提取首条消息前 5 个字符（自动剥离 `!m` 命令前缀并折叠空白；纯命令或空文本兜底为 `新对话`），搭配 2 位十六进制短 UUID，格式为 `<2位uuid> · <前5字>`，并持久化到 `state.conversations[key].title` 供 IM 管理界面展示。
  - `server/routing.ts` 通过 `formatAgentTitle` 将 Paseo Agent 标题格式化为 `${config.name} · ${kind} · <2位uuid> · <前5字>`（`kind` 为 `dm` 或 `group`，未携带时省略），保留连接名与 `dm`/`group` 标识，使 `maintenance/agent-archive/slack-dm-archive.mjs` 现有标题归档规则无需改动。
- 验证：修改前 `npm run typecheck && npm test` 171/171 通过；修改后双侧 typecheck、默认测试 **176/176**、`check:package`、`check:runtime`、脱敏与文档链接守卫及 `git diff --check` 全绿。
- Agent participation: autonomous (reviewed by user); model: `antigravity/gemini-4-hydrogen`。

### 首条消息 `!m` 跨 provider 选型（2026-11-29 已部署）

- 放开新 thread 首条消息的 `!m` 范围：尚未创建 agent 时跨全部可用 provider 解析目标模型，通过 `Router.prepare(..., { provider })` 直接按目标 `provider/modelId` 创建独占会话（跨 provider 创建时不沿用默认 profile 的 `modeId`/`thinkingOptionId`），支持纯命令创建与带正文首条触发。
- 已有会话保持原安全边界：仅允许独占 Pi 会话在 Pi 内热切换，已有非 Pi 会话或对已有会话发起跨 provider 切换均拒绝并保留原会话与正文不发送。
- Agent participation: autonomous (deployment/push authorized by user); model: `antigravity/gemini-4-hydrogen`。

### Slack 阶段性正文与 5 秒计时（2026-11-25 已部署）

| 能力 | 实现 / 验证范围 |
| --- | --- |
| 阶段正文原样显示 | 仅 Slack edit 进度；同一 Thread 中保留完整阶段，不加前缀，不转发 reasoning/工具文本 |
| 计时向后接续 | 当前占位转阶段正文，再新建尾部计时；5 秒节拍、原任务起点不变，最终答案在最后 |
| 竞态与重载 | 整个读取/轮转/刷新周期串行；慢请求跳 tick，最终收尾等待在途操作；发送意图、已确认阶段 ID 和当前计时消息持久化 |
| 保守降级 | 时间线缺口/异轮输入不转发阶段；发送不确定则停止阶段重发但不阻断最终回复 |
| 原行为保持 | `!m` 先回执后正文；超时补发共用阶段补齐/去重收尾，后台自动续跑仍按原机制回发最终结果，不新增计时器 |

- 修改前 `npm run typecheck && npm test`：134/134 通过；修改后双侧 typecheck 与默认 Slack 相关测试 **162/162** 通过，package/runtime、脱敏/文档链接守卫及 diff 空白检查通过。两轮独立真实 Pi + Slack recorder 均验证两段阶段正文、Thread 路由与最终顺序；未发送真实 Slack 消息。已通过 `paseo plugin reload paseo-im --json` 热重载：插件 enabled/running、`im.list=12`、Slack running/ready=true、lastError=null、`im.test=true`。未重启 daemon；验收边界与详情记录于 `docs/webui-acceptance.md`。
- 协议边界：Paseo Pi 的 `message_update/text_delta` 是增量，assistant `message_end` 不单独投影到正文时间线；以投影快照及后续工具起点/新正文确认完整阶段，不能按短暂无变化判断完成。只读时间线始终关联原派发身份，仅接受带模型消息 ID 的正文；同 ID 的不同投影片段聚合，跨页的同一行按 seqStart 更新版本，分页用 endCursor，不以工具 seqEnd 跳行；详见 gotchas §15。
- Agent participation: autonomous (implementation/deployment/push authorized by user); model: `nv-openrouter/openai/gpt-6.1-sol`。

### Slack App Home & Dashboard 频道（2026-12-07 已部署）

- 在 `server/channels/types.ts`（`AdapterContext.modelSummary` / `configSnapshot` / `setDefaultPiModel`、`ChannelAdapter.refreshDashboard`）、`server/choices.ts`（`readPiOutputPrices`）与 `server/manager.ts`（`Manager.modelSummaryFor` / `setDefaultPiModel` / `save` 自动刷新）提供实时模型摘要、Pi `models.json` `cost.output` 单价与默认模型变更联动。
- 在 `shared/config.ts`（`SlackConnection.dashboardChannelId`）、`server/channels/slack/state.ts`（`dashboardChannelId` / `dashboardMessageTs`）、`server/channels/slack/schema.ts`（`slackInteractivePayloadSchema`）与 `server/channels/slack/index.ts` 实现：
  - **Dashboard 专用频道**：支持多机器人同消息 `@bot1 @bot2 !dashboard bind` / `unbind`（仅操作员）；频道内隔离普通对话（不入 `Bridge` 不建 Agent），支持 `!refresh` 广播刷新全部部署卡片。
  - **一部署一张原生表格主卡 + Thread 全量清单**：Socket Mode `hello`、`!m ... default`、`Manager.save` 与 `!refresh` 自动通过 `chat.update` 原位更新（删卡自动 `chat.postMessage` 补发）；频道主卡用 Slack 原生 `table` Block 展示默认模型、默认 Reasoning Effort（优先 `profile.thinkingOptionId`，缺省回退模型 `defaultThinkingOptionId`）、输出单价与可用 Provider/数量，并附 `🔄 刷新` 按钮与 Pi 默认模型 `static_select` 下拉；全量 `Provider / 模型 / 默认 Reasoning / 输出价 / 模型 ID` 原生表格与操作说明（`!refresh`、`!m`、`!dashboard`）全部收敛到卡片 Thread 回复（`dashboardThreadReplyTs`）中（`interactive` `block_actions` 天然按 App 隔离且校验操作员权限）。
  - **App Home（Home Tab）**：`app_home_opened(tab=home)` 保持可用（关掉 Slack App 后台 Home Tab 即退回 DM Messages 首屏）。
- 验证：`npm run typecheck` 通过；`npm test` **183/183** 通过、`tests/choices.test.ts` **5/5** 通过（其中 `tests/channels/slack.test.ts` 42/42、`tests/manager.test.ts` 9/9），`check:package`、`check:runtime`、`check-redaction.mjs`、`check-docs-links.mjs` 与 `git diff --check` 全绿；`paseo plugin reload paseo-im --json` 热重载成功，插件保持 `enabled=true`、`status=running`。
- Agent participation: autonomous (local reload performed per user request); model: `antigravity/gemini-4-hydrogen`。

## 2. 缺陷修复索引（实机调试全记录，按主题）

| 主题 | 现象 | 根因 | 细节 |
| --- | --- | --- | --- |
| Slack 阶段正文被计时/最终回复覆盖或乱序 | 中途正文不展示；直接追加会使最终答案回到最早占位 | 计时消息过去一直复用，增量正文又没有独立完成标记；现按完整阶段轮转占位并串行收尾 | gotchas §15 |
| `!m` 切换回执晚于模型响应 | 发送 `!m 关键词\n正文` 后，模型回复排在上方，`✅` 切换回执排在下方 | `deliver()` 先 `sink.start()` 发 `⏳` 占位（`msg-1`），再发 `✅` 回执（`msg-2`），最后 `sink.finish()` 原位把 `msg-1` 改成模型回复 | gotchas §13 |
| 裸 `!m` 回复晚于模型正文 | 模型仍在生成时，查询当前模型也等待 | 只读分支绕过 agent 队列，但外层仍共用 conversation 队列 | gotchas §12 |
| Slack dm 闲置归档被 attention 阻挡 | 已结束的旧 agent 长期不被归档 | `attentionReason=finished` 是完成关注标记，原规则将任意 attention 当作归档保护 | gotchas §14 |
| Slack dm 归档未匹配 | ls 明明有 Slack dm agent，但脚本 connections=0 | 将 agent 名称条件误放在连接名称上，CLI name 实际对应 agent.title | gotchas §11 |
| Slack 重连状态卡住 | 已恢复收发仍显示断开/退避 | Manager 只在首次 start 完成后清错，后续 hello 没有状态通知 | gotchas §9 |
| IM 历史关联过多 | 已归档或无绑定会话继续展示 | 直接列举历史 conversations，未与实时未归档目录求交 | gotchas §10 |
| Telegram 出站全网失败 | 连接报「网络错误」自动重试，同机 curl 正常 | WSL2 双栈域名 IPv6 路由黑洞，node 拨号卡 v6 不回退 v4 | gotchas §5.5 |
| 插件重载丢在途回复 | 重载窗口内的 agent 回复静默丢失 | 内存队列蒸发，job 冻结 dispatch null/sent | gotchas §7 |
| Slack 后台到期通知和原轮阶段缺失 | 通知在 Paseo 可见但不在 Slack 卡片；同批扫描内已有阶段也会遗漏 | 卡片扫描丢弃整个前缀，后台回发只取最后一条 | gotchas §8.1 |
| Pi 后台续跑答复未回发 IM | 首次 idle 已回复，后台完成后的最终答复丢失；或同 thread 中途插话后前序未到期 `bg_run` 唤醒答复丢失 | 旧桥接只追踪首轮；后继消息直接清空旧 `followup` 未交接 `pendingTasks` | gotchas §8 |
| 微信配对无二维码 | 点击扫码配对无响应/白卡 | qrUrl 是 text/html 落地页 + pollLogin 30s 阻塞 + configure 鸡生蛋死锁 | gotchas §5.7 |
| 凭证输入无显示/切换 | 手机端无眼睛按钮 | labelAccessory 仅 web host 渲染 | gotchas §5.6 |
| 改去向不生效 | 换新 agent 后消息仍进旧会话 | 会话绑定压过 target + save 双实例竞态回滚 | gotchas §5.8 |
| 钉钉卡片无令牌（P0） | 整渠道进度流必坏 | 审查发现 | channel-test-matrix |
| P1×10 / P2×30 | 各渠道审查项 | 四组并行深审 | 审查修复提交线（36 文件 +1993/-295） | 同上 |

## 3. 自测 / 验收命令集（全部无人工可跑）

```sh run
# 默认门禁：双侧 tsc + Slack 相关回归（提交前必跑）
cd "$(git rev-parse --show-toplevel)" && npm run typecheck && npm test
```

```sh run
# 微信扫码配对环回自测（连生产 daemon，无人工）：自动建连复用 + PNG 魔数二维码 + 15s 交付时限 + 孤儿复用
cd "$(git rev-parse --show-toplevel)" && node scripts/verify-pairing.mjs
```

```sh run
# 通道绑定对齐自检：三条连接 im.save 一次（reconcile 会话绑定到 routing 期望值）
cd "$(git rev-parse --show-toplevel)" && timeout 60 node --input-type=module -e "
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import os from 'node:os';
const require_ = createRequire(process.cwd() + '/package.json');
const { DaemonClient } = await import(pathToFileURL(require_.resolve('@getpaseo/client/internal/daemon-client')).href);
const home = process.env.PASEO_HOME ?? `${os.homedir()}/.paseo`;
const lock = JSON.parse(readFileSync(home + '/paseo.pid', 'utf8'));
const client = new DaemonClient({ url: 'ws://127.0.0.1:' + lock.listen.split(':').pop() + '/ws', clientId: 'paseo-im-selftest', clientType: 'cli', appVersion: '0.15.2', connectTimeoutMs: 8000,
  localCredential: () => readFileSync(home + '/local-credential', 'utf8').trim(),
  logger: { debug(){}, info(){}, warn(){}, error(){} } });
await client.connect();
const list = await client.invokePluginRpc('paseo-im', 'im.list', {});
for (const bucket of list.channels) for (const view of bucket.connections) {
  const saved = await client.invokePluginRpc('paseo-im', 'im.save', { id: view.config.id, revision: view.config.revision, target: view.config.target, enabled: view.config.enabled });
  console.log(bucket.channel, 'reconciled');
}
await client.close();
"
```

微信回发观测眼：`sendTextChunk` 成功即打 `sendmessage ok to=… client=… bytes=…`（`paseo plugin logs paseo-im` 数行数）——真实发送次数与微信显示数不一致即为 iLink 平台显示层（gotchas §5.9 四层取证法）。

## 4. 协同分工记录（两 agent + 桥接会话）

- `audit-agent`（已完成并归档）：多角度全量审查线——四组并行深审 11 渠道，1×P0+10×P1+30×P2 全修（审查修复提交线），产出测试矩阵与 54 个回归用例。
- `bridge-agent`（桥接会话，QQ/TG/微信汇合）：实机联调修复线——TG IPv6 黑洞、微信配对三坑、凭证 UI 端差异、改去向 reconcile（§5.5–§5.8）。
- `target-agent`（当前三通道共同去向）：在途回复恢复线——重载孤儿 job 统一重放（§7）、三通道补发验收闭环、微信三连终判。
- 协同事实：两个 agent 在同一 repo 各自提交（审查修复线 / 实机联调修复线 / 重载恢复线三条提交线），互不冲突；本文档为其信息合并产物。

## 5. 待办

1. 其余 9 渠道实机联调（凭据到位后按矩阵 K 清单逐渠道验收；TG/微信/QQ 已闭环）。
2. 微信三连若再现：按 gotchas §5.9 四层取证，`sendmessage ok` 行数为唯一判据，超 1 行先查本链路，1 行则反馈 iLink 平台。
3. ~~`state-store` 测试 tmp 清理竞态（ENOTEMPTY，间歇 1/N）~~ **已根修**（写链 `drain()` 静止模式：`withStore` 先排空 fire-and-forget 持久化再 `rm`；`manager.deactivate` 同步获得排空语义，顺带消除重载截断最后一次 `updateJob` 持久化的窗口。state-store 单文件 30 连跑 + 全量 6 连跑验证）。余下 whatsapp 配对/并行全量的时序 flake 为另一类（负载相关，诊断法见 gotchas §7 附带坑），独立跟踪。
4. Telegram 偶发 `fetch failed`（IPv6 修复后残余瞬时抖动）：自动重试已覆盖，若频率上升按 §5.5 排查序列复核宿主 v6 路由。
