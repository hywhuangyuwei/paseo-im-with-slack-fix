import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NATIVE_EFFORT_LEVELS,
  deliveryQueueKey,
  formatCurrentModelNotice,
  formatModelSwitchNotice,
  parseModelCommand,
  resolveExistingPiModel,
  resolvePiModel,
  resolveTargetModel,
  resolveThinkingOption,
  type EffortLevel,
} from "../server/model-command.ts";
import piModelCommandExtension, {
  PASEO_MODEL_NO_TURN_CUSTOM_TYPE,
  type PiContextEvent,
  type PiExtensionContext,
  type PiInputEvent,
  type PiInputEventResult,
  type PiModelLike,
} from "../server/pi-model-extension.ts";
import { mapProviderChoices } from "../server/choices.ts";

const PI_THINKING_OPTIONS = [
  { id: "off", label: "Off" },
  { id: "minimal", label: "Minimal" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium", isDefault: true },
  { id: "high", label: "High" },
];

const providers = mapProviderChoices([
  { provider: "pi", models: [
    { id: "gateway/argon-v1", label: "Argon", thinkingOptions: PI_THINKING_OPTIONS },
    { id: "cloud/sol-alpha", label: "Sol A", thinkingOptions: PI_THINKING_OPTIONS },
    { id: "cloud/sol-b", label: "Sol B", thinkingOptions: PI_THINKING_OPTIONS },
    { id: "local/deepseek-v4.1", label: "DeepSeek 4.1 Local", thinkingOptions: PI_THINKING_OPTIONS },
    { id: "remote/deepseek-v4.1", label: "DeepSeek 4.1 Remote", thinkingOptions: PI_THINKING_OPTIONS },
    { id: "local/no-think", label: "No Think" },
  ] },
  { provider: "codex", models: [{ id: "other/argon", label: "Argon" }] },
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
]);

test("!m first-line parsing: body, no body, CRLF, whitespace, case", () => {
  assert.deepEqual(parseModelCommand("!m sol a\nMESSAGE\nmore"), { query: "sol a", body: "MESSAGE\nmore" });
  assert.deepEqual(parseModelCommand("  !M\targon  \r\n\r\nmessage\r\n"), { query: "argon", body: "message" });
  assert.deepEqual(parseModelCommand("!m argon"), { query: "argon", body: "" });
  assert.deepEqual(parseModelCommand("!m"), { query: "", body: "" });
  for (const text of [null, "hello\n!m argon", "```\n!m argon\n```", "!model argon", "!more", "!m/argon", ""]) {
    assert.equal(parseModelCommand(text), null);
  }
});

test("a trailing standalone default flag selects connection defaults, not a thread switch", () => {
  assert.deepEqual(parseModelCommand("  !M sol a\t DEFAULT  "), { query: "sol a", body: "", setDefault: true });
  assert.deepEqual(parseModelCommand("!m pi/gateway/argon-v1 default\nbody"), { query: "pi/gateway/argon-v1", body: "body", setDefault: true });
  assert.deepEqual(parseModelCommand("!m default"), { query: "default", body: "" });
  assert.deepEqual(parseModelCommand("!m gateway/default"), { query: "gateway/default", body: "" });
  assert.deepEqual(parseModelCommand("!m default argon"), { query: "default argon", body: "" });
  assert.deepEqual(parseModelCommand("!m argon\ndefault"), { query: "argon", body: "default" });
});

test("!m parses native effort levels with model, standalone, or with default", () => {
  for (const level of NATIVE_EFFORT_LEVELS) {
    assert.deepEqual(parseModelCommand(`!m ${level}`), { query: "", effort: level, body: "" });
  }
  assert.deepEqual(parseModelCommand("!m sol a HIGH\nbody"), { query: "sol a", effort: "high", body: "body" });
  assert.deepEqual(parseModelCommand("!m 4.1 local\tXHigh\r\nline 1\r\nline 2"), {
    query: "4.1 local",
    effort: "xhigh",
    body: "line 1\nline 2",
  });
  assert.deepEqual(parseModelCommand("!m sol a high default"), {
    query: "sol a",
    effort: "high",
    body: "",
    setDefault: true,
  });
  assert.deepEqual(parseModelCommand("!m low default"), {
    query: "",
    effort: "low",
    body: "",
    setDefault: true,
  });
  assert.deepEqual(parseModelCommand("!m argon-high"), { query: "argon-high", body: "" });
  assert.deepEqual(parseModelCommand("!m high argon"), { query: "high argon", body: "" });
  assert.deepEqual(parseModelCommand("!m argon\nhigh"), { query: "argon", body: "high" });
});

test("queries and default settings use separate lanes from normal model work", () => {
  for (const text of ["!m", "  !M\t  \r\n\r\n"]) {
    assert.equal(deliveryQueueKey("dm:chat:thread", text), "model-query:dm:chat:thread");
  }
  for (const text of [null, "", "ordinary", "!m argon", "!m argon\nbody", "!m high", "!m argon high", "!m\nbody", "text\n!m", "```\n!m\n```", "!model"]) {
    assert.equal(deliveryQueueKey("dm:chat:thread", text), "conversation:dm:chat:thread");
  }
  assert.equal(deliveryQueueKey("dm:other:thread", "!m"), "model-query:dm:other:thread");
  assert.equal(deliveryQueueKey("dm:chat:thread", "!m argon default"), "model-default:dm:chat:thread");
  assert.equal(deliveryQueueKey("dm:chat:thread", "!m high default"), "model-default:dm:chat:thread");
  assert.equal(deliveryQueueKey("dm:chat:thread", "!m argon high default"), "model-default:dm:chat:thread");
});

test("resolveThinkingOption validates against model native thinkingOptions", () => {
  assert.equal(resolveThinkingOption("pi", "gateway/argon-v1", "high", providers), "high");
  assert.equal(resolveThinkingOption("antigravity", "gemini-4-hydrogen", "xhigh", providers), "xhigh");
  assert.throws(
    () => resolveThinkingOption("pi", "gateway/argon-v1", "xhigh", providers),
    /不支持推理强度「xhigh」，可选：off、minimal、low、medium、high/,
  );
  assert.throws(
    () => resolveThinkingOption("pi", "local/no-think", "low", providers),
    /不支持设置推理强度/,
  );
  assert.throws(
    () => resolveThinkingOption("pi", "missing/model", "low", providers),
    /没有找到模型/,
  );
});

test("simple case-insensitive all-term substring matching on Pi ID and label", () => {
  assert.equal(resolvePiModel("ARGON", providers).id, "gateway/argon-v1");
  assert.equal(resolvePiModel("sol a", providers).id, "cloud/sol-alpha");
  assert.equal(resolvePiModel("4.1 local", providers).id, "local/deepseek-v4.1");
  assert.equal(resolvePiModel("local 4.1", providers).id, "local/deepseek-v4.1");
  assert.equal(resolvePiModel("pi/local/deepseek-v4.1", providers).id, "local/deepseek-v4.1");
});

test("exact ID wins over longer substring IDs; duplicate catalog IDs are collapsed", () => {
  const choices = mapProviderChoices([{ provider: "pi", models: [{ id: "x/sol" }, { id: "x/sol-a" }, { id: "x/sol" }] }]);
  assert.equal(resolvePiModel("x/sol", choices).id, "x/sol");
});

test("ambiguous/no match/empty/unavailable never select silently", () => {
  assert.throws(() => resolvePiModel("sol", providers), /匹配到 2 个.*模型未修改[\s\S]*sol-alpha[\s\S]*sol-b/);
  assert.throws(() => resolvePiModel("missing", providers), /没有找到匹配/);
  assert.throws(() => resolvePiModel("", providers), /用法/);
  assert.throws(() => resolvePiModel("argon", []), /没有可查询/);
  const many = mapProviderChoices([{ provider: "pi", models: Array.from({ length: 12 }, (_, i) => ({ id: `p/model-${i}` })) }]);
  assert.throws(() => resolvePiModel("model", many), /匹配到 12 个[\s\S]*仅列出前 10 个/);
});

test("resolveTargetModel matches across all providers and disambiguates with provider prefix", () => {
  assert.deepEqual(resolveTargetModel("pi argon", providers), {
    providerId: "pi",
    modelId: "gateway/argon-v1",
    label: "Argon",
    spec: "pi/gateway/argon-v1",
  });
  assert.deepEqual(resolveTargetModel("hydrogen", providers), {
    providerId: "antigravity",
    modelId: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    spec: "antigravity/gemini-4-hydrogen",
  });
  assert.equal(resolveTargetModel("antigravity/gemini-4-hydrogen", providers).spec, "antigravity/gemini-4-hydrogen");
  assert.equal(resolveTargetModel("pi/local/deepseek-v4.1", providers).spec, "pi/local/deepseek-v4.1");
  assert.throws(() => resolveTargetModel("argon", providers), /匹配到 2 个可用模型[\s\S]*pi\/gateway\/argon-v1[\s\S]*codex\/other\/argon/);
  assert.throws(() => resolveTargetModel("missing", providers), /没有找到匹配/);
  assert.throws(() => resolveTargetModel("argon", []), /没有可查询的可用模型/);
});

test("resolveExistingPiModel keeps Pi scope and rejects cross-provider targets clearly", () => {
  assert.equal(resolveExistingPiModel("ARGON", providers).spec, "pi/gateway/argon-v1");
  assert.throws(() => resolveExistingPiModel("hydrogen", providers), /已有会话不支持跨 provider 切换/);
  assert.throws(() => resolveExistingPiModel("codex argon", providers), /已有会话不支持跨 provider 切换/);
  assert.throws(() => resolveExistingPiModel("missing", providers), /没有找到匹配/);
});

function createExtensionHarness(options?: {
  mode?: PiExtensionContext["mode"];
  available?: PiModelLike[];
  initialModel?: PiModelLike;
  initialThinking?: EffortLevel;
  failSwitch?: boolean;
  failThinking?: boolean;
  skipConfirm?: boolean;
  skipThinkingConfirm?: boolean;
  omitThinkingApi?: boolean;
}) {
  const available: PiModelLike[] = options?.available ?? [
    { provider: "gateway", id: "argon-v1", name: "Argon", reasoning: true },
    { provider: "cloud", id: "sol-alpha", name: "Sol A", reasoning: true },
    { provider: "cloud", id: "sol-b", name: "Sol B", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    { provider: "local", id: "deepseek-v4.1", name: "DeepSeek 4.1 Local", reasoning: true },
    { provider: "local", id: "no-think", name: "No Think", reasoning: false },
  ];
  let currentModel: PiModelLike | undefined = options?.initialModel ?? available[0];
  let currentThinking: EffortLevel = options?.initialThinking ?? "medium";
  const notifications: { message: string; type?: string }[] = [];
  const customMessages: { message: { customType: string; content: string; display?: boolean }; options?: { triggerTurn?: boolean } }[] = [];
  const setModelCalls: PiModelLike[] = [];
  const setThinkingCalls: EffortLevel[] = [];
  const events: string[] = [];
  let inputHandler: ((event: PiInputEvent, ctx: PiExtensionContext) => Promise<PiInputEventResult | void> | PiInputEventResult | void) | null = null;
  let contextHandler: ((event: PiContextEvent, ctx: PiExtensionContext) => Promise<{ messages?: PiContextEvent["messages"] } | void> | { messages?: PiContextEvent["messages"] } | void) | null = null;

  piModelCommandExtension({
    on(event: "input" | "context", handler: any) {
      if (event === "input") inputHandler = handler;
      if (event === "context") contextHandler = handler;
      return () => {};
    },
    async setModel(model: PiModelLike) {
      setModelCalls.push(model);
      events.push(`model:${model.provider}/${model.id}`);
      if (options?.failSwitch) return false;
      if (!options?.skipConfirm) currentModel = model;
      return true;
    },
    ...(options?.omitThinkingApi
      ? {}
      : {
          getThinkingLevel: () => currentThinking,
          setThinkingLevel: (level: EffortLevel) => {
            setThinkingCalls.push(level);
            events.push(`thinking:${level}`);
            if (options?.failThinking) throw new Error("thinking rejected");
            if (!options?.skipThinkingConfirm) currentThinking = level;
          },
        }),
    sendMessage(message, sendOptions) {
      customMessages.push({ message, options: sendOptions });
    },
  });

  const ctx: PiExtensionContext = {
    mode: options?.mode ?? "rpc",
    get model() {
      return currentModel;
    },
    modelRegistry: {
      getAvailable: () => available,
    },
    ui: {
      notify(message, type) {
        notifications.push({ message, type });
      },
    },
  };

  return {
    ctx,
    notifications,
    customMessages,
    setModelCalls,
    setThinkingCalls,
    events,
    get currentModel() {
      return currentModel;
    },
    get currentThinking() {
      return currentThinking;
    },
    async sendInput(text: string, overrides?: Partial<PiInputEvent>) {
      assert.ok(inputHandler, "input handler not registered");
      return await inputHandler({ type: "input", text, source: "rpc", ...overrides }, ctx);
    },
    async filterContext(messages: PiContextEvent["messages"]) {
      assert.ok(contextHandler, "context handler not registered");
      return await contextHandler({ type: "context", messages }, ctx);
    },
  };
}

test("Pi extension: bare !m queries current model without LLM turn", async () => {
  const hWithoutThinking = createExtensionHarness({ omitThinkingApi: true });
  assert.deepEqual(await hWithoutThinking.sendInput("!m"), { action: "handled" });
  assert.deepEqual(hWithoutThinking.notifications, [{ message: formatCurrentModelNotice("gateway/argon-v1", "pi"), type: "info" }]);

  const h = createExtensionHarness({ initialThinking: "high" });
  const result = await h.sendInput("!m");
  assert.deepEqual(result, { action: "handled" });
  assert.equal(h.setModelCalls.length, 0);
  assert.deepEqual(h.notifications, [{ message: formatCurrentModelNotice("gateway/argon-v1", "pi", "high"), type: "info" }]);
  assert.equal(h.customMessages.length, 1);
  assert.equal(h.customMessages[0]!.message.customType, PASEO_MODEL_NO_TURN_CUSTOM_TYPE);
  assert.equal(h.customMessages[0]!.message.display, false);
  assert.equal(h.customMessages[0]!.options?.triggerTurn, false);
});

test("Pi extension: !m switches with and without body using the unified simplified notice", async () => {
  const h = createExtensionHarness();
  const switchOnly = await h.sendInput("!m sol a");
  assert.deepEqual(switchOnly, { action: "handled" });
  assert.equal(h.currentModel?.id, "sol-alpha");
  assert.equal(h.notifications.at(-1)?.message, formatModelSwitchNotice("cloud/sol-alpha"));
  assert.equal(h.notifications.at(-1)?.message, "✅ 已切换模型：cloud/sol-alpha");
  assert.equal(h.customMessages.length, 1);

  const switchWithBody = await h.sendInput("!m 4.1 local\n帮我分析这个问题。");
  assert.deepEqual(switchWithBody, { action: "transform", text: "帮我分析这个问题。" });
  assert.equal(h.currentModel?.id, "deepseek-v4.1");
  assert.equal(h.notifications.at(-1)?.message, formatModelSwitchNotice("local/deepseek-v4.1"));
  assert.equal(h.notifications.at(-1)?.message, "✅ 已切换模型：local/deepseek-v4.1");
  assert.equal(h.customMessages.length, 1, "transform with body must not emit a no-turn completion marker");
});

test("Pi extension: errors and non-!m inputs never leak body to old model", async () => {
  const h = createExtensionHarness();
  for (const [text, pattern] of [
    ["!m\nbody", /单独发送以查询/],
    ["!m sol\nbody", /匹配到 2 个/],
    ["!m missing\nbody", /没有找到匹配/],
    ["!m sol a default", /仅支持 Paseo IM 连接/],
  ] as const) {
    const res = await h.sendInput(text);
    assert.deepEqual(res, { action: "handled" });
    assert.equal(h.notifications.at(-1)?.type, "error");
    assert.match(h.notifications.at(-1)!.message, pattern);
  }
  assert.equal(h.setModelCalls.length, 0);

  assert.deepEqual(await h.sendInput("normal message\n!m argon"), { action: "continue" });
  assert.deepEqual(await h.sendInput("!m argon", { source: "extension" }), { action: "continue" });

  const failed = createExtensionHarness({ failSwitch: true });
  assert.deepEqual(await failed.sendInput("!m sol a\nbody"), { action: "handled" });
  assert.match(failed.notifications.at(-1)!.message, /切换失败，正文未发送/);

  const unconfirmed = createExtensionHarness({ skipConfirm: true });
  assert.deepEqual(await unconfirmed.sendInput("!m sol a\nbody"), { action: "handled" });
  assert.match(unconfirmed.notifications.at(-1)!.message, /切换未能确认/);

  const filtered = await h.filterContext([
    { role: "user", content: "hi" },
    { role: "custom", customType: PASEO_MODEL_NO_TURN_CUSTOM_TYPE, content: "" },
    { role: "custom", customType: "other", content: "keep" },
  ]);
  assert.equal(filtered?.messages?.length, 2);
});

test("Pi extension: !m switches model+effort or effort-only and validates native levels", async () => {
  const h = createExtensionHarness();

  const both = await h.sendInput("!m sol a high\n深度分析");
  assert.deepEqual(both, { action: "transform", text: "深度分析" });
  assert.equal(h.currentModel?.id, "sol-alpha");
  assert.equal(h.currentThinking, "high");
  assert.deepEqual(h.events, ["model:cloud/sol-alpha", "thinking:high"]);
  assert.equal(h.notifications.at(-1)?.message, "✅ 已切换模型：cloud/sol-alpha（推理：high）");

  const effortOnly = await h.sendInput("!m low");
  assert.deepEqual(effortOnly, { action: "handled" });
  assert.equal(h.currentModel?.id, "sol-alpha");
  assert.equal(h.currentThinking, "low");
  assert.equal(h.setModelCalls.length, 1);
  assert.equal(h.notifications.at(-1)?.message, "✅ 已切换推理强度：low");

  const xhighSupported = await h.sendInput("!m sol b xhigh");
  assert.deepEqual(xhighSupported, { action: "handled" });
  assert.equal(h.currentModel?.id, "sol-b");
  assert.equal(h.currentThinking, "xhigh");

  // Unsupported effort rejects before calling setModel or setThinkingLevel and never leaks body.
  const beforeCalls = h.events.length;
  for (const [text, pattern] of [
    ["!m sol a xhigh\nbody", /不支持推理强度「xhigh」，可选：off、minimal、low、medium、high/],
    ["!m no-think medium\nbody", /不支持推理强度「medium」（仅支持 off）/],
    ["!m high default", /仅支持 Paseo IM 连接/],
    ["!m sol a high default", /仅支持 Paseo IM 连接/],
  ] as const) {
    const res = await h.sendInput(text);
    assert.deepEqual(res, { action: "handled" });
    assert.equal(h.notifications.at(-1)?.type, "error");
    assert.match(h.notifications.at(-1)!.message, pattern);
  }
  assert.equal(h.events.length, beforeCalls);

  const unconfirmedThinking = createExtensionHarness({ skipThinkingConfirm: true });
  assert.deepEqual(await unconfirmedThinking.sendInput("!m low\nbody"), { action: "handled" });
  assert.match(unconfirmedThinking.notifications.at(-1)!.message, /推理强度切换未能确认/);
});
