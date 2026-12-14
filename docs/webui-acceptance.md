# paseo-im WebUI 自测验收清单

前置：daemon 已重启并启用 WebUI（`features.webUi.enabled=true` 已写入 `~/.paseo/config.json`）。
浏览器打开 `http://127.0.0.1:6767/`。

## IM 会话默认模型验收

- 合入远端新增提交后，默认测试 171/171、Registry 测试 4/4、双侧 typecheck、package/runtime、脱敏与文档链接守卫通过。
- 本机 `~/ws/validation/paseo-im-model/verify-default.mjs` 使用临时 Registry、记录适配器与独立真实 Pi agent：命令保存新默认，裸 `!m` 查询一致，旧 agent 模型不变，新 agent 读回新默认，时间线无用户 prompt；3 个自建 agent 均已归档。未改生产连接配置，未发送真实 Slack 消息。
- `paseo plugin reload paseo-im --json` 热重载成功（enabled/running），未重启 daemon。重载后 `im.list` 返回 12 个渠道，Pi choices 可用，Slack running/ready、lastError=null、im.test=true。此检查不是 Slack 消息端到端验收。

## Slack 后台唤醒卡片验收

- 在一个测试 Slack thread 触发短时 `bg_run`，先让模型回执并退出原轮；到期自动续跑后读日志并汇报时间。原轮卡片应保留原回执及已有步骤，同 thread 的新卡片应显示任务终态、退出码和续跑正文。
- 让短任务在原轮收口扫描前到期，并在任务前后各产生一段模型正文。确认原轮阶段、原轮最终答复、续跑阶段、续跑最终答复依次显示一次。无正文的失败通知仍应有错误步骤。
- 离线 Bridge + Slack REST recorder 验证 `chat.startStream`/`chat.stopStream` 的 thread、步骤和内容顺序；此验证不向 Slack 发送真实消息。

## 2026-11-25 Slack 阶段性回复与 5 秒计时验收

- 修改前 typecheck + 默认 Slack 相关测试 134/134 通过；本轮新增解析器、ProgressSink 和 Bridge 集成测试，覆盖阶段原样保留、同 Thread 顺序、5 秒节拍不重置、短任务补齐、增量/多片段投影、翻页增长、慢网络收尾、重载、不确定发送、普通/带正文 `!m` 超时补发去重及后台续跑共存。
- 最终双侧 typecheck、默认 `npm test` **162/162**（0 失败/取消/跳过）、`check:package`、`check:runtime`、脱敏守卫、文档链接守卫与 `git diff --check` 全通过；未运行其他渠道全套。开发中发现的类型/测试夹具问题均已修复，以此轮完整结果为准。
- 两轮独立真实 Pi agent + Slack recorder 验收均通过，最新一轮 `stageCount=2`、`orderedStages=true`、`finalAtTail=true`、`sameThread=true`、`clockUpdates=6`；阶段正文各显示一次，原始正文无前缀，最终答案在最后。两轮自建 agent 均已归档，未改现有 IM 聊天模型。
- 本机执行 `paseo plugin reload paseo-im --json` 热重载成功：enabled=true、status=running；重载后 `im.list` 返回 12 渠道、Slack 1 条连接 running/ready=true、lastError=null、`im.test=true`，provider choices 可用。未重启 daemon，未改其他主机、既有聊天模型或归档定时任务。
- 验收不读取 Slack 凭据文件、不发送真实 Slack 消息；未进行真实用户消息端到端或浏览器点击验收。计时频率与竞态由假时钟/延迟闸门回归验证，真实 Pi 验收只证明投影正文边界与展示顺序。

## 2026-11-14 Slack 状态 / 当前关联修复验收

- 自动回归：`node --test tests/manager.test.ts tests/channels/slack.test.ts`，44/44 通过；类型检查、全量测试 450/450、check:package、check:runtime 和文档链接检查通过。
- 普通基线：438 pass / 5 cancelled，取消均为本机 Node 22 iMessage 定时器 unref 导致；仅对 imessage.test.ts 保持定时器引用的临时 preload 后，基线 443/443 通过，不修改生产计时器。修改后首次全量有既有 WhatsApp 配对时序抖动（scanned ≠ ok）；单文件及完整复跑均通过。
- 本机执行 `paseo plugin reload paseo-im` 后为 running；只读 RPC 核验 Slack ready=true、running=true、lastError=null，im.test=true；已有聊天候选 5 个，与完整未归档目录逐项一致，Slack 当前关联显示 0 条，所有展示项均通过未归档目录校验。
- 未重启 daemon、未删除历史 state、未改自动归档脚本。未做浏览器点击或新增真实消息收发测试，也未主动中断真实 Slack Socket；重复断线→hello 的状态迁移由 fake socket + Manager 回归验证。

## 2026-11-16 `!m` 模型切换验收

- 默认 `npm test` 已包含两组模型命令回归，共 118/118 通过（无失败、取消或跳过）；双侧 typecheck、check:package、check:runtime、diff 空白检查通过。
- 真实 daemon + Pi provider 验证：使用独立验收工作区、合成 IM 消息及记录回执的适配器，不读取 Slack 凭据文件，不修改现有 IM 聊天。
- 默认模型 `nv-infer/azure/openai/gpt-6.1-sol` 与目标 `nv-infer/gcp/google/gemini-4-argon` 间多次真实切换，逐次读回 `runtimeInfo.model` 一致；同 thread 复用同一 agent，新 thread 创建不同 agent 并保持默认模型，路由 profile 未改变。
- 纯 `!m` 收到成功回执，时间线无 user_message，未触发模型生成。验收产生的三个 agent 均已归档清理。
- 当前目录中 `argon` 与 `4.1 local` 唯一命中；`sol a` 未唯一确定时拒绝猜测，提示细化关键词。
- Slack 连接只读检查通过：running=true、ready=true、lastError=null、im.test=true。未发送真实 Slack 用户消息；Slack 入站规范化与正文派发由离线回归验证，不将该验收描述为真实 Slack 消息端到端测试。
- 本机 Paseo 0.15.4 执行 `paseo plugin reload paseo-im --json` 成功，插件 enabled=true、status=running。重载后 im.list=12 渠道、Pi choices 可用，Slack running=true、ready=true、lastError=null、im.test=true。未重启 daemon，未改变归档定时任务。

### 裸 `!m` 查询小功能

- 类型检查及模型相关定向回归 23/23 通过，未跑全量/大套件。新增测试覆盖新 thread 只读默认、切换后实际模型、已有/共享聊天只读查询。
- 热重载后 running/ready 和 im.test 正常；独立真实 Pi agent 的裸 `!m` 返回已切换的实际模型，modelChange 未设置、dispatch=null，无模型切换或正文生成；自建验收 agent 已归档。真实 Slack 用户消息端到端仍未测试。

## A. 插件加载与入口
1. 侧栏出现 **IM** 条目（icon: MessagesSquare）。
2. Settings → Plugins → paseo-im 状态 enabled、无 incompatible 提示（client bundle 编译成功才会如此）。
3. ⌘K/Ctrl+K Command Center 搜 "IM 机器人" 可见并跳转。

## B. IM 屏渲染
4. 打开 IM 屏：渠道列表 12 行（飞书/微信/钉钉/企微/企微应用/QQ/Slack/Telegram/Discord/WhatsApp/iMessage/Matrix），各显示 "未接入" 或 "n/m 在线"。
5. 底部 "通用设置" 分区渲染数字字段与忙时行为下拉（读宿主 defineSettings）。
6. 切换深色主题：文字仍用 foreground/foregroundMuted（无黑字黑底）。
7. 窄窗口（compact）：布局回退单列，无横向溢出。

## C. 连接流程（用 Telegram 做冒烟，凭据无效也能走通错误路径）
8. 点开 Telegram → 填连接名称 + 任意非法 token → "连接" → 出现中文可执行错误（如 getMe 校验失败提示），不白屏。
9. 连接卡片状态点为 "需要关注"（红），lastError 文案可见。
10. iMessage：点开渠道 → 尝试连接 → Linux 上报 "仅 macOS 支持" 类错误（平台门禁生效）。
11. WhatsApp/微信/企微机器人：详情页出现 "扫码配对" 分区（按钮可点，无凭据渠道字段为空）。

## D. 持久化与往返
12. 用 `paseo plugin logs paseo-im` 确认无未捕获异常；RPC 错误只出现在业务错误行。
13. `curl`/CLI 环回：`im.list` 返回 12 渠道（见下命令）。

```sh run
# 重启 daemon 以启用 WebUI（会终止当前 agent 会话）
paseo daemon restart --home "$PASEO_HOME"
```

## E. RPC 环回（不依赖浏览器）
```sh run
# 环回验证 im.list / im.choices（插件运行即通）
cd "$(git rev-parse --show-toplevel)" && timeout 60 node --input-type=module -e "
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import os from 'node:os';
const require_ = createRequire(process.cwd() + '/package.json');
const { DaemonClient } = await import(pathToFileURL(require_.resolve('@getpaseo/client/internal/daemon-client')).href);
const { createPaseoApi } = await import(pathToFileURL(require_.resolve('@getpaseo/client')).href);
const home = process.env.PASEO_HOME ?? `${os.homedir()}/.paseo`;
const lock = JSON.parse(readFileSync(home + '/paseo.pid', 'utf8'));
const url = 'ws://127.0.0.1:' + lock.listen.split(':').pop() + '/ws';
const client = new DaemonClient({ url, clientId: 'paseo-im-verify', clientType: 'cli', appVersion: '0.15.2', connectTimeoutMs: 8000,
  localCredential: () => readFileSync(home + '/local-credential', 'utf8').trim(),
  logger: { debug(){}, info(){}, warn(){}, error(){} } });
await client.connect();
const api = createPaseoApi(client);
const list = await client.invokePluginRpc('paseo-im', 'im.list', {});
console.log('im.list channels:', list.channels.length);
const choices = await client.invokePluginRpc('paseo-im', 'im.choices', {});
console.log('im.choices agents:', choices.agents.length, 'providers:', choices.providers.length);
await api.dispose(); await client.close();
"
```

---

## 验收执行记录（2026-11-07，Playwright headless + Chromium 158，第二 daemon 实例 :6768）

驱动：`docs/webui-acceptance/accept.mjs`（复跑方式：`cd /tmp/webui-accept && node accept.mjs`，playwright 1.65）。

| # | 检查项 | 结果 |
| --- | --- | --- |
| 1 | WebUI 首屏加载（daemon 托管 Expo 应用） | PASS |
| 2 | 侧栏 IM 入口（client 侧栏贡献渲染） | PASS |
| 3 | 渠道列表 12 渠道全部渲染（未接入 状态） | PASS |
| 4 | 通用设置分区 + 忙时行为（defineSettings 读宿主） | PASS |
| 5 | Telegram 非法凭据 → schema 拒绝文案「Bot Token 格式不正确…请从 @BotFather 重新复制完整 Token」 | PASS |
| 6 | 逐级返回渠道列表 | PASS |
| 7 | iMessage 渠道入口 + macOS 平台提示 | PASS |
| 8 | compact 视口（420px）渲染 | PASS |
| 9 | 无未捕获控制台错误 | PASS |

截图：`docs/webui-acceptance/shots/`（boot / im-screen / telegram-error / compact）。

### 验收期真实修复
1. **telegram 网络层错误文案中文化**（`server/channels/telegram/index.ts`）：`fetch failed` 等 DNS/网络错误现为「无法连接 Telegram API（网络错误）。请检查本机网络对 api.telegram.org 的可达性，连接将自动重试。」
2. **lark/baileys 运行时装载**（`server/channels/runtime-loader.ts`）：daemon 以裸函数作用域执行 CJS 包，`__dirname`/`import.meta` 皆不可用——两个 SDK 改为 `import(pathToFileURL(require.resolve(...)))` 运行时装载（锚定 `process.argv[1]` 所在插件目录）。

### 环境说明
- 第二 daemon：`PASEO_HOME=~/.paseo-webui`，端口 **http://127.0.0.1:6768**（WebUI 已开、插件已装、可直接浏览器打开复核）；停止：`PASEO_HOME="$HOME/.paseo-webui" paseo daemon stop`。
- 生产 daemon（:6767）未重启；其 WebUI 需 `paseo daemon restart --home "$PASEO_HOME"` 后在同地址生效。
- app.paseo.sh 托管路径：daemon relay 已启用（`relay.paseo.sh:443`），登录托管应用并配对目标 daemon 实例（serverId/主机名见 `paseo daemon status`）后验收面相同。

---

## QQ 实机验收记录（2026-11-07，生产 daemon :6767，真实凭据）

| 项 | 结果 |
| --- | --- |
| 网关连接（WS 会话恢复） | ✅ 日志「QQ 网关连接就绪」「会话已恢复」 |
| `im.test` / running / ready | ✅ RPC 实测 `{ok:true}` |
| 实机入站：规范化 + msgId 去重 + 落盘 | ✅ state.json job「hi」 |
| 准入（dm=everyone） | ✅ |
| 未绑定去向 → 中文提示回发 QQ | ✅ 用户端可见 |
| 绑定 workspace → 自动建 agent → 回复发回 QQ | ✅ **用户确认对话正常** |

### 实机调试修复（验收期）
1. 归档绑定轮换幂等键：死 agent 复用导致派发必败
2. 入站不预填 agentId：预填会绕过 prepare 轮换
3. `updateJob` 异步落盘：dispatch/failure 标记此前不写盘
4. 会话错误回复带真实 detail + 失败日志打原始堆栈
5. 幂等返回归档实例时随机键重建一次 + Router 全程日志
6. 多段模型 ID 按首斜杠切分：选完模型显示"未选择"

WebUI 侧两处界面级修复见上节（OptionPicker 滚动、choices 过滤）。可复用经验已整理至 `docs/gotchas.md`（daemon 打包约束 / 斜杠约定与选择器 / agent 绑定生命周期 / 调试工作法）。

---

## Telegram 实机验收记录（2026-11-07，生产 daemon :6767，真实凭据）

| 项 | 结果 |
| --- | --- |
| long-poll 连接建立 | ✅ 插件进程与 `149.154.166.110:443`（api.telegram.org IPv4）ESTABLISHED，getUpdates 轮询静默（无错误即健康） |
| 实机入站：bot 私信 | ✅ 用户 DM「hi」→ normalize → 桥接至绑定 agent 会话（sharedHistory）|
| 双通道汇合同一会话 | ✅ QQ 与 Telegram 消息进同一 agent，各自原生回复 |

### 实机调试修复：出站网络 IPv6 黑洞（核心价值记录）

**症状**：连接创建成功但持续「无法连接 Telegram API（网络错误）」自动重试；同机 `curl https://api.telegram.org` 正常——极易误判为凭据或代码问题。

**根因**（完整证据链）：
1. `api.telegram.org` 双栈（A + AAAA）；WSL2 宿主 **IPv6 路由黑洞**：`curl -6` 超时、`curl -4` 0.9s 通。
2. node v24 域名拨号命中 AAAA 后，happy-eyeballs 竞速 ~400ms 即以 ETIMEDOUT **整体失败、不回退 v4**——`fetch(域名)` 必挂。
3. 鉴别实验序列：`curl -4`/`curl -6` 分家族 → `node net.connect(裸 IP)` 通 → `fetch(IP)` TLS 走完（证书名不符为预期）→ 定位「域名→选址」层，非网络非凭据。

**修复**（`index.server.ts` 引导期两行，进程级覆盖全部渠道）：

```ts
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);
```

仅有 AAAA 的域名仍走 IPv6，无副作用；slack/matrix 等双栈渠道同机部署一并免疫。完整排查顺序沉淀于 `docs/gotchas.md` §5.5。

### 配对渠道自动进入修复（同日）

微信/WhatsApp/企微创建连接后自动拉起扫码配对（二维码直出）；接入表单「扫码配对」行提示改为准确描述。微信 iLink 配对会话已实测：`start()`→`poll()` 返回 `pending` + 二维码 dataURL（30s 长轮询为协议设计）。

---

## 裸 `!m` 优先查询：本机热重载与独立 Pi 验收

用户授权 `reload and push` 后执行；源码为 `local-im` 本地目录安装，Paseo 0.15.4。

| 项 | 结果 / 边界 |
| --- | --- |
| 默认门禁 | 双侧 typecheck；默认测试 130/130、模型命令/桥接/状态恢复定向测试 35/35 |
| package / runtime / redaction / docs-links / diff | 全部通过；链接脚本实际名称为 `scripts/check-docs-links.mjs` |
| 热重载 | `paseo plugin reload paseo-im --json`：enabled=true、status=running；未重启 daemon |
| 插件 RPC 与 Slack 健康 | im.list=12、Pi choices 可用；Slack running/ready=true、lastError=null、im.test=true |
| 独立 Pi 模型与隔离 | 真实 vendor/model 切换读回；同 thread 同 agent、新 thread 保持默认；纯命令 timeline 无 user_message |
| 裸查询优先回复 | 人为持有 `conversation:` 队列 gate；裸 `!m` 通过 `model-query:` 队列读取真实 Pi snapshot，在 gate 释放前 delivery=done，原 thread/reply 引用正确 |
| 清理与发送范围 | 三个自建验收 agent 已归档；recorder channel，无模型生成，无真实 Slack 消息；未改现有 IM 聊天模型 |

验收脚本位于本机 `~/ws/validation/paseo-im-model/verify-plugin.mjs` 与 `verify-live.mjs`。该验收证明热重载健康及真实 Pi 只读/切换能力，不等于真实 Slack 消息端到端、真实模型正在生成时的实机收发验收；生成中优先回发的排序由未释放模型完成 Promise 的离线回归验证。

Agent participation: autonomous (deployment/push authorized by user); model: `nv-infer/azure/openai/gpt-6.1-sol`。

---

## `!m` 切换回执始终先于响应消息：本机热重载与独立 Pi 验收（2026-11-17）

用户授权 `reload push` 后执行；源码为 `local-im` 本地目录安装，Paseo 0.15.4。

| 项 | 结果 / 边界 |
| --- | --- |
| 默认门禁 | 双侧 typecheck；默认测试 131/131、模型命令/桥接/状态恢复定向测试 36/36 |
| package / runtime / redaction / docs-links / diff | 全部通过 |
| 热重载 | `paseo plugin reload paseo-im --json`：enabled=true、status=running；未重启 daemon |
| 插件 RPC 与 Slack 健康 | `verify-plugin.mjs`：im.list=12、Pi choices 可用；Slack running/ready=true、lastError=null、im.test=true |
| 独立 Pi 模型与隔离 | `verify-live.mjs`：真实 vendor/model 切换读回、裸查询优先回复、同 thread 同 agent、新 thread 默认隔离通过；3 个自建验收 agent 已归档；recorder channel，无模型生成，无真实 Slack 消息 |
| `edit`/`stream` 进度回执顺序 | 由 `tests/model-bridge.test.ts` 的 `edit`/`stream` 假传输回归验证 `✅` 切换回执排在 `⏳` 进度占位与原位覆写的响应消息之前；未冒充真实 Slack 消息端到端测试 |

Agent participation: autonomous (deployment/push authorized by user); model: `nv-infer/gcp/google/gemini-4-argon`。
