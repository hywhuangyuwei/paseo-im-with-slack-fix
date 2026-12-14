/** Slack 渠道适配器测试：normalize 真实事件形状、mrkdwn 渲染与 fence-aware
 * 分块、Socket Mode ACK/重连、凭据错误路径、发送/流式/上传与 429 退避。
 * 全部走 fake 传输（deps 注入），无真实网络。 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { mock, test } from "node:test";
import { createFileDownloader, createRestClient, SlackApiError, socketEventData, validateHttpsFileUrl, validateSocketUrl } from "../../server/channels/slack/api.ts";
import {
  createAdapter as createSlackAdapter,
  definition,
  SLACK_TASK_STREAM_MAX_AGE_MS,
  SLACK_TASK_STREAM_MAX_TASKS,
  type SlackAdapter,
  type SlackConnection,
} from "../../server/channels/slack/index.ts";
import { splitMrkdwnChunks, toMrkdwn, toPlain } from "../../server/channels/slack/markdown.ts";
import { decodeSlackText, isCommandLike, normalizeEvent, stripBotMention } from "../../server/channels/slack/normalize.ts";
import type { SlackFile } from "../../server/channels/slack/schema.ts";
import type { AdapterContext } from "../../server/channels/types.ts";
import type { SlackSocketLike } from "../../server/channels/slack/api.ts";
import type { SlackRestResponse } from "../../server/channels/slack/schema.ts";
import type { ImSettings } from "../../shared/settings.ts";
import { UserFacingError } from "../../shared/errors.ts";

const UUID = "3f9d6a1e-8c24-4f0a-9d1b-2e5f6a7b8c9d";
const TEAM_ID = "T0TEST01";
const BOT_USER_ID = "UBOT01";
const WSS_URL = "wss://wss-primary.slack.com/connection/abc-def";

const SETTINGS: ImSettings = {
  imageMaxDownloadMb: 30,
  imageMaxSingleMb: 5,
  imageMaxTotalMb: 20,
  imageMaxCount: 20,
  busyMode: "queue",
  attachmentTtlHours: 168,
  deferTimeoutMinutes: 30,
};

interface RestCall {
  method: string;
  body: Record<string, unknown>;
}

/** fake REST：记录调用，按 method 返回预设响应或抛错。 */
function fakeRest(handler: (call: RestCall, index: number) => unknown) {
  const calls: RestCall[] = [];
  const rest = async (method: string, body: Record<string, unknown> = {}) => {
    const call = { method, body };
    const index = calls.length;
    calls.push(call);
    const result = handler(call, index);
    if (result instanceof Error) throw result;
    // fake 边界：预设响应均满足 { ok: true, … }
    return result as SlackRestResponse;
  };
  return { calls, rest };
}

/** fake Socket Mode WebSocket：记录 send/close，可手动派发事件。 */
class FakeSocket implements SlackSocketLike {
  readonly sent: string[] = [];
  closes: { code?: number; reason?: string }[] = [];
  readonly #listeners = new Map<string, ((event: { data?: unknown; code?: number }) => void)[]>();

  addEventListener(type: string, listener: (event: { data?: unknown; code?: number }) => void) {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }
  listenerCount(type: string): number {
    return (this.#listeners.get(type) ?? []).length;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closes.push({ code, reason });
  }
  emit(type: string, event: { data?: unknown; code?: number } = {}) {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }
  emitJson(value: unknown) {
    this.emit("message", { data: JSON.stringify(value) });
  }
  emitRaw(data: unknown) {
    this.emit("message", { data });
  }
}

function helloSocket(): FakeSocket {
  const socket = new FakeSocket();
  // setImmediate：等 openSocket 返回后监听器已挂上，再派发 hello（不依赖真实时钟）
  setImmediate(() => socket.emitJson({ type: "hello", connection_info: { app_id: "A0TEST01" } }));
  return socket;
}

/** 排空微任务/同步事件回调，让适配器的异步处理链落定（不使用真实定时器）。 */
async function drain(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/** start() 含异步状态加载与 auth.test，hello 必须等 message 监听器挂上后再派发。 */
async function startWithSocket(adapter: SlackAdapter, socket: FakeSocket): Promise<void> {
  const pending = adapter.start();
  await waitFor(() => socket.listenerCount("message") > 0);
  socket.emitJson({ type: "hello", connection_info: { app_id: "A0TEST01" } });
  await pending;
}

function slackConfig(overrides: Partial<SlackConnection> = {}): SlackConnection {
  return {
    id: UUID,
    channel: "slack",
    name: "测试连接",
    enabled: true,
    target: null,
    policy: {
      groupAdmission: "approval",
      directMessages: "everyone",
      groupUsers: "operators",
      operators: [],
      invocation: "mentions",
    },
    bindings: {},
    revision: 0,
    teamId: TEAM_ID,
    botUserId: BOT_USER_ID,
    ...overrides,
  };
}

interface Harness {
  ctx: AdapterContext<SlackConnection>;
  controller: AbortController;
  dir: string;
  dataDir: string;
  mediaDir: string;
  emitted: unknown[];
  errors: Error[];
  logs: string[];
  cleanup(): Promise<void>;
}

const cleanupAdapters = new WeakMap<AbortSignal, Set<SlackAdapter>>();

function createAdapter(...args: Parameters<typeof createSlackAdapter>): SlackAdapter {
  const adapter = createSlackAdapter(...args);
  cleanupAdapters.get(args[0].signal)?.add(adapter);
  return adapter;
}

function makeHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "paseo-slack-test-"));
  const dataDir = join(dir, "data");
  const mediaDir = join(dir, "media");
  const emitted: unknown[] = [];
  const errors: Error[] = [];
  const logs: string[] = [];
  const controller = new AbortController();
  const adapters = new Set<SlackAdapter>();
  cleanupAdapters.set(controller.signal, adapters);
  const ctx: AdapterContext<SlackConnection> = {
    connectionId: UUID,
    config: slackConfig(),
    secrets: { botToken: "xoxb-test-token", appToken: "xapp-test-token" },
    dataDir,
    mediaDir,
    signal: controller.signal,
    settings: async () => SETTINGS,
    log: (level, message) => logs.push(`${level}: ${message}`),
    onMessage: (message) => emitted.push(message),
    onGroups: () => {},
    onError: (error) => errors.push(error),
  };
  return {
    ctx,
    controller,
    dir,
    dataDir,
    mediaDir,
    emitted,
    errors,
    logs,
    cleanup: async () => {
      controller.abort();
      for (const adapter of adapters) await adapter.stop();
      cleanupAdapters.delete(controller.signal);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (condition()) return;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor 超时");
    await drain();
  }
}

/** 已完成 auth.test 的默认 REST 响应表。 */
function defaultRestHandler(
  overrides: Record<string, (call: RestCall, index: number) => unknown> = {},
) {
  return (call: RestCall, index: number): unknown => {
    const override = overrides[call.method];
    if (override) return override(call, index);
    switch (call.method) {
      case "auth.test":
        return { ok: true, team_id: TEAM_ID, user_id: BOT_USER_ID, team: "测试工作区" };
      case "apps.connections.open":
        return { ok: true, url: WSS_URL };
      case "conversations.history":
        return {
          ok: true,
          messages: [{ ts: String(call.body.oldest), user: BOT_USER_ID, text: "父消息内容" }],
        };
      case "chat.postMessage":
        return { ok: true, ts: `170000000${index % 10}.000001` };
      case "chat.startStream":
        return { ok: true, ts: "1700000099.000100" };
      case "chat.update":
      case "chat.appendStream":
      case "chat.stopStream":
      case "files.completeUploadExternal":
      case "files.getUploadURLExternal":
        return { ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F06" };
      default:
        return { ok: true };
    }
  };
}

function appMentionPayload(overrides: Record<string, unknown> = {}) {
  return {
    type: "event_callback",
    event_id: "Ev100",
    api_app_id: "A0TEST01",
    event: {
      type: "app_mention",
      channel: "C0CHANNEL",
      user: "UHUMAN",
      text: "<@UBOT01> 部署一下",
      ts: "1700000000.000100",
      event_ts: "1700000000.000100",
      ...overrides,
    },
  };
}

test("normalize：私聊 message（channel_type=im）解码实体并标记 mention", async () => {
  const result = await normalizeEvent(
    {
      type: "event_callback",
      event_id: "Ev1",
      event: {
        type: "message",
        channel: "D0DIRECT",
        channel_type: "im",
        user: "UHUMAN",
        text: "hi &amp; &lt;bye&gt;",
        ts: "1700000000.123456",
        event_ts: "1700000000.123456",
      },
    },
    { botUserId: BOT_USER_ID, connectionId: UUID, downloadFile: async () => "" },
  );
  assert.ok(result);
  assert.equal(result.eventId, "Ev1");
  assert.equal(result.message.kind, "dm");
  assert.equal(result.message.chatId, "D0DIRECT");
  assert.equal(result.message.threadId, "1700000000.123456");
  assert.equal(result.message.senderId, "UHUMAN");
  assert.equal(result.message.messageId, "1700000000.123456");
  assert.equal(result.message.timestamp, 1_700_000_000_123);
  assert.equal(result.message.text, "hi & <bye>");
  assert.equal(result.message.trigger.mention, true);
  assert.equal(result.message.trigger.replyToBot, false);
  assert.equal(result.message.trigger.command, false);
  assert.equal(result.threadParentTs, undefined);
});

test("normalize：群内 app_mention 剥离 <@bot> 提记并识别命令形态", async () => {
  const result = await normalizeEvent(
    {
      type: "event_callback",
      event_id: "Ev2",
      event: {
        type: "app_mention",
        channel: "C0CHANNEL",
        user: "UHUMAN",
        text: "<@UBOT01> /status 运行如何",
        ts: "1700000000.000200",
      },
    },
    { botUserId: BOT_USER_ID, connectionId: UUID, downloadFile: async () => "" },
  );
  assert.ok(result);
  assert.equal(result.message.kind, "group");
  assert.equal(result.message.text, "/status 运行如何");
  assert.equal(result.message.trigger.mention, true);
  assert.equal(result.message.trigger.command, true);
});

test("normalize：thread 回复给出 threadId 与待查父消息", async () => {
  const result = await normalizeEvent(
    {
      type: "event_callback",
      event_id: "Ev3",
      event: {
        type: "app_mention",
        channel: "C0CHANNEL",
        user: "UHUMAN",
        text: "<@UBOT01> 继续说说",
        ts: "1700000005.000300",
        thread_ts: "1700000000.000100",
      },
    },
    { botUserId: BOT_USER_ID, connectionId: UUID, downloadFile: async () => "" },
  );
  assert.ok(result);
  assert.equal(result.message.threadId, "1700000000.000100");
  assert.equal(result.threadParentTs, "1700000000.000100");
  // thread_ts === ts（线程根消息本身）不产生父查询
  const root = await normalizeEvent(
    {
      type: "event_callback",
      event_id: "Ev4",
      event: {
        type: "app_mention",
        channel: "C0CHANNEL",
        user: "UHUMAN",
        text: "<@UBOT01> 开个线程",
        ts: "1700000006.000000",
        thread_ts: "1700000006.000000",
      },
    },
    { botUserId: BOT_USER_ID, connectionId: UUID, downloadFile: async () => "" },
  );
  assert.ok(root);
  assert.equal(root.threadParentTs, undefined);
  assert.equal(root.message.threadId, "1700000006.000000");
});

test("normalize：file_share 下载媒体并区分图片与文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-slack-media-"));
  try {
    const downloads: { url: string; name: string }[] = [];
    const downloadFile = async (url: string, file: SlackFile) => {
      downloads.push({ url, name: file.name ?? "" });
      const path = join(dir, file.id ?? "file");
      writeFileSync(path, "data");
      return path;
    };
    const result = await normalizeEvent(
      {
        type: "event_callback",
        event_id: "Ev5",
        event: {
          type: "message",
          subtype: "file_share",
          channel: "D0DIRECT",
          channel_type: "im",
          user: "UHUMAN",
          text: "看两个文件",
          ts: "1700000000.000400",
          files: [
            {
              id: "F01",
              name: "截图.png",
              mimetype: "image/png",
              size: 4,
              url_private_download: "https://files.slack.com/files-pri/T01-F01/download/tu.png",
            },
            {
              id: "F02",
              name: "报告.pdf",
              mimetype: "application/pdf",
              size: 4,
              url_private_download: "https://files.slack.com/files-pri/T01-F02/download/baogao.pdf",
            },
          ],
        },
      },
      { botUserId: BOT_USER_ID, connectionId: UUID, downloadFile },
    );
    assert.ok(result);
    const media = result.message.media;
    assert.ok(media);
    assert.equal(media.length, 2);
    assert.equal(media[0].kind, "image");
    assert.equal(media[0].name, "截图.png");
    assert.equal(media[1].kind, "file");
    assert.equal(downloads[0]?.url, "https://files.slack.com/files-pri/T01-F01/download/tu.png");
    assert.equal(readFileSync(media[0].path, "utf8"), "data");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalize：过滤 bot 消息、message_changed、群内非 mention 与空噪音", async () => {
  const deps = { botUserId: BOT_USER_ID, connectionId: UUID, downloadFile: async () => "" };
  const cases: unknown[] = [
    // 机器人自身消息
    {
      type: "event_callback",
      event_id: "Ev6",
      event: { type: "message", channel: "D0", channel_type: "im", bot_id: "B01", text: "自动回复", ts: "1.1" },
    },
    // 编辑事件
    {
      type: "event_callback",
      event_id: "Ev7",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C0",
        channel_type: "channel",
        user: "UHUMAN",
        message: { text: "新", ts: "1.2" },
        ts: "1.3",
      },
    },
    // 群内非 mention
    {
      type: "event_callback",
      event_id: "Ev8",
      event: {
        type: "message",
        channel: "C0CHANNEL",
        channel_type: "channel",
        user: "UHUMAN",
        text: "普通聊天",
        ts: "1700000000.000500",
      },
    },
    // 无文本无媒体
    {
      type: "event_callback",
      event_id: "Ev9",
      event: { type: "message", channel: "D0", channel_type: "im", user: "UHUMAN", text: "   ", ts: "1.5" },
    },
    // 自己 user_id 的消息
    {
      type: "event_callback",
      event_id: "Ev10",
      event: {
        type: "message",
        channel: "D0",
        channel_type: "im",
        user: BOT_USER_ID,
        text: "自己",
        ts: "1.6",
      },
    },
  ];
  for (const payload of cases) {
    assert.equal(await normalizeEvent(payload, deps), null, JSON.stringify(payload));
  }
});

test("toMrkdwn：粗体/斜体/链接转换，代码块与行内代码保持原样", () => {
  assert.equal(
    toMrkdwn("**重要** 和 __斜体__ 与 [文档](https://example.com/a) 以及 [图](https://x.com/y.png)"),
    "*重要* 和 _斜体_ 与 <https://example.com/a|文档> 以及 <https://x.com/y.png|图>",
  );
  assert.equal(toMrkdwn("普通 `code *x*` 保持"), "普通 `code *x*` 保持");
  assert.equal(toMrkdwn("```js\nlet a = **1**;\n```"), "```js\nlet a = **1**;\n```");
  assert.equal(toMrkdwn(""), "");
  assert.equal(toPlain("**粗**[链接](https://e.com) `c`"), "粗链接 https://e.com c");
});

test("splitMrkdwnChunks：按上限分行断开，围栏跨块闭合重开，超长行硬切", () => {
  // 普通长文本
  const plain = "A".repeat(25_000);
  const plainChunks = splitMrkdwnChunks(plain, 11_000);
  assert.equal(plainChunks.join(""), plain);
  assert.ok(plainChunks.every((chunk) => chunk.length <= 11_000));

  // 围栏跨越分块点：前块以 ``` 结束，后块以 ``` 开头
  const fenced = `${"A".repeat(6_000)}\n\`\`\`js\n${"B".repeat(6_000)}\n${"C".repeat(6_000)}\n\`\`\`\nD`;
  const fencedChunks = splitMrkdwnChunks(fenced, 11_000);
  assert.equal(fencedChunks.join("\n").replaceAll("\n```", "").replaceAll("```\n", ""), fenced.replaceAll("\n```", "").replaceAll("```\n", ""));
  assert.ok(fencedChunks.length >= 3);
  assert.ok(fencedChunks[0].endsWith("```"), "前块应以闭合围栏结束");
  assert.ok(fencedChunks[1].startsWith("```"), "后块应以重开围栏开始");
  assert.ok(fencedChunks.every((chunk) => chunk.length <= 11_000 + 16));

  // 单行超过上限（围栏内）
  const longLine = `\`\`\`\n${"X".repeat(25_000)}\n\`\`\``;
  const hardChunks = splitMrkdwnChunks(longLine, 11_000);
  assert.equal(hardChunks.join("").replaceAll("```", "").replaceAll("\n", ""), "X".repeat(25_000));
  assert.ok(hardChunks.every((chunk) => chunk.length <= 11_000 + 16));

  assert.deepEqual(splitMrkdwnChunks("短文本", 11_000), ["短文本"]);
});

test("stripBotMention 与 isCommandLike", () => {
  assert.equal(stripBotMention("<@UBOT01|张三> 你好 <@UBOT01>", "UBOT01"), "你好");
  assert.equal(isCommandLike("/deploy now"), true);
  assert.equal(isCommandLike("!run"), true);
  assert.equal(isCommandLike("普通 /slash 文本"), false);
});

test("decodeSlackText：单遍解码，&amp;lt; 不二次解码", () => {
  assert.equal(decodeSlackText("a &amp; b &lt;c&gt;"), "a & b <c>");
  assert.equal(decodeSlackText("&amp;lt;tag&amp;gt;"), "&lt;tag&gt;");
  assert.equal(decodeSlackText("无实体"), "无实体");
});

test("configure：必填校验、trim 与机密拆分", () => {
  const fields = definition.configure({ botToken: " xoxb-abc ", appToken: "xapp-xyz " });
  assert.deepEqual(fields.secrets, { botToken: "xoxb-abc", appToken: "xapp-xyz" });
  assert.deepEqual(fields.config, { teamId: "__pending__", botUserId: "__pending__" });
  assert.throws(() => definition.configure({ botToken: "xoxb-abc" }), /缺少必填字段/);
  assert.throws(() => definition.configure({ botToken: "oops", appToken: "xapp-xyz" }), /xoxb-/);
  assert.throws(() => definition.configure({ botToken: "xoxb-abc", appToken: "xoxb-wrong" }), /xapp-/);
});

test("Channel thread：顶层 @bot 自动开启 thread，后续在同 thread 内不 @bot 也能持续对话", async () => {
  const harness = makeHarness();
  const socket = new FakeSocket();
  // 父消息模拟为用户自己发起的顶层消息（user=UHUMAN），验证依赖 activeThreads 仍能标记 replyToBot=true
  const { rest } = fakeRest(
    defaultRestHandler({
      "conversations.history": (call) => ({
        ok: true,
        messages: [{ ts: String(call.body.oldest), user: "UHUMAN", text: "<@UBOT01> 开启线程" }],
      }),
    }),
  );
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    // 1. 频道顶层 @bot（无 thread_ts）→ 自动将自身 ts 作为 threadId
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-t1",
      payload: appMentionPayload({
        event_id: "EvThreadRoot",
        text: "<@UBOT01> 开启线程",
        ts: "1700000100.000100",
      }),
    });
    await waitFor(() => harness.emitted.length === 1);
    const firstMsg = harness.emitted[0] as { threadId?: string; trigger: { mention: boolean; replyToBot: boolean } };
    assert.equal(firstMsg.threadId, "1700000100.000100");
    assert.equal(firstMsg.trigger.mention, true);

    // 2. 在该 thread 内直接发普通 message（不带 <@UBOT01>）→ 识别为已激活 thread，replyToBot=true
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-t2",
      payload: {
        type: "event_callback",
        event_id: "EvThreadFollowUp",
        api_app_id: "A0TEST01",
        event: {
          type: "message",
          channel: "C0CHANNEL",
          channel_type: "channel",
          user: "UHUMAN",
          text: "那本机 IP 地址呢？",
          ts: "1700000105.000200",
          thread_ts: "1700000100.000100",
        },
      },
    });
    await waitFor(() => harness.emitted.length === 2);
    const followUp = harness.emitted[1] as {
      threadId?: string;
      text?: string;
      trigger: { mention: boolean; replyToBot: boolean };
    };
    assert.equal(followUp.threadId, "1700000100.000100");
    assert.equal(followUp.text, "那本机 IP 地址呢？");
    assert.equal(followUp.trigger.mention, false);
    assert.equal(followUp.trigger.replyToBot, true);
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("DM thread：私聊直接发送顶层消息自动开启新 thread，thread 内续聊复用同 threadId，再发顶层消息开启独立新 thread", async () => {
  const harness = makeHarness();
  const socket = new FakeSocket();
  const { rest } = fakeRest(
    defaultRestHandler({
      "conversations.history": (call) => ({
        ok: true,
        messages: [{ ts: String(call.body.oldest), user: "UHUMAN", text: "第一句话开启对话" }],
      }),
    }),
  );
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    // 1. 私聊直接发送第一句顶层消息（无需 @bot，无 thread_ts）→ 自动将自身 ts 作为 threadId
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dm1",
      payload: {
        type: "event_callback",
        event_id: "EvDmRoot1",
        api_app_id: "A0TEST01",
        event: {
          type: "message",
          channel: "D0DIRECT",
          channel_type: "im",
          user: "UHUMAN",
          text: "第一句话开启对话",
          ts: "1700000200.000100",
        },
      },
    });
    await waitFor(() => harness.emitted.length === 1);
    const dmRoot1 = harness.emitted[0] as {
      kind: string;
      chatId: string;
      threadId?: string;
      trigger: { mention: boolean; replyToBot: boolean };
    };
    assert.equal(dmRoot1.kind, "dm");
    assert.equal(dmRoot1.chatId, "D0DIRECT");
    assert.equal(dmRoot1.threadId, "1700000200.000100");
    assert.equal(dmRoot1.trigger.mention, true);

    // 2. 在该私聊 thread 内继续回复 → 保持同一 threadId（对应同一 Paseo 会话）
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dm2",
      payload: {
        type: "event_callback",
        event_id: "EvDmFollowUp1",
        api_app_id: "A0TEST01",
        event: {
          type: "message",
          channel: "D0DIRECT",
          channel_type: "im",
          user: "UHUMAN",
          text: "在这个 thread 里追问一句",
          ts: "1700000205.000200",
          thread_ts: "1700000200.000100",
        },
      },
    });
    await waitFor(() => harness.emitted.length === 2);
    const dmFollowUp = harness.emitted[1] as {
      kind: string;
      threadId?: string;
      trigger: { mention: boolean; replyToBot: boolean };
    };
    assert.equal(dmFollowUp.kind, "dm");
    assert.equal(dmFollowUp.threadId, "1700000200.000100");
    assert.equal(dmFollowUp.trigger.mention, true);
    assert.equal(dmFollowUp.trigger.replyToBot, true);

    // 3. 在私聊主界面再发一句新的顶层消息（无 thread_ts）→ 开启新的 threadId（对应全新 Paseo 会话）
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dm3",
      payload: {
        type: "event_callback",
        event_id: "EvDmRoot2",
        api_app_id: "A0TEST01",
        event: {
          type: "message",
          channel: "D0DIRECT",
          channel_type: "im",
          user: "UHUMAN",
          text: "另起一句话开启新话题",
          ts: "1700000300.000100",
        },
      },
    });
    await waitFor(() => harness.emitted.length === 3);
    const dmRoot2 = harness.emitted[2] as {
      kind: string;
      threadId?: string;
      trigger: { mention: boolean; replyToBot: boolean };
    };
    assert.equal(dmRoot2.kind, "dm");
    assert.equal(dmRoot2.threadId, "1700000300.000100");
    assert.notEqual(dmRoot2.threadId, dmRoot1.threadId);
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("start：缺失/格式错误的凭据给出可执行中文提示", async () => {
  const harness = makeHarness();
  try {
    const noBot: AdapterContext<SlackConnection> = {
      ...harness.ctx,
      secrets: { appToken: "xapp-test-token" },
    };
    await assert.rejects(() => createAdapter(noBot, stubDeps(noBot)).start(), /xoxb-/);

    const badApp: AdapterContext<SlackConnection> = {
      ...harness.ctx,
      secrets: { botToken: "xoxb-test-token", appToken: "not-an-app-token" },
    };
    await assert.rejects(() => createAdapter(badApp, stubDeps(badApp)).start(), /xapp-/);
  } finally {
    await harness.cleanup();
  }
});

function stubDeps(ctx: AdapterContext<SlackConnection>) {
  return {
    rest: async () => {
      throw new Error("不应触网");
    },
    openSocket: () => {
      throw new Error("不应建连");
    },
    downloadFile: async () => "",
    uploadBytes: async () => ({ status: 200 }),
  };
}

test("start：auth.test invalid_auth → UserFacingError", async () => {
  const harness = makeHarness();
  try {
    const { rest } = fakeRest(() => new SlackApiError("auth.test 调用失败（invalid_auth）", { providerCode: "invalid_auth" }));
    await assert.rejects(
      () => createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest }).start(),
      (error: unknown) => error instanceof Error && /Bot Token/.test(error.message),
    );
  } finally {
    await harness.cleanup();
  }
});

test("start：auth.test 身份与连接配置不一致 → UserFacingError", async () => {
  const harness = makeHarness();
  try {
    const { rest } = fakeRest(() => ({ ok: true, team_id: "T0OTHER9", user_id: BOT_USER_ID }));
    await assert.rejects(
      () => createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest }).start(),
      /不一致/,
    );
  } finally {
    await harness.cleanup();
  }
});

test("start：apps.connections.open 返回非 wss 地址 → UserFacingError", async () => {
  const harness = makeHarness();
  try {
    const { rest } = fakeRest((call) => {
      if (call.method === "apps.connections.open") return { ok: true, url: "https://evil.example/hook" };
      return defaultRestHandler()(call, 0);
    });
    await assert.rejects(
      () => createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest }).start(),
      /Socket Mode/,
    );
  } finally {
    await harness.cleanup();
  }
});

test("start：apps.connections.open invalid_auth → App Token 错误提示", async () => {
  const harness = makeHarness();
  try {
    const { rest } = fakeRest((call) => {
      if (call.method === "apps.connections.open") {
        return new SlackApiError("apps.connections.open 调用失败（invalid_auth）", { providerCode: "invalid_auth" });
      }
      return defaultRestHandler()(call, 0);
    });
    await assert.rejects(
      () => createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest }).start(),
      /App Token/,
    );
  } finally {
    await harness.cleanup();
  }
});

// 例外的真实时钟用例：断言适配器自身 1s 退避表的执行节奏，
// node:test mock.timers 无 tickAsync（@types/node 24.10 未声明），无法确定性驱动。
test("start：瞬时错误走 onError 退避重试，abort 后退出", async () => {
  const harness = makeHarness();
  try {
    const transportError = new SlackApiError("Slack auth.test 网络请求失败", { providerCode: "transport", transient: true });
    const { rest } = fakeRest(() => transportError);
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const pending = adapter.start().catch((error: unknown) => error);
    await waitFor(() => harness.errors.length >= 2);
    assert.ok(harness.errors.every((error) => error === transportError));
    harness.controller.abort();
    const settled = await pending;
    assert.ok(settled instanceof Error);
    assert.ok(!(settled instanceof UserFacingError), "瞬时错误不应变成凭据错误");
  } finally {
    await harness.cleanup();
  }
});

test("Socket Mode：hello 就绪、ACK、事件投递、replyToBot、去重持久化、disconnect→close(4000)", async () => {
  const harness = makeHarness();
  const socket = new FakeSocket();
  const { calls, rest } = fakeRest(defaultRestHandler());
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    // events_api：ACK + 线程回复识别（父消息是机器人）
    socket.emitJson({ type: "events_api", envelope_id: "env1", payload: appMentionPayload({ thread_ts: "1700000000.000100", text: "<@UBOT01> 继续", ts: "1700000005.000300" }) });
    await waitFor(() => harness.emitted.length === 1);
    assert.deepEqual(JSON.parse(socket.sent[0]), { envelope_id: "env1" });
    const message = harness.emitted[0] as { chatId: string; trigger: { replyToBot: boolean }; replyTo?: { id: string; text?: string; sender?: string } };
    assert.equal(message.chatId, "C0CHANNEL");
    assert.equal(message.trigger.replyToBot, true);
    assert.equal(message.replyTo?.id, "1700000000.000100");
    assert.equal(message.replyTo?.sender, BOT_USER_ID);
    assert.equal(message.replyTo?.text, "父消息内容");
    assert.ok(calls.some((call) => call.method === "conversations.history"));

    // 同一 event_id 重复投递只处理一次，状态已落盘
    socket.emitJson({ type: "events_api", envelope_id: "env2", payload: appMentionPayload({ thread_ts: "1700000000.000100", text: "<@UBOT01> 继续", ts: "1700000005.000300" }) });
    await drain();
    assert.equal(harness.emitted.length, 1);
    // 状态写入经 WriteChain 异步落盘，等待文件出现
    const statePath = `${harness.dataDir}/slack-state.json`;
    await waitFor(() => existsSync(statePath));
    const stateFile = readFileSync(statePath, "utf8");
    assert.ok(stateFile.includes("Ev100"));

    // 非 JSON 载荷忽略不崩溃
    socket.emitRaw("not-json");

    // interactive 信封只 ACK
    socket.emitJson({ type: "interactive", envelope_id: "env3", payload: { type: "block_actions" } });
    await waitFor(() => socket.sent.length >= 3);
    assert.deepEqual(JSON.parse(socket.sent[2]), { envelope_id: "env3" });
    assert.equal(harness.emitted.length, 1);

    // disconnect → 客户端必须 close(4000)
    socket.emitJson({ type: "disconnect", envelope_id: "env4" });
    assert.equal(socket.closes.at(-1)?.code, 4000);
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("Socket Mode：断开后按退避重连，收到 hello 才重新报告就绪并恢复收发", async () => {
  const harness = makeHarness();
  let readyCount = 0;
  harness.ctx.onReady = () => { readyCount++; };
  const socket1 = new FakeSocket();
  const socket2 = new FakeSocket();
  const sockets = [socket1, socket2];
  const { calls, rest } = fakeRest(defaultRestHandler());
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => sockets.shift() ?? (() => { throw new Error("无可用测试 socket"); })(),
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket1);
    assert.equal(readyCount, 1);

    socket1.emit("close", { code: 1006 });
    await waitFor(() => harness.errors.length >= 1);
    await waitFor(() => calls.filter((call) => call.method === "apps.connections.open").length >= 2, 5_000);
    await waitFor(() => socket2.listenerCount("message") > 0);
    assert.equal(readyCount, 1, "openSocket is not a successful handshake");
    socket1.emitJson({ type: "hello" });
    assert.equal(readyCount, 1, "ignore hello from the old generation");
    socket2.emitJson({ type: "hello" });
    assert.equal(readyCount, 2);
    // 重连 hello 后再次可收事件
    socket2.emitJson({
      type: "events_api",
      envelope_id: "env10",
      payload: appMentionPayload({ event_id: "Ev200" }),
    });
    await waitFor(() => harness.emitted.length === 1);
    assert.ok(harness.emitted.length === 1);
    await adapter.stop();
    socket2.emitJson({ type: "hello" });
    assert.equal(readyCount, 2, "stopped adapters must not report readiness");
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("sendText：mrkdwn 渲染、fence 分块、thread_ts 与 messageId", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest(defaultRestHandler());
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const result = await adapter.sendText({
      chatId: "C0CHANNEL",
      threadId: "1700000000.000100",
      text: `${"甲".repeat(6_000)}\n${"乙".repeat(5_500)}\n**加粗**`,
    });
    // 行边界断块：6000 + 5500+1+6 两块
    const posts = calls.filter((call) => call.method === "chat.postMessage");
    assert.equal(posts.length, 2);
    assert.equal(posts[0].body.channel, "C0CHANNEL");
    assert.equal(posts[0].body.thread_ts, "1700000000.000100");
    assert.equal(posts[0].body.text, "甲".repeat(6_000));
    assert.equal(posts[1].body.text, `${"乙".repeat(5_500)}\n*加粗*`);
    assert.equal(result.messageId, "1700000000.000001");
    assert.equal(adapter.isOwnMessage("1700000000.000001"), true);
  } finally {
    await harness.cleanup();
  }
});

test("sendText：markdown 被拒时回退纯文本重发", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest((call, index) => {
      if (call.method === "chat.postMessage" && index === 0) {
        return new SlackApiError("chat.postMessage 调用失败（invalid_blocks）", { providerCode: "invalid_blocks" });
      }
      return { ok: true, ts: "1700000010.000001" };
    });
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const result = await adapter.sendText({ chatId: "C1", text: "**粗** 和 [链接](https://e.com)" });
    const posts = calls.filter((call) => call.method === "chat.postMessage");
    assert.equal(posts.length, 2);
    assert.ok(!((posts[1].body.text as string).includes("*")));
    assert.ok((posts[1].body.text as string).includes("https://e.com"));
    assert.equal(result.messageId, "1700000010.000001");
  } finally {
    await harness.cleanup();
  }
});

test("sendText：sendText 失败抛 UserFacingError；空文本为空操作", async () => {
  const harness = makeHarness();
  try {
    const { rest } = fakeRest((call) => {
      if (call.method === "chat.postMessage") {
        return new SlackApiError("chat.postMessage 调用失败（channel_not_found）", { providerCode: "channel_not_found" });
      }
      return { ok: true };
    });
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    await assert.rejects(
      () => adapter.sendText({ chatId: "C404", text: "hi" }),
      (error: unknown) => error instanceof UserFacingError && /channel_not_found/.test(error.message),
    );
    assert.deepEqual(await adapter.sendText({ chatId: "C1", text: "   " }), {});
  } finally {
    await harness.cleanup();
  }
});

test("stream：startStream → appendStream 增量 → stopStream 终稿", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest(defaultRestHandler());
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const { streamId } = await adapter.streamStart("C0CHANNEL", "1700000000.000100");
    assert.equal(streamId, "1700000099.000100");
    await adapter.streamAppend(streamId, "第一段");
    await adapter.streamAppend(streamId, "第一段第二段");
    const done = await adapter.streamFinish(streamId, "第一段第二段**终稿**");
    const appends = calls.filter((call) => call.method === "chat.appendStream");
    assert.deepEqual(appends.map((call) => call.body.markdown_text), ["第一段", "第二段"]);
    const stops = calls.filter((call) => call.method === "chat.stopStream");
    assert.equal(stops.length, 1);
    assert.equal(stops[0].body.ts, "1700000099.000100");
    assert.equal(stops[0].body.markdown_text, "第一段第二段*终稿*");
    assert.equal(done.messageId, "1700000099.000100");
    await assert.rejects(() => adapter.streamAppend(streamId, "再来"), /不存在/);
  } finally {
    await harness.cleanup();
  }
});

test("stream：startStream 不可用时回退占位消息 + chat.update", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest((call, index) => {
      if (call.method === "chat.startStream") {
        return new SlackApiError("chat.startStream 调用失败（method_not_supported_for_channel_type）", {
          providerCode: "method_not_supported_for_channel_type",
        });
      }
      if (call.method === "chat.postMessage") return { ok: true, ts: "1700000011.000001" };
      return defaultRestHandler()(call, index);
    });
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const { streamId } = await adapter.streamStart("C0CHANNEL");
    assert.equal(streamId, "1700000011.000001");
    await adapter.streamAppend(streamId, "**进度** 50%");
    const updates = calls.filter((call) => call.method === "chat.update");
    assert.equal(updates.length, 1);
    assert.equal(updates[0].body.ts, "1700000011.000001");
    assert.equal(updates[0].body.text, "*进度* 50%");
    await adapter.streamFinish(streamId, "**完成**");
    assert.equal(calls.filter((call) => call.method === "chat.update").length, 2);
    assert.equal(calls.at(-1)?.body.text, "*完成*");
  } finally {
    await harness.cleanup();
  }
});

test("stream：startStream 瞬时故障（transport）同样回退占位消息 + chat.update，不上抛", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest((call, index) => {
      if (call.method === "chat.startStream") {
        return new SlackApiError("chat.startStream 网络请求失败", { providerCode: "transport", transient: true });
      }
      if (call.method === "chat.postMessage") return { ok: true, ts: "1700000012.000001" };
      return defaultRestHandler()(call, index);
    });
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const { streamId } = await adapter.streamStart("C0CHANNEL");
    assert.equal(streamId, "1700000012.000001");
    await adapter.streamAppend(streamId, "进度 30%");
    const updates = calls.filter((call) => call.method === "chat.update");
    assert.equal(updates.length, 1);
    assert.equal(updates[0].body.ts, "1700000012.000001");
    assert.equal(updates[0].body.text, "进度 30%");
    await adapter.streamFinish(streamId, "完成");
    assert.equal(calls.filter((call) => call.method === "chat.update").length, 2);
    assert.equal(calls.at(-1)?.body.text, "完成");
    assert.equal(harness.errors.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("stream：startStream 非瞬时错误（invalid_auth）仍上抛且不走占位回退", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest((call) => {
      if (call.method === "chat.startStream") {
        return new SlackApiError("chat.startStream 调用失败（invalid_auth）", { providerCode: "invalid_auth" });
      }
      return defaultRestHandler()(call, 0);
    });
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    await assert.rejects(() => adapter.streamStart("C0CHANNEL"), /invalid_auth/);
    assert.equal(calls.filter((call) => call.method === "chat.postMessage").length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("stream：非前缀状态刷新（⏳ 4s → ⏳ 8s）自动收口原生流并原位 chat.update，不漏帧", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest(defaultRestHandler());
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const { streamId } = await adapter.streamStart("D0DIRECT", "1700000000.000100");
    await adapter.streamAppend(streamId, "⏳ 4s · 正在思考…");
    await adapter.streamAppend(streamId, "⏳ 8s · 正在执行 bash…");
    await adapter.streamFinish(streamId, "最终回答");
    const updates = calls.filter((call) => call.method === "chat.update");
    assert.equal(updates.length, 2);
    assert.equal(updates[0]?.body.text, "⏳ 8s · 正在执行 bash…");
    assert.equal(updates[1]?.body.text, "最终回答");
    assert.equal(calls.filter((call) => call.method === "chat.stopStream").length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("sendMedia：三步上传（getUploadURLExternal → PUT → completeUploadExternal）", async () => {
  const harness = makeHarness();
  const filePath = join(harness.dir, "上传.bin");
  writeFileSync(filePath, Buffer.from("file-bytes"));
  try {
    const uploads: { url: string; entries: string[] }[] = [];
    const { calls, rest } = fakeRest(defaultRestHandler());
    const adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => {
        throw new Error("不应建连");
      },
      downloadFile: async () => "",
      uploadBytes: async (url, form) => {
        uploads.push({ url, entries: [...form.keys()] });
        return { status: 200 };
      },
    });
    const result = await adapter.sendMedia({
      chatId: "C0CHANNEL",
      threadId: "1700000000.000100",
      kind: "file",
      path: filePath,
      mime: "application/octet-stream",
      name: "附件.bin",
    });
    const ticket = calls.find((call) => call.method === "files.getUploadURLExternal");
    assert.deepEqual(ticket?.body, { filename: "附件.bin", length: 10 });
    assert.equal(uploads[0]?.url, "https://files.slack.com/upload/v1/abc");
    assert.deepEqual(uploads[0]?.entries, ["file"]);
    const complete = calls.find((call) => call.method === "files.completeUploadExternal");
    assert.deepEqual(complete?.body, {
      files: [{ id: "F06", title: "附件.bin" }],
      channel_id: "C0CHANNEL",
      thread_ts: "1700000000.000100",
    });
    assert.deepEqual(result, {});
    assert.equal(adapter.isOwnMessage("1700000099.000100"), false);
  } finally {
    await harness.cleanup();
  }
});

test("editMessage：chat.update 且 message_not_modified 视为成功", async () => {
  const harness = makeHarness();
  try {
    let failOnce = true;
    const { calls, rest } = fakeRest((call) => {
      if (call.method === "chat.update") {
        if (failOnce) {
          failOnce = false;
          return new SlackApiError("chat.update 调用失败（message_not_modified）", { providerCode: "message_not_modified" });
        }
      }
      return { ok: true };
    });
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    await adapter.editMessage("1700000000.1", "C1", "**改后**");
    await adapter.editMessage("1700000000.1", "C1", "**再改**");
    const updates = calls.filter((call) => call.method === "chat.update");
    assert.equal(updates.length, 2);
    assert.equal(updates[0].body.text, "*改后*");
  } finally {
    await harness.cleanup();
  }
});

test("testConnection：auth.test 结果映射", async () => {
  const harness = makeHarness();
  try {
    const { rest } = fakeRest(defaultRestHandler());
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    assert.deepEqual(await adapter.testConnection(), { ok: true, detail: `Slack 工作区 测试工作区 凭据有效` });

    const failing = fakeRest(() => new SlackApiError("auth.test 调用失败（invalid_auth）", { providerCode: "invalid_auth" }));
    const bad = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest: failing.rest });
    const result = await bad.testConnection();
    assert.equal(result.ok, false);
    assert.ok(result.detail?.includes("invalid_auth"));
  } finally {
    await harness.cleanup();
  }
});

test("REST 客户端：429 按 Retry-After 重试一次，ok=false 抛 SlackApiError，按方法选 Token", async () => {
  const responses: { status: number; body: string; headers?: Record<string, string> }[] = [
    { status: 429, body: "{}", headers: { "retry-after": "0" } },
    { status: 200, body: JSON.stringify({ ok: true, url: WSS_URL }) },
    { status: 200, body: JSON.stringify({ ok: true, team_id: TEAM_ID, user_id: BOT_USER_ID }) },
    { status: 200, body: JSON.stringify({ ok: false, error: "channel_not_found" }) },
  ];
  const fetchCalls: { url: string; authorization: string; contentType: string }[] = [];
  mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    fetchCalls.push({
      url: String(input),
      authorization: headers.get("authorization") ?? "",
      contentType: headers.get("content-type") ?? "",
    });
    const next = responses.shift();
    assert.ok(next, "预设响应已用尽");
    return new Response(next.body, { status: next.status, headers: next.headers });
  });
  try {
    const rest = createRestClient({
      botToken: () => "xoxb-bot-token",
      appToken: () => "xapp-app-token",
      signal: new AbortController().signal,
    });
    const opened = await rest("apps.connections.open", {});
    assert.equal(opened.url, WSS_URL);
    await rest("auth.test", {});
    await assert.rejects(
      () => rest("chat.postMessage", { channel: "C1", text: "hi" }),
      (error: unknown) => error instanceof SlackApiError && error.providerCode === "channel_not_found",
    );
    assert.equal(fetchCalls.length, 4);
    assert.match(fetchCalls[0].url, /slack\.com\/api\/apps\.connections\.open$/);
    // 0/1：apps.connections.open 首次 429 + 按 Retry-After 重试（App Token）
    assert.equal(fetchCalls[0].authorization, "Bearer xapp-app-token");
    assert.equal(fetchCalls[1].authorization, "Bearer xapp-app-token");
    // 2/3：auth.test 与 chat.postMessage（Bot Token）
    assert.equal(fetchCalls[2].authorization, "Bearer xoxb-bot-token");
    assert.equal(fetchCalls[3].authorization, "Bearer xoxb-bot-token");
    assert.equal(fetchCalls[0].contentType, "application/json;charset=utf-8");
  } finally {
    mock.restoreAll();
  }
});

test("REST 客户端：form-encoded 方法与 URL 校验", async () => {
  const fetchCalls: { url: string; body: unknown; contentType: string }[] = [];
  mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    fetchCalls.push({
      url: String(input),
      body: init?.body,
      contentType: new Headers(init?.headers).get("content-type") ?? "",
    });
    return new Response(JSON.stringify({ ok: true, upload_url: "https://files.slack.com/upload/v1/x", file_id: "F1" }), { status: 200 });
  });
  try {
    const rest = createRestClient({
      botToken: () => "xoxb-bot-token",
      appToken: () => "xapp-app-token",
      signal: new AbortController().signal,
    });
    const ticket = await rest("files.getUploadURLExternal", { filename: "a.bin", length: 3 });
    assert.equal(ticket.file_id, "F1");
    assert.equal(fetchCalls[0].contentType, "application/x-www-form-urlencoded;charset=utf-8");
    assert.equal(fetchCalls[0].body, "filename=a.bin&length=3");
  } finally {
    mock.restoreAll();
  }
});

test("URL 安全校验：Socket Mode 必须 wss，文件必须 files.slack.com", () => {
  assert.throws(() => validateSocketUrl("https://wss-primary.slack.com/x"), /wss/);
  assert.throws(() => validateSocketUrl("not-a-url"), /Socket Mode/);
  assert.equal(validateSocketUrl("wss://wss-primary.slack.com/x?token=1"), "wss://wss-primary.slack.com/x?token=1");
  assert.throws(() => validateHttpsFileUrl("http://files.slack.com/files-pri/T-F/a", "文件下载"), /files\.slack\.com/);
  assert.throws(() => validateHttpsFileUrl("https://evil.example/files-pri/T-F/a", "文件下载"), /files\.slack\.com/);
  assert.throws(() => validateHttpsFileUrl("https://files.slack.com:8443/a", "文件下载"), /files\.slack\.com/);
  assert.ok(validateHttpsFileUrl("https://files.slack.com/files-pri/T-F/a.pdf", "文件下载").pathname);
});

test("文件下载：fetch 带 redirect:error，file_id 异常字符被清洗进文件名", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-slack-dl-"));
  const fetchCalls: { input: unknown; init: RequestInit }[] = [];
  mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    fetchCalls.push({ input, init: init ?? {} });
    return new Response(Buffer.from("file-bytes"), {
      status: 200,
      headers: { "content-type": "application/pdf" },
    });
  });
  try {
    const downloader = createFileDownloader({
      botToken: () => "xoxb-test-token",
      mediaDir: dir,
      signal: new AbortController().signal,
      maxBytes: async () => 0,
    });
    const path = await downloader(
      "https://files.slack.com/files-pri/T01-F01/download/baogao.pdf",
      { id: "F01/../x", name: "报告.pdf" },
    );
    assert.match(String(fetchCalls[0]?.input ?? ""), /files\.slack\.com/);
    assert.equal(fetchCalls[0]?.init.redirect, "error");
    assert.equal(new Headers(fetchCalls[0]?.init.headers).get("authorization"), "Bearer xoxb-test-token");
    // id 段的 "/" 被清洗为 "_"，不引入路径分隔符
    assert.equal(basename(path), "F01_.._x-报告.pdf");
    assert.equal(readFileSync(path, "utf8"), "file-bytes");
  } finally {
    mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("socketEventData：string/Buffer/包裹对象", () => {
  assert.equal(socketEventData("plain"), "plain");
  assert.equal(socketEventData({ data: Buffer.from("buf") }), "buf");
  assert.equal(socketEventData({ data: new TextEncoder().encode("u8").slice() }), "u8");
  assert.equal(socketEventData({ data: 42 }), null);
});

test("状态文件：重启后 seen 事件去重仍生效", async () => {
  const harness = makeHarness();
  const { rest } = fakeRest(defaultRestHandler());
  const socket = new FakeSocket();
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);
    socket.emitJson({ type: "events_api", envelope_id: "env1", payload: appMentionPayload() });
    await waitFor(() => harness.emitted.length === 1);
    await adapter.stop();

    // 同一 dataDir 上的新实例不应重复投递同一 event_id
    const second = new FakeSocket();
    const harness2Emitted: unknown[] = [];
    const ctx2: AdapterContext<SlackConnection> = {
      ...harness.ctx,
      onMessage: (message) => harness2Emitted.push(message),
    };
    const adapter2 = createAdapter(ctx2, {
      rest,
      openSocket: () => second,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter2, second);
    second.emitJson({ type: "events_api", envelope_id: "env9", payload: appMentionPayload() });
    await drain();
    assert.equal(harness2Emitted.length, 0);
    await adapter2.stop();
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("App Home：app_home_opened(tab=home) 调用 views.publish 展示默认与可用模型，不投递聊天消息，去重且过滤非 home/bot 事件", async () => {
  const harness = makeHarness();
  harness.ctx.modelSummary = async () => ({
    defaultModel: "pi/self-google/gemini-4-hydrogen",
    targetKind: "workspace",
    providers: [
      {
        id: "pi",
        label: "Pi",
        models: [
          { id: "nv-infer/gcp/google/gemini-4-argon", label: "G4-Argon-NV", outputPrice: 15.2 },
          { id: "self-google/gemini-4-hydrogen", label: "G4-Hydrogen-GOOGLE", outputPrice: 7.5 },
        ],
      },
      {
        id: "antigravity",
        label: "Antigravity",
        models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" }],
      },
    ],
  });
  const socket = new FakeSocket();
  const { calls, rest } = fakeRest((call, index) => {
    if (call.method === "views.publish") return { ok: true, view: call.body.view };
    return defaultRestHandler()(call, index);
  });
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    // 打开 Home Tab → ACK + views.publish（模型概览），不触发 onMessage
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-home-1",
      payload: {
        type: "event_callback",
        event_id: "EvHome1",
        event_time: 1700000100,
        api_app_id: "A0TEST01",
        event: {
          type: "app_home_opened",
          user: "U0USER01",
          channel: "D0HOME01",
          tab: "home",
          event_ts: "1700000100.000100",
        },
      },
    });
    await waitFor(() => calls.some((c) => c.method === "views.publish"));
    assert.deepEqual(JSON.parse(socket.sent[0]), { envelope_id: "env-home-1" });
    const publishCalls = calls.filter((c) => c.method === "views.publish");
    assert.equal(publishCalls.length, 1);
    assert.equal(publishCalls[0].body.user_id, "U0USER01");
    const view = publishCalls[0].body.view as {
      type: string;
      blocks: { type: string; text?: { text?: string }; elements?: { text?: string }[] }[];
    };
    assert.equal(view.type, "home");
    const serialized = JSON.stringify(view.blocks);
    assert.ok(view.blocks.some((b) => b.type === "header" && b.text?.text?.includes("模型概览")));
    assert.match(serialized, /默认模型（新会话）/);
    assert.match(serialized, /pi\/self-google\/gemini-4-hydrogen/);
    assert.match(serialized, /输出 \$7\.50\/M/);
    assert.match(serialized, /\$15\.20\/M/);
    assert.match(serialized, / \* 为当前默认/);
    assert.match(serialized, /G4-Hydrogen-GOOGLE/);
    assert.match(serialized, /G4-Argon-NV/);
    assert.match(serialized, /Antigravity/);
    assert.match(serialized, /Gemini 4 Hydrogen/);
    assert.match(serialized, /<@U0USER01>/);
    // 验证等宽表格中 OUTPUT 列（$15.20/M 与 $7.50/M）小数点与 /M 右对齐
    const piSection = view.blocks.find((b) => b.type === "section" && b.text?.text?.includes("G4-Argon-NV"))!.text!.text!;
    const argonLine = piSection.split("\n").find((l) => l.includes("G4-Argon-NV"))!;
    const hydrogenLine = piSection.split("\n").find((l) => l.includes("G4-Hydrogen-GOOGLE"))!;
    assert.equal(argonLine.indexOf("/M"), hydrogenLine.indexOf("/M"));
    assert.equal(argonLine.indexOf("nv-infer/"), hydrogenLine.indexOf("self-google/"));
    assert.equal(harness.emitted.length, 0);

    // 同一 event_id 重复投递不重复发布
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-home-dup",
      payload: {
        type: "event_callback",
        event_id: "EvHome1",
        api_app_id: "A0TEST01",
        event: {
          type: "app_home_opened",
          user: "U0USER01",
          channel: "D0HOME01",
          tab: "home",
          event_ts: "1700000100.000100",
        },
      },
    });
    await drain();
    assert.equal(calls.filter((c) => c.method === "views.publish").length, 1);

    // tab=messages 与机器人自身事件均忽略
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-msg-tab",
      payload: {
        type: "event_callback",
        event_id: "EvHomeMsg",
        api_app_id: "A0TEST01",
        event: {
          type: "app_home_opened",
          user: "U0USER01",
          channel: "D0HOME01",
          tab: "messages",
          event_ts: "1700000101.000100",
        },
      },
    });
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-home-bot",
      payload: {
        type: "event_callback",
        event_id: "EvHomeBot",
        api_app_id: "A0TEST01",
        event: {
          type: "app_home_opened",
          user: BOT_USER_ID,
          channel: "D0HOME01",
          tab: "home",
          event_ts: "1700000102.000100",
        },
      },
    });
    await drain();
    assert.equal(calls.filter((c) => c.method === "views.publish").length, 1);
    assert.equal(harness.errors.length, 0);
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("App Home：modelSummary 异常时回退配置默认模型且单段不超过 Slack 3000 字符上限", async () => {
  const harness = makeHarness();
  harness.ctx.config = slackConfig({
    target: {
      kind: "workspace",
      workspaceId: "ws-1",
      profile: { provider: "pi/nv-infer/gcp/google/gemini-4-argon", systemPrompt: "" },
    },
  });
  let failSummary = true;
  harness.ctx.modelSummary = async () => {
    if (failSummary) throw new Error("snapshot timeout");
    return {
      defaultModel: "pi/model-0",
      targetKind: "workspace",
      providers: [
        {
          id: "pi",
          label: "Pi",
          models: Array.from({ length: 60 }, (_, idx) => ({
            id: `provider-group-${idx}/very-long-model-identifier-segment-${idx}`,
            label: `Model Display ${idx}`,
          })),
        },
      ],
    };
  };
  const socket = new FakeSocket();
  const { calls, rest } = fakeRest((call, index) => {
    if (call.method === "views.publish") return { ok: true, view: call.body.view };
    return defaultRestHandler()(call, index);
  });
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    socket.emitJson({
      type: "events_api",
      envelope_id: "env-home-fallback",
      payload: {
        type: "event_callback",
        event_id: "EvHomeFallback",
        api_app_id: "A0TEST01",
        event: {
          type: "app_home_opened",
          user: "U0USER01",
          channel: "D0HOME01",
          tab: "home",
          event_ts: "1700000150.000100",
        },
      },
    });
    await waitFor(() => calls.some((c) => c.method === "views.publish"));
    assert.ok(harness.logs.some((line) => line.includes("获取模型信息失败")));
    const firstView = calls.find((c) => c.method === "views.publish")!.body.view as {
      blocks: { type: string; text?: { text?: string } }[];
    };
    assert.match(JSON.stringify(firstView.blocks), /pi\/nv-infer\/gcp\/google\/gemini-4-argon/);

    failSummary = false;
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-home-chunked",
      payload: {
        type: "event_callback",
        event_id: "EvHomeChunked",
        api_app_id: "A0TEST01",
        event: {
          type: "app_home_opened",
          user: "U0USER01",
          channel: "D0HOME01",
          tab: "home",
          event_ts: "1700000151.000100",
        },
      },
    });
    await waitFor(() => calls.filter((c) => c.method === "views.publish").length === 2);
    const secondView = calls.filter((c) => c.method === "views.publish")[1]!.body.view as {
      blocks: { type: string; text?: { text?: string } }[];
    };
    assert.ok(secondView.blocks.length <= 100);
    for (const block of secondView.blocks) {
      if (block.text?.text) assert.ok(block.text.text.length <= 3000);
    }
    assert.equal(harness.errors.length, 0);
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("App Home：views.publish 失败仅记告警日志，不污染连接错误态", async () => {
  const harness = makeHarness();
  const socket = new FakeSocket();
  const { rest } = fakeRest((call, index) => {
    if (call.method === "views.publish") {
      return new SlackApiError("Slack views.publish 调用失败（not_enabled）", {
        providerCode: "not_enabled",
      });
    }
    return defaultRestHandler()(call, index);
  });
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    socket.emitJson({
      type: "events_api",
      envelope_id: "env-home-err",
      payload: {
        type: "event_callback",
        event_id: "EvHomeErr",
        api_app_id: "A0TEST01",
        event: {
          type: "app_home_opened",
          user: "U0USER01",
          channel: "D0HOME01",
          tab: "home",
          event_ts: "1700000200.000100",
        },
      },
    });
    await waitFor(() => harness.logs.some((line) => line.includes("Slack App Home 发布失败")));
    assert.ok(harness.logs.some((line) => line.includes("开启 Home Tab")));
    assert.equal(harness.errors.length, 0);
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("Dashboard：绑定/广播!refresh/原位更新/频道聊天隔离/解绑与权限校验", async () => {
  const harness = makeHarness();
  harness.ctx.config = slackConfig({
    policy: {
      groupAdmission: "approval",
      directMessages: "everyone",
      groupUsers: "operators",
      operators: ["U_OP"],
      invocation: "mentions",
    },
    target: {
      kind: "workspace",
      workspaceId: "ws-1",
      profile: { provider: "pi/self-google/gemini-4-hydrogen", systemPrompt: "" },
    },
  });
  let currentConfig = harness.ctx.config;
  harness.ctx.configSnapshot = () => currentConfig;
  harness.ctx.updateConfig = async (fields) => {
    currentConfig = { ...currentConfig, ...fields } as SlackConnection;
  };
  harness.ctx.modelSummary = async () => ({
    defaultModel: currentConfig.target?.kind === "workspace" ? currentConfig.target.profile.provider : null,
    defaultThinkingOptionId: "medium",
    thinkingSource: "model",
    targetKind: "workspace",
    providers: [
      {
        id: "pi",
        label: "Pi",
        models: [
          { id: "self-google/gemini-4-hydrogen", label: "G4-Hydrogen-GOOGLE", defaultThinkingOptionId: "medium", outputPrice: 7.5 },
          { id: "nv-infer/gcp/google/gemini-4-argon", label: "G4-Argon-NV", defaultThinkingOptionId: "high", outputPrice: 15.2 },
        ],
      },
    ],
  });
  harness.ctx.setDefaultPiModel = async (senderId, modelId) => {
    if (senderId !== "U_OP") throw new UserFacingError("只有操作员可以修改");
    currentConfig = {
      ...currentConfig,
      target: {
        kind: "workspace",
        workspaceId: "ws-1",
        profile: { provider: `pi/${modelId}`, systemPrompt: "" },
      },
    };
  };

  let postCount = 0;
  const socket = new FakeSocket();
  const { calls, rest } = fakeRest((call, index) => {
    if (call.method === "chat.postMessage") {
      postCount += 1;
      return { ok: true, ts: `1700000300.000${postCount}00` };
    }
    if (call.method === "chat.update") return { ok: true, ts: call.body.ts };
    if (call.method === "chat.postEphemeral") return { ok: true };
    return defaultRestHandler()(call, index);
  });
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    // 1. 非操作员尝试绑定被拒绝，不修改配置也不进 Bridge
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dash-deny",
      payload: {
        ...appMentionPayload({ channel: "C0DASH", user: "U_STRANGER", text: "<@UBOT01> !dashboard bind", ts: "1700000300.000010" }),
        event_id: "EvDashDeny",
      },
    });
    await waitFor(() => calls.some((c) => c.method === "chat.postEphemeral"));
    assert.equal(currentConfig.dashboardChannelId, undefined);
    assert.equal(harness.emitted.length, 0);

    // 2. 操作员在多机器人同条消息中绑定，发布卡片并记录 dashboardChannelId
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dash-bind",
      payload: {
        type: "event_callback",
        event_id: "EvDashBind",
        api_app_id: "A0TEST01",
        event: {
          type: "app_mention",
          channel: "C0DASH",
          channel_type: "group",
          user: "U_OP",
          text: "<@UBOT01> <@UOTHER> !dashboard bind",
          ts: "1700000300.000020",
        },
      },
    });
    await waitFor(() => calls.filter((c) => c.method === "chat.postMessage").length === 2);
    assert.equal(currentConfig.dashboardChannelId, "C0DASH");
    const postMessages = calls.filter((c) => c.method === "chat.postMessage");
    const postedCard = postMessages[0]!;
    const postedReply = postMessages[1]!;
    assert.equal(postedCard.body.channel, "C0DASH");
    assert.equal(postedCard.body.thread_ts, undefined);
    const cardJson = JSON.stringify(postedCard.body.blocks);
    assert.match(cardJson, /"type":"table"/);
    assert.match(cardJson, /Reasoning Effort/);
    assert.match(cardJson, /medium/);
    assert.match(cardJson, /模型默认/);
    assert.match(cardJson, /\$7\.50\/M/);
    assert.doesNotMatch(cardJson, /!refresh/);
    const postedBlocks = postedCard.body.blocks as { type: string; elements?: { action_id?: string }[]; text?: { text?: string } }[];
    assert.ok(postedBlocks.length <= 50);
    assert.ok(postedBlocks.some((b) => b.type === "table"));
    assert.ok(postedBlocks.some((b) => b.type === "actions" && b.elements?.some((e) => e.action_id === "paseo_dashboard_refresh")));
    assert.ok(postedBlocks.some((b) => b.type === "actions" && b.elements?.some((e) => e.action_id === "paseo_dashboard_set_default_model")));
    assert.equal(postedReply.body.channel, "C0DASH");
    assert.equal(postedReply.body.thread_ts, "1700000300.000100");
    const replyJson = JSON.stringify(postedReply.body.blocks);
    assert.match(replyJson, /"type":"table"/);
    assert.match(replyJson, /默认 Reasoning/);
    assert.match(replyJson, /\$15\.20\/M/);
    assert.match(replyJson, /!refresh/);
    assert.equal(harness.emitted.length, 0);

    // 3. 广播 !refresh（无需 @）触发主卡与 thread 回复原位 chat.update
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dash-refresh",
      payload: {
        type: "event_callback",
        event_id: "EvDashRefresh",
        api_app_id: "A0TEST01",
        event: {
          type: "message",
          channel: "C0DASH",
          channel_type: "group",
          user: "U_OP",
          text: "!refresh",
          ts: "1700000301.000010",
        },
      },
    });
    await waitFor(() => calls.filter((c) => c.method === "chat.update").length === 2);
    const updates = calls.filter((c) => c.method === "chat.update");
    assert.equal(updates[0]!.body.ts, "1700000300.000100");
    assert.equal(updates[1]!.body.ts, "1700000300.000200");
    assert.equal(harness.emitted.length, 0);

    // 4. Dashboard 频道内的普通 @ 消息被隔离，不创建会话，仅发临时提示
    const ephemeralCountBefore = calls.filter((c) => c.method === "chat.postEphemeral").length;
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dash-chat",
      payload: {
        ...appMentionPayload({ channel: "C0DASH", user: "U_OP", text: "<@UBOT01> 帮我看看代码", ts: "1700000302.000010" }),
        event_id: "EvDashChat",
      },
    });
    await waitFor(() => calls.filter((c) => c.method === "chat.postEphemeral").length > ephemeralCountBefore);
    assert.equal(harness.emitted.length, 0);

    // 5. 解绑后恢复正常消息投递
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dash-unbind",
      payload: {
        ...appMentionPayload({ channel: "C0DASH", user: "U_OP", text: "<@UBOT01> !dashboard unbind", ts: "1700000303.000010" }),
        event_id: "EvDashUnbind",
      },
    });
    await waitFor(() => currentConfig.dashboardChannelId === undefined);
    socket.emitJson({
      type: "events_api",
      envelope_id: "env-dash-after-unbind",
      payload: {
        ...appMentionPayload({ channel: "C0DASH", user: "U_OP", text: "<@UBOT01> 恢复对话", ts: "1700000304.000010" }),
        event_id: "EvDashAfterUnbind",
      },
    });
    await waitFor(() => harness.emitted.length === 1);
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("Dashboard：hello 自动发布、interactive 按钮/下拉改默认模型及删卡自动重发", async () => {
  const harness = makeHarness();
  harness.ctx.config = slackConfig({
    dashboardChannelId: "C0DASH",
    policy: {
      groupAdmission: "approval",
      directMessages: "everyone",
      groupUsers: "operators",
      operators: ["U_OP"],
      invocation: "mentions",
    },
    target: {
      kind: "workspace",
      workspaceId: "ws-1",
      profile: { provider: "pi/self-google/gemini-4-hydrogen", systemPrompt: "" },
    },
  });
  let currentConfig = harness.ctx.config;
  harness.ctx.configSnapshot = () => currentConfig;
  harness.ctx.modelSummary = async () => ({
    defaultModel: currentConfig.target?.kind === "workspace" ? currentConfig.target.profile.provider : null,
    defaultThinkingOptionId: "high",
    thinkingSource: "configured",
    targetKind: "workspace",
    providers: [
      {
        id: "pi",
        label: "Pi",
        models: [
          { id: "self-google/gemini-4-hydrogen", label: "G4-Hydrogen-GOOGLE", defaultThinkingOptionId: "medium", outputPrice: 7.5 },
          { id: "nv-infer/gcp/google/gemini-4-argon", label: "G4-Argon-NV", defaultThinkingOptionId: "high", outputPrice: 15.2 },
        ],
      },
    ],
  });
  harness.ctx.setDefaultPiModel = async (_senderId, modelId) => {
    currentConfig = {
      ...currentConfig,
      target: {
        kind: "workspace",
        workspaceId: "ws-1",
        profile: { provider: `pi/${modelId}`, systemPrompt: "" },
      },
    };
  };

  let postCount = 0;
  let simulateMissingOnUpdate = false;
  const socket = new FakeSocket();
  const { calls, rest } = fakeRest((call, index) => {
    if (call.method === "chat.postMessage") {
      postCount += 1;
      return { ok: true, ts: `1700000400.000${postCount}00` };
    }
    if (call.method === "chat.update") {
      if (simulateMissingOnUpdate) {
        simulateMissingOnUpdate = false;
        return new SlackApiError("Slack chat.update 调用失败（message_not_found）", {
          providerCode: "message_not_found",
        });
      }
      return { ok: true, ts: call.body.ts };
    }
    if (call.method === "chat.postEphemeral") return { ok: true };
    return defaultRestHandler()(call, index);
  });
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    // hello 自动发布精简主卡 + thread 全量回复
    await waitFor(() => calls.filter((c) => c.method === "chat.postMessage").length === 2);
    assert.equal(postCount, 2);

    // 点击刷新按钮 → ACK + 原位更新主卡与 thread 回复
    socket.emitJson({
      type: "interactive",
      envelope_id: "env-btn-refresh",
      payload: {
        type: "block_actions",
        user: { id: "U_OP" },
        channel: { id: "C0DASH" },
        message: { ts: "1700000400.000100" },
        actions: [{ action_id: "paseo_dashboard_refresh", type: "button", value: "refresh" }],
      },
    });
    await waitFor(() => calls.filter((c) => c.method === "chat.update").length === 2);
    assert.ok(socket.sent.some((raw) => raw.includes("env-btn-refresh")));

    // 下拉选择新默认模型 → 修改默认模型并原位刷新主卡与 thread 回复
    socket.emitJson({
      type: "interactive",
      envelope_id: "env-select-model",
      payload: {
        type: "block_actions",
        user: { id: "U_OP" },
        channel: { id: "C0DASH" },
        message: { ts: "1700000400.000100" },
        actions: [
          {
            action_id: "paseo_dashboard_set_default_model",
            type: "static_select",
            selected_option: { value: "nv-infer/gcp/google/gemini-4-argon" },
          },
        ],
      },
    });
    await waitFor(() => calls.filter((c) => c.method === "chat.update").length >= 4);
    assert.equal(
      currentConfig.target?.kind === "workspace" ? currentConfig.target.profile.provider : null,
      "pi/nv-infer/gcp/google/gemini-4-argon",
    );
    const latestUpdates = calls.filter((c) => c.method === "chat.update").slice(-2);
    assert.match(JSON.stringify(latestUpdates[0]!.body.blocks), /pi\/nv-infer\/gcp\/google\/gemini-4-argon/);
    assert.match(JSON.stringify(latestUpdates[0]!.body.blocks), /已指定/);
    assert.match(JSON.stringify(latestUpdates[1]!.body.blocks), /⭐ G4-Argon-NV/);

    // 主卡被删除（chat.update 返回 message_not_found）→ 自动补发新主卡及新 thread 回复
    simulateMissingOnUpdate = true;
    await adapter.refreshDashboard();
    assert.equal(postCount, 4);
    const repostReply = calls.filter((c) => c.method === "chat.postMessage")[3]!;
    assert.equal(repostReply.body.thread_ts, "1700000400.000300");
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("openDirectChat 与 rememberThread：支持主动打开 DM 并标记 thread 免 @ 触发", async () => {
  const harness = makeHarness();
  const socket = new FakeSocket();
  const fallback = defaultRestHandler();
  const { calls, rest } = fakeRest((call, index) => {
    if (call.method === "conversations.open") {
      return { ok: true, channel: { id: "D_OPENED_01" } };
    }
    if (call.method === "chat.postMessage") {
      return { ok: true, ts: "1700000500.000100" };
    }
    if (call.method === "conversations.history") {
      return { ok: true, messages: [{ ts: "1700000500.000100", user: BOT_USER_ID, text: "接管卡片" }] };
    }
    return fallback(call, index);
  });
  let adapter: SlackAdapter | undefined;
  try {
    adapter = createAdapter(harness.ctx, {
      rest,
      openSocket: () => socket,
      downloadFile: async () => "",
      uploadBytes: async () => ({ status: 200 }),
    });
    await startWithSocket(adapter, socket);

    const chatId = await adapter.openDirectChat("U_HUMAN_99");
    assert.equal(chatId, "D_OPENED_01");
    const openCall = calls.find((c) => c.method === "conversations.open");
    assert.deepEqual(openCall?.body, { users: "U_HUMAN_99" });

    const sent = await adapter.sendText({ chatId, text: "🔗 已接管对话" });
    assert.equal(sent.messageId, "1700000500.000100");
    adapter.rememberThread("C0CHANNEL", "1700000500.000100");

    socket.emitJson({
      type: "events_api",
      envelope_id: "env-handoff-reply",
      payload: {
        type: "event_callback",
        event_id: "EvHandoff1",
        event: {
          type: "message",
          channel: "C0CHANNEL",
          channel_type: "channel",
          user: "U_HUMAN_99",
          text: "不用 @ 也能续聊",
          ts: "1700000505.000200",
          thread_ts: "1700000500.000100",
        },
      },
    });
    await waitFor(() => harness.emitted.length === 1);
    const msg = harness.emitted[0] as { threadId?: string; trigger: { replyToBot: boolean } };
    assert.equal(msg.threadId, "1700000500.000100");
    assert.equal(msg.trigger.replyToBot, true);
  } finally {
    await adapter?.stop();
    await harness.cleanup();
  }
});

test("reactions：addReaction 与 removeReaction 支持幂等处理与 missing_scope 提示", async () => {
  const harness = makeHarness();
  try {
    let addCount = 0;
    let removeCount = 0;
    const { calls, rest } = fakeRest((call, index) => {
      if (call.method === "reactions.add") {
        addCount += 1;
        if (addCount === 2) {
          return new SlackApiError("Slack reactions.add 调用失败（already_reacted）", {
            providerCode: "already_reacted",
          });
        }
        if (addCount === 3) {
          return new SlackApiError("Slack reactions.add 调用失败（missing_scope）", {
            providerCode: "missing_scope",
          });
        }
        return { ok: true };
      }
      if (call.method === "reactions.remove") {
        removeCount += 1;
        if (removeCount === 2) {
          return new SlackApiError("Slack reactions.remove 调用失败（no_reaction）", {
            providerCode: "no_reaction",
          });
        }
        return { ok: true };
      }
      return defaultRestHandler()(call, index);
    });
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    assert.equal(adapter.capabilities.reactions, true);

    await adapter.addReaction("1700000000.000100", "D0DIRECT", ":eyes:");
    await adapter.addReaction("1700000000.000100", "D0DIRECT", "eyes");
    await assert.rejects(
      () => adapter.addReaction("1700000000.000100", "D0DIRECT", "white_check_mark"),
      (error: unknown) => error instanceof UserFacingError && /reactions:write/.test(error.message),
    );
    await adapter.removeReaction("1700000000.000100", "D0DIRECT", "eyes");
    await adapter.removeReaction("1700000000.000100", "D0DIRECT", "eyes");

    const addCall = calls.find((c) => c.method === "reactions.add");
    assert.deepEqual(addCall?.body, {
      channel: "D0DIRECT",
      timestamp: "1700000000.000100",
      name: "eyes",
    });
    const removeCall = calls.find((c) => c.method === "reactions.remove");
    assert.deepEqual(removeCall?.body, {
      channel: "D0DIRECT",
      timestamp: "1700000000.000100",
      name: "eyes",
    });
  } finally {
    await harness.cleanup();
  }
});

test("taskStream：plan 模式启动、去重增量追加、终稿 chunks 合一且不混传顶层 markdown_text", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest(defaultRestHandler());
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });

    const handle = await adapter.startTaskStream({
      chatId: "C0CHANNEL",
      threadId: "1700000000.000100",
      recipientUserId: "U_USER_1",
      title: "Working...",
    });
    assert.equal(handle.fallback, false);
    assert.equal(handle.streamId, "1700000099.000100");

    const startCall = calls.find((c) => c.method === "chat.startStream")!;
    assert.deepEqual(startCall.body, {
      channel: "C0CHANNEL",
      task_display_mode: "plan",
      thread_ts: "1700000000.000100",
      recipient_team_id: TEAM_ID,
      recipient_user_id: "U_USER_1",
      chunks: [{ type: "plan_update", title: "Working..." }],
    });

    await adapter.updateTaskStream(handle.streamId, {
      title: "Working (0/1) · 2s",
      tasks: [{ id: "tool:c1", title: "Read server/bridge.ts", status: "in_progress" }],
    });
    // Identical update is deduped and produces no API call.
    await adapter.updateTaskStream(handle.streamId, {
      title: "Working (0/1) · 2s",
      tasks: [{ id: "tool:c1", title: "Read server/bridge.ts", status: "in_progress" }],
    });
    assert.equal(calls.filter((c) => c.method === "chat.appendStream").length, 1);

    const finished = await adapter.finishTaskStream(handle.streamId, {
      title: "Completed 1 step · 4s",
      tasks: [{ id: "tool:c1", title: "Read server/bridge.ts", status: "complete", output: "ok" }],
      markdownText: "All checks passed.",
    });
    assert.equal(finished.messageId, "1700000099.000100");

    const stopCall = calls.find((c) => c.method === "chat.stopStream")!;
    assert.equal("markdown_text" in stopCall.body, false);
    assert.deepEqual(stopCall.body.chunks, [
      { type: "task_update", id: "tool:c1", title: "Read server/bridge.ts", status: "complete", output: "ok" },
      { type: "plan_update", title: "Completed 1 step · 4s" },
      { type: "markdown_text", text: "All checks passed." },
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("taskStream：无任务直出答复省略空 plan_update；不可用时回退占位 + chat.update", async () => {
  const harness = makeHarness();
  try {
    const { calls, rest } = fakeRest(defaultRestHandler());
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const handle = await adapter.startTaskStream({
      chatId: "D0DIRECT",
      threadId: "1700000000.000100",
      title: "Working...",
    });
    await adapter.finishTaskStream(handle.streamId, {
      title: "Completed · 1s",
      tasks: [],
      markdownText: "2",
    });
    const stopCall = calls.find((c) => c.method === "chat.stopStream")!;
    assert.deepEqual(stopCall.body.chunks, [{ type: "markdown_text", text: "2" }]);
  } finally {
    await harness.cleanup();
  }

  const fallbackHarness = makeHarness();
  try {
    const { calls, rest } = fakeRest((call, index) => {
      if (call.method === "chat.startStream") {
        return new SlackApiError("Slack chat.startStream 调用失败（feature_not_enabled）", {
          providerCode: "feature_not_enabled",
        });
      }
      if (call.method === "chat.postMessage") return { ok: true, ts: "1700000022.000100" };
      return defaultRestHandler()(call, index);
    });
    const adapter = createAdapter(fallbackHarness.ctx, { ...stubDeps(fallbackHarness.ctx), rest });
    const handle = await adapter.startTaskStream({
      chatId: "D0DIRECT",
      threadId: "1700000000.000100",
      title: "Working...",
    });
    assert.equal(handle.fallback, true);
    assert.equal(handle.streamId, "1700000022.000100");
    await adapter.updateTaskStream(handle.streamId, { fallbackText: "⏳ 5s · Working..." });
    await adapter.finishTaskStream(handle.streamId, { markdownText: "最终答案" });
    const updates = calls.filter((c) => c.method === "chat.update");
    assert.equal(updates.length, 2);
    assert.equal(updates[0]!.body.text, "⏳ 5s · Working...");
    assert.equal(updates[1]!.body.text, "最终答案");
  } finally {
    await fallbackHarness.cleanup();
  }
});

test("taskStream：超 8.5 分钟或超 48 步自动切流，append 失败时终稿仍经 postMessage 送达", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const harness = makeHarness();
  try {
    let streamSeq = 0;
    const { calls, rest } = fakeRest((call, index) => {
      if (call.method === "chat.startStream") {
        streamSeq += 1;
        return { ok: true, ts: `170000010${streamSeq}.000100` };
      }
      return defaultRestHandler()(call, index);
    });
    const adapter = createAdapter(harness.ctx, { ...stubDeps(harness.ctx), rest });
    const handle = await adapter.startTaskStream({
      chatId: "D0DIRECT",
      threadId: "1700000000.000100",
      title: "Working...",
    });

    // 1. Trigger age rotation after 8.5 minutes.
    await adapter.updateTaskStream(handle.streamId, {
      title: "Working (0/1) · 2s",
      tasks: [{ id: "tool:1", title: "Run command: sleep", status: "in_progress" }],
    });
    t.mock.timers.tick(SLACK_TASK_STREAM_MAX_AGE_MS + 1_000);
    await adapter.updateTaskStream(handle.streamId, {
      title: "Working (1/2) · 511s",
      tasks: [
        { id: "tool:1", title: "Run command: sleep", status: "complete" },
        { id: "tool:2", title: "Run command: npm test", status: "in_progress" },
      ],
    });
    assert.equal(calls.filter((c) => c.method === "chat.startStream").length, 2);
    assert.equal(calls.filter((c) => c.method === "chat.stopStream").length, 1);

    // 2. Trigger task-count rotation (> 48 unique tasks).
    const manyTasks = Array.from({ length: SLACK_TASK_STREAM_MAX_TASKS }, (_, idx) => ({
      id: `bulk:${idx}`,
      title: `Read file-${idx}.ts`,
      status: "complete" as const,
    }));
    await adapter.updateTaskStream(handle.streamId, {
      title: "Working (48/48) · 520s",
      tasks: manyTasks,
    });
    assert.equal(calls.filter((c) => c.method === "chat.startStream").length, 3);

    const done = await adapter.finishTaskStream(handle.streamId, {
      title: "Completed · 530s",
      tasks: manyTasks,
      markdownText: "Done after rotations.",
    });
    assert.equal(done.messageId, "1700000103.000100");
  } finally {
    t.mock.timers.reset();
    await harness.cleanup();
  }

  // 3. Broken appendStream falls back to postMessage on finish.
  const brokenHarness = makeHarness();
  try {
    const { calls, rest } = fakeRest((call, index) => {
      if (call.method === "chat.appendStream") {
        return new SlackApiError("Slack chat.appendStream 调用失败（message_not_in_streaming_state）", {
          providerCode: "message_not_in_streaming_state",
        });
      }
      if (call.method === "chat.postMessage") return { ok: true, ts: "1700000200.000100" };
      return defaultRestHandler()(call, index);
    });
    const adapter = createAdapter(brokenHarness.ctx, { ...stubDeps(brokenHarness.ctx), rest });
    const handle = await adapter.startTaskStream({
      chatId: "D0DIRECT",
      threadId: "1700000000.000100",
      title: "Working...",
    });
    await adapter.updateTaskStream(handle.streamId, {
      title: "Working (0/1) · 2s",
      tasks: [{ id: "tool:1", title: "Read a.ts", status: "in_progress" }],
    });
    const done = await adapter.finishTaskStream(handle.streamId, {
      title: "Completed 1 step · 5s",
      markdownText: "Recovered answer",
    });
    assert.equal(done.messageId, "1700000200.000100");
    assert.equal(calls.filter((c) => c.method === "chat.postMessage").length, 1);
  } finally {
    await brokenHarness.cleanup();
  }
});
