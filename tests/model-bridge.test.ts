import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { Bridge, messageIdentity, type BridgeDeps } from "../server/bridge.ts";
import { AgentQueue } from "../server/queue.ts";
import { Registry } from "../server/registry.ts";
import { Router, CONNECTION_LABEL, CONVERSATION_LABEL } from "../server/routing.ts";
import { StateStore } from "../server/state-store.ts";
import { connectionSchema, emptyPolicy } from "../shared/config.ts";
import { imSettings } from "../shared/settings.ts";
import type { NormalizedMessage, OutboundText } from "../shared/model.ts";

const CONNECTION_ID = "00000000-0000-4000-8000-000000000001";
const DEFAULT_MODEL = "gateway/default";
const NEW_MODEL = "gateway/argon";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "paseo-im-model-"));
  const state = new StateStore(CONNECTION_ID, root);
  await state.load();
  const config = connectionSchema.parse({ id: CONNECTION_ID, channel: "slack", name: "Test", enabled: true,
    teamId: "team-test", botUserId: "bot-test",
    target: { kind: "workspace", workspaceId: "ws-1", profile: { provider: `pi/${DEFAULT_MODEL}`, systemPrompt: "" } },
    policy: { ...emptyPolicy(), invocation: "all", directMessages: "everyone" }, bindings: {}, revision: 0,
  });
  const registry = new Registry(join(root, "connections.json"));
  await registry.add(config);
  const currentConfig = () => registry.get(CONNECTION_ID)!;
  const queue = new AgentQueue();
  const sent: OutboundText[] = [];
  const events: string[] = [];
  const deferred: string[] = [];
  const agents = new Map<string, ReturnType<typeof makeAgent>>();
  const createdPayloads: { config: { provider: string; modeId?: string; thinkingOptionId?: string }; labels: Record<string, string>; title?: string }[] = [];
  let createCount = 0;
  let failSwitch = false;
  let confirmSwitch = true;
  let failThinking = false;
  let confirmThinking = true;
  let failReceipt = false;
  const PI_THINKING = [
    { id: "off", label: "Off" },
    { id: "minimal", label: "Minimal" },
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
  ];
  function splitSpec(spec: string): { provider: string; model: string } {
    const slash = spec.indexOf("/");
    return slash === -1 ? { provider: spec, model: "" } : { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
  }
  function makeAgent(
    id: string,
    labels: Record<string, string> = {},
    model = DEFAULT_MODEL,
    provider = "pi",
    thinkingOptionId?: string,
  ) {
    const runtimeInfo: { model: string; thinkingOptionId?: string } = {
      model,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
    const snapshot = { id, provider, labels, status: "idle", archivedAt: null, activeTurn: false,
      workspaceId: "ws-1", cwd: "/workspace", runtimeInfo, pendingPermissions: null };
    const entries: { seqStart: number; seqEnd: number; item: { type: string; messageId: string } }[] = [];
    return {
      id, snapshot, entries,
      refresh: async () => ({ agent: snapshot }),
      send: async (text: string, options: { messageId: string }) => {
        events.push(`send:${id}:${snapshot.runtimeInfo.model}:${text}`);
        entries.push({ seqStart: entries.length + 1, seqEnd: entries.length + 1, item: { type: "user_message", messageId: options.messageId } });
      },
      waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: `answer:${id}:${snapshot.runtimeInfo.model}` }),
      timeline: { refetch: async () => ({ epoch: "epoch-1", entries }) },
    };
  }
  const api = {
    providers: { snapshot: async () => ({ entries: [
      { provider: "pi", models: [
        { id: DEFAULT_MODEL, label: "Default", thinkingOptions: PI_THINKING },
        { id: NEW_MODEL, label: "Argon", thinkingOptions: PI_THINKING },
        { id: "cloud/sol-a", label: "Sol A", thinkingOptions: PI_THINKING },
        { id: "cloud/sol-b", label: "Sol B", thinkingOptions: PI_THINKING },
        { id: "local/no-think", label: "No Think" },
      ] },
      {
        provider: "antigravity",
        models: [
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra" },
            ],
          },
        ],
      },
      { provider: "codex", models: [{ id: "gpt-codex", label: "GPT Codex" }] },
    ] }) },
    agents: { ref: (id: string) => { const agent = agents.get(id); assert.ok(agent, `missing ${id}`); return agent; } },
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: "/workspace" }),
      agents: { create: async (payload: { config: { provider: string; modeId?: string; thinkingOptionId?: string }; labels: Record<string, string>; title?: string }) => {
        createdPayloads.push(payload);
        const id = `agent-${++createCount}`;
        const parsed = splitSpec(payload.config.provider);
        const agent = makeAgent(id, payload.labels, parsed.model, parsed.provider, payload.config.thinkingOptionId);
        agents.set(id, agent);
        return agent;
      } },
    }) },
  } as unknown as PaseoApi;
  const deps: BridgeDeps = {
    connectionId: CONNECTION_ID, config: currentConfig, state, queue, daemon: async () => api,
    setDefaultPiModel: async (revision, senderId, modelId, thinkingOptionId) => {
      await registry.setDefaultPiModel(CONNECTION_ID, revision, senderId, modelId, thinkingOptionId);
    },
    setAgentModel: async (id, model) => {
      events.push(`model:${id}:${model}`);
      if (failSwitch) throw new Error("switch rejected");
      if (confirmSwitch) agents.get(id)!.snapshot.runtimeInfo.model = model;
    },
    setAgentThinkingOption: async (id, thinkingOptionId) => {
      events.push(`thinking:${id}:${thinkingOptionId}`);
      if (failThinking) throw new Error("thinking rejected");
      if (confirmThinking) {
        agents.get(id)!.snapshot.runtimeInfo.thinkingOptionId = thinkingOptionId ?? undefined;
      }
    },
    adapter: () => ({ channel: "slack", capabilities: { progress: "none", markdown: "plain", uploadImage: false,
      uploadFile: false, reactions: false, typing: false, maxChunkChars: 4000, threads: true },
      sendText: async (out) => {
        if (failReceipt && out.text.startsWith("✅")) throw new Error("receipt failed");
        sent.push(out); events.push(`receipt:${out.text}`); return { messageId: `out-${sent.length}` };
      }, start: async () => {}, stop: async () => {},
    }),
    settings: async () => imSettings.schema.parse({}),
    deferred: { track: (id) => deferred.push(id), resolve: () => {} },
    signal: new AbortController().signal, log: () => {},
  };
  const bridge = new Bridge(deps, new Router(deps.daemon));
  t.after(async () => { await queue.idle(); await state.drain(); await rm(root, { recursive: true, force: true }); });
  const message = (id: string, text: string, threadId = "thread-1"): NormalizedMessage => ({
    channel: "slack", connectionId: CONNECTION_ID, kind: "dm", chatId: "chat-1", threadId, senderId: "user-1",
    messageId: id, timestamp: Date.now(), text, trigger: { mention: true, replyToBot: false, command: text.startsWith("!m") },
  });
  const send = async (id: string, text: string, threadId?: string) => { await bridge.handle(message(id, text, threadId)); await queue.idle(); };
  return { bridge, deps, state, queue, sent, events, agents, createdPayloads,
    get config() { return currentConfig(); }, registry, root, deferred, message, send,
    failSwitch: () => { failSwitch = true; }, badConfirmation: () => { confirmSwitch = false; },
    failThinking: () => { failThinking = true; }, badThinkingConfirmation: () => { confirmThinking = false; },
    failReceipt: () => { failReceipt = true; } };
}

test("first-thread !m strips command, confirms before body, persists model only on this agent", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m argon\nMESSAGE");
  assert.equal(h.events[0], `model:agent-1:${NEW_MODEL}`);
  assert.match(h.events[1]!, /^receipt:✅/);
  assert.equal(h.events[2], `send:agent-1:${NEW_MODEL}:MESSAGE`);
  assert.ok(h.sent.every((out) => out.threadId === "thread-1"));
  assert.equal(h.state.job("m1")?.modelChange?.applied, true);
  await h.send("m2", "next");
  assert.ok(h.events.includes(`send:agent-1:${NEW_MODEL}:next`));
  await h.send("m3", "new", "thread-2");
  assert.ok(h.events.includes(`send:agent-2:${DEFAULT_MODEL}:new`));
  assert.equal(h.config.target?.kind === "workspace" && h.config.target.profile.provider, `pi/${DEFAULT_MODEL}`);
});

test("command-only on first or later message switches without prompt or wait and dedupes", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m argon");
  assert.equal(h.events.filter((event) => event.startsWith("send:")).length, 0);
  assert.equal(h.state.job("m1")?.dispatch, null);
  assert.equal(h.state.job("m1")?.delivery, "done");
  assert.equal(h.state.job("m1")?.followup, null);
  await h.send("m1", "!m argon");
  assert.equal(h.sent.length, 1);
  await h.send("m2", "!m sol a");
  assert.equal(h.agents.get("agent-1")!.snapshot.runtimeInfo.model, "cloud/sol-a");
  await h.send("m3", "continue");
  assert.ok(h.events.includes("send:agent-1:cloud/sol-a:continue"));
});

test("ambiguous, absent, or query-with-body has readable error and never sends body/creates agent", async (t) => {
  const h = await fixture(t);
  for (const [id, text, error] of [["m1", "!m sol\nbody", /匹配到 2 个/], ["m2", "!m nope\nbody", /没有找到匹配/], ["m3", "!m\nbody", /用法/]] as const) {
    await h.send(id, text);
    assert.match(h.sent.at(-1)!.text, error);
  }
  assert.equal(h.agents.size, 0);
  assert.equal(h.events.some((event) => event.startsWith("model:") || event.startsWith("send:")), false);
});

test("bare !m on a new thread reports defaults without creating an agent", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m");
  assert.equal(h.sent.at(-1)!.text, `当前模型（新会话默认）：pi/${DEFAULT_MODEL}`);
  assert.equal(h.agents.size, 0);
  assert.equal(h.state.job("m1")?.modelChange, undefined);
  assert.equal(h.state.job("m1")?.dispatch, null);
});

test("!m default persists the connection profile; only a newly created default-route agent inherits it", async (t) => {
  const h = await fixture(t);
  h.config.policy.operators = ["user-1"];
  if (h.config.target?.kind !== "workspace") throw new Error("missing workspace");
  h.config.target.profile.systemPrompt = "fixture prompt";
  h.config.bindings["dm:chat-1:thread-explicit"] = structuredClone(h.config.target);
  await h.send("m1", "before");
  const before = structuredClone(h.config);
  assert.equal(before.target?.kind, "workspace");
  const eventCount = h.events.length;
  await h.send("m2", "!m argon default", "thread-2");
  assert.deepEqual(h.events.slice(eventCount), [`receipt:✅ 本 IM 连接新会话的默认模型已设为：pi/${NEW_MODEL}（已有会话不变）`]);
  assert.equal(h.sent.at(-1)?.threadId, "thread-2");
  assert.equal(h.state.job("m2")?.agentId, null);
  assert.equal(h.state.job("m2")?.dispatch, null);
  assert.equal(h.state.job("m2")?.delivery, "done");
  assert.equal(h.agents.size, 1);

  await h.send("m2", "!m argon default", "thread-2");
  assert.equal(h.events.length, eventCount + 1);
  const reloaded = new Registry(join(h.root, "connections.json"));
  await reloaded.load();
  const saved = reloaded.get(CONNECTION_ID)!;
  assert.deepEqual(saved, { ...before, revision: 1,
    target: { ...before.target, profile: { ...before.target.profile, provider: `pi/${NEW_MODEL}` } },
  });
  await h.send("m3", "!m", "thread-2");
  assert.equal(h.sent.at(-1)?.text, `当前模型（新会话默认）：pi/${NEW_MODEL}`);
  await h.send("m4", "existing");
  await h.send("m5", "new", "thread-2");
  await h.send("m6", "explicit", "thread-explicit");
  assert.ok(h.events.includes(`send:agent-1:${DEFAULT_MODEL}:existing`));
  assert.ok(h.events.includes(`send:agent-2:${NEW_MODEL}:new`));
  assert.ok(h.events.includes(`send:agent-3:${DEFAULT_MODEL}:explicit`));
});

test("!m default checks operator and default route, rejects body and unresolved models", async (t) => {
  const h = await fixture(t);
  const target = h.config.target;
  const api = await h.deps.daemon();
  const catalog = t.mock.method(api.providers, "snapshot", api.providers.snapshot);
  await h.send("m1", "!m argon default");
  assert.match(h.sent.at(-1)!.text, /只有本 IM 连接的操作员/);
  h.config.policy.operators = ["user-1"];
  await h.send("m2", "!m argon default\nbody");
  assert.match(h.sent.at(-1)!.text, /不要附带正文/);
  h.config.target = { kind: "agent", agentId: "fixed-agent", sharedHistory: true };
  await h.send("m3", "!m argon default");
  assert.match(h.sent.at(-1)!.text, /默认消息去向必须是使用 Pi 的工作区/);
  assert.equal(catalog.mock.callCount(), 0);
  h.config.target = target;
  await h.send("m4", "!m sol default");
  assert.match(h.sent.at(-1)!.text, /匹配到 2 个/);
  await h.send("m5", "!m missing default");
  assert.match(h.sent.at(-1)!.text, /没有找到匹配/);
  assert.equal(h.config.revision, 0);
  assert.deepEqual(h.events.filter((event) => !event.startsWith("receipt:")), []);
  assert.equal(h.agents.size, 0);
});

test("!m default completes while the same thread is busy, without changing its active agent", async (t) => {
  const h = await fixture(t);
  h.config.policy.operators = ["user-1"];
  await h.send("m1", "before");
  const agent = h.agents.get("agent-1")!;
  const gate = Promise.withResolvers<Awaited<ReturnType<typeof agent.waitForFinish>>>();
  const entered = Promise.withResolvers<void>();
  agent.waitForFinish = () => { entered.resolve(); return gate.promise; };
  await h.bridge.handle(h.message("m2", "slow prompt"));
  await entered.promise;
  try {
    await h.bridge.handle(h.message("m3", "!m argon default"));
    await h.queue.run("model-default:dm:chat-1:thread-1", async () => {});
    assert.equal(h.state.job("m3")?.delivery, "done");
    assert.equal(h.state.job("m2")?.delivery, null);
    assert.equal(agent.snapshot.runtimeInfo.model, DEFAULT_MODEL);
    assert.equal(h.events.some(event => event.startsWith("model:")), false);
  } finally {
    gate.resolve({ status: "idle", final: null, error: null, lastMessage: "slow answer" });
  }
});

test("!m default cannot clobber a newer setting while resolving the catalog or on recovery", async (t) => {
  const h = await fixture(t);
  h.config.policy.operators = ["user-1"];
  const api = await h.deps.daemon();
  const snapshot = await api.providers.snapshot();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<typeof snapshot>();
  api.providers.snapshot = () => { entered.resolve(); return release.promise; };
  await h.bridge.handle(h.message("m1", "!m argon default"));
  try {
    await entered.promise;
    await h.registry.setDefaultPiModel(CONNECTION_ID, 0, "user-1", "cloud/sol-a");
  } finally {
    release.resolve(snapshot);
  }
  await h.queue.idle();
  assert.match(h.sent.at(-1)!.text, /其他客户端修改/);
  await h.state.mutate((draft) => { draft.jobs.m1 = { ...draft.jobs.m1!, failure: null, answer: null }; });
  await h.state.load();
  assert.equal(h.state.job("m1")?.defaultModelRevision, 0);
  await h.bridge.rerunQueued("m1");
  assert.match(h.sent.at(-1)!.text, /连接设置已更新/);
  assert.equal(h.config.target?.kind === "workspace" && h.config.target.profile.provider, "pi/cloud/sol-a");
  assert.equal(h.config.revision, 1);
  assert.equal(h.agents.size, 0);
});

test("bare !m reports the switched model without discovery, switch, or generation", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m argon");
  const api = await h.deps.daemon();
  api.providers.snapshot = async () => { throw new Error("Query must not discover models"); };
  const before = h.events.filter(event => event.startsWith("model:") || event.startsWith("send:"));
  await h.send("m2", "!m");
  assert.equal(h.sent.at(-1)!.text, `当前模型：pi/${NEW_MODEL}`);
  assert.deepEqual(h.events.filter(event => event.startsWith("model:") || event.startsWith("send:")), before);
  assert.equal(h.state.job("m2")?.delivery, "done");
  assert.equal(h.state.job("m2")?.agentId, "agent-1");
});

test("bare !m replies before a running model answer and bypasses queued switches", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "first");
  const agent = h.agents.get("agent-1")!;
  const originalWait = agent.waitForFinish;
  const gate = Promise.withResolvers<Awaited<ReturnType<typeof originalWait>>>();
  const entered = Promise.withResolvers<void>();
  agent.waitForFinish = () => { entered.resolve(); return gate.promise; };
  await h.bridge.handle(h.message("m2", "slow prompt"));
  await entered.promise;
  agent.snapshot.activeTurn = true;
  try {
    await h.bridge.handle(h.message("m3", "!m argon\nnext prompt"));
    await h.bridge.handle(h.message("m4", "!m"));
    // A barrier on the read-only lane proves delivery without releasing the
    // model turn. It also fails deterministically if the query is queued wrong.
    await h.queue.run("model-query:dm:chat-1:thread-1", async () => {});
    assert.equal(h.state.job("m4")?.delivery, "done");
    assert.equal(h.sent.at(-1)!.text, `当前模型：pi/${DEFAULT_MODEL}`);
    assert.equal(h.sent.at(-1)!.replyToId, "m4");
    assert.equal(h.sent.at(-1)!.threadId, "thread-1");
    assert.equal(h.state.job("m2")?.delivery, null);
    assert.equal(h.state.job("m3")?.modelChange, undefined);
    assert.equal(h.events.some(event => event.startsWith("model:")), false);
    assert.equal(agent.snapshot.activeTurn, true);
    assert.deepEqual(h.events.filter(event => event.startsWith("send:")), [
      `send:agent-1:${DEFAULT_MODEL}:first`, `send:agent-1:${DEFAULT_MODEL}:slow prompt`,
    ]);
  } finally {
    agent.snapshot.activeTurn = false;
    agent.waitForFinish = originalWait;
    gate.resolve({ status: "idle", final: null, error: null, lastMessage: "slow answer" });
    await h.queue.idle();
  }
  assert.ok(h.sent.findIndex(out => out.replyToId === "m4") < h.sent.findIndex(out => out.text === "slow answer"));
  assert.ok(h.events.includes(`send:agent-1:${NEW_MODEL}:next prompt`));
  const sentCount = h.sent.length;
  await h.send("m4", "!m");
  assert.equal(h.sent.length, sentCount);
});

test("bare !m reload recovery bypasses a busy conversation without prompting", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m argon");
  await h.send("m2", "!m");
  h.state.updateJob("m2", { delivery: null, answer: null });
  await h.state.drain();
  await h.state.load();
  const before = h.events.filter(event => event.startsWith("model:") || event.startsWith("send:"));
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const busy = h.queue.run("conversation:dm:chat-1:thread-1", async () => { entered.resolve(); await gate.promise; });
  await entered.promise;
  const recovered = h.bridge.rerunQueued("m2");
  try {
    await h.queue.run("model-query:dm:chat-1:thread-1", async () => {});
    assert.equal(h.state.job("m2")?.delivery, "done");
    assert.equal(h.sent.at(-1)!.text, `当前模型：pi/${NEW_MODEL}`);
    assert.deepEqual(h.events.filter(event => event.startsWith("model:") || event.startsWith("send:")), before);
  } finally {
    gate.resolve();
    await Promise.all([busy, recovered]);
  }
});

test("bare !m can query a fixed/shared chat without changing it", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m argon");
  h.config.target = { kind: "agent", agentId: "agent-1", sharedHistory: true };
  await h.send("m2", "!m", "thread-2");
  assert.equal(h.sent.at(-1)!.text, `当前模型：pi/${NEW_MODEL}`);
  assert.equal(h.events.filter(event => event.startsWith("model:")).length, 1);
});

test("first-message !m switches provider directly on new thread, while existing sessions disallow cross-provider", async (t) => {
  const h = await fixture(t);
  assert.equal(h.config.target?.kind, "workspace");
  if (h.config.target?.kind !== "workspace") return;
  h.config.target.profile = {
    provider: "antigravity/gemini-4-hydrogen",
    modeId: "auto",
    thinkingOptionId: "high",
    systemPrompt: "",
  };

  // First message on an Antigravity-default workspace creates a Pi agent directly.
  await h.send("m1", "!m pi argon\nMESSAGE");
  assert.equal(h.agents.get("agent-1")!.snapshot.provider, "pi");
  assert.equal(h.agents.get("agent-1")!.snapshot.runtimeInfo.model, NEW_MODEL);
  assert.equal(h.createdPayloads[0]!.config.modeId, undefined);
  assert.equal(h.createdPayloads[0]!.config.thinkingOptionId, undefined);
  assert.equal(h.events[0], `receipt:✅ 已切换模型：pi/${NEW_MODEL}`);
  assert.equal(h.events[1], `send:agent-1:${NEW_MODEL}:MESSAGE`);
  assert.equal(h.events.some((event) => event.startsWith("model:")), false);

  // Subsequent same-provider switch inside that newly created Pi agent uses setAgentModel.
  await h.send("m2", "!m sol a\nnext");
  assert.ok(h.events.includes("model:agent-1:cloud/sol-a"));
  assert.ok(h.events.includes("send:agent-1:cloud/sol-a:next"));

  // Existing Pi agent cannot cross-switch to another provider mid-conversation.
  await h.send("m3", "!m hydrogen\nbody");
  assert.match(h.sent.at(-1)!.text, /已有会话不支持跨 provider 切换/);
  assert.equal(h.events.some((event) => event.endsWith(":body")), false);

  // New thread without !m still uses the workspace default provider/mode/thinking.
  await h.send("m4", "ordinary", "thread-2");
  assert.equal(h.agents.get("agent-2")!.snapshot.provider, "antigravity");
  assert.equal(h.createdPayloads[1]!.config.modeId, "auto");
  assert.equal(h.createdPayloads[1]!.config.thinkingOptionId, "high");

  // Existing non-Pi agent still refuses !m.
  await h.send("m5", "!m argon\nblocked", "thread-2");
  assert.match(h.sent.at(-1)!.text, /仅支持在首条消息切换 provider/);
  assert.equal(h.events.some((event) => event.endsWith(":blocked")), false);
});

test("first-message command-only !m creates target provider agent without prompt", async (t) => {
  const h = await fixture(t);
  assert.equal(h.config.target?.kind, "workspace");
  if (h.config.target?.kind !== "workspace") return;
  h.config.target.profile.provider = "antigravity/gemini-4-hydrogen";

  await h.send("m1", "!m pi argon");
  assert.equal(h.agents.get("agent-1")!.snapshot.provider, "pi");
  assert.equal(h.sent.at(-1)!.text, `✅ 已切换模型：pi/${NEW_MODEL}`);
  assert.equal(h.events.some((event) => event.startsWith("send:")), false);

  await h.send("m2", "follow-up");
  assert.ok(h.events.includes(`send:agent-1:${NEW_MODEL}:follow-up`));

  // Also works in reverse: Pi workspace default -> Antigravity on first message.
  h.config.target.profile.provider = `pi/${DEFAULT_MODEL}`;
  await h.send("m3", "!m hydrogen\nhi", "thread-2");
  assert.equal(h.agents.get("agent-2")!.snapshot.provider, "antigravity");
  assert.equal(h.agents.get("agent-2")!.snapshot.runtimeInfo.model, "gemini-4-hydrogen");
  assert.ok(h.events.includes("send:agent-2:gemini-4-hydrogen:hi"));
});

test("fixed/shared agent routes refuse !m to protect other threads", async (t) => {
  const h = await fixture(t);
  h.config.target = { kind: "agent", agentId: "shared", sharedHistory: true };
  await h.send("m1", "!m argon\nbody");
  assert.match(h.sent.at(-1)!.text, /已有\/共享聊天/);
  assert.equal(h.agents.size, 0);
});

test("foreign ownership or duplicate binding refuses even on a workspace route", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "first");
  const agent = h.agents.get("agent-1")!;
  agent.snapshot.labels[CONNECTION_LABEL] = "other-connection";
  await h.send("m2", "!m argon\nbody");
  assert.match(h.sent.at(-1)!.text, /不是本 thread 独占/);
  agent.snapshot.labels[CONNECTION_LABEL] = CONNECTION_ID;
  assert.equal(agent.snapshot.labels[CONVERSATION_LABEL], "dm:chat-1:thread-1");
  await h.state.mutate((draft) => { draft.conversations.other = { title: null, agentId: "agent-1", workspaceId: "ws-1", updatedAt: Date.now() }; });
  await h.send("m3", "!m argon\nbody");
  assert.match(h.sent.at(-1)!.text, /不是本 thread 独占/);
  assert.equal(h.events.some((event) => event.startsWith("model:")), false);
});

test("switch rejection or failed read-back never executes body or claims success", async (t) => {
  const h = await fixture(t);
  h.failSwitch();
  await h.send("m1", "!m argon\nbody");
  assert.match(h.sent.at(-1)!.text, /模型切换失败，正文未发送/);
  assert.equal(h.sent.some((out) => out.text.startsWith("✅")), false);
  assert.equal(h.events.some((event) => event.startsWith("send:")), false);
  const other = await fixture(t);
  other.badConfirmation();
  await other.send("m1", "!m argon\nbody");
  assert.match(other.sent.at(-1)!.text, /切换未能确认/);
  assert.equal(other.events.some((event) => event.startsWith("send:")), false);
});

test("failed receipt stops body, successful application remains durable", async (t) => {
  const h = await fixture(t);
  h.failReceipt();
  await h.send("m1", "!m argon\nbody");
  assert.equal(h.state.job("m1")?.modelChange?.applied, true);
  assert.equal(h.state.job("m1")?.modelChange?.notified, false);
  assert.equal(h.events.some((event) => event.startsWith("send:")), false);
});

test("queued switches and subsequent messages stay in arrival order", async (t) => {
  const h = await fixture(t);
  await h.bridge.handle(h.message("m1", "!m argon\none"));
  await h.bridge.handle(h.message("m2", "!m sol a\ntwo"));
  await h.bridge.handle(h.message("m3", "three"));
  await h.queue.idle();
  assert.deepEqual(h.events.filter((event) => event.startsWith("send:")), [
    `send:agent-1:${NEW_MODEL}:one`, "send:agent-1:cloud/sol-a:two", "send:agent-1:cloud/sol-a:three",
  ]);
});

test("!m replies are control input, not pending question answers", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "first");
  h.state.updateJob("m1", { question: { requestId: "q1", fields: [{ header: "Choice", text: "?", options: ["A"] }],
    messageId: "question-out", notified: true, status: "pending" } });
  await h.bridge.handle({ ...h.message("m2", "!m argon"), replyTo: { id: "question-out" } });
  await h.queue.idle();
  assert.equal(h.state.job("m2")?.questionReply, null);
  assert.equal(h.state.job("m2")?.modelChange?.applied, true);
});

test("unauthorized !m never queries or switches", async (t) => {
  const h = await fixture(t);
  h.config.policy.directMessages = "operators";
  await h.send("m1", "!m argon\nbody");
  assert.equal(h.agents.size, 0);
  assert.equal(h.state.job("m1"), undefined);
});

test("unauthorized bare !m never reaches the read-only lane or daemon", async (t) => {
  const h = await fixture(t);
  h.config.policy.directMessages = "operators";
  h.deps.daemon = async () => { assert.fail("unauthorized query accessed daemon"); };
  await h.send("m1", "!m");
  assert.equal(h.state.job("m1"), undefined);
  assert.equal(h.agents.size, 0);
  assert.equal(h.sent.some(out => out.text.startsWith("当前模型")), false);
});

test("reload recovery preserves applied command-only model and does not send a prompt", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m argon");
  h.state.updateJob("m1", { delivery: null, answer: null });
  await h.state.drain();
  await h.state.load();
  const modelEvents = h.events.filter((event) => event.startsWith("model:")).length;
  await h.bridge.rerunQueued("m1");
  assert.equal(h.events.filter((event) => event.startsWith("model:")).length, modelEvents);
  assert.equal(h.events.some((event) => event.startsWith("send:")), false);
  assert.equal(h.state.job("m1")?.delivery, "done");
});

test("reload with dispatched identity does not repeat an old switch or body", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m argon\nbody");
  const agent = h.agents.get("agent-1")!;
  assert.equal(agent.entries[0]!.item.messageId, messageIdentity(CONNECTION_ID, "m1"));
  h.state.updateJob("m1", { dispatch: "sending", delivery: null, answer: null, modelChange: { modelId: NEW_MODEL, applied: false, notified: false } });
  agent.snapshot.runtimeInfo.model = "cloud/sol-a";
  const before = h.events.filter((event) => event.startsWith("model:") || event.startsWith("send:"));
  await h.bridge.rerunQueued("m1");
  assert.deepEqual(h.events.filter((event) => event.startsWith("model:") || event.startsWith("send:")), before);
});

test("deferred command does not deliver unrelated prior-turn result", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "first");
  const agent = h.agents.get("agent-1")!;
  const gate = Promise.withResolvers<{ status: string; final: null; error: null; lastMessage: string }>();
  const entered = Promise.withResolvers<void>();
  agent.snapshot.activeTurn = true;
  agent.waitForFinish = () => { entered.resolve(); return gate.promise; };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await h.bridge.handle(h.message("m2", "!m argon"));
  await entered.promise;
  t.mock.timers.tick(31 * 60_000);
  // The timeout handler sends its notice and registers the deferred job.
  await h.queue.run("conversation:dm:chat-1:thread-1", async () => {});
  assert.deepEqual(h.deferred, ["m2"]);
  assert.equal(await h.bridge.resumeDeferred("m2"), false);
  const count = h.sent.length;
  agent.snapshot.activeTurn = false;
  gate.resolve({ status: "idle", final: null, error: null, lastMessage: "unrelated previous answer" });
  await h.queue.idle();
  assert.equal(await h.bridge.resumeDeferred("m2"), true);
  assert.equal(h.sent.length, count + 1);
  assert.match(h.sent.at(-1)!.text, /^✅/);
  assert.equal(h.sent.some((out) => out.text === "unrelated previous answer"), false);
  t.mock.timers.reset();
});

test("slow catalog before agent binding also retains deferred command receipt", async (t) => {
  const h = await fixture(t);
  const api = await h.deps.daemon();
  const original = api.providers.snapshot;
  const catalog = await original();
  const gate = Promise.withResolvers<typeof catalog>();
  const entered = Promise.withResolvers<void>();
  api.providers.snapshot = () => { entered.resolve(); return gate.promise; };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await h.bridge.handle(h.message("m1", "!m argon"));
  await entered.promise;
  t.mock.timers.tick(31 * 60_000);
  await h.queue.run("conversation:dm:chat-1:thread-1", async () => {});
  assert.equal(h.state.job("m1")?.agentId, null);
  assert.equal(await h.bridge.resumeDeferred("m1"), false);
  gate.resolve(catalog);
  // Catalog resolution happens outside the agent queue, so wait for the stored
  // result, using the actual application promise rather than timer polling.
  const complete = Promise.withResolvers<void>();
  const update = h.state.updateJob.bind(h.state);
  h.state.updateJob = (id, patch) => { const value = update(id, patch); if (id === "m1" && patch.answer) complete.resolve(); return value; };
  await complete.promise;
  await h.queue.idle();
  assert.equal(await h.bridge.resumeDeferred("m1"), true);
  assert.match(h.sent.at(-1)!.text, /^✅/);
  t.mock.timers.reset();
});

test("edit and stream progress channels keep model switch receipt before progress placeholder and final response", async (t) => {
  for (const progressMode of ["edit", "stream"] as const) {
    const h = await fixture(t);
    const timeline: { id: string; text: string; threadId?: string }[] = [];
    let nextId = 0;
    const baseAdapter = h.deps.adapter();
    h.deps.adapter = () => ({
      ...baseAdapter,
      capabilities: { ...baseAdapter.capabilities, progress: progressMode, maxChunkChars: 18 },
      sendText: async (out) => {
        const id = `msg-${++nextId}`;
        timeline.push({ id, text: out.text, threadId: out.threadId });
        h.sent.push(out);
        h.events.push(`sendText:${id}:${out.text}`);
        return { messageId: id };
      },
      editMessage: async (id, _chatId, text) => {
        const item = timeline.find((entry) => entry.id === id);
        assert.ok(item, `missing message ${id} to edit`);
        item.text = text;
        h.events.push(`edit:${id}:${text}`);
      },
      streamStart: async (_chatId, threadId) => {
        const id = `stream-${++nextId}`;
        timeline.push({ id, text: "…", threadId });
        h.events.push(`streamStart:${id}`);
        return { streamId: id };
      },
      streamAppend: async (id, text) => {
        const item = timeline.find((entry) => entry.id === id);
        assert.ok(item, `missing stream ${id} to append`);
        item.text = text;
        h.events.push(`streamAppend:${id}:${text}`);
      },
      streamFinish: async (id, text) => {
        const item = timeline.find((entry) => entry.id === id);
        assert.ok(item, `missing stream ${id} to finish`);
        item.text = text;
        h.events.push(`streamFinish:${id}:${text}`);
        return { messageId: id };
      },
    });

    await h.send("m1", "!m argon\nMESSAGE");
    assert.equal(timeline.length, 3, `expected switch receipt + 2 response chunks for ${progressMode}`);
    assert.equal(timeline[0]!.text, "✅ 已切换模型：gateway/argon");
    assert.equal(`${timeline[1]!.text}${timeline[2]!.text}`, `answer:agent-1:${NEW_MODEL}`);
    assert.ok(timeline.every((entry) => entry.threadId === "thread-1"));
    assert.equal(h.state.job("m1")?.progressMessageId, timeline[1]!.id);
    const receiptEvent = h.events.findIndex((event) => event.startsWith("sendText:msg-1:✅"));
    const progressEvent = h.events.findIndex((event) =>
      progressMode === "edit" ? event.startsWith("sendText:msg-2:⏳") : event === "streamStart:stream-2",
    );
    const promptEvent = h.events.indexOf(`send:agent-1:${NEW_MODEL}:MESSAGE`);
    assert.ok(receiptEvent >= 0 && receiptEvent < progressEvent && progressEvent < promptEvent);

    // Command-only switch and bare query never create a progress placeholder or stream.
    let maxChunkChars = 4000;
    const baseGetAdapter = h.deps.adapter;
    h.deps.adapter = () => {
      const current = baseGetAdapter();
      return { ...current, capabilities: { ...current.capabilities, maxChunkChars } };
    };
    const eventsBeforeCommandOnly = h.events.length;
    await h.send("m2", "!m sol a");
    assert.equal(timeline.length, 4);
    assert.equal(timeline[3]!.text, "✅ 已切换模型：cloud/sol-a");
    await h.send("m3", "!m");
    assert.equal(timeline.length, 5);
    assert.equal(timeline[4]!.text, "当前模型：pi/cloud/sol-a");
    assert.equal(
      h.events.slice(eventsBeforeCommandOnly).some((event) => event.includes("⏳") || event.startsWith("streamStart:")),
      false,
    );

    // Rejected switch must not leave an abandoned progress placeholder above the error.
    const beforeReject = timeline.length;
    await h.send("m4", "!m nope\nbody");
    assert.equal(timeline.length, beforeReject + 1);
    assert.match(timeline.at(-1)!.text, /没有找到匹配/);
  }
});

test("deferred switch rejection is delivered and remains recoverable after reload", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "first");
  const agent = h.agents.get("agent-1")!;
  const gate = Promise.withResolvers<{ status: string; final: null; error: null; lastMessage: string }>();
  const entered = Promise.withResolvers<void>();
  agent.snapshot.activeTurn = true;
  agent.waitForFinish = () => { entered.resolve(); return gate.promise; };
  h.failSwitch();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await h.bridge.handle(h.message("m2", "!m argon\nbody"));
  await entered.promise;
  t.mock.timers.tick(31 * 60_000);
  await h.queue.run("conversation:dm:chat-1:thread-1", async () => {});
  agent.snapshot.activeTurn = false;
  gate.resolve({ status: "idle", final: null, error: null, lastMessage: "previous" });
  await h.queue.idle();
  await h.state.drain();
  await h.state.load();
  assert.equal(h.state.job("m2")?.failure, null);
  assert.match(h.state.job("m2")!.answer!, /模型切换失败，正文未发送/);
  await h.bridge.rerunQueued("m2");
  assert.match(h.sent.at(-1)!.text, /模型切换失败，正文未发送/);
  assert.equal(h.events.some((event) => event.endsWith(":body")), false);
  t.mock.timers.reset();
});

test("new workspace-routed conversations generate concise 2-char uuid + 5-char title and preserve it", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "帮我查一下这个报错");
  assert.equal(h.createdPayloads.length, 1);
  assert.match(h.createdPayloads[0]!.title ?? "", /^Test · dm · [0-9a-f]{2} · 帮我查一下$/);
  const firstConvTitle = h.state.get().conversations["dm:chat-1:thread-1"]?.title;
  assert.match(firstConvTitle ?? "", /^[0-9a-f]{2} · 帮我查一下$/);

  await h.send("m2", "继续追问另一件事");
  assert.equal(h.createdPayloads.length, 1);
  assert.equal(h.state.get().conversations["dm:chat-1:thread-1"]?.title, firstConvTitle);

  await h.send("m3", "!m argon\n排查登录失败原因", "thread-2");
  assert.equal(h.createdPayloads.length, 2);
  assert.match(h.createdPayloads[1]!.title ?? "", /^Test · dm · [0-9a-f]{2} · 排查登录失$/);

  await h.send("m4", "!m argon", "thread-3");
  assert.equal(h.createdPayloads.length, 3);
  assert.match(h.createdPayloads[2]!.title ?? "", /^Test · dm · [0-9a-f]{2} · 新对话$/);
});

test("!m <model> <effort> and !m <effort> switch thinking level across new and existing threads", async (t) => {
  const h = await fixture(t);

  // 1. Pi default workspace: first-thread !m argon high\nMESSAGE applies model then thinkingOptionId.
  await h.send("m1", "!m argon high\nMESSAGE");
  assert.deepEqual(h.events.slice(0, 4), [
    `model:agent-1:${NEW_MODEL}`,
    "thinking:agent-1:high",
    `receipt:✅ 已切换模型：${NEW_MODEL}（推理：high）`,
    `send:agent-1:${NEW_MODEL}:MESSAGE`,
  ]);
  assert.equal(h.state.job("m1")?.modelChange?.thinkingOptionId, "high");
  assert.equal(h.state.job("m1")?.modelChange?.applied, true);

  // Bare !m reports both current model and current thinking level.
  await h.send("m2", "!m");
  assert.equal(h.sent.at(-1)!.text, `当前模型：pi/${NEW_MODEL}（推理：high）`);

  // Effort-only on existing Pi session switches thinking without calling setAgentModel.
  const modelCallsBefore = h.events.filter((e) => e.startsWith("model:")).length;
  await h.send("m3", "!m low");
  assert.equal(h.events.filter((e) => e.startsWith("model:")).length, modelCallsBefore);
  assert.equal(h.sent.at(-1)!.text, "✅ 已切换推理强度：low");
  assert.equal(h.agents.get("agent-1")!.snapshot.runtimeInfo.thinkingOptionId, "low");

  // 2. Effort-only on a brand new thread creates the agent with thinkingOptionId directly.
  await h.send("m4", "!m minimal\nfirst", "thread-2");
  assert.equal(h.createdPayloads[1]!.config.provider, `pi/${DEFAULT_MODEL}`);
  assert.equal(h.createdPayloads[1]!.config.thinkingOptionId, "minimal");
  assert.equal(h.agents.get("agent-2")!.snapshot.runtimeInfo.thinkingOptionId, "minimal");
  assert.ok(h.events.includes("receipt:✅ 已切换推理强度：minimal"));
  assert.ok(h.events.includes(`send:agent-2:${DEFAULT_MODEL}:first`));

  // 3. Cross-provider first message with effort (Pi default -> Antigravity xhigh).
  await h.send("m5", "!m hydrogen xhigh\nhi", "thread-3");
  assert.equal(h.createdPayloads[2]!.config.provider, "antigravity/gemini-4-hydrogen");
  assert.equal(h.createdPayloads[2]!.config.thinkingOptionId, "xhigh");
  assert.ok(h.events.includes("receipt:✅ 已切换模型：antigravity/gemini-4-hydrogen（推理：xhigh）"));
  assert.ok(h.events.includes("send:agent-3:gemini-4-hydrogen:hi"));

  // Existing Antigravity session allows effort-only switch (medium) while still blocking model switch.
  await h.send("m6", "!m medium", "thread-3");
  assert.equal(h.sent.at(-1)!.text, "✅ 已切换推理强度：medium");
  assert.equal(h.agents.get("agent-3")!.snapshot.runtimeInfo.thinkingOptionId, "medium");
  await h.send("m7", "!m argon\nblocked", "thread-3");
  assert.match(h.sent.at(-1)!.text, /仅支持在首条消息切换 provider/);
});

test("!m rejects unsupported or failed thinking switches before sending body", async (t) => {
  const h = await fixture(t);
  await h.send("m1", "!m argon xhigh\nbody");
  assert.match(h.sent.at(-1)!.text, /不支持推理强度「xhigh」/);
  assert.equal(h.agents.size, 0);
  assert.equal(h.events.some((e) => e.startsWith("send:")), false);

  await h.send("m2", "!m no-think high\nbody");
  assert.match(h.sent.at(-1)!.text, /不支持设置推理强度/);
  assert.equal(h.agents.size, 0);

  h.failThinking();
  await h.send("m3", "!m argon low\nbody");
  assert.match(h.sent.at(-1)!.text, /模型已切换，但推理强度切换失败，正文未发送/);
  assert.equal(h.events.some((e) => e.endsWith(":body")), false);

  const unconfirmed = await fixture(t);
  unconfirmed.badThinkingConfirmation();
  await unconfirmed.send("m4", "!m argon low\nbody");
  assert.match(unconfirmed.sent.at(-1)!.text, /推理强度切换未能确认，正文未发送/);
  assert.equal(unconfirmed.events.some((e) => e.endsWith(":body")), false);
});

test("!m [model] <effort> default persists default thinkingOptionId and reports it on bare !m", async (t) => {
  const h = await fixture(t);
  h.config.policy.operators = ["user-1"];

  await h.send("m1", "!m argon high default");
  assert.equal(
    h.sent.at(-1)!.text,
    `✅ 本 IM 连接新会话的默认模型已设为：pi/${NEW_MODEL}，推理强度：high（已有会话不变）`,
  );
  assert.equal(h.config.target?.kind === "workspace" && h.config.target.profile.provider, `pi/${NEW_MODEL}`);
  assert.equal(h.config.target?.kind === "workspace" && h.config.target.profile.thinkingOptionId, "high");

  await h.send("m2", "!m", "thread-new");
  assert.equal(h.sent.at(-1)!.text, `当前模型（新会话默认）：pi/${NEW_MODEL}（推理：high）`);

  await h.send("m3", "!m low default");
  assert.equal(h.sent.at(-1)!.text, "✅ 本 IM 连接新会话的默认推理强度已设为：low（已有会话不变）");
  assert.equal(h.config.target?.kind === "workspace" && h.config.target.profile.provider, `pi/${NEW_MODEL}`);
  assert.equal(h.config.target?.kind === "workspace" && h.config.target.profile.thinkingOptionId, "low");

  await h.send("m4", "!m xhigh default");
  assert.match(h.sent.at(-1)!.text, /不支持推理强度「xhigh」/);
  assert.equal(h.config.target?.kind === "workspace" && h.config.target.profile.thinkingOptionId, "low");

  await h.send("m5", "hello", "thread-new");
  assert.equal(h.createdPayloads[0]!.config.provider, `pi/${NEW_MODEL}`);
  assert.equal(h.createdPayloads[0]!.config.thinkingOptionId, "low");
});
