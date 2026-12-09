import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { Bridge } from "../server/bridge.ts";
import { CHANNEL_DEFINITIONS } from "../server/channels/registry.ts";
import type { AdapterContext, ChannelAdapter } from "../server/channels/types.ts";
import { DeferredRegistry } from "../server/deferred.ts";
import {
  extractRecentContext,
  formatSlackHandoffCard,
  parseDetachCommand,
  parseSlackThreadKey,
  truncateContextLine,
} from "../server/handoff.ts";
import { Manager } from "../server/manager.ts";
import { AgentQueue } from "../server/queue.ts";
import { Registry } from "../server/registry.ts";
import { Router } from "../server/routing.ts";
import { StateStore } from "../server/state-store.ts";
import { connectionSchema, emptyPolicy, type Connection } from "../shared/config.ts";
import { parseSlackHandoffArgs } from "../shared/handoff.ts";
import type { NormalizedMessage, OutboundText, SendResult } from "../shared/model.ts";
import { imSettings } from "../shared/settings.ts";

const SLACK_ID = "00000000-0000-4000-8000-000000000010";
const SLACK_OP = "U_OPERATOR_1";

function slackConnection(overrides: Partial<Extract<Connection, { channel: "slack" }>> = {}): Connection {
  return connectionSchema.parse({
    id: SLACK_ID,
    channel: "slack",
    name: "SlackMain",
    enabled: true,
    target: {
      kind: "workspace",
      workspaceId: "ws-default",
      profile: { provider: "pi/nv-openrouter/openai/gpt-6.1-terra", systemPrompt: "" },
    },
    bindings: {},
    policy: { ...emptyPolicy(), operators: [SLACK_OP] },
    revision: 0,
    teamId: "T_TEST",
    botUserId: "U_BOT",
    ...overrides,
  }) as Connection;
}

test("parseSlackHandoffArgs parses new flag and connection query", () => {
  assert.deepEqual(parseSlackHandoffArgs(""), { forceNew: false });
  assert.deepEqual(parseSlackHandoffArgs("new"), { forceNew: true });
  assert.deepEqual(parseSlackHandoffArgs(" --NEW  SlackNV "), {
    forceNew: true,
    connectionQuery: "SlackNV",
  });
  assert.deepEqual(parseSlackHandoffArgs("SlackNV new"), {
    forceNew: true,
    connectionQuery: "SlackNV",
  });
});

test("parseDetachCommand matches standalone !detach only", () => {
  assert.equal(parseDetachCommand("!detach"), true);
  assert.equal(parseDetachCommand("  !DETACH  "), true);
  assert.equal(parseDetachCommand("!detach now"), false);
  assert.equal(parseDetachCommand("!detach\nextra"), false);
  assert.equal(parseDetachCommand("please !detach"), false);
});

test("extractRecentContext filters non-chat entries, aggregates split assistant rows, and truncates safely", () => {
  const entries = [
    { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "第一轮提问" } },
    { seqStart: 2, seqEnd: 2, item: { type: "reasoning", text: "hidden thought" } },
    { seqStart: 3, seqEnd: 3, item: { type: "assistant_message", messageId: "m1", text: "第一轮" } },
    { seqStart: 4, seqEnd: 4, item: { type: "tool_call", name: "shell", status: "completed" } },
    { seqStart: 5, seqEnd: 5, item: { type: "assistant_message", messageId: "m1", text: "回答" } },
    { seqStart: 6, seqEnd: 6, item: { type: "user_message", text: "第二轮\n  换行提问" } },
    { seqStart: 7, seqEnd: 7, item: { type: "compaction", status: "completed" } },
    { seqStart: 8, seqEnd: 8, item: { type: "assistant_message", messageId: "m2", text: "第二轮回答" } },
    { seqStart: 9, seqEnd: 9, item: { type: "user_message", text: "第三轮提问" } },
  ];
  const recent = extractRecentContext(entries, 3, 20);
  assert.deepEqual(recent, [
    { role: "user", text: "第二轮 换行提问" },
    { role: "assistant", text: "第二轮回答" },
    { role: "user", text: "第三轮提问" },
  ]);
  const fullFour = extractRecentContext(entries, 4, 20);
  assert.equal(fullFour[0]?.text, "第一轮回答");

  // Surrogate pair emoji truncation must not split codepoints.
  assert.equal(truncateContextLine("🎉".repeat(5), 3), "🎉🎉🎉…");
});

test("formatSlackHandoffCard uses user/assistant emojis and concise metadata", () => {
  const card = formatSlackHandoffCard({
    title: "重构`脚本`任务",
    agentId: "abcdef12-3456-7890-abcd-1234567890ab",
    status: "idle",
    provider: "codex",
    model: "gpt-6.2-sol",
    cwd: "/tmp/other-workspace",
    recent: [
      { role: "user", text: "帮我检查部署脚本" },
      { role: "assistant", text: "已经检查完成，问题出在参数解析…" },
    ],
    watchingActiveTurn: false,
  });
  assert.match(card, /🔗 \*\*已接管 Paseo 对话：`重构'脚本'任务`\*\*/);
  assert.match(card, /`id: abcdef1`/);
  assert.match(card, /`空闲 \(idle\)`/);
  assert.match(card, /`codex \/ gpt-6\.2-sol`/);
  assert.match(card, /`cwd: \/tmp\/other-workspace`/);
  assert.match(card, /- 👤 帮我检查部署脚本/);
  assert.match(card, /- 🤖 已经检查完成，问题出在参数解析…/);
  assert.ok(!card.includes("User："));
  assert.ok(!card.includes("Assistant："));
  assert.deepEqual(parseSlackThreadKey("dm:D123:1700.1"), { chatId: "D123", threadId: "1700.1" });
});

test("Manager.handoff binds cross-workspace Paseo agent to Slack DM, reuses thread, and supports forceNew", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "paseo-handoff-"));
  const registryPath = join(temp, "connections.json");
  const manager = new Manager(temp, temp);
  (manager as unknown as { registry: Registry }).registry = new Registry(registryPath);
  await manager.registry.add(slackConnection());
  t.mock.method(manager.secrets, "read", async () => ({ botToken: "xoxb-test", appToken: "xapp-test" }));
  t.mock.method(StateStore.prototype, "load", async () => {});

  const sent: OutboundText[] = [];
  const rememberedOwn: string[] = [];
  const rememberedThreads: [string, string][] = [];
  const sentPrompts: { agentId: string; text: string }[] = [];
  let ctxRef!: AdapterContext;

  t.mock.method(CHANNEL_DEFINITIONS.slack, "create", (ctx: AdapterContext): ChannelAdapter => {
    ctxRef = ctx;
    return {
      channel: "slack",
      capabilities: {
        progress: "edit",
        markdown: "custom",
        uploadImage: true,
        uploadFile: true,
        reactions: false,
        typing: false,
        maxChunkChars: 11_000,
        threads: true,
      },
      async start() {
        ctx.onReady?.();
      },
      async stop() {},
      async openDirectChat(userId: string) {
        assert.equal(userId, SLACK_OP);
        return "D_DM_01";
      },
      rememberOwnMessage(messageId: string) {
        rememberedOwn.push(messageId);
      },
      rememberThread(chatId: string, threadId: string) {
        rememberedThreads.push([chatId, threadId]);
      },
      async sendText(outbound: OutboundText): Promise<SendResult> {
        sent.push(outbound);
        return { messageId: `170000000${sent.length}.000100` };
      },
      async editMessage() {},
    };
  });

  const externalAgentId = "agent-external-99";
  let agentActiveTurn = false;
  const externalHandle = {
    id: externalAgentId,
    async refresh() {
      return {
        agent: {
          id: externalAgentId,
          title: "其他工作区排查",
          provider: "codex",
          runtimeInfo: { model: "gpt-6.2-sol" },
          workspaceId: "ws-completely-different",
          cwd: "/tmp/unrelated-repo",
          status: agentActiveTurn ? "running" : "idle",
          activeTurn: agentActiveTurn,
          archivedAt: null,
          pendingPermissions: [],
        },
      };
    },
    async send(text: string) {
      sentPrompts.push({ agentId: externalAgentId, text });
    },
    async waitForFinish() {
      return { status: "idle", lastMessage: "后续回复完成" };
    },
    timeline: {
      refetch: async () => ({
        epoch: "e1",
        entries: [
          { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "第一步排查" } },
          { seqStart: 2, seqEnd: 2, item: { type: "tool_call", name: "shell", status: "completed" } },
          { seqStart: 3, seqEnd: 3, item: { type: "assistant_message", messageId: "a1", text: "第一步结果" } },
          { seqStart: 4, seqEnd: 4, item: { type: "user_message", text: "第二步确认" } },
        ],
        error: null,
      }),
    },
  };
  t.mock.method(manager, "daemon", async () => ({
    agents: {
      ref: () => externalHandle,
      list: async () => ({ entries: [], pageInfo: { nextCursor: null } }),
    },
    workspaces: { list: async () => ({ entries: [] }) },
    providers: { snapshot: async () => ({ entries: [] }) },
  }) as unknown as PaseoApi);

  const internal = manager as unknown as {
    activate(connection: Connection): Promise<void>;
    active: Map<string, { state: StateStore; startTask: Promise<void> }>;
  };

  try {
    await internal.activate(manager.registry.list()[0]!);
    await internal.active.get(SLACK_ID)!.startTask;

    const first = await manager.handoff({ agentId: externalAgentId });
    assert.equal(first.reused, false);
    assert.equal(first.watchingActiveTurn, false);
    assert.equal(first.chatId, "D_DM_01");
    assert.equal(first.conversationKey, `dm:D_DM_01:${first.threadId}`);
    assert.match(sent[0]!.text, /其他工作区排查/);
    assert.match(sent[0]!.text, /\/tmp\/unrelated-repo/);
    assert.match(sent[0]!.text, /- 👤 第一步排查/);
    assert.match(sent[0]!.text, /- 🤖 第一步结果/);
    assert.match(sent[0]!.text, /- 👤 第二步确认/);
    assert.ok(rememberedOwn.includes(first.threadId));
    assert.deepEqual(rememberedThreads[0], ["D_DM_01", first.threadId]);

    const updatedConfig = manager.registry.get(SLACK_ID)!;
    assert.deepEqual(updatedConfig.bindings[first.conversationKey], {
      kind: "agent",
      agentId: externalAgentId,
      sharedHistory: false,
    });
    assert.equal(updatedConfig.revision, 1);

    // Repeating /slack reuses the existing thread instead of opening a new one.
    const reused = await manager.handoff({ agentId: externalAgentId });
    assert.equal(reused.reused, true);
    assert.equal(reused.conversationKey, first.conversationKey);
    assert.equal(sent[1]!.threadId, first.threadId);
    assert.match(sent[1]!.text, /继续使用此 thread/);

    // /slack new opens a new thread and cleanly replaces the old single-owner binding.
    const forced = await manager.handoff({ agentId: externalAgentId, forceNew: true });
    assert.equal(forced.reused, false);
    assert.notEqual(forced.threadId, first.threadId);
    const afterForce = manager.registry.get(SLACK_ID)!;
    assert.equal(afterForce.bindings[first.conversationKey], undefined);
    assert.deepEqual(afterForce.bindings[forced.conversationKey], {
      kind: "agent",
      agentId: externalAgentId,
      sharedHistory: false,
    });

    // Replying in the new Slack thread routes directly to the cross-workspace agent.
    const inbound: NormalizedMessage = {
      channel: "slack",
      connectionId: SLACK_ID,
      kind: "dm",
      chatId: "D_DM_01",
      threadId: forced.threadId,
      senderId: SLACK_OP,
      messageId: "1700000999.000100",
      timestamp: Date.now(),
      text: "在 Slack 继续排查",
      trigger: { mention: true, replyToBot: true, command: false },
    };
    ctxRef.onMessage(inbound);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(sentPrompts, [{ agentId: externalAgentId, text: "在 Slack 继续排查" }]);
  } finally {
    await manager.stop();
    await rm(temp, { recursive: true, force: true });
  }
});

test("Manager.handoff relays active in-flight turn (Option 2) and !detach aborts and unbinds", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "paseo-handoff-active-"));
  const stateDir = join(temp, "state");
  const state = new StateStore(SLACK_ID, stateDir);
  let config = slackConnection();

  const sent: (OutboundText & { messageId?: string })[] = [];
  const edited: { messageId: string; text: string }[] = [];
  const unbound: string[] = [];
  const controller = new AbortController();
  const queue = new AgentQueue();
  const deferred = new DeferredRegistry({ sweep: async () => true });

  const adapter: ChannelAdapter = {
    channel: "slack",
    capabilities: {
      progress: "edit",
      markdown: "custom",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 11_000,
      threads: true,
    },
    async start() {},
    async stop() {},
    async sendText(outbound: OutboundText): Promise<SendResult> {
      const messageId = `msg-${sent.length + 1}`;
      sent.push({ ...outbound, messageId });
      return { messageId };
    },
    async editMessage(messageId: string, _chatId: string, text: string) {
      edited.push({ messageId, text });
    },
  };

  let finishGate = Promise.withResolvers<{ status: string; lastMessage?: string }>();
  const api = {
    agents: {
      ref: () => ({
        id: "agent-running-1",
        async refresh() {
          return {
            agent: {
              id: "agent-running-1",
              status: "running",
              archivedAt: null,
              activeTurn: true,
              workspaceId: "ws-other",
              cwd: "/tmp/other",
              pendingPermissions: [],
            },
          };
        },
        async send() {
          throw new Error("should not dispatch a new prompt during handoff observation");
        },
        waitForFinish: () => finishGate.promise,
        timeline: {
          refetch: async () => ({ epoch: "e1", entries: [], error: null }),
        },
      }),
    },
  } as unknown as PaseoApi;

  const bridge = new Bridge(
    {
      connectionId: SLACK_ID,
      config: () => config,
      adapter: () => adapter,
      state,
      queue,
      daemon: async () => api,
      unbindConversation: async (key) => {
        unbound.push(key);
        const nextBindings = { ...config.bindings };
        delete nextBindings[key];
        config = { ...config, bindings: nextBindings };
        return true;
      },
      settings: async () => imSettings.schema.parse({}),
      deferred: { track() {}, resolve() {} },
      followups: { track() {} },
      signal: controller.signal,
      log() {},
    },
    new Router(async () => api),
  );

  try {
    // 1) Observe an in-flight turn at handoff time -> delivers result without followup.
    const convKey1 = "dm:D1:1700.1";
    config = { ...config, bindings: { [convKey1]: { kind: "agent", agentId: "agent-running-1", sharedHistory: false } } };
    const obs = bridge.observeHandoffTurn({
      messageId: "handoff:1700.1:a",
      conversationKey: convKey1,
      chatId: "D1",
      threadId: "1700.1",
      agentId: "agent-running-1",
      after: { epoch: "e1", seq: 10 },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    finishGate.resolve({ status: "idle", lastMessage: "正在跑的回合已完成" });
    await obs;
    assert.equal(edited.at(-1)?.text, "正在跑的回合已完成");
    assert.equal(state.job("handoff:1700.1:a")?.delivery, "done");
    assert.equal(state.job("handoff:1700.1:a")?.followup, null);

    // 2) !detach while another handoff observer is waiting aborts cleanly and unbinds.
    finishGate = Promise.withResolvers();
    const convKey2 = "dm:D1:1700.2";
    config = { ...config, bindings: { [convKey2]: { kind: "agent", agentId: "agent-running-1", sharedHistory: false } } };
    await state.mutate((draft) => {
      draft.conversations[convKey2] = { title: "t", agentId: "agent-running-1", workspaceId: "ws-other", updatedAt: 1 };
    });
    const obs2 = bridge.observeHandoffTurn({
      messageId: "handoff:1700.2:b",
      conversationKey: convKey2,
      chatId: "D1",
      threadId: "1700.2",
      agentId: "agent-running-1",
      after: { epoch: "e1", seq: 11 },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Non-operator is denied !detach.
    await bridge.handle({
      channel: "slack",
      connectionId: SLACK_ID,
      kind: "dm",
      chatId: "D1",
      threadId: "1700.2",
      senderId: "U_OTHER",
      messageId: "m-detach-deny",
      timestamp: Date.now(),
      text: "!detach",
      trigger: { mention: true, replyToBot: true, command: true },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(sent.at(-1)!.text, /操作员/);
    assert.equal(unbound.length, 0);

    // Operator sends !detach -> unbinds, clears conversation, aborts observer.
    await bridge.handle({
      channel: "slack",
      connectionId: SLACK_ID,
      kind: "dm",
      chatId: "D1",
      threadId: "1700.2",
      senderId: SLACK_OP,
      messageId: "m-detach-ok",
      timestamp: Date.now(),
      text: "!detach",
      trigger: { mention: true, replyToBot: true, command: true },
    });
    await obs2.catch(() => {});
    await queue.idle();
    assert.deepEqual(unbound, [convKey2]);
    assert.equal(state.get().conversations[convKey2], undefined);
    assert.match(sent.at(-1)!.text, /已解除当前 thread 与 Paseo 对话的接管绑定/);
    assert.equal(state.job("handoff:1700.2:b")?.failure, "已解除接管");
  } finally {
    controller.abort();
    deferred.stop();
    await state.drain();
    await rm(temp, { recursive: true, force: true });
  }
});

test("Manager.handoff reports clear error when Slack operators are missing", async (t) => {
  const manager = new Manager();
  const noOp = slackConnection({ policy: emptyPolicy() });
  t.mock.method(manager.registry, "list", () => [noOp]);
  t.mock.method(manager.secrets, "read", async () => ({}));
  t.mock.method(StateStore.prototype, "load", async () => {});
  t.mock.method(CHANNEL_DEFINITIONS.slack, "create", (ctx: AdapterContext): ChannelAdapter => ({
    channel: "slack",
    capabilities: {
      progress: "edit",
      markdown: "custom",
      uploadImage: false,
      uploadFile: false,
      reactions: false,
      typing: false,
      maxChunkChars: 11_000,
      threads: true,
    },
    async start() {
      ctx.onReady?.();
    },
    async stop() {},
    async sendText() {
      return {};
    },
  }));
  const internal = manager as unknown as {
    activate(connection: Connection): Promise<void>;
    active: Map<string, { startTask: Promise<void> }>;
  };
  try {
    await internal.activate(noOp);
    await internal.active.get(SLACK_ID)!.startTask;
    await assert.rejects(manager.handoff({ agentId: "a1" }), /policy\.operators/);
  } finally {
    await manager.stop();
  }
});
