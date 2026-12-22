import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PaseoApi } from "@getpaseo/client";
import { Bridge, taskStreamIntervalMs, type BridgeDeps } from "../server/bridge.ts";
import { SlackApiError } from "../server/channels/slack/api.ts";
import { createAdapter, type SlackConnection } from "../server/channels/slack/index.ts";
import type { SlackRestResponse } from "../server/channels/slack/schema.ts";
import type { AdapterContext } from "../server/channels/types.ts";
import { AgentQueue } from "../server/queue.ts";
import { Router } from "../server/routing.ts";
import type { StageEntry } from "../server/staged-replies.ts";
import { StateStore } from "../server/state-store.ts";
import { connectionSchema, emptyPolicy, type Connection } from "../shared/config.ts";
import { imSettings } from "../shared/settings.ts";

const connectionId = "00000000-0000-4000-8000-000000000099";
const row = (seq: number, item: object, seqEnd = seq): StageEntry => ({
  seqStart: seq,
  seqEnd,
  item,
  turnId: "turn-1",
});
const wakeup = (seq: number, taskId: string, status = "completed"): StageEntry => ({
  ...row(seq, {
    type: "tool_call", name: "background-task-notification", status,
    metadata: { synthetic: true, customType: "background-task-notification", details: {
      id: taskId, name: "Sleep ten seconds", status, exitCode: status === "completed" ? 0 : 1,
      triggerOnCompletion: true, output: "private stdout",
    } },
  }),
  turnId: `autonomous-${taskId}`,
});
const launch = (seq: number, taskId: string) => row(seq, {
  type: "tool_call", name: "bg_run", callId: `launch-${taskId}`, status: "completed",
  detail: { output: { details: { task: { id: taskId, notifyOnCompletion: true, triggerOnCompletion: true } } } },
});
const answerRow = (seq: number, id: string, text: string, turnId = "turn-1"): StageEntry => ({
  ...row(seq, { type: "assistant_message", messageId: id, text }), turnId,
});

async function eventually(check: () => boolean) {
  for (let i = 0; i < 1000; i += 1) {
    if (check()) return;
    await delay(1);
  }
  assert.ok(check(), "fixture condition did not settle");
}

interface RestCall {
  method: string;
  body: Record<string, unknown>;
}

async function fixture(
  t: TestContext,
  options: {
    restOverride?: (call: RestCall) => SlackRestResponse | Error | undefined;
    targetMode?: "agent" | "workspace";
    deferTimeoutMinutes?: number;
  } = {},
) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const root = await mkdtemp(join(tmpdir(), "im-task-stream-"));
  const state = new StateStore(connectionId, root);
  await state.load();
  const queue = new AgentQueue();
  const rows: StageEntry[] = [];
  const calls: RestCall[] = [];
  const deferredTracked: string[] = [];
  const deferredResolved: string[] = [];
  let streamSeq = 0;
  let postSeq = 0;
  let finish = Promise.withResolvers<{ status: string; lastMessage?: string; error?: string }>();
  let dispatched = Promise.withResolvers<void>();
  let currentModel = "claude-sonnet";
  const controller = new AbortController();

  const config = connectionSchema.parse({
    id: connectionId,
    channel: "slack",
    name: "Slack Test",
    enabled: true,
    target:
      options.targetMode === "workspace"
        ? {
            kind: "workspace",
            workspaceId: "ws-1",
            profile: { provider: "pi/claude-sonnet" },
          }
        : { kind: "agent", agentId: "agent-1", sharedHistory: false },
    policy: { ...emptyPolicy(), operators: ["U_USER_1"] },
    bindings: {},
    revision: 0,
    teamId: "T_TEST",
    botUserId: "U_BOT",
  }) as SlackConnection;

  const adapterCtx: AdapterContext<SlackConnection> = {
    connectionId,
    config,
    secrets: { botToken: "xoxb-test", appToken: "xapp-test" },
    dataDir: root,
    mediaDir: root,
    signal: controller.signal,
    settings: async () =>
      imSettings.schema.parse(
        options.deferTimeoutMinutes ? { deferTimeoutMinutes: options.deferTimeoutMinutes } : {},
      ),
    log() {},
    onMessage() {},
    onGroups() {},
    onError() {},
  };

  const rest = async (method: string, body: Record<string, unknown> = {}): Promise<SlackRestResponse> => {
    if (method === "auth.test") return { ok: true, team_id: "T_TEST", user_id: "U_BOT" };
    if (method === "apps.connections.open") return { ok: true, url: "wss://socket.test/" };
    const call = { method, body: structuredClone(body) };
    calls.push(call);
    const override = options.restOverride?.(call);
    if (override instanceof Error) throw override;
    if (override !== undefined) return override;
    if (method === "chat.startStream") {
      streamSeq += 1;
      return { ok: true, ts: `170000010${streamSeq}.000100` };
    }
    if (method === "chat.appendStream" || method === "chat.stopStream") return { ok: true };
    if (method === "chat.postMessage") {
      postSeq += 1;
      return { ok: true, ts: `170000020${postSeq}.000100` };
    }
    if (method === "chat.update") return { ok: true };
    if (method === "reactions.add" || method === "reactions.remove") return { ok: true };
    return { ok: true };
  };

  const adapter = createAdapter(adapterCtx, {
    rest,
    openSocket: () => ({
      addEventListener(type, listener) {
        if (type === "message") queueMicrotask(() => listener({ data: '{"type":"hello"}' }));
      },
      send() {},
      close() {},
    }),
    downloadFile: async () => "",
    uploadBytes: async () => ({ status: 200 }),
  });
  await adapter.start();

  const agent = {
    id: "agent-1",
    async refresh() {
      return {
        agent: {
          id: "agent-1",
          provider: "pi",
          status: "idle",
          activeTurn: null,
          archivedAt: null,
          runtimeInfo: { model: currentModel },
          labels: {
            "im/connection": connectionId,
            "im/conversation": "dm:D_CHAT:1700000000.000100",
          },
        },
      };
    },
    async send(_text: string, opts: { messageId: string }) {
      rows.push(row(1, { type: "user_message", messageId: opts.messageId }));
      dispatched.resolve();
    },
    async waitForFinish() {
      return finish.promise;
    },
    timeline: {
      async refetch(opts: { direction?: string; cursor?: { seq: number }; limit?: number }) {
        const base = opts.cursor?.seq ?? 0;
        const entries =
          opts.direction === "tail"
            ? rows.slice(-(opts.limit ?? 1))
            : rows.filter((e) => e.seqEnd > base);
        const end = Math.max(base, entries.at(-1)?.seqStart ?? base);
        return {
          epoch: "e1",
          entries,
          endCursor: { epoch: "e1", seq: end },
          hasNewer: false,
          error: null,
          reset: false,
          staleCursor: false,
          gap: null,
        };
      },
    },
  };

  const api = {
    agents: {
      ref: () => agent,
    },
    workspaces: {
      ref: () => ({
        refresh: async () => ({ workspaceDirectory: "/workspace" }),
        agents: {
          create: async () => agent,
        },
      }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          {
            provider: "pi",
            status: "ready",
            enabled: true,
            models: [
              { provider: "pi", id: "claude-sonnet", label: "Claude Sonnet" },
              { provider: "pi", id: "claude-opus", label: "Claude Opus" },
            ],
          },
        ],
      }),
    },
  } as unknown as PaseoApi;

  const deps: BridgeDeps = {
    connectionId,
    config: () => config as Connection,
    adapter: () => adapter,
    state,
    queue,
    daemon: async () => api,
    setAgentModel: async (_agentId, modelId) => {
      currentModel = modelId;
    },
    settings: adapterCtx.settings,
    deferred: {
      track: (id) => deferredTracked.push(id),
      resolve: (id) => deferredResolved.push(id),
    },
    followups: { track() {} },
    signal: controller.signal,
    log() {},
  };
  const bridge = new Bridge(deps, new Router(deps.daemon));

  const sendUser = async (text: string, messageId = "1700000000.000100", threadId = "1700000000.000100") => {
    dispatched = Promise.withResolvers<void>();
    finish = Promise.withResolvers<{ status: string; lastMessage?: string; error?: string }>();
    await bridge.handle({
      channel: "slack",
      connectionId,
      kind: "dm",
      chatId: "D_CHAT",
      threadId,
      senderId: "U_USER_1",
      messageId,
      timestamp: Date.now(),
      text,
      trigger: { mention: true, replyToBot: false, command: text.startsWith("!") },
    });
  };

  const resolveTurn = async (result: { status: string; lastMessage?: string; error?: string }) => {
    finish.resolve(result);
    await queue.idle();
    await state.drain();
  };

  t.after(async () => {
    finish.resolve({ status: "idle", lastMessage: "cleanup" });
    await queue.idle();
    await state.drain();
    controller.abort();
    await adapter.stop(); // drains Slack's own state write chain
    t.mock.timers.reset();
    await rm(root, { recursive: true, force: true });
  });

  return {
    state,
    rows,
    calls,
    bridge,
    deferredTracked,
    deferredResolved,
    sendUser,
    waitDispatched: async () => {
      await dispatched.promise;
      await eventually(() => Object.values(state.get().jobs).some((j) => j.dispatch === "sent"));
    },
    resolveTurn,
    waitIdle: async () => {
      await queue.idle();
      await state.drain();
    },
    tick: (ms = taskStreamIntervalMs) => t.mock.timers.tick(ms),
  };
}

test("Slack 原生任务流 + Emoji：eyes 立即贴上，2 秒步进推送英文工具步骤，完成后合入终稿并换为 white_check_mark", async (t) => {
  const h = await fixture(t);
  assert.equal(taskStreamIntervalMs, 2000);
  await h.sendUser("检查 bridge 实现");
  await h.waitDispatched();

  // Immediately adds working eyes reaction and starts plan stream.
  assert.deepEqual(
    h.calls.filter((c) => c.method === "reactions.add").map((c) => c.body),
    [{ channel: "D_CHAT", timestamp: "1700000000.000100", name: "eyes" }],
  );
  assert.equal(h.calls.filter((c) => c.method === "chat.startStream").length, 1);

  h.rows.push(
    row(2, { type: "reasoning", text: "planning" }),
    row(3, {
      type: "tool_call",
      callId: "c1",
      name: "read",
      status: "running",
      error: null,
      detail: { type: "read", filePath: "server/bridge.ts" },
    }),
  );
  h.tick(2000);
  await eventually(() => h.calls.some((c) => c.method === "chat.appendStream"));
  const firstAppend = h.calls.find((c) => c.method === "chat.appendStream")!;
  assert.deepEqual(firstAppend.body.chunks, [
    { type: "plan_update", title: "2s · 1 Step (Read×1) · Read server/bridge.ts" },
    { type: "task_update", id: "reasoning:2", title: "Thinking", status: "complete" },
    { type: "task_update", id: "tool:c1", title: "Read server/bridge.ts", status: "in_progress" },
  ]);

  // Complete read and start bash.
  h.rows[2] = row(3, {
    type: "tool_call",
    callId: "c1",
    name: "read",
    status: "completed",
    error: null,
    detail: { type: "read", filePath: "server/bridge.ts" },
  });
  h.rows.push(
    row(4, {
      type: "tool_call",
      callId: "c2",
      name: "bash",
      status: "completed",
      error: null,
      detail: { type: "shell", command: "npm test", exitCode: 0 },
    }),
  );
  await h.resolveTurn({ status: "idle", lastMessage: "全部检查通过！" });

  const stopCall = h.calls.find((c) => c.method === "chat.stopStream")!;
  assert.deepEqual(stopCall.body.chunks, [
    { type: "task_update", id: "tool:c1", title: "Read server/bridge.ts", status: "complete" },
    { type: "task_update", id: "tool:c2", title: "Run command: npm test", status: "complete", output: "exit code 0" },
    { type: "plan_update", title: "2s · 2 Steps (Read×1, Shell×1)" },
    { type: "markdown_text", text: "全部检查通过！" },
  ]);

  // Reaction swapped from eyes -> white_check_mark.
  assert.deepEqual(
    h.calls.filter((c) => c.method === "reactions.remove").map((c) => c.body.name),
    ["eyes"],
  );
  assert.deepEqual(
    h.calls.filter((c) => c.method === "reactions.add").map((c) => c.body.name),
    ["eyes", "white_check_mark"],
  );
  assert.equal(h.state.job("1700000000.000100")?.reaction, "done");
});

test("阶段性回复与原生任务流衔接：阶段封口卡片 #1 并带阶段正文，后续步骤进入卡片 #2 并合入最终回答", async (t) => {
  const h = await fixture(t);
  await h.sendUser("分两步检查");
  await h.waitDispatched();

  h.rows.push(
    row(2, {
      type: "tool_call",
      callId: "c1",
      name: "read",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "server/progress.ts" },
    }),
    row(3, { type: "assistant_message", messageId: "stage-a", text: "先看完了 progress.ts，接下来跑测试。" }),
    row(4, {
      type: "tool_call",
      callId: "c2",
      name: "bash",
      status: "running",
      error: null,
      detail: { type: "shell", command: "npm test" },
    }),
  );

  h.tick(2000);
  await eventually(() => h.calls.filter((c) => c.method === "chat.startStream").length === 2);
  await eventually(() => h.calls.some((c) => c.method === "chat.appendStream" && c.body.ts === "1700000102.000100"));

  // Card #1 closed with Read progress.ts + stage text.
  const stop1 = h.calls.find((c) => c.method === "chat.stopStream" && c.body.ts === "1700000101.000100")!;
  assert.deepEqual(stop1.body.chunks, [
    { type: "task_update", id: "tool:c1", title: "Read server/progress.ts", status: "complete" },
    { type: "plan_update", title: "2s · 1 Step (Read×1)" },
    { type: "markdown_text", text: "先看完了 progress.ts，接下来跑测试。" },
  ]);

  // Card #2 received only the post-stage tool (bash).
  const append2 = h.calls.find((c) => c.method === "chat.appendStream" && c.body.ts === "1700000102.000100")!;
  assert.deepEqual(append2.body.chunks, [
    { type: "plan_update", title: "2s · 1 Step (Shell×1) · Run command: npm test" },
    { type: "task_update", id: "tool:c2", title: "Run command: npm test", status: "in_progress" },
  ]);

  h.rows[3] = row(4, {
    type: "tool_call",
    callId: "c2",
    name: "bash",
    status: "completed",
    error: null,
    detail: { type: "shell", command: "npm test", exitCode: 0 },
  });
  await h.resolveTurn({ status: "idle", lastMessage: "测试全绿！" });

  const stop2 = h.calls.find((c) => c.method === "chat.stopStream" && c.body.ts === "1700000102.000100")!;
  assert.deepEqual(stop2.body.chunks, [
    { type: "task_update", id: "tool:c2", title: "Run command: npm test", status: "complete", output: "exit code 0" },
    { type: "plan_update", title: "2s · 1 Step (Shell×1)" },
    { type: "markdown_text", text: "测试全绿！" },
  ]);
  assert.equal(h.state.job("1700000000.000100")?.reaction, "done");
});

test("快速后台完成：原轮阶段不丢，所属通知、续跑分段与终稿回到同一 thread 且不重发", async (t) => {
  const h = await fixture(t);
  const jobId = "1700000000.000100";
  const turn = "autonomous-task-1";
  await h.sendUser("后台休眠后汇报时间");
  await h.waitDispatched();
  h.rows.push(
    answerRow(2, "stage", "我先启动任务"),
    launch(3, "task-1"),
    answerRow(4, "initial", "任务已启动"),
    wakeup(5, "task-1"),
    answerRow(6, "checking", "我来读取时间：", turn),
    { ...row(7, { type: "tool_call", name: "bg_logs", callId: "logs", status: "completed" }), turnId: turn },
    answerRow(8, "checking", "已获取", turn),
    answerRow(9, "final", "休眠了十秒", turn),
    answerRow(10, "private", "不属于后台通知的正文", "unrelated-turn"),
  );
  // The notification was already in the final snapshot and waitForFinish
  // returned the wrong turn's agent-wide last message.
  await h.resolveTurn({ status: "idle", lastMessage: "休眠了十秒" });
  assert.equal(h.state.job(jobId)?.answer, "任务已启动");
  assert.equal(await h.bridge.resumeFollowup(jobId), true);
  const starts = h.calls.filter((call) => call.method === "chat.startStream");
  assert.equal(starts.length, 4);
  assert.ok(starts.every((call) => call.body.thread_ts === jobId && call.body.task_display_mode === "plan"));
  const stops = h.calls.filter((call) => call.method === "chat.stopStream");
  const cardChunks = stops.map((call) => call.body.chunks as { type: string; text?: string; title?: string; output?: string }[]);
  assert.deepEqual(cardChunks.map((chunks) => chunks.filter((c) => c.type === "markdown_text").map((c) => c.text)), [
    ["我先启动任务"], ["任务已启动"], ["我来读取时间：已获取"], ["休眠了十秒"],
  ]);
  assert.deepEqual(cardChunks[2]![0], {
    type: "task_update", id: "background:task-1", title: "Background task completed: Sleep ten seconds", status: "complete", output: "exit code 0",
  });
  assert.equal(cardChunks.flat().filter((c) => c.title === "Run bg_logs").length, 1);
  assert.doesNotMatch(JSON.stringify(h.calls), /private stdout|不属于后台通知/);
  assert.equal(await h.bridge.resumeFollowup(jobId), true);
  assert.equal(h.calls.filter((call) => call.method === "chat.startStream").length, 4);
});

test("后台任务卡片：两个不同的到期通知逐个呈现，无正文的失败也有卡片", async (t) => {
  const h = await fixture(t);
  const jobId = "1700000000.000100";
  await h.sendUser("后台启动两个任务");
  await h.waitDispatched();
  h.rows.push(launch(2, "first"), launch(3, "second"), answerRow(4, "initial", "都已启动"));
  await h.resolveTurn({ status: "idle", lastMessage: "都已启动" });
  assert.equal(await h.bridge.resumeFollowup(jobId), false);
  h.rows.push(wakeup(5, "first"), answerRow(6, "final", "第一项完成", "autonomous-first"), wakeup(7, "second", "failed"));
  assert.equal(await h.bridge.resumeFollowup(jobId), true);
  const stops = h.calls.filter((call) => call.method === "chat.stopStream").slice(1);
  assert.equal(stops.length, 2);
  assert.match(JSON.stringify(stops[0]), /第一项完成/);
  assert.deepEqual(stops[1]?.body.chunks, [
    { type: "task_update", id: "background:second", title: "Background task failed: Sleep ten seconds", status: "error", output: "exit code 1" },
  ]);
});

test("后台通知在无法启动或收口原生流时仍显示通知和正文", async (t) => {
  for (const method of ["chat.startStream", "chat.stopStream"]) {
    await t.test(method, async (t) => {
      let waking = false;
      const h = await fixture(t, { restOverride: (call) => waking && call.method === method
        ? new SlackApiError("synthetic stream failure", { providerCode: "feature_not_enabled" }) : undefined });
      const jobId = "1700000000.000100";
      await h.sendUser("后台启动测试");
      await h.waitDispatched();
      h.rows.push(launch(2, "task-1"), answerRow(3, "initial", "已启动"));
      await h.resolveTurn({ status: "idle", lastMessage: "已启动" });
      waking = true;
      h.rows.push(wakeup(4, "task-1"), answerRow(5, "report", "后台报告", "autonomous-task-1"));
      assert.equal(await h.bridge.resumeFollowup(jobId), true);
      const fallback = h.calls.filter((call) => call.method === "chat.postMessage" || call.method === "chat.update");
      assert.equal(fallback.filter((call) => String(call.body.text).includes("后台报告")).length, 1);
      assert.match(String(fallback.at(-1)?.body.text), /Background task completed: Sleep ten seconds \(exit code 0\)[\s\S]*后台报告/);
    });
  }
});

test("未归属的通知不启动卡片或转发正文", async (t) => {
  const h = await fixture(t);
  const jobId = "1700000000.000100";
  await h.sendUser("后台启动归属测试");
  await h.waitDispatched();
  h.rows.push(launch(2, "owned"), answerRow(3, "initial", "已启动"));
  await h.resolveTurn({ status: "idle", lastMessage: "已启动" });
  h.rows.push(wakeup(4, "unowned"), answerRow(5, "private", "其他对话正文", "autonomous-unowned"));
  assert.equal(await h.bridge.resumeFollowup(jobId), true);
  assert.equal(h.calls.filter((call) => call.method === "chat.startStream").length, 1);
  assert.doesNotMatch(JSON.stringify(h.calls), /其他对话正文/);
});

test("任务失败时：运行中步骤标 error 并收口任务流，Emoji 从 eyes 换成 x", async (t) => {
  const h = await fixture(t);
  await h.sendUser("跑一个会失败的命令");
  await h.waitDispatched();

  h.rows.push(
    row(2, {
      type: "tool_call",
      callId: "c1",
      name: "bash",
      status: "running",
      error: null,
      detail: { type: "shell", command: "false" },
    }),
  );
  h.tick(2000);
  await eventually(() => h.calls.some((c) => c.method === "chat.appendStream"));
  await h.resolveTurn({ status: "error", error: "command failed" });

  const stopCall = h.calls.find((c) => c.method === "chat.stopStream")!;
  assert.deepEqual(stopCall.body.chunks, [
    { type: "task_update", id: "tool:c1", title: "Run command: false", status: "error" },
    { type: "plan_update", title: "2s · Failed · 1 Step (Shell×1)" },
  ]);
  assert.deepEqual(
    h.calls.filter((c) => c.method === "reactions.add").map((c) => c.body.name),
    ["eyes", "x"],
  );
  assert.equal(h.state.job("1700000000.000100")?.reaction, "failed");
});

test("超时进入 deferred 时保留 eyes，后台补发完成后再换成 white_check_mark", async (t) => {
  const h = await fixture(t, { deferTimeoutMinutes: 1 });
  // Seed a job that already hit DeferredTimeoutError (reaction stays "working").
  h.state.ensureJob("1700000000.000100", {
    messageId: "1700000000.000100",
    conversationKey: "dm:D_CHAT:1700000000.000100",
    chatId: "D_CHAT",
    threadId: "1700000000.000100",
    senderId: "U_USER_1",
    text: "长时间任务",
    agentId: "agent-1",
    dispatch: "sent",
    after: { epoch: "e1", seq: 0 },
    reaction: "working",
    deadlineAt: Date.now() + 60_000,
    createdAt: Date.now() - 60_000,
  });
  await h.resolveTurn({ status: "idle", lastMessage: "后台完成的结果" });
  assert.equal(await h.bridge.resumeDeferred("1700000000.000100"), true);
  assert.equal(h.state.job("1700000000.000100")?.reaction, "done");
  assert.deepEqual(
    h.calls.filter((c) => c.method === "reactions.remove").map((c) => c.body.name),
    ["eyes"],
  );
  assert.deepEqual(
    h.calls.filter((c) => c.method === "reactions.add").map((c) => c.body.name),
    ["white_check_mark"],
  );
});

test("!m 纯查询不贴 Emoji 不开流；!m 带正文先发切换回执再贴 eyes 开任务流", async (t) => {
  const h = await fixture(t, { targetMode: "workspace" });

  // 1. Bare !m query -> no reaction, no task stream.
  await h.sendUser("!m", "1700000001.000100", "1700000001.000100");
  await h.waitIdle();
  assert.equal(h.calls.filter((c) => c.method === "reactions.add").length, 0);
  assert.equal(h.calls.filter((c) => c.method === "chat.startStream").length, 0);

  // 2. !m opus with body -> switch receipt BEFORE startStream, reaction eyes -> white_check_mark.
  await h.sendUser("!m opus\n帮我检查", "1700000002.000100", "1700000000.000100");
  await h.waitDispatched();
  await h.resolveTurn({ status: "idle", lastMessage: "已用 Opus 检查完毕" });

  const receiptIdx = h.calls.findIndex(
    (c) => c.method === "chat.postMessage" && String(c.body.text ?? "").includes("claude-opus"),
  );
  const startStreamIdx = h.calls.findIndex((c) => c.method === "chat.startStream");
  assert.ok(receiptIdx >= 0 && startStreamIdx > receiptIdx, "switch receipt must precede task stream");
  assert.deepEqual(
    h.calls.filter((c) => c.method === "reactions.add").map((c) => c.body.name),
    ["eyes", "white_check_mark"],
  );
});

test("降级与容错：chat.startStream 不可用时回退占位更新，reactions 缺权限时不阻断回复", async (t) => {
  const h = await fixture(t, {
    restOverride: (call) => {
      if (call.method === "chat.startStream") {
        return new SlackApiError("Slack chat.startStream 调用失败（feature_not_enabled）", {
          providerCode: "feature_not_enabled",
        });
      }
      if (call.method === "reactions.add") {
        return new SlackApiError("Slack reactions.add 调用失败（missing_scope）", {
          providerCode: "missing_scope",
        });
      }
      return undefined;
    },
  });
  await h.sendUser("测试降级");
  await h.waitDispatched();
  await h.resolveTurn({ status: "idle", lastMessage: "降级后正常送达" });

  assert.equal(h.state.job("1700000000.000100")?.delivery, "done");
  assert.ok(h.calls.some((c) => c.method === "chat.postMessage" && c.body.text === "⏳ 正在处理…"));
  assert.ok(h.calls.some((c) => c.method === "chat.update" && c.body.text === "降级后正常送达"));
});
