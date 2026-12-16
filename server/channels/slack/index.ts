/** Slack adapter: Socket Mode inbound, Web API outbound.
 * Protocol facts ported from xmanrui/dsh-im (MIT).
 *
 * - 启动：校验 xoxb-/xapp- 凭据 → auth.test 身份核对（team_id/user_id）→
 *   apps.connections.open 获取 wss 地址 → 裸 ws 连接等待 hello；瞬时错误走
 *   ctx.onError + [1,3,5,10,30]s 退避重连，直到 ctx.signal abort。
 * - envelope：type=events_api 处理 payload（event_callback），interactive
 *   处理 Dashboard 按钮/模型选择并 ACK，slash_commands 仅 ACK，disconnect → close(4000) 触发重连。
 * - 发送：chat.postMessage（mrkdwn 渲染、fence-aware 分块 11000、markdown
 *   被拒时回退纯文本）；进度 chat.startStream/appendStream/stopStream，
 *   不可用时回退占位消息 + chat.update；上传走三步 API。 */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { CHANNEL_SPECS } from "../../../shared/channels.ts";
import type { Connection } from "../../../shared/config.ts";
import { UserFacingError } from "../../../shared/errors.ts";
import type {
  ChannelCapabilities,
  ChannelId,
  NormalizedMessage,
  OutboundMedia,
  OutboundText,
  SendResult,
} from "../../../shared/model.ts";
import { sleep, WriteChain } from "../../files.ts";
import { defaultConfigure, requireFields } from "../configure.ts";
import type {
  AdapterContext,
  AdapterModelSummary,
  ChannelAdapter,
  ChannelDefinition,
  ConfiguredFields,
  TaskStepUpdate,
  TaskStreamHandle,
} from "../types.ts";
import {
  createFileDownloader,
  createRestClient,
  createUploader,
  SlackApiError,
  socketEventData,
  validateHttpsFileUrl,
  validateSocketUrl,
  type SlackDeps,
  type SlackSocketLike,
} from "./api.ts";
import { splitMrkdwnChunks, toMrkdwn, toPlain } from "./markdown.ts";
import { decodeSlackText, hasBotMention, normalizeEvent } from "./normalize.ts";
import {
  slackEventPayloadSchema,
  slackHistorySchema,
  slackInteractivePayloadSchema,
  slackSocketEnvelopeSchema,
  type SlackEvent,
  type SlackRestResponse,
} from "./schema.ts";
import {
  ACTIVE_THREAD_CAP,
  loadSlackState,
  OWN_MESSAGE_CAP,
  saveSlackState,
  SEEN_EVENT_CAP,
  type SlackState,
} from "./state.ts";

export type SlackConnection = Extract<Connection, { channel: "slack" }>;

const RECONNECT_DELAYS_MS = [1_000, 3_000, 5_000, 10_000, 30_000];
const HELLO_TIMEOUT_MS = 20_000;
/** chat.postMessage 上限 38k；chunk 11000 留足余量并便于进度原位替换。 */
const MAX_CHUNK_CHARS = 11_000;
const STREAM_PLACEHOLDER = "…";
const TASK_FALLBACK_PLACEHOLDER = "⏳ 正在处理…";
/** Slack 单条流硬上限 10 分钟；8.5 分钟主动切流避免被系统强制标红 error。 */
export const SLACK_TASK_STREAM_MAX_AGE_MS = 8.5 * 60_000;
/** Slack Plan Block 单卡最多 50 个 task；48 个时主动切流留出余量。 */
export const SLACK_TASK_STREAM_MAX_TASKS = 48;
/** Token 失效类 provider code → 可执行的中文提示。 */
const BOT_TOKEN_ERROR_CODES = ["invalid_auth", "not_authed", "token_revoked", "account_inactive"];
const APP_TOKEN_ERROR_CODES = ["invalid_auth", "not_authed", "token_revoked", "account_inactive"];
/** chat.*Stream 在该渠道/套餐不可用的 provider code → 回退 chat.update。 */
const STREAM_UNAVAILABLE_CODES = [
  "method_not_supported_for_channel_type",
  "channel_type_not_supported",
  "deprecated_endpoint",
  "missing_scope",
  "feature_not_enabled",
  "not_allowed",
  "invalid_thread_ts",
  "missing_argument",
  "invalid_arguments",
  "missing_recipient_team_id",
  "missing_recipient_user_id",
];
/** markdown 渲染被 Slack 拒绝的 provider code → 重发纯文本。 */
const MARKDOWN_REJECTION_CODES = ["invalid_blocks", "invalid_blocks_format", "invalid_markdown"];
const DASHBOARD_ACTION_REFRESH = "paseo_dashboard_refresh";
const DASHBOARD_ACTION_SET_DEFAULT = "paseo_dashboard_set_default_model";
const DASHBOARD_REPOST_CODES = ["message_not_found", "cant_update_message", "edit_window_closed"];

const SLACK_CAPABILITIES: ChannelCapabilities = {
  progress: "edit",
  markdown: "custom",
  uploadImage: true,
  uploadFile: true,
  reactions: true,
  typing: false,
  maxChunkChars: MAX_CHUNK_CHARS,
  threads: true,
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function escapeSlackMrkdwn(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeInlineCode(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/`/g, "'");
}

function escapeBoldText(value: string): string {
  return escapeSlackMrkdwn(value).replace(/\*/g, "·");
}

function sanitizeCodeCell(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim();
}

function displayWidth(value: string): number {
  let width = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0xff ? 2 : 1;
  }
  return width;
}

function padEndWidth(value: string, targetWidth: number): string {
  const gap = targetWidth - displayWidth(value);
  return gap > 0 ? `${value}${" ".repeat(gap)}` : value;
}

function padStartWidth(value: string, targetWidth: number): string {
  const gap = targetWidth - displayWidth(value);
  return gap > 0 ? `${" ".repeat(gap)}${value}` : value;
}

function formatOutputPrice(price?: number): string {
  if (price === undefined || !Number.isFinite(price) || price < 0) return "-";
  const roundedTwo = Math.round(price * 100);
  if (Math.abs(price * 100 - roundedTwo) < 1e-6) {
    return `$${(roundedTwo / 100).toFixed(2)}/M`;
  }
  const fixed = Number(price.toFixed(4)).toString();
  return `$${fixed}/M`;
}

const MAX_HOME_SECTION_CHARS = 2_600;
const MAX_HOME_BLOCKS = 96;
const MAX_MESSAGE_BLOCKS = 45;

type DashboardCommand = "bind" | "unbind" | "refresh";

function parseDashboardCommand(rawText: string): DashboardCommand | null {
  const stripped = rawText.replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/gi, " ").trim();
  if (/^!refresh$/i.test(stripped)) return "refresh";
  const match = /^!dashboard(?:\s+([a-z]+))?$/i.exec(stripped);
  if (!match) return null;
  const sub = (match[1] ?? "bind").toLowerCase();
  if (sub === "bind" || sub === "on") return "bind";
  if (sub === "unbind" || sub === "off") return "unbind";
  if (sub === "refresh") return "refresh";
  return null;
}

function formatTimeHms(timestampMs: number): string {
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatDefaultSummary(summary: AdapterModelSummary): { heading: string; body: string } {
  const heading =
    summary.targetKind === "agent"
      ? "*默认模型（当前绑定会话）*"
      : summary.targetKind === "workspace"
        ? "*默认模型（新会话）*"
        : "*默认模型*";
  const defaultMeta = findDefaultModelMeta(summary);
  let body = "_尚未配置消息去向，请在 Paseo → IM 中选择工作区或会话。_";
  if (summary.defaultModel) {
    const tokens = [defaultMeta.label ? `⭐ *${escapeBoldText(defaultMeta.label)}*` : "⭐"];
    if (defaultMeta.outputPrice !== undefined) {
      tokens.push(`\`输出 ${formatOutputPrice(defaultMeta.outputPrice)}\``);
    }
    tokens.push(`\`${escapeInlineCode(summary.defaultModel)}\``);
    body = tokens.join("   ");
  }
  return { heading, body };
}

function pushModelOverviewBlocks(
  blocks: Record<string, unknown>[],
  summary: AdapterModelSummary,
  maxBlocks: number,
): void {
  let truncated = false;
  if (!summary.providers.length) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*可用模型*\n_暂无可用模型_",
      },
    });
  } else {
    for (const provider of summary.providers) {
      if (!pushProviderTableSections(blocks, provider, summary.defaultModel, maxBlocks)) {
        truncated = true;
        break;
      }
    }
  }
  if (truncated) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "_模型较多，已截断部分展示。_" }],
    });
  }
}

function fallbackModelSummary(config: SlackConnection): AdapterModelSummary {
  if (config.target?.kind === "workspace") {
    const configuredThinking = config.target.profile.thinkingOptionId ?? null;
    return {
      defaultModel: config.target.profile.provider,
      defaultThinkingOptionId: configuredThinking,
      thinkingSource: configuredThinking ? "configured" : null,
      targetKind: "workspace",
      providers: [],
    };
  }
  return {
    defaultModel: null,
    defaultThinkingOptionId: null,
    thinkingSource: null,
    targetKind: config.target?.kind ?? null,
    providers: [],
  };
}

function findDefaultModelMeta(
  summary: AdapterModelSummary,
): { label: string | null; outputPrice?: number } {
  if (!summary.defaultModel) return { label: null };
  for (const provider of summary.providers) {
    for (const model of provider.models) {
      if (`${provider.id}/${model.id}` === summary.defaultModel) {
        return {
          label: model.label && model.label !== model.id ? model.label : null,
          outputPrice: model.outputPrice,
        };
      }
    }
  }
  return { label: null };
}

function pushProviderTableSections(
  blocks: Record<string, unknown>[],
  provider: AdapterModelSummary["providers"][number],
  defaultModel: string | null,
  maxBlocks = MAX_HOME_BLOCKS,
): boolean {
  const rows = provider.models.map((model) => {
    const spec = `${provider.id}/${model.id}`;
    return {
      isDefault: defaultModel === spec,
      name: sanitizeCodeCell(model.label || model.id),
      price: formatOutputPrice(model.outputPrice),
      id: sanitizeCodeCell(model.id),
    };
  });
  const nameWidth = Math.max("MODEL".length, ...rows.map((row) => displayWidth(row.name)));
  const priceWidth = Math.max("OUTPUT".length, ...rows.map((row) => displayWidth(row.price)));
  const idWidth = Math.min(36, Math.max("ID".length, ...rows.map((row) => displayWidth(row.id))));
  const tableHeader = [
    `  ${padEndWidth("MODEL", nameWidth)}  ${padStartWidth("OUTPUT", priceWidth)}  ID`,
    `  ${"-".repeat(nameWidth)}  ${"-".repeat(priceWidth)}  ${"-".repeat(idWidth)}`,
  ];
  const hasDefault = rows.some((row) => row.isDefault);
  const titleLine = `*${escapeBoldText(provider.label)}*  \`${escapeInlineCode(provider.id)}\`  ·  ${provider.models.length} 个模型${hasDefault ? "  ·  * 为当前默认" : ""}`;
  const formattedRows = rows.map(
    (row) =>
      `${row.isDefault ? "* " : "  "}${padEndWidth(row.name, nameWidth)}  ${padStartWidth(row.price, priceWidth)}  ${row.id}`,
  );

  let chunkLines: string[] = [];
  let firstChunk = true;
  const flushChunk = (): boolean => {
    if (!chunkLines.length) return true;
    if (blocks.length >= maxBlocks) return false;
    const prefix = firstChunk ? `${titleLine}\n` : `${titleLine}（续）\n`;
    const body = `${prefix}\`\`\`\n${[...tableHeader, ...chunkLines].join("\n")}\n\`\`\``;
    blocks.push({ type: "section", text: { type: "mrkdwn", text: body } });
    chunkLines = [];
    firstChunk = false;
    return true;
  };

  for (const rowLine of formattedRows) {
    const prefix = firstChunk ? `${titleLine}\n` : `${titleLine}（续）\n`;
    const candidate = `${prefix}\`\`\`\n${[...tableHeader, ...chunkLines, rowLine].join("\n")}\n\`\`\``;
    if (candidate.length > MAX_HOME_SECTION_CHARS && chunkLines.length > 0) {
      if (!flushChunk()) return false;
    }
    chunkLines.push(rowLine);
  }
  return flushChunk();
}

function buildHomeTabView(
  userId: string,
  connectionName: string,
  teamId: string,
  summary: AdapterModelSummary,
): Record<string, unknown> {
  const safeName = escapeBoldText(connectionName.trim() || "Slack");
  const infoParts = [`👋 <@${userId}>`, `连接：*${safeName}*`];
  if (teamId && teamId !== "__pending__") {
    infoParts.push(`工作区：\`${escapeInlineCode(teamId)}\``);
  }
  infoParts.push("输出价格单位：USD / 1M tokens");

  const { heading: defaultHeading, body: defaultBody } = formatDefaultSummary(summary);

  const blocks: Record<string, unknown>[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: "✨ Paseo IM · 模型概览",
        emoji: true,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${defaultHeading}\n${defaultBody}`,
      },
    },
    { type: "divider" },
  ];

  pushModelOverviewBlocks(blocks, summary, MAX_HOME_BLOCKS);

  blocks.push(
    { type: "divider" },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "💡 `!m` 查当前模型与推理  ·  `!m 关键词 [effort]` / `!m effort` 切换  ·  `!m [关键词] [effort] default` 设为默认",
        },
        {
          type: "mrkdwn",
          text: infoParts.join("  ·  "),
        },
      ],
    },
  );

  return {
    type: "home",
    blocks,
  };
}

function buildDashboardPiSelect(
  summary: AdapterModelSummary,
): Record<string, unknown> | null {
  if (summary.targetKind !== "workspace" || !summary.defaultModel?.startsWith("pi/")) {
    return null;
  }
  const piProvider = summary.providers.find((provider) => provider.id === "pi");
  if (!piProvider) return null;
  const options = piProvider.models
    .filter((model) => model.id.length > 0 && model.id.length <= 75)
    .slice(0, 100)
    .map((model) => {
      const priceSuffix =
        model.outputPrice !== undefined ? ` (${formatOutputPrice(model.outputPrice)})` : "";
      const label = `${model.label || model.id}${priceSuffix}`.slice(0, 75);
      return {
        text: { type: "plain_text", text: label, emoji: false },
        value: model.id,
      };
    });
  if (!options.length) return null;
  const currentId = summary.defaultModel.slice("pi/".length);
  const initialOption = options.find((option) => option.value === currentId);
  return {
    type: "static_select",
    action_id: DASHBOARD_ACTION_SET_DEFAULT,
    placeholder: { type: "plain_text", text: "切换默认模型..." },
    options,
    ...(initialOption ? { initial_option: initialOption } : {}),
  };
}

function tableText(
  text: string,
  style?: { bold?: boolean; code?: boolean; italic?: boolean },
): Record<string, unknown> {
  return {
    type: "text",
    text: text.length > 0 ? text : " ",
    ...(style && (style.bold || style.code || style.italic) ? { style } : {}),
  };
}

function tableRichCell(elements: Record<string, unknown>[]): Record<string, unknown> {
  return {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements }],
  };
}

function tableRawCell(text: string): Record<string, unknown> {
  const cleaned = text.replace(/[\r\n]+/g, " ").trim();
  return {
    type: "raw_text",
    text: cleaned || "-",
  };
}

function buildDashboardSummaryTable(summary: AdapterModelSummary): Record<string, unknown> {
  const defaultMeta = findDefaultModelMeta(summary);
  const modelHeading =
    summary.targetKind === "agent"
      ? "默认模型 (会话)"
      : summary.targetKind === "workspace"
        ? "默认模型 (新会话)"
        : "默认模型";
  const modelCell = summary.defaultModel
    ? tableRichCell([
        ...(defaultMeta.label
          ? [tableText(`⭐ ${defaultMeta.label}`, { bold: true }), tableText(" ("), tableText(summary.defaultModel, { code: true }), tableText(")")]
          : [tableText("⭐ "), tableText(summary.defaultModel, { code: true })]),
      ])
    : tableRichCell([tableText("尚未配置消息去向", { italic: true })]);

  const reasoningSuffix =
    summary.thinkingSource === "configured"
      ? " (已指定)"
      : summary.thinkingSource === "model"
        ? " (模型默认)"
        : summary.thinkingSource === "agent"
          ? " (会话当前)"
          : "";
  const reasoningCell = summary.defaultThinkingOptionId
    ? tableRichCell([
        tableText(summary.defaultThinkingOptionId, { code: true }),
        ...(reasoningSuffix ? [tableText(reasoningSuffix, { italic: true })] : []),
      ])
    : tableRawCell("-");

  const priceCell =
    defaultMeta.outputPrice !== undefined
      ? tableRichCell([tableText(formatOutputPrice(defaultMeta.outputPrice), { code: true })])
      : tableRawCell("-");

  const totalModels = summary.providers.reduce((sum, provider) => sum + provider.models.length, 0);
  let modelsCell: Record<string, unknown>;
  if (!summary.providers.length) {
    modelsCell = tableRichCell([tableText("暂无可用模型", { italic: true })]);
  } else {
    const elements: Record<string, unknown>[] = [];
    summary.providers.forEach((provider, index) => {
      if (index > 0) elements.push(tableText(" · "));
      elements.push(
        tableText(provider.label || provider.id, { code: true }),
        tableText(` (${provider.models.length})`),
      );
    });
    elements.push(tableText(` · 共 ${totalModels} 个`));
    modelsCell = tableRichCell(elements);
  }

  return {
    type: "table",
    column_settings: [{ is_wrapped: false }, { is_wrapped: true }],
    rows: [
      [tableRichCell([tableText("项目", { bold: true })]), tableRichCell([tableText("当前值", { bold: true })])],
      [tableRawCell(modelHeading), modelCell],
      [tableRawCell("Reasoning Effort"), reasoningCell],
      [tableRawCell("输出单价"), priceCell],
      [tableRawCell("可用模型"), modelsCell],
    ],
  };
}

function buildDashboardMessagePayload(
  connectionName: string,
  teamId: string,
  summary: AdapterModelSummary,
  updatedAtMs: number,
  canSwitchDefault: boolean,
): { text: string; blocks: Record<string, unknown>[] } {
  const safeName = escapeBoldText(connectionName.trim() || "Slack");
  const statusLine = `🟢 *${safeName}*   \`在线\`   ·   \`${formatTimeHms(updatedAtMs)}\`${
    teamId && teamId !== "__pending__" ? `   ·   工作区 \`${escapeInlineCode(teamId)}\`` : ""
  }`;

  const actionElements: Record<string, unknown>[] = [
    {
      type: "button",
      action_id: DASHBOARD_ACTION_REFRESH,
      text: { type: "plain_text", text: "🔄 刷新", emoji: true },
      value: "refresh",
    },
  ];
  const select = canSwitchDefault ? buildDashboardPiSelect(summary) : null;
  if (select) actionElements.push(select);

  const blocks: Record<string, unknown>[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: statusLine,
      },
    },
    buildDashboardSummaryTable(summary),
    { type: "actions", elements: actionElements },
    { type: "divider" },
  ];

  const fallbackText = `${connectionName.trim() || "Slack"} · ${summary.defaultModel ?? "未配置默认模型"}`;
  return { text: fallbackText, blocks };
}

const MAX_TABLE_ROWS = 100;
const MAX_TABLE_CHARS = 9_200;

function buildDashboardThreadReplyPayload(
  connectionName: string,
  summary: AdapterModelSummary,
  updatedAtMs: number,
): { text: string; blocks: Record<string, unknown>[] } {
  const safeName = escapeBoldText(connectionName.trim() || "Slack");
  const totalModels = summary.providers.reduce((sum, provider) => sum + provider.models.length, 0);
  const blocks: Record<string, unknown>[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${safeName} · 可用模型全量列表*（${summary.providers.length} 个 Provider · 共 ${totalModels} 个模型）`,
      },
    },
  ];

  let truncated = false;
  if (!summary.providers.length) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: "_暂无可用模型_" },
    });
  } else {
    const headerRow = [
      tableRichCell([tableText("Provider", { bold: true })]),
      tableRichCell([tableText("模型", { bold: true })]),
      tableRichCell([tableText("默认 Reasoning", { bold: true })]),
      tableRichCell([tableText("输出价", { bold: true })]),
      tableRichCell([tableText("模型 ID", { bold: true })]),
    ];
    const rows: Record<string, unknown>[][] = [headerRow];
    let charCount = "Provider模型默认 Reasoning输出价模型 ID".length;

    outer: for (const provider of summary.providers) {
      for (const model of provider.models) {
        if (rows.length >= MAX_TABLE_ROWS) {
          truncated = true;
          break outer;
        }
        const spec = `${provider.id}/${model.id}`;
        const isDefault = summary.defaultModel === spec;
        const name = (model.label || model.id).replace(/[\r\n]+/g, " ").trim() || model.id;
        const displayName = isDefault ? `⭐ ${name}` : name;
        const reasoning = model.defaultThinkingOptionId ?? "-";
        const price = formatOutputPrice(model.outputPrice);
        const rowChars =
          provider.id.length + displayName.length + reasoning.length + price.length + model.id.length;
        if (charCount + rowChars > MAX_TABLE_CHARS && rows.length > 1) {
          truncated = true;
          break outer;
        }
        charCount += rowChars;
        rows.push([
          tableRichCell([tableText(provider.id, { code: true })]),
          isDefault
            ? tableRichCell([tableText(displayName, { bold: true })])
            : tableRawCell(displayName),
          model.defaultThinkingOptionId
            ? tableRichCell([tableText(reasoning, { code: true })])
            : tableRawCell("-"),
          model.outputPrice !== undefined
            ? tableRichCell([tableText(price, { code: true })])
            : tableRawCell("-"),
          tableRichCell([tableText(model.id, { code: true })]),
        ]);
      }
    }

    blocks.push({
      type: "table",
      column_settings: [
        { is_wrapped: false },
        { is_wrapped: true },
        { is_wrapped: false },
        { align: "right", is_wrapped: false },
        { is_wrapped: true },
      ],
      rows,
    });
  }

  if (truncated) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "_模型数量超过单表上限，已截断部分展示。_" }],
    });
  }

  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: "💡 频道发 `!refresh` 广播刷新全部卡片  ·  点击主卡按钮刷新当前卡片",
      },
      {
        type: "mrkdwn",
        text: "💬 对话中发 `!m` 查当前模型与推理  ·  `!m 关键词 [effort]` / `!m effort` 切换  ·  `!m [关键词] [effort] default` 设为默认",
      },
      {
        type: "mrkdwn",
        text: `⚙️ \`@机器人 !dashboard bind\` / \`unbind\` 绑定或解绑  ·  输出价格单位：USD / 1M tokens  ·  更新于 \`${formatTimeHms(updatedAtMs)}\``,
      },
    ],
  });

  return {
    text: `${connectionName.trim() || "Slack"} 可用模型全量列表（${totalModels}）`,
    blocks,
  };
}

interface ActiveStream {
  channel: string;
  threadId?: string;
  /** startStream 不可用：append/finish 走 chat.update。 */
  fallback: boolean;
  /** 已通过 appendStream 发送的前缀（增量与 finish 校验用）。 */
  appended: string;
  /** append 出错后置位：finish 直接用 chat.update 覆盖最终文本。 */
  broken: boolean;
}

interface ActiveTaskStream {
  channel: string;
  threadId?: string;
  recipientUserId?: string;
  currentTs: string;
  startedAt: number;
  fallback: boolean;
  broken: boolean;
  lastTitle: string;
  lastFallbackText: string;
  taskIds: Set<string>;
  taskSnapshots: Map<string, string>;
}

function serializeTaskStep(task: TaskStepUpdate): string {
  return JSON.stringify([task.title, task.status, task.details ?? "", task.output ?? ""]);
}

function toTaskUpdateChunk(task: TaskStepUpdate): Record<string, unknown> {
  return {
    type: "task_update",
    id: task.id,
    title: task.title,
    status: task.status,
    ...(task.details ? { details: task.details } : {}),
    ...(task.output ? { output: task.output } : {}),
  };
}

function normalizeEmojiName(emoji: string): string {
  return emoji.trim().replace(/^:+|:+$/g, "");
}

export class SlackAdapter implements ChannelAdapter {
  readonly channel: ChannelId = "slack";
  readonly capabilities = SLACK_CAPABILITIES;
  readonly remembersOwnMessages = true;

  readonly #ctx: AdapterContext<SlackConnection>;
  readonly #deps: SlackDeps;
  readonly #abort = new AbortController();
  readonly #signal: AbortSignal;
  readonly #stateChain = new WriteChain();
  readonly #dashboardChain = new WriteChain();
  #state: SlackState = { seenEventIds: [], ownMessageTs: [], activeThreads: [] };
  #generation = 0;
  #stopped = false;
  #started = false;
  #socket: SlackSocketLike | null = null;
  #appId: string | null = null;
  #ready = deferred<void>();
  #stoppedGate = deferred<void>();
  #teamId = "";
  #botUserId = "";
  #botId = "";
  #dashboardChannelId: string | undefined;
  #streams = new Map<string, ActiveStream>();
  #taskStreams = new Map<string, ActiveTaskStream>();

  constructor(ctx: AdapterContext<SlackConnection>, deps: SlackDeps) {
    this.#ctx = ctx;
    this.#deps = deps;
    this.#signal = AbortSignal.any([ctx.signal, this.#abort.signal]);
    this.#teamId = ctx.config.teamId;
    this.#botUserId = ctx.config.botUserId;
    this.#dashboardChannelId = ctx.config.dashboardChannelId;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    try {
      await this.#start();
    } catch (error) {
      this.#started = false;
      throw error;
    }
  }

  async #start(): Promise<void> {
    // 凭据格式校验（不触网，给可执行的中文提示）
    const botToken = (this.#ctx.secrets.botToken ?? "").trim();
    const appToken = (this.#ctx.secrets.appToken ?? "").trim();
    if (!botToken) {
      throw new UserFacingError(
        "Slack Bot Token 缺失，请在连接设置中填写以 xoxb- 开头的 Bot User OAuth Token。",
      );
    }
    if (!appToken) {
      throw new UserFacingError(
        "Slack App Token 缺失，请在连接设置中填写以 xapp- 开头的 App-Level Token。",
      );
    }
    if (!botToken.startsWith("xoxb-")) {
      throw new UserFacingError(
        "Slack Bot Token 应以 xoxb- 开头，请到应用后台 OAuth & Permissions 页面复制 Bot User OAuth Token。",
      );
    }
    if (!appToken.startsWith("xapp-")) {
      throw new UserFacingError(
        "Slack App Token 应以 xapp- 开头，请到应用后台 Basic Information → App-Level Tokens 生成（需勾选 connections:write）。",
      );
    }

    this.#state = await loadSlackState(this.#statePath());

    // auth.test 核对 team_id/user_id；瞬时错误退避重试
    await this.#verifyIdentity();

    void this.#connectLoop().catch(() => {});
    await this.#ready.promise;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#generation += 1;
    this.#abort.abort(new Error("Slack 适配器已停止"));
    this.#closeSocket();
    this.#streams.clear();
    this.#taskStreams.clear();
    this.#stoppedGate.resolve();
    // start() might not have reached the readiness await yet (or ever run).
    void this.#ready.promise.catch(() => {});
    this.#ready.reject(new Error("Slack 适配器已停止"));
    // 停止前把 seen/own 状态落盘，保证重启后去重仍生效
    try {
      await this.#stateChain.run(() => saveSlackState(this.#statePath(), this.#state));
    } catch (error) {
      this.#ctx.log("warn", `Slack 停止时状态落盘失败：${(error as Error).message}`);
    }
  }

  async #verifyIdentity(): Promise<void> {
    let attempt = 0;
    for (;;) {
      if (this.#isStopped()) throw new Error("Slack 适配器已停止");
      try {
        const identity = await this.#deps.rest("auth.test", {});
        const teamId = asText(identity.team_id);
        const userId = asText(identity.user_id);
        const botId = asText(identity.bot_id) ?? "";
        if (!teamId || !userId) {
          throw new UserFacingError(
            "Slack auth.test 没有返回 team_id/user_id，请确认填写的是 Bot User OAuth Token（xoxb-）。",
          );
        }
        if (
          this.#ctx.config.teamId === "__pending__" ||
          this.#ctx.config.botUserId === "__pending__"
        ) {
          this.#teamId = teamId;
          this.#botUserId = userId;
          this.#botId = botId;
          await this.#ctx.updateConfig?.({ teamId, botUserId: userId });
          return;
        }
        if (teamId !== this.#ctx.config.teamId || userId !== this.#ctx.config.botUserId) {
          throw new UserFacingError(
            `Slack 机器人身份与连接配置不一致：auth.test 返回 team_id=${teamId} user_id=${userId}，` +
              `连接配置为 teamId=${this.#ctx.config.teamId} botUserId=${this.#ctx.config.botUserId}，请用该 Token 重新创建连接。`,
          );
        }
        this.#teamId = teamId;
        this.#botUserId = userId;
        this.#botId = botId;
        return;
      } catch (error) {
        if (this.#isStopped() || error instanceof UserFacingError) throw error;
        if (error instanceof SlackApiError && BOT_TOKEN_ERROR_CODES.includes(error.providerCode)) {
          throw new UserFacingError(
            "Slack Bot Token 无效或已被撤销，请到应用后台重新生成 Bot User OAuth Token 并更新连接。",
          );
        }
        this.#ctx.onError(asError(error));
        await this.#backoffSleep(attempt);
        attempt += 1;
      }
    }
  }

  async #connectLoop(): Promise<void> {
    let attempt = 0;
    while (!this.#isStopped()) {
      const generation = ++this.#generation;
      const ready = deferred<void>();
      const closed = deferred<void>();
      let socket: SlackSocketLike | null = null;
      try {
        const connection = await this.#deps.rest("apps.connections.open", {});
        try {
          socket = this.#deps.openSocket(validateSocketUrl(connection.url));
        } catch (error) {
          throw new UserFacingError(
            "Slack 无法建立 Socket Mode 连接，请确认应用已开启 Socket Mode、App Token 以 xapp- 开头且具有 connections:write 权限。",
            { cause: error },
          );
        }
        this.#socket = socket;
        const hello = { seen: false };
        this.#wireSocket(socket, generation, ready, closed, {
          markHello: () => {
            hello.seen = true;
          },
          hasHello: () => hello.seen,
        });

        const timeout = setTimeout(
          () => ready.reject(new Error("Slack Socket Mode 连接超时：未在限定时间内收到 hello")),
          HELLO_TIMEOUT_MS,
        );
        timeout.unref?.();
        try {
          await ready.promise;
        } finally {
          clearTimeout(timeout);
        }

        attempt = 0;
        this.#ready.resolve();
        void this.refreshDashboard().catch(() => {});
        await Promise.race([closed.promise, this.#stoppedGate.promise]);
        if (this.#isStopped()) return;
        throw new Error("Slack Socket Mode 连接已断开，正在按退避重连");
      } catch (error) {
        if (socket !== null) this.#closeSpecific(socket);
        if (this.#isStopped()) return;
        if (error instanceof SlackApiError && APP_TOKEN_ERROR_CODES.includes(error.providerCode)) {
          // App Token 失效不是瞬时错误：直接终止并让 Manager 展示原因
          const mapped = new UserFacingError(
            "Slack App Token 无效或已被撤销，请重新生成 App-Level Token（xapp-，需 connections:write）并更新连接。",
            { cause: error },
          );
          this.#ctx.onError(mapped);
          this.#ready.reject(mapped);
          return;
        }
        if (error instanceof UserFacingError) {
          this.#ctx.onError(error);
          this.#ready.reject(error);
          return;
        }
        this.#ctx.onError(asError(error));
        try {
          await this.#backoffSleep(attempt);
          attempt += 1;
        } catch {
          return;
        }
      }
    }
  }

  #wireSocket(
    socket: SlackSocketLike,
    generation: number,
    ready: Deferred<void>,
    closed: Deferred<void>,
    lifecycle: { markHello: () => void; hasHello: () => boolean },
  ): void {
    socket.addEventListener("message", (event) => {
      if (generation !== this.#generation || this.#stopped) return;
      const raw = socketEventData(event);
      if (raw === null) return;
      let envelopeRaw: unknown;
      try {
        envelopeRaw = JSON.parse(raw);
      } catch {
        this.#ctx.log("warn", "Slack Socket Mode 收到无法解析的 JSON 消息，已忽略");
        return;
      }
      const parsed = slackSocketEnvelopeSchema.safeParse(envelopeRaw);
      if (!parsed.success) return;
      const envelope = parsed.data;

      if (envelope.type === "hello") {
        this.#appId = envelope.connection_info?.app_id ?? null;
        lifecycle.markHello();
        this.#ctx.onReady?.();
        ready.resolve();
        return;
      }
      // events_api / interactive / slash_commands 都必须 ACK
      if (envelope.envelope_id !== undefined) {
        this.#safeSend(socket, JSON.stringify({ envelope_id: envelope.envelope_id }));
      }
      if (envelope.type === "disconnect") {
        // Slack 要求客户端主动断开并以退避重连
        try {
          socket.close(4000, "Slack disconnect");
        } catch {
          // 已关闭时忽略
        }
        return;
      }
      if (envelope.type === "events_api") {
        void this.#handleEnvelope(envelope.payload).catch((error: unknown) => {
          this.#ctx.onError(asError(error));
        });
      } else if (envelope.type === "interactive") {
        void this.#handleInteractive(envelope.payload).catch((error: unknown) => {
          this.#ctx.log("warn", `Slack interactive 处理失败：${asError(error).message}`);
        });
      }
    });

    socket.addEventListener("close", (event) => {
      if (generation !== this.#generation) return;
      if (this.#socket === socket) this.#socket = null;
      if (!lifecycle.hasHello()) {
        ready.reject(
          new Error(`Slack Socket Mode 连接在就绪前关闭（code ${event.code ?? "unknown"}）`),
        );
      }
      closed.resolve();
    });

    socket.addEventListener("error", (event) => {
      if (generation !== this.#generation) return;
      const error = asError(event.error ?? new Error("Slack WebSocket 连接错误"));
      if (!lifecycle.hasHello()) ready.reject(error);
      else this.#ctx.onError(error);
    });
  }

  async #handleEnvelope(payload: unknown): Promise<void> {
    const parsed = slackEventPayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.type !== "event_callback") return;
    if (
      this.#appId !== null &&
      parsed.data.api_app_id !== undefined &&
      parsed.data.api_app_id !== this.#appId
    ) {
      return;
    }

    const eventId = parsed.data.event_id ?? parsed.data.event.ts ?? parsed.data.event.event_ts ?? "";
    if (!eventId || this.#alreadySeen(eventId)) return;

    if (parsed.data.event.type === "app_home_opened") {
      await this.#handleAppHomeOpened(parsed.data.event);
      return;
    }

    const event = parsed.data.event;
    const channel = event.channel;
    const userId = asText(event.user);
    if (channel && event.ts) {
      const messageKey = `msg:${channel}:${event.ts}`;
      if (eventId !== event.ts && this.#alreadySeen(messageKey)) return;
    }

    const isDirect =
      event.type === "message" &&
      (event.channel_type === "im" ||
        (event.channel_type === undefined && Boolean(channel?.startsWith("D"))));
    const isBotSender =
      Boolean(event.bot_id || event.app_id) ||
      !userId ||
      userId === this.#botUserId ||
      (Boolean(this.#botId) && userId === this.#botId);
    const activeDashboardChannel = this.#getDashboardChannelId();
    const inDashboardChannel = Boolean(activeDashboardChannel && channel === activeDashboardChannel);

    if (!isBotSender && channel && (event.subtype === undefined || event.subtype === "file_share")) {
      const rawText = decodeSlackText(event.text ?? "");
      const mentioned =
        event.type === "app_mention" ||
        (event.type === "message" && !isDirect && hasBotMention(rawText, this.#botUserId, this.#botId));
      const command = parseDashboardCommand(rawText);

      if ((command === "bind" || command === "unbind") && !isDirect && mentioned) {
        await this.#handleDashboardBindCommand(command, channel, userId);
        return;
      }

      if (inDashboardChannel) {
        if (command === "refresh") {
          await this.#handleDashboardRefreshCommand(channel, userId);
        } else if (mentioned) {
          await this.#postEphemeralQuiet(
            channel,
            userId,
            "此频道已绑定为 Dashboard 专用频道（支持 `!refresh` 刷新面板或 `@机器人 !dashboard unbind` 解绑），日常对话请前往私聊（Messages）。",
          );
        }
        return;
      }
    } else if (inDashboardChannel) {
      return;
    }

    const normalized = await normalizeEvent(parsed.data, {
      botUserId: this.#botUserId,
      ...(this.#botId ? { botId: this.#botId } : {}),
      connectionId: this.#ctx.connectionId,
      downloadFile: (url, file) => this.#deps.downloadFile(url, file),
      logWarn: (message) => this.#ctx.log("warn", message),
    });
    if (!normalized) return;

    const message = normalized.message;

    if (normalized.threadParentTs) {
      await this.#applyThreadParent(message, normalized.threadParentTs);
    }
    if (
      message.threadId &&
      (message.trigger.mention || message.trigger.replyToBot)
    ) {
      this.#rememberThread(message.chatId, message.threadId);
    }
    this.#ctx.onMessage(message);
  }

  async #handleAppHomeOpened(event: SlackEvent): Promise<void> {
    if (event.tab !== "home") return;
    if (event.bot_id || event.app_id) return;
    const userId = asText(event.user);
    if (!userId || userId === this.#botUserId || (this.#botId && userId === this.#botId)) {
      return;
    }
    let summary: AdapterModelSummary;
    try {
      summary = await this.#loadModelSummary();
    } catch (error) {
      this.#ctx.log("warn", `Slack App Home 获取模型信息失败：${asError(error).message}`);
      summary = fallbackModelSummary(this.#latestConfig());
    }
    try {
      await this.#deps.rest("views.publish", {
        user_id: userId,
        view: buildHomeTabView(userId, this.#latestConfig().name, this.#teamId, summary),
      });
    } catch (error) {
      const detail =
        error instanceof SlackApiError
          ? `${error.message}${error.providerCode === "not_enabled" ? "（请在 Slack App 后台 Features → App Home 开启 Home Tab）" : ""}`
          : asError(error).message;
      this.#ctx.log("warn", `Slack App Home 发布失败：${detail}`);
    }
  }

  async refreshDashboard(): Promise<void> {
    const channelId = this.#getDashboardChannelId();
    if (!channelId || this.#isStopped()) return;
    await this.#publishDashboardCard(channelId);
  }

  #latestConfig(): SlackConnection {
    return (this.#ctx.configSnapshot?.() ?? this.#ctx.config) as SlackConnection;
  }

  #getDashboardChannelId(): string | undefined {
    return this.#ctx.configSnapshot
      ? this.#latestConfig().dashboardChannelId
      : this.#dashboardChannelId;
  }

  #isOperator(userId: string): boolean {
    return this.#latestConfig().policy.operators.includes(userId);
  }

  #isDashboardViewerAuthorized(userId: string): boolean {
    const policy = this.#latestConfig().policy;
    if (policy.groupUsers === "operators") return policy.operators.includes(userId);
    return true;
  }

  async #loadModelSummary(): Promise<AdapterModelSummary> {
    if (this.#ctx.modelSummary) {
      return await this.#ctx.modelSummary();
    }
    return fallbackModelSummary(this.#latestConfig());
  }

  async #handleDashboardBindCommand(
    command: "bind" | "unbind",
    channelId: string,
    userId: string,
  ): Promise<void> {
    if (!this.#isOperator(userId)) {
      await this.#postEphemeralQuiet(
        channelId,
        userId,
        "只有本 IM 连接的操作员（operator）可以绑定或解绑 Dashboard 频道。请在 Paseo → IM 的访问策略中添加你的用户 ID。",
      );
      return;
    }
    if (command === "bind") {
      this.#dashboardChannelId = channelId;
      try {
        await this.#ctx.updateConfig?.({ dashboardChannelId: channelId });
      } catch (error) {
        this.#ctx.log("warn", `Slack Dashboard 绑定配置保存失败：${asError(error).message}`);
      }
      if (this.#state.dashboardChannelId !== channelId) {
        this.#state.dashboardChannelId = channelId;
        this.#state.dashboardMessageTs = undefined;
        this.#state.dashboardThreadReplyTs = undefined;
        this.#persistState();
      }
      await this.#publishDashboardCard(channelId);
      await this.#postEphemeralQuiet(
        channelId,
        userId,
        `✅ 已将当前频道绑定为「${this.#latestConfig().name}」的 Dashboard 频道（发送 \`!refresh\` 可刷新全部卡片）。`,
      );
      return;
    }

    const current = this.#getDashboardChannelId();
    if (!current || current !== channelId) {
      await this.#postEphemeralQuiet(
        channelId,
        userId,
        `当前频道未绑定「${this.#latestConfig().name}」的 Dashboard。`,
      );
      return;
    }
    this.#dashboardChannelId = undefined;
    try {
      await this.#ctx.updateConfig?.({ dashboardChannelId: undefined });
    } catch (error) {
      this.#ctx.log("warn", `Slack Dashboard 解绑配置保存失败：${asError(error).message}`);
    }
    this.#state.dashboardChannelId = undefined;
    this.#state.dashboardMessageTs = undefined;
    this.#state.dashboardThreadReplyTs = undefined;
    this.#persistState();
    await this.#postEphemeralQuiet(
      channelId,
      userId,
      `✅ 已解除当前频道与「${this.#latestConfig().name}」的 Dashboard 绑定。`,
    );
  }

  async #handleDashboardRefreshCommand(channelId: string, userId: string): Promise<void> {
    if (!this.#isDashboardViewerAuthorized(userId)) return;
    await this.#publishDashboardCard(channelId);
  }

  async #handleInteractive(payload: unknown): Promise<void> {
    const parsed = slackInteractivePayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.type !== "block_actions") return;
    const userId = asText(parsed.data.user?.id);
    const channelId = asText(parsed.data.channel?.id ?? parsed.data.container?.channel_id);
    const messageTs = asText(parsed.data.message?.ts ?? parsed.data.container?.message_ts);
    const actions = parsed.data.actions ?? [];
    if (!userId || !channelId || !actions.length) return;

    for (const action of actions) {
      if (action.action_id === DASHBOARD_ACTION_REFRESH) {
        if (!this.#isDashboardViewerAuthorized(userId)) {
          await this.#postEphemeralQuiet(
            channelId,
            userId,
            "当前账号未被授权刷新此 Dashboard 卡片，请联系操作员在 Paseo → IM 访问策略中授权。",
          );
          return;
        }
        await this.#publishDashboardCard(channelId, messageTs);
        return;
      }

      if (action.action_id === DASHBOARD_ACTION_SET_DEFAULT) {
        const modelId = asText(action.selected_option?.value);
        if (!modelId) return;
        if (!this.#ctx.setDefaultPiModel) {
          await this.#postEphemeralQuiet(channelId, userId, "当前桥接不支持从 Dashboard 修改默认模型。");
          return;
        }
        try {
          await this.#ctx.setDefaultPiModel(userId, modelId);
        } catch (error) {
          const message =
            error instanceof UserFacingError
              ? error.message
              : `默认模型修改失败：${asError(error).message}`;
          await this.#postEphemeralQuiet(channelId, userId, message);
          return;
        }
        await this.#publishDashboardCard(channelId, messageTs);
        await this.#postEphemeralQuiet(
          channelId,
          userId,
          `✅ 「${this.#latestConfig().name}」新会话默认模型已设为：\`pi/${modelId}\``,
        );
        return;
      }
    }
  }

  async #publishDashboardCard(channelId: string, preferredTs?: string): Promise<void> {
    await this.#dashboardChain.run(async () => {
      if (this.#isStopped()) return;
      const config = this.#latestConfig();
      let summary: AdapterModelSummary;
      try {
        summary = await this.#loadModelSummary();
      } catch (error) {
        this.#ctx.log("warn", `Slack Dashboard 获取模型信息失败：${asError(error).message}`);
        summary = fallbackModelSummary(config);
      }
      const now = Date.now();
      const card = buildDashboardMessagePayload(
        config.name,
        this.#teamId,
        summary,
        now,
        Boolean(this.#ctx.setDefaultPiModel),
      );
      const reply = buildDashboardThreadReplyPayload(config.name, summary, now);

      const sameChannel = this.#state.dashboardChannelId === channelId;
      const existingParentTs = sameChannel
        ? (this.#state.dashboardMessageTs ?? preferredTs)
        : preferredTs;
      const parentResult = await this.#upsertDashboardMessage({
        channelId,
        existingTs: existingParentTs,
        text: card.text,
        blocks: card.blocks,
        label: "Dashboard 卡片",
      });
      if (!parentResult.ts) return;

      const existingReplyTs =
        sameChannel && !parentResult.reposted && existingParentTs === parentResult.ts
          ? this.#state.dashboardThreadReplyTs
          : undefined;
      const replyResult = await this.#upsertDashboardMessage({
        channelId,
        threadTs: parentResult.ts,
        existingTs: existingReplyTs,
        text: reply.text,
        blocks: reply.blocks,
        label: "Dashboard 模型详情回复",
      });

      if (
        this.#state.dashboardChannelId !== channelId ||
        this.#state.dashboardMessageTs !== parentResult.ts ||
        this.#state.dashboardThreadReplyTs !== replyResult.ts
      ) {
        this.#state.dashboardChannelId = channelId;
        this.#state.dashboardMessageTs = parentResult.ts;
        this.#state.dashboardThreadReplyTs = replyResult.ts;
        this.#persistState();
      }
    });
  }

  async #upsertDashboardMessage(options: {
    channelId: string;
    threadTs?: string;
    existingTs?: string;
    text: string;
    blocks: Record<string, unknown>[];
    label: string;
  }): Promise<{ ts?: string; reposted: boolean }> {
    let targetTs = options.existingTs;
    if (targetTs) {
      try {
        await this.#deps.rest("chat.update", {
          channel: options.channelId,
          ts: targetTs,
          text: options.text,
          blocks: options.blocks,
        });
        this.#rememberOwn(targetTs);
        return { ts: targetTs, reposted: false };
      } catch (error) {
        if (error instanceof SlackApiError && error.providerCode === "message_not_modified") {
          this.#rememberOwn(targetTs);
          return { ts: targetTs, reposted: false };
        }
        if (
          error instanceof SlackApiError &&
          DASHBOARD_REPOST_CODES.includes(error.providerCode)
        ) {
          targetTs = undefined;
        } else {
          this.#ctx.log("warn", `Slack ${options.label}更新失败：${asError(error).message}`);
          return { ts: targetTs, reposted: false };
        }
      }
    }

    try {
      const posted = await this.#deps.rest("chat.postMessage", {
        channel: options.channelId,
        ...(options.threadTs ? { thread_ts: options.threadTs } : {}),
        text: options.text,
        blocks: options.blocks,
        unfurl_links: false,
        unfurl_media: false,
      });
      const postedTs = asText(posted.ts);
      if (postedTs) this.#rememberOwn(postedTs);
      return { ts: postedTs, reposted: true };
    } catch (error) {
      this.#ctx.log("warn", `Slack ${options.label}发送失败：${asError(error).message}`);
      return { reposted: false };
    }
  }

  async #postEphemeralQuiet(channelId: string, userId: string, text: string): Promise<void> {
    try {
      await this.#deps.rest("chat.postEphemeral", {
        channel: channelId,
        user: userId,
        text,
      });
    } catch (error) {
      this.#ctx.log("warn", `Slack 临时提示发送失败：${asError(error).message}`);
    }
  }

  async #applyThreadParent(message: NormalizedMessage, parentTs: string): Promise<void> {
    const activeThread = this.#isActiveThread(message.chatId, parentTs);
    let parent: { ts?: string; user?: string; bot_id?: string; text?: string } | undefined;
    try {
      const history = slackHistorySchema.parse(
        await this.#deps.rest("conversations.history", {
          channel: message.chatId,
          oldest: parentTs,
          latest: parentTs,
          inclusive: true,
          limit: 1,
        }),
      );
      parent = (history.messages ?? []).find((entry) => entry.ts === parentTs);
    } catch {
      parent = undefined; // 缺少 scope 等情况：退回本地记忆判断
    }
    if (parent) {
      const text = parent.text ? decodeSlackText(parent.text) : "";
      message.replyTo = {
        id: parentTs,
        ...(text ? { text } : {}),
        ...(parent.user ? { sender: parent.user } : {}),
      };
      message.trigger.replyToBot =
        Boolean(message.trigger.replyToBot) ||
        activeThread ||
        this.isOwnMessage(parentTs) ||
        parent.user === this.#botUserId ||
        Boolean(parent.bot_id);
    } else {
      message.trigger.replyToBot =
        Boolean(message.trigger.replyToBot) ||
        activeThread ||
        this.isOwnMessage(parentTs);
    }
  }

  async openDirectChat(userId: string): Promise<string> {
    let result: SlackRestResponse;
    try {
      result = await this.#deps.rest("conversations.open", { users: userId });
    } catch (error) {
      if (error instanceof SlackApiError && error.providerCode === "missing_scope") {
        throw new UserFacingError(
          "Slack 缺少主动发起私聊权限（im:write scope），请在 Slack App 后台补充权限并重新安装应用后重试。",
          { cause: error },
        );
      }
      throw this.#sendError(error);
    }
    const channel = result.channel;
    const channelId =
      channel && typeof channel === "object" && "id" in channel
        ? asText((channel as { id?: unknown }).id)
        : undefined;
    if (!channelId) {
      throw new UserFacingError("Slack 未返回私聊频道 ID，无法发送接管消息。");
    }
    return channelId;
  }

  rememberThread(chatId: string, threadId: string): void {
    this.#rememberThread(chatId, threadId);
  }

  async sendText(outbound: OutboundText): Promise<SendResult> {
    const threadTs = outbound.threadId ?? outbound.replyToId;
    const source = outbound.text ?? "";
    if (!source.trim()) return {};
    const chunks = splitMrkdwnChunks(source, MAX_CHUNK_CHARS);
    let messageId: string | undefined;
    for (const chunk of chunks) {
      const id = await this.#postMessage(outbound.chatId, threadTs, chunk);
      if (id) {
        messageId ??= id;
        this.#rememberOwn(id);
      }
    }
    if (threadTs) this.#rememberThread(outbound.chatId, threadTs);
    return messageId ? { messageId } : {};
  }

  async #postMessage(
    chatId: string,
    threadTs: string | undefined,
    rawText: string,
  ): Promise<string | undefined> {
    const mrkdwnText = toMrkdwn(rawText);
    const base = {
      channel: chatId,
      mrkdwn: true,
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    };
    let result: SlackRestResponse;
    try {
      result = await this.#deps.rest("chat.postMessage", {
        ...base,
        text: mrkdwnText,
        blocks: [{ type: "markdown", text: rawText }],
      });
    } catch (error) {
      if (error instanceof SlackApiError && MARKDOWN_REJECTION_CODES.includes(error.providerCode)) {
        // markdown 被拒：按纯文本原样重发这一块
        result = await this.#deps.rest("chat.postMessage", { ...base, text: toPlain(rawText) });
      } else {
        throw this.#sendError(error);
      }
    }
    if (threadTs) this.#rememberThread(chatId, threadTs);
    const ts = asText(result.ts);
    if (ts) return ts;
    const message = result.message;
    if (message && typeof message === "object" && "ts" in message) return asText(message.ts);
    return undefined;
  }

  async sendMedia(outbound: OutboundMedia): Promise<SendResult> {
    const name = outbound.name?.trim() || basename(outbound.path);
    const bytes = new Uint8Array(await readFile(outbound.path));
    let ticket: SlackRestResponse;
    try {
      ticket = await this.#deps.rest("files.getUploadURLExternal", {
        filename: name,
        length: bytes.byteLength,
      });
    } catch (error) {
      throw this.#sendError(error);
    }
    const uploadUrl = asText(ticket.upload_url);
    const fileId = asText(ticket.file_id);
    if (!uploadUrl || !fileId) {
      throw new UserFacingError("Slack 文件上传响应缺少 upload_url/file_id，已取消上传。");
    }
    validateHttpsFileUrl(uploadUrl, "文件上传");

    const form = new FormData();
    form.append(
      "file",
      new Blob([bytes], { type: outbound.mime ?? "application/octet-stream" }),
      name,
    );
    const uploaded = await this.#deps.uploadBytes(uploadUrl, form);
    if (uploaded.status !== 200) {
      throw new UserFacingError(`Slack 文件上传失败（HTTP ${uploaded.status}），请稍后重试。`);
    }
    try {
      await this.#deps.rest("files.completeUploadExternal", {
        files: [{ id: fileId, title: name }],
        channel_id: outbound.chatId,
        ...(outbound.threadId ? { thread_ts: outbound.threadId } : {}),
      });
    } catch (error) {
      throw this.#sendError(error);
    }
    if (outbound.caption?.trim()) {
      await this.sendText({ chatId: outbound.chatId, threadId: outbound.threadId, text: outbound.caption });
    }
    return {};
  }

  async editMessage(messageId: string, chatId: string, text: string): Promise<void> {
    await this.#updateMessage(messageId, chatId, text);
  }

  async streamStart(chatId: string, threadId?: string): Promise<{ streamId: string }> {
    if (threadId) this.#rememberThread(chatId, threadId);
    try {
      const started = await this.#deps.rest("chat.startStream", {
        channel: chatId,
        ...(threadId ? { thread_ts: threadId } : {}),
      });
      const ts = asText(started.ts);
      if (!ts) throw new Error("Slack 未返回流式消息 ts");
      this.#streams.set(ts, { channel: chatId, threadId, fallback: false, appended: "", broken: false });
      return { streamId: ts };
    } catch (error) {
      if (
        error instanceof SlackApiError
        && (STREAM_UNAVAILABLE_CODES.includes(error.providerCode)
          || error.providerCode === "transport"
          || error.transient)
      ) {
        // 流式 API 不可用或瞬时故障（网络/5xx）：回退为占位消息 + chat.update
        // （参照 feishu broken 降级），不让投递链路炸掉。
        const placeholderTs = await this.#postMessage(chatId, threadId, STREAM_PLACEHOLDER);
        if (!placeholderTs) throw error;
        this.#rememberOwn(placeholderTs);
        this.#streams.set(placeholderTs, {
          channel: chatId,
          threadId,
          fallback: true,
          appended: "",
          broken: false,
        });
        return { streamId: placeholderTs };
      }
      throw error;
    }
  }

  async streamAppend(streamId: string, text: string): Promise<void> {
    const stream = this.#streams.get(streamId);
    if (!stream) throw new Error("Slack 流式消息不存在或已结束");
    const raw = text ?? "";
    const mrkdwn = toMrkdwn(raw);
    if (stream.fallback || stream.broken) {
      await this.#updateMessage(streamId, stream.channel, raw);
      return;
    }
    if (stream.appended && !mrkdwn.startsWith(stream.appended)) {
      // 文本被收缩/重写：先结束原生流，再直接用 chat.update 原位更新本次文本
      stream.broken = true;
      stream.fallback = true;
      await this.#stopStreamQuiet(streamId, stream.channel);
      await this.#updateMessage(streamId, stream.channel, raw);
      return;
    }
    const delta = mrkdwn.slice(stream.appended.length);
    if (!delta) return;
    try {
      await this.#appendStreamChunks(streamId, stream.channel, delta);
    } catch (error) {
      if (error instanceof SlackApiError) {
        stream.broken = true;
        stream.fallback = true;
        await this.#stopStreamQuiet(streamId, stream.channel);
        await this.#updateMessage(streamId, stream.channel, raw);
        return;
      }
      throw error;
    }
    stream.appended = mrkdwn;
  }

  async streamFinish(streamId: string, text: string): Promise<{ messageId?: string }> {
    const stream = this.#streams.get(streamId);
    if (!stream) throw new Error("Slack 流式消息不存在或已结束");
    this.#streams.delete(streamId);

    const rawSource = (text ?? "").trim() ? (text ?? "") : STREAM_PLACEHOLDER;
    const rawChunks = splitMrkdwnChunks(rawSource, MAX_CHUNK_CHARS);
    const rawFirst = rawChunks[0];
    const first = toMrkdwn(rawFirst);
    const restChunks = rawChunks.slice(1);

    if (stream.fallback || stream.broken || !first.startsWith(stream.appended)) {
      // 流式不可用/中断/前缀不一致：终止流并整体覆写
      if (!stream.fallback) {
        await this.#stopStreamQuiet(streamId, stream.channel);
      }
      await this.#updateMessage(streamId, stream.channel, rawFirst);
    } else {
      // stopStream 的 markdown_text 为最终文本（含未 append 的增量）
      try {
        await this.#deps.rest("chat.stopStream", {
          channel: stream.channel,
          ts: streamId,
          markdown_text: first,
        });
      } catch {
        await this.#stopStreamQuiet(streamId, stream.channel);
        await this.#updateMessage(streamId, stream.channel, rawFirst);
      }
    }
    this.#rememberOwn(streamId);
    if (stream.threadId) this.#rememberThread(stream.channel, stream.threadId);
    for (const chunk of restChunks) {
      const id = await this.#postMessage(stream.channel, stream.threadId, chunk);
      if (id) this.#rememberOwn(id);
    }
    return { messageId: streamId };
  }

  async startTaskStream(params: {
    chatId: string;
    threadId?: string;
    recipientUserId?: string;
    title: string;
  }): Promise<TaskStreamHandle> {
    if (params.threadId) this.#rememberThread(params.chatId, params.threadId);
    try {
      const ts = await this.#startRawTaskStream(
        params.chatId,
        params.threadId,
        params.recipientUserId,
        params.title,
      );
      this.#rememberOwn(ts);
      this.#taskStreams.set(ts, {
        channel: params.chatId,
        threadId: params.threadId,
        recipientUserId: params.recipientUserId,
        currentTs: ts,
        startedAt: Date.now(),
        fallback: false,
        broken: false,
        lastTitle: params.title,
        lastFallbackText: "",
        taskIds: new Set(),
        taskSnapshots: new Map(),
      });
      return { streamId: ts, fallback: false };
    } catch (error) {
      if (
        error instanceof SlackApiError &&
        (STREAM_UNAVAILABLE_CODES.includes(error.providerCode) ||
          error.providerCode === "transport" ||
          error.transient)
      ) {
        this.#ctx.log(
          "warn",
          `Slack 原生任务状态流不可用（${error.providerCode}），已自动回退占位进度条`,
        );
        const placeholderTs = await this.#postMessage(
          params.chatId,
          params.threadId,
          TASK_FALLBACK_PLACEHOLDER,
        );
        if (!placeholderTs) throw error;
        this.#rememberOwn(placeholderTs);
        this.#taskStreams.set(placeholderTs, {
          channel: params.chatId,
          threadId: params.threadId,
          recipientUserId: params.recipientUserId,
          currentTs: placeholderTs,
          startedAt: Date.now(),
          fallback: true,
          broken: false,
          lastTitle: params.title,
          lastFallbackText: TASK_FALLBACK_PLACEHOLDER,
          taskIds: new Set(),
          taskSnapshots: new Map(),
        });
        return { streamId: placeholderTs, fallback: true };
      }
      throw error;
    }
  }

  async updateTaskStream(
    streamId: string,
    update: {
      title?: string;
      tasks?: TaskStepUpdate[];
      fallbackText?: string;
    },
  ): Promise<void> {
    const stream = this.#taskStreams.get(streamId);
    if (!stream) throw new Error("Slack 任务流不存在或已结束");
    if (stream.fallback) {
      if (update.fallbackText && update.fallbackText !== stream.lastFallbackText) {
        await this.#updateMessage(stream.currentTs, stream.channel, update.fallbackText);
        stream.lastFallbackText = update.fallbackText;
      }
      return;
    }
    if (stream.broken) return;

    const incoming = update.tasks ?? [];
    let changed = incoming.filter(
      (task) => stream.taskSnapshots.get(task.id) !== serializeTaskStep(task),
    );
    const nextTitle = update.title?.trim();
    let titleChanged = Boolean(nextTitle && nextTitle !== stream.lastTitle);
    if (!changed.length && !titleChanged) return;

    const newIdsCount = changed.filter((task) => !stream.taskIds.has(task.id)).length;
    const ageExceeded = Date.now() - stream.startedAt >= SLACK_TASK_STREAM_MAX_AGE_MS;
    const taskCapExceeded =
      stream.taskIds.size > 0 && stream.taskIds.size + newIdsCount > SLACK_TASK_STREAM_MAX_TASKS;

    if (ageExceeded || taskCapExceeded) {
      const rotated = await this.#rotateTaskStream(stream, nextTitle || stream.lastTitle || "Working...");
      if (!rotated) return;
      // After rotation, seed the fresh stream with currently running tasks and
      // newly changed tasks (capped at SLACK_TASK_STREAM_MAX_TASKS).
      const activeAndChanged = new Map<string, TaskStepUpdate>();
      for (const task of incoming) {
        if (task.status === "in_progress") activeAndChanged.set(task.id, task);
      }
      for (const task of changed) activeAndChanged.set(task.id, task);
      changed = [...activeAndChanged.values()].slice(-SLACK_TASK_STREAM_MAX_TASKS);
      titleChanged = false; // Already passed in startStream.
      if (!changed.length) return;
    }

    const chunks: Record<string, unknown>[] = [];
    if (titleChanged && nextTitle) {
      chunks.push({ type: "plan_update", title: nextTitle });
    }
    const accepted: TaskStepUpdate[] = [];
    let projectedCount = stream.taskIds.size;
    for (const task of changed) {
      const isNew = !stream.taskIds.has(task.id);
      if (isNew && projectedCount >= SLACK_TASK_STREAM_MAX_TASKS) continue;
      if (isNew) projectedCount += 1;
      accepted.push(task);
      chunks.push(toTaskUpdateChunk(task));
    }
    if (!chunks.length) return;

    try {
      await this.#deps.rest("chat.appendStream", {
        channel: stream.channel,
        ts: stream.currentTs,
        chunks,
      });
    } catch (error) {
      if (error instanceof SlackApiError) {
        this.#ctx.log("warn", `Slack 任务流更新失败（${error.providerCode}），将在结束时直接发最终回复`);
        stream.broken = true;
        await this.#stopStreamQuiet(stream.currentTs, stream.channel);
        return;
      }
      throw error;
    }

    if (titleChanged && nextTitle) stream.lastTitle = nextTitle;
    for (const task of accepted) {
      stream.taskIds.add(task.id);
      stream.taskSnapshots.set(task.id, serializeTaskStep(task));
    }
  }

  async finishTaskStream(
    streamId: string,
    params: {
      title?: string;
      tasks?: TaskStepUpdate[];
      markdownText?: string;
      fallbackText?: string;
    },
  ): Promise<{ messageId?: string }> {
    const stream = this.#taskStreams.get(streamId);
    if (!stream) throw new Error("Slack 任务流不存在或已结束");
    this.#taskStreams.delete(streamId);

    const rawMarkdown = params.markdownText?.trim() ? params.markdownText : "";
    const rawChunks = rawMarkdown ? splitMrkdwnChunks(rawMarkdown, MAX_CHUNK_CHARS) : [];
    const rawFirst = rawChunks[0];
    const restChunks = rawChunks.slice(1);
    const fallbackChunks = params.fallbackText?.trim() ? splitMrkdwnChunks(params.fallbackText, MAX_CHUNK_CHARS) : rawChunks;

    if (stream.fallback) {
      const [finalText, ...remaining] = rawFirst ? rawChunks : fallbackChunks;
      if (finalText) {
        await this.#updateMessage(stream.currentTs, stream.channel, finalText);
      }
      this.#rememberOwn(stream.currentTs);
      if (stream.threadId) this.#rememberThread(stream.channel, stream.threadId);
      for (const chunk of remaining) {
        const id = await this.#postMessage(stream.channel, stream.threadId, chunk);
        if (id) this.#rememberOwn(id);
      }
      return { messageId: stream.currentTs };
    }

    if (stream.broken) {
      let firstPosted: string | undefined;
      for (const chunk of fallbackChunks) {
        const id = await this.#postMessage(stream.channel, stream.threadId, chunk);
        if (id) {
          firstPosted ??= id;
          this.#rememberOwn(id);
        }
      }
      return firstPosted ? { messageId: firstPosted } : {};
    }

    const planChunks: Record<string, unknown>[] = [];
    let projectedCount = stream.taskIds.size;
    for (const task of params.tasks ?? []) {
      if (stream.taskSnapshots.get(task.id) === serializeTaskStep(task)) continue;
      const isNew = !stream.taskIds.has(task.id);
      if (isNew && projectedCount >= SLACK_TASK_STREAM_MAX_TASKS) continue;
      if (isNew) projectedCount += 1;
      planChunks.push(toTaskUpdateChunk(task));
    }
    const hasAnyTasks = stream.taskIds.size > 0 || planChunks.length > 0;
    const finalTitle = params.title?.trim();
    if (finalTitle && (hasAnyTasks || !rawFirst) && finalTitle !== stream.lastTitle) {
      planChunks.push({ type: "plan_update", title: finalTitle });
    }

    const stopChunks: Record<string, unknown>[] = [...planChunks];
    if (rawFirst) {
      stopChunks.push({ type: "markdown_text", text: rawFirst });
    }

    try {
      await this.#deps.rest("chat.stopStream", {
        channel: stream.channel,
        ts: stream.currentTs,
        ...(stopChunks.length ? { chunks: stopChunks } : {}),
      });
      this.#rememberOwn(stream.currentTs);
      if (stream.threadId) this.#rememberThread(stream.channel, stream.threadId);
      for (const chunk of restChunks) {
        const id = await this.#postMessage(stream.channel, stream.threadId, chunk);
        if (id) this.#rememberOwn(id);
      }
      return { messageId: stream.currentTs };
    } catch (error) {
      if (
        rawFirst &&
        error instanceof SlackApiError &&
        MARKDOWN_REJECTION_CODES.includes(error.providerCode)
      ) {
        try {
          await this.#deps.rest("chat.stopStream", {
            channel: stream.channel,
            ts: stream.currentTs,
            ...(planChunks.length ? { chunks: planChunks } : {}),
          });
        } catch {
          await this.#stopStreamQuiet(stream.currentTs, stream.channel);
        }
      } else {
        await this.#stopStreamQuiet(stream.currentTs, stream.channel);
      }
      let firstPosted: string | undefined;
      for (const chunk of fallbackChunks) {
        const id = await this.#postMessage(stream.channel, stream.threadId, chunk);
        if (id) {
          firstPosted ??= id;
          this.#rememberOwn(id);
        }
      }
      return { messageId: firstPosted ?? stream.currentTs };
    }
  }

  async addReaction(messageId: string, chatId: string, emoji: string): Promise<void> {
    const name = normalizeEmojiName(emoji);
    if (!name) return;
    try {
      await this.#deps.rest("reactions.add", {
        channel: chatId,
        timestamp: messageId,
        name,
      });
    } catch (error) {
      if (error instanceof SlackApiError && error.providerCode === "already_reacted") return;
      if (error instanceof SlackApiError && error.providerCode === "missing_scope") {
        throw new UserFacingError(
          "Slack 缺少表情回复权限（reactions:write scope），请在 Slack App 后台补充权限并重新安装应用。",
          { cause: error },
        );
      }
      throw this.#sendError(error);
    }
  }

  async removeReaction(messageId: string, chatId: string, emoji: string): Promise<void> {
    const name = normalizeEmojiName(emoji);
    if (!name) return;
    try {
      await this.#deps.rest("reactions.remove", {
        channel: chatId,
        timestamp: messageId,
        name,
      });
    } catch (error) {
      if (error instanceof SlackApiError && error.providerCode === "no_reaction") return;
      if (error instanceof SlackApiError && error.providerCode === "missing_scope") {
        throw new UserFacingError(
          "Slack 缺少表情回复权限（reactions:write scope），请在 Slack App 后台补充权限并重新安装应用。",
          { cause: error },
        );
      }
      throw this.#sendError(error);
    }
  }

  async #startRawTaskStream(
    chatId: string,
    threadId: string | undefined,
    recipientUserId: string | undefined,
    title: string,
  ): Promise<string> {
    const body: Record<string, unknown> = {
      channel: chatId,
      task_display_mode: "plan",
      ...(threadId ? { thread_ts: threadId } : {}),
      ...(this.#teamId && this.#teamId !== "__pending__" ? { recipient_team_id: this.#teamId } : {}),
      ...(recipientUserId ? { recipient_user_id: recipientUserId } : {}),
      ...(title.trim() ? { chunks: [{ type: "plan_update", title: title.trim() }] } : {}),
    };
    const started = await this.#deps.rest("chat.startStream", body);
    const ts = asText(started.ts);
    if (!ts) throw new Error("Slack 未返回流式消息 ts");
    return ts;
  }

  async #rotateTaskStream(stream: ActiveTaskStream, nextTitle: string): Promise<boolean> {
    const closeTitle = `${stream.lastTitle || "Working"} (continued)`;
    try {
      await this.#deps.rest("chat.stopStream", {
        channel: stream.channel,
        ts: stream.currentTs,
        chunks: [{ type: "plan_update", title: closeTitle }],
      });
    } catch {
      await this.#stopStreamQuiet(stream.currentTs, stream.channel);
    }
    try {
      const nextTs = await this.#startRawTaskStream(
        stream.channel,
        stream.threadId,
        stream.recipientUserId,
        nextTitle,
      );
      this.#rememberOwn(nextTs);
      stream.currentTs = nextTs;
      stream.startedAt = Date.now();
      stream.taskIds.clear();
      stream.taskSnapshots.clear();
      stream.lastTitle = nextTitle;
      return true;
    } catch (error) {
      this.#ctx.log("warn", `Slack 任务流切流失败：${asError(error).message}`);
      stream.broken = true;
      return false;
    }
  }

  async testConnection(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const identity = await this.#deps.rest("auth.test", {});
      const team = asText(identity.team) ?? asText(identity.team_id) ?? "";
      return { ok: true, detail: team ? `Slack 工作区 ${team} 凭据有效` : "Slack 凭据有效" };
    } catch (error) {
      return {
        ok: false,
        detail:
          error instanceof SlackApiError
            ? error.message
            : "Slack 凭据校验失败，请检查网络后重试。",
      };
    }
  }

  isOwnMessage(messageId: string): boolean {
    return this.#state.ownMessageTs.includes(messageId);
  }

  rememberOwnMessage(messageId: string): void {
    this.#rememberOwn(messageId);
  }

  async #appendStreamChunks(streamId: string, channel: string, delta: string): Promise<void> {
    for (let offset = 0; offset < delta.length; offset += MAX_CHUNK_CHARS) {
      await this.#deps.rest("chat.appendStream", {
        channel,
        ts: streamId,
        markdown_text: delta.slice(offset, offset + MAX_CHUNK_CHARS),
      });
    }
  }

  async #updateMessage(messageId: string, chatId: string, rawText: string): Promise<void> {
    const normalizedRaw = rawText.trim() ? rawText : STREAM_PLACEHOLDER;
    const mrkdwnText = toMrkdwn(normalizedRaw).trim() || STREAM_PLACEHOLDER;
    try {
      await this.#deps.rest("chat.update", {
        channel: chatId,
        ts: messageId,
        text: mrkdwnText,
        blocks: [{ type: "markdown", text: normalizedRaw }],
        link_names: false,
      });
    } catch (error) {
      // 进度刷新常写入相同文本，未变化不算失败
      if (error instanceof SlackApiError && error.providerCode === "message_not_modified") return;
      if (error instanceof SlackApiError && MARKDOWN_REJECTION_CODES.includes(error.providerCode)) {
        try {
          await this.#deps.rest("chat.update", {
            channel: chatId,
            ts: messageId,
            text: toPlain(normalizedRaw).trim() || STREAM_PLACEHOLDER,
            blocks: [],
            link_names: false,
          });
          return;
        } catch (retryError) {
          if (retryError instanceof SlackApiError && retryError.providerCode === "message_not_modified") return;
          throw this.#sendError(retryError);
        }
      }
      throw this.#sendError(error);
    }
  }

  async #stopStreamQuiet(streamId: string, channel: string): Promise<void> {
    try {
      await this.#deps.rest("chat.stopStream", { channel, ts: streamId });
    } catch (error) {
      if (error instanceof SlackApiError && error.providerCode === "message_not_in_streaming_state") {
        return;
      }
      this.#ctx.log("warn", `Slack 终止流式消息失败：${(error as Error).message}`);
    }
  }

  #sendError(error: unknown): UserFacingError {
    if (error instanceof UserFacingError) return error;
    if (error instanceof SlackApiError) {
      if (error.providerCode === "transport" || error.transient) {
        return new UserFacingError("Slack 连接不可用，消息可能未送达，请稍后重试。", { cause: error });
      }
      return new UserFacingError(`Slack 发送失败（${error.providerCode}），请检查机器人权限后重试。`, {
        cause: error,
      });
    }
    return new UserFacingError("Slack 发送失败，请稍后重试。", { cause: error });
  }

  #alreadySeen(eventId: string): boolean {
    if (this.#state.seenEventIds.includes(eventId)) return true;
    this.#state.seenEventIds.push(eventId);
    if (this.#state.seenEventIds.length > SEEN_EVENT_CAP) {
      this.#state.seenEventIds.splice(0, this.#state.seenEventIds.length - SEEN_EVENT_CAP);
    }
    this.#persistState();
    return false;
  }

  #rememberOwn(messageId: string): void {
    if (!messageId || this.#state.ownMessageTs.includes(messageId)) return;
    this.#state.ownMessageTs.push(messageId);
    if (this.#state.ownMessageTs.length > OWN_MESSAGE_CAP) {
      this.#state.ownMessageTs.splice(0, this.#state.ownMessageTs.length - OWN_MESSAGE_CAP);
    }
    this.#persistState();
  }

  #threadKey(chatId: string, threadTs: string): string {
    return `${chatId}:${threadTs}`;
  }

  #isActiveThread(chatId: string, threadTs: string): boolean {
    const list = this.#state.activeThreads ?? [];
    return list.includes(this.#threadKey(chatId, threadTs)) || list.includes(threadTs);
  }

  #rememberThread(chatId: string, threadTs: string): void {
    if (!chatId || !threadTs) return;
    const key = this.#threadKey(chatId, threadTs);
    const list = (this.#state.activeThreads ??= []);
    if (list.includes(key)) return;
    list.push(key);
    if (list.length > ACTIVE_THREAD_CAP) {
      list.splice(0, list.length - ACTIVE_THREAD_CAP);
    }
    this.#persistState();
  }

  #persistState(): void {
    const state = this.#state;
    void this.#stateChain
      .run(() => saveSlackState(this.#statePath(), state))
      .catch((error: unknown) => {
        this.#ctx.log("warn", `Slack 状态文件写入失败：${(error as Error).message}`);
      });
  }

  #statePath(): string {
    return `${this.#ctx.dataDir}/slack-state.json`;
  }

  #isStopped(): boolean {
    return this.#stopped || this.#signal.aborted;
  }

  async #backoffSleep(attempt: number): Promise<void> {
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
    await sleep(delay, this.#signal);
  }

  #safeSend(socket: SlackSocketLike, data: string): void {
    try {
      const state = socket.readyState;
      if (state === undefined || state === 1) socket.send(data);
    } catch (error) {
      this.#ctx.log("warn", `Slack Socket Mode ACK 发送失败：${(error as Error).message}`);
    }
  }

  #closeSocket(): void {
    const socket = this.#socket;
    this.#socket = null;
    if (socket !== null) this.#closeSpecific(socket);
  }

  #closeSpecific(socket: SlackSocketLike): void {
    try {
      socket.close(1000, "插件停止");
    } catch (error) {
      this.#ctx.log("warn", `关闭 Slack Socket Mode 连接失败：${(error as Error).message}`);
    }
  }
}

/** 默认依赖：原生 WebSocket + Web API REST + files.slack.com 下载/上传。 */
export function defaultDeps(ctx: AdapterContext<SlackConnection>): SlackDeps {
  const secret = (key: string): string => (ctx.secrets[key] ?? "").trim();
  return {
    rest: createRestClient({
      botToken: () => secret("botToken"),
      appToken: () => secret("appToken"),
      signal: ctx.signal,
    }),
    openSocket: (url) => new WebSocket(url) as unknown as SlackSocketLike,
    downloadFile: createFileDownloader({
      botToken: () => secret("botToken"),
      mediaDir: ctx.mediaDir,
      signal: ctx.signal,
      maxBytes: async () => (await ctx.settings()).imageMaxDownloadMb * 1024 * 1024,
    }),
    uploadBytes: createUploader({ signal: ctx.signal }),
  };
}

function configureSlack(fields: Record<string, string>): ConfiguredFields {
  requireFields(CHANNEL_SPECS.slack.fields, fields);
  const botToken = fields.botToken?.trim() ?? "";
  const appToken = fields.appToken?.trim() ?? "";
  if (!botToken.startsWith("xoxb-")) {
    throw new UserFacingError(
      "Slack Bot Token 应以 xoxb- 开头，请到应用后台 OAuth & Permissions 页面复制 Bot User OAuth Token。",
    );
  }
  if (!appToken.startsWith("xapp-")) {
    throw new UserFacingError(
      "Slack App Token 应以 xapp- 开头，请到应用后台 Basic Information → App-Level Tokens 生成（需勾选 connections:write）。",
    );
  }
  const { config, secrets } = defaultConfigure("slack", fields);
  return {
    config: {
      ...config,
      teamId: config.teamId || "__pending__",
      botUserId: config.botUserId || "__pending__",
    },
    secrets,
  };
}

export const definition: ChannelDefinition<SlackConnection> = {
  channel: "slack",
  create: (ctx) => createAdapter(ctx),
  configure: configureSlack,
};

/** 可注入依赖的工厂：defaultDeps 覆盖 REST/WebSocket/文件传输，测试 mock 之。 */
export function createAdapter(
  ctx: AdapterContext<SlackConnection>,
  deps: SlackDeps = defaultDeps(ctx),
): SlackAdapter {
  return new SlackAdapter(ctx, deps);
}
