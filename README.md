# paseo-im

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
![Channels](https://img.shields.io/badge/IM%20channels-12-blue)
![Platform](https://img.shields.io/badge/platform-Paseo-green)

把 12 个 IM 渠道接入 Paseo agent：飞书、微信、钉钉、企业微信智能机器人、企业微信自建应用、QQ、Slack、Telegram、Discord、WhatsApp、iMessage、Matrix。IM 消息进来 → 桥接到绑定的 Paseo agent → 回复以渠道原生形态送回（编辑消息 / 流式卡片 / typing / 分段文本）。

[English](./README.en.md)

参考实现：[dsh-im](https://github.com/xmanrui/dsh-im)（渠道协议事实来源，MIT）与 [paseo-telegram](https://github.com/Daaaaave/paseo-telegram)（插件组织形式模板，MIT）。

## 实机状态

| 渠道 | 状态 | 说明 |
| --- | --- | --- |
| QQ | ✅ 实机验收 | 官方 WS 长连接，断线 RESUME |
| Telegram | ✅ 实机验收 | 长轮询稳定，共享历史会话 |
| 微信 | ✅ 实机验收 | iLink 扫码配对闭环，仅私聊 |
| 其余 9 渠道 | 适配器 + 单测齐备 | 实机联调待凭据 |

通道状态/缺陷修复索引/无人工验收命令集：[docs/status.md](./docs/status.md)。

## 安装

```sh
paseo plugin add /absolute/path/to/paseo-im
```

或从 npm / GitHub 安装（发布为 TS 源码，安装时 `npm ci --omit=dev --ignore-scripts`）。安装后侧栏出现 **IM** 入口。

## 接入渠道

| 渠道 | 凭据 | 进度展示 | 备注 |
| --- | --- | --- | --- |
| Telegram | @BotFather Bot Token | 编辑同一条消息 + typing | 私聊直答、群聊 @/回复触发；topic 支持原生线程 |
| Slack | Bot Token (xoxb) + App Token (xapp)，需 Socket Mode | 阶段正文保留 + 5 秒计时编辑 | 需 `connections:write` 等 scope |
| Discord | Developer Portal Bot Token | 编辑消息 + typing | 需开启 Message Content Intent；群首条 @ 自动建线程 |
| 飞书 | App ID + App Secret（feishu/lark 域） | cardkit 流式卡（无权限时降级直发） | 需 `im:message` 读取与 `im:resource` 上传权限 |
| 钉钉 | Client ID + Client Secret | AI Card 流式 | 需开通机器人能力；sessionWebhook 过期自动回退机器人接口 |
| QQ | AppID + AppSecret | typing | markdown 被拒自动回退纯文本；受被动回复窗口限制 |
| 企业微信（智能机器人） | Bot ID + Secret 或扫码配对 | 官方流式回复 replyStream | — |
| 企业微信自建应用 | corpId / agentId / secret / token / AESKey | 加密应答 + 主动发送 | **需要公网可达的回调基址** |
| WhatsApp | 扫码配对（Baileys 多设备协议） | 编辑消息 + composing + 已读 | 非官方协议，存在封号风险；默认自聊模式可在策略中放宽 |
| 微信 | 扫码登录 + 配对码（iLink 机器人 API） | typing（sendtyping） | 仅私聊；未公开接口，稳定性风险 |
| iMessage | 无凭据（macOS 权限） | 直接最终回复 | 仅 macOS daemon：完全磁盘访问 + Messages 自动化；Linux 显示不支持 |
| Matrix | homeserver + accessToken 或密码 | m.replace 编辑 + typing | E2EE 暂不支持 |

## 消息去向

每个连接选择默认去向，并可按会话覆盖：

- **已有 Paseo 聊天**：消息进同一 agent 与历史（可显式开启多会话共享）。
- **工作区**：每个 IM 会话在工作区新建独立 agent（提供方/模型/模式/思考等级/系统提示词可定制）。

## Slack 阶段性回复与计时

- 模型在本次请求中先输出一段正文、再调用工具或继续下一段正文时，带模型消息 ID 的完整正文会原样保留在同一 Thread，不加“模型：”等前缀；不展示 reasoning、工具输出或无模型 ID 的工具图片投影。
- 当前计时占位原位转为阶段正文，再在后面接一条计时消息；计时每 **5 秒**刷新，仍按原任务起点计算，不因阶段切换归零。最终答案替换最后的计时消息，不会跑到阶段正文上面。
- 不是逐 token 刷屏：还在增长的尾部正文保留到最终完成；短任务也会在收尾前补齐已确认阶段。慢请求跳过重叠 tick，收尾等待在途刷新/阶段轮转。
- 已确认阶段及当前计时消息 ID 持久化，重载后不重发；发送状态不确定时保守停止阶段转发，最终回复仍走原有路径。超时补发在完成时补齐新阶段并去重；后台任务自动续跑保持原有最终结果回发，不另加阶段计时器。

## Thread 内切换模型与推理强度 / 首条消息切换 Provider

在消息**第一行**发送 `!m 关键词 [effort]` 或 `!m effort`（采用原生推理强度等级：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，按目标模型支持列表校验），可仅切换模型/推理强度，也可从第二行开始附正文：

```text
!m 4.1 local high
帮我分析这个问题。
```

- **新 thread 首条消息**支持跨可用 provider 选择模型并同时指定推理强度（如在默认 Antigravity 工作区中发送 `!m pi terra high` 直接创建 `pi` 会话，也可附第二行正文）；按模型 ID、provider 与显示名称做不区分大小写的分词包含匹配，完整 `modelId` 或 `provider/modelId` 优先精确匹配。
- 裸 `!m` 只读打印当前模型（若已设置/解析推理强度则一并显示`（推理：<level>）`），走独立查询队列，不等正在生成的模型回答或已排队的模型切换；返回查询时的实际模型，而非尚未执行的切换目标。新 thread 尚未创建 agent 时显示它将使用的默认模型与默认推理强度，不创建 agent。也可查询已有/共享聊天；查询时不要附正文。
- 唯一匹配且目标模型支持所选推理强度才切换；多个候选列出最多 10 个，不支持的等级列出该模型原生可选等级，零匹配/失败不会把正文发给旧模型。
- 成功后在原 thread 告知切换结果（`✅ 已切换模型：<modelId>`、`✅ 已切换模型：<modelId>（推理：<effort>）` 或 `✅ 已切换推理强度：<effort>`；跨 provider 或非 Pi 创建时模型带 `<provider>/`），再发送正文。无正文不触发模型生成。当前 thread 的后续消息沿用新模型与推理强度，新 thread 仍按工作区默认配置创建。
- **已有会话**切换模型仍仅支持在**工作区自动创建、当前 thread 独占的 Pi agent**内热切换；已有/共享聊天或已有非 Pi 会话拒绝跨 provider / 热切换模型，避免影响其他 thread 或破坏上下文。仅切换推理强度（`!m <effort>`）支持在工作区创建的独占会话上按当前模型原生选项切换。无 thread 的渠道按其 IM 会话范围生效。
- 带参数的 `!m`（含 `!m <effort>`）与普通消息共用队列；正在执行的任务不被中断，轮到这条消息才切换。若前一任务等待权限/回答，请先在 Paseo 中处理。重载后使用持久化的完整模型 ID 与推理强度，不重新模糊猜测；裸 `!m` 的查询恢复与模型任务分开，不覆盖未完成的模型回复。
- 切换保留同一 agent 和历史，不改工作区默认配置；未显式指定 `<effort>` 时不额外修改当前会话已有推理强度。渠道原有 @/回复及访问策略仍然生效。
- **设置新会话默认模型 / 推理强度**：操作员（operator）单独发送 `!m <关键词> default`、`!m <关键词> <effort> default` 或 `!m <effort> default`（例如 `!m 4.1 local high default`）。仅更新本 IM 连接的默认 Pi 工作区配置，保存后从下一次按默认路由创建 agent 时生效；已有会话、显式绑定的路由和 Paseo / Pi 全局默认不变。此命令不接受正文，也不会创建 agent 或触发生成。想核对新默认配置，可在尚未创建 agent 的新 thread 发送裸 `!m`。
- **Pi 扩展（与 IM 无关的 Paseo / Pi 会话）**：`server/pi-model-extension.ts` 复用同一套 `!m` 解析、原生推理等级校验与切换提示；软链到 `~/.pi/agent/extensions/` 或加入 `~/.pi/agent/settings.json` 的 `extensions` 后，在 Paseo Web/App/CLI 的 Pi 会话中同样支持首行 `!m` 查询（含当前推理强度）、`!m <关键词> [effort]`、`!m <effort>` 纯切换与带正文当轮切换。

## 访问与安全

- 私聊：所有人 或 名单用户（用户 ID 名单，按渠道 sender id 形态）。
- 群聊触发：@/回复 或 全部消息；请求权限：名单 / 群管理员 / 全员。
- 群接入：自动接入 或 审批后生效（设置页审批、可移出）。
- 机密（token/secret）存 `$PASEO_HOME/plugin-data/paseo-im/secrets/<id>.json`（0600）；连接配置不含机密，写入带乐观锁。
- 派发防重放：每条消息生成确定性 id，恢复后在 agent 时间线回查，绝不重复发送。
- 超时补发：等待超时后任务继续，完成结果补发回原会话（明确失败最多三次，结果不明确不重试）。
- agent 提问（clarification）转发到 IM，回复选项序号即可代答。

## 通用设置

图片输入限制（原图上限/模型单张/总量/张数）、附件保留时长、忙时行为（排队/插话）、结果补发等待窗口。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/status.md](./docs/status.md) | 当前状态手册：通道状态、缺陷修复索引（commit 对照）、无人工验收命令集、待办 |
| [docs/gotchas.md](./docs/gotchas.md) | 踩坑/经验/调试知识库（九节：运行时约束、协议坑、端差异、取证法、重载恢复） |
| [docs/channel-test-matrix.md](./docs/channel-test-matrix.md) | 12 渠道 × 11 类无凭证可测项穷举矩阵 |
| [docs/design.md](./docs/design.md) | 架构设计 |
| [docs/webui-acceptance.md](./docs/webui-acceptance.md) | WebUI 与实机验收记录 |

## 运维维护

[`maintenance/`](./maintenance/README.md) 是独立于插件运行时的维护工具分类，目前包含 Slack dm 闲置 agent 定时归档。安装插件不会自动启用 cron；部署与安全边界见目录说明。

## 参与共建

人类与 agent 贡献者同样欢迎：

- [CONTRIBUTING.md](./CONTRIBUTING.md)：环境搭建、门禁、commit 规范、PR 检查清单、维护约定
- [AGENTS.md](./AGENTS.md)：agent 协作者操作约定（门禁铁律 / 边界 / 知识回路 / 协作边界 / 披露）
- [SECURITY.md](./SECURITY.md)：漏洞私下报告渠道
- [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)：行为准则
- agent 参与的 PR 需按模板披露参与程度与模型（Harness Model 格式）

## 开发

```sh
npm install
npm run typecheck   # server + client 两套 tsconfig
npm test            # Slack 适配器 + 相关共享逻辑 + Slack dm 归档测试
npm run test:all    # 可选：全部渠道及维护测试（Node 22.18+）
npm run check:package
npm run check:runtime
paseo plugin install /absolute/path/to/paseo-im   # 或本地开发 reload
```

目录结构：`server/channels/<channel>/` 每渠道适配器（transport + normalize + send + 配对）；`server/` 桥接引擎（policy/routing/queue/progress/questions/deferred/bridge/manager）；`shared/` 契约（模型/配置/RPC，client+server 共用）；`client/` 设置界面（RN 原语）；`tests/` node:test 单测（全部注入假传输，无真实网络）。

## 许可

MIT，详见 [LICENSE](./LICENSE)。第三方项目归属与依赖协议核对见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。渠道协议事实移植自 xmanrui/dsh-im（MIT），文件头已注明出处。微信/iMessage 通道使用未公开或非官方协议，存在稳定性与账号风险，使用即代表知晓并自行承担。
