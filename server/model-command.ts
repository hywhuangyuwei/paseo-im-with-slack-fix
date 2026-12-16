import { UserFacingError } from "../shared/errors.ts";
import type { ProviderChoice } from "./choices.ts";

/** Native Pi / Paseo thinking effort levels in canonical order. */
export const NATIVE_EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof NATIVE_EFFORT_LEVELS)[number];

const NATIVE_EFFORT_SET = new Set<string>(NATIVE_EFFORT_LEVELS);

export interface ModelCommand {
  query: string;
  effort?: EffortLevel;
  body: string;
  setDefault?: true;
}

export interface ResolvedModel {
  providerId: string;
  modelId: string;
  label: string;
  spec: string;
}

export function parseEffortLevel(token: string): EffortLevel | null {
  const normalized = token.trim().toLowerCase();
  return NATIVE_EFFORT_SET.has(normalized) ? (normalized as EffortLevel) : null;
}

export function providerIdOf(spec: string): string {
  const slash = spec.indexOf("/");
  return slash === -1 ? spec : spec.slice(0, slash);
}

export function modelIdOf(spec: string): string {
  const slash = spec.indexOf("/");
  return slash === -1 ? "" : spec.slice(slash + 1);
}

export function formatCurrentModelNotice(
  modelId: string | null | undefined,
  provider = "pi",
  thinkingOptionId?: string | null,
): string {
  const base = `当前模型：${provider}/${modelId || "默认（尚未解析）"}`;
  return thinkingOptionId ? `${base}（推理：${thinkingOptionId}）` : base;
}

export function formatModelSwitchNotice(
  modelId?: string | null,
  thinkingOptionId?: string | null,
): string {
  if (modelId && thinkingOptionId) {
    return `✅ 已切换模型：${modelId}（推理：${thinkingOptionId}）`;
  }
  if (modelId) {
    return `✅ 已切换模型：${modelId}`;
  }
  if (thinkingOptionId) {
    return `✅ 已切换推理强度：${thinkingOptionId}`;
  }
  return "✅ 已切换配置";
}

/** Only a first-line !m is control input; prose and fenced examples stay intact. */
export function parseModelCommand(text: string | null | undefined): ModelCommand | null {
  if (!text) return null;
  const [first = "", ...rest] = text.replace(/\r\n/g, "\n").split("\n");
  const match = /^!m(?:[\t ]+(.*))?[\t ]*$/i.exec(first.trim());
  if (!match) return null;
  const raw = (match[1] ?? "").trim();
  const body = rest.join("\n").trim();
  const defaultQuery = /^(.+?)\s+default$/i.exec(raw);
  const setDefault = Boolean(defaultQuery);
  const target = (defaultQuery ? defaultQuery[1]! : raw).trim();

  const standaloneEffort = parseEffortLevel(target);
  if (standaloneEffort) {
    return {
      query: "",
      effort: standaloneEffort,
      body,
      ...(setDefault ? { setDefault: true } : {}),
    };
  }

  const trailingEffort = /^(.+?)\s+(\S+)$/.exec(target);
  const effort = trailingEffort ? parseEffortLevel(trailingEffort[2]!) : null;
  if (effort && trailingEffort) {
    return {
      query: trailingEffort[1]!.trim(),
      effort,
      body,
      ...(setDefault ? { setDefault: true } : {}),
    };
  }

  return {
    query: target,
    body,
    ...(setDefault ? { setDefault: true } : {}),
  };
}

/** Connection settings and read-only queries do not wait for model turns.
 * Recovery uses the same lanes so neither can supersede an unfinished turn. */
export function deliveryQueueKey(conversationKey: string, text: string | null | undefined): string {
  const command = parseModelCommand(text);
  if (command?.setDefault) return `model-default:${conversationKey}`;
  if (command && !command.query && !command.effort && !command.body) return `model-query:${conversationKey}`;
  return `conversation:${conversationKey}`;
}

export function findCatalogModel(
  providerId: string,
  modelId: string,
  providers: ProviderChoice[],
): ProviderChoice["models"][number] | null {
  const provider = providers.find((entry) => entry.id === providerId);
  if (!provider) return null;
  const lower = modelId.toLowerCase();
  return provider.models.find((model) => model.id.toLowerCase() === lower) ?? null;
}

export function resolveThinkingOption(
  providerId: string,
  modelId: string,
  effort: EffortLevel,
  providers: ProviderChoice[],
): string {
  const model = findCatalogModel(providerId, modelId, providers);
  if (!model) {
    throw new UserFacingError(`没有找到模型「${providerId}/${modelId}」，推理强度未修改，正文未发送。`);
  }
  if (!model.thinking.length) {
    throw new UserFacingError(`模型「${providerId}/${modelId}」不支持设置推理强度。模型与推理强度未修改，正文未发送。`);
  }
  const lower = effort.toLowerCase();
  const matched = model.thinking.find((option) => option.id.toLowerCase() === lower);
  if (!matched) {
    const supported = model.thinking.map((option) => option.id).join("、");
    throw new UserFacingError(
      `模型「${providerId}/${modelId}」不支持推理强度「${effort}」，可选：${supported}。模型与推理强度未修改，正文未发送。`,
    );
  }
  return matched.id;
}

function collectModelCandidates(providers: ProviderChoice[], providerFilter?: string): ResolvedModel[] {
  const seen = new Set<string>();
  const candidates: ResolvedModel[] = [];
  for (const provider of providers) {
    if (providerFilter && provider.id !== providerFilter) continue;
    for (const model of provider.models) {
      const spec = `${provider.id}/${model.id}`;
      if (seen.has(spec)) continue;
      seen.add(spec);
      candidates.push({ providerId: provider.id, modelId: model.id, label: model.label, spec });
    }
  }
  return candidates;
}

function matchModels(query: string, candidates: ResolvedModel[], includeProviderInHaystack: boolean): ResolvedModel[] {
  const lower = query.toLowerCase();
  const exact = candidates.filter(
    (entry) => entry.modelId.toLowerCase() === lower || entry.spec.toLowerCase() === lower,
  );
  if (exact.length) return exact;
  const terms = lower.split(/\s+/);
  return candidates.filter((entry) => {
    const haystack = includeProviderInHaystack
      ? `${entry.spec} ${entry.label}`.toLowerCase()
      : `${entry.modelId} ${entry.label}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function formatAmbiguousMatches(query: string, matches: ResolvedModel[], scopeLabel: string, includeProvider: boolean): string {
  const candidates = matches
    .slice(0, 10)
    .map((model) => `• ${includeProvider ? model.spec : model.modelId}（${model.label}）`)
    .join("\n");
  return `「${query}」匹配到 ${matches.length} 个${scopeLabel}模型，模型未修改，正文未发送。请增加关键词或使用完整模型 ID：\n${candidates}${matches.length > 10 ? "\n…仅列出前 10 个" : ""}`;
}

/** Exact ID first; otherwise every whitespace-separated term must be a substring. */
export function resolvePiModel(query: string, providers: ProviderChoice[]): { id: string; label: string } {
  if (!query) throw new UserFacingError("用法：!m 模型关键词（例如 !m argon、!m sol a、!m 4.1 local）；正文可从下一行开始。模型未修改。");
  const candidates = collectModelCandidates(providers, "pi");
  if (!candidates.length) throw new UserFacingError("当前没有可查询的 Pi 模型，模型未修改，正文未发送。");
  const matches = matchModels(query, candidates, false);
  if (matches.length === 1) return { id: matches[0]!.modelId, label: matches[0]!.label };
  if (!matches.length) throw new UserFacingError(`没有找到匹配「${query}」的 Pi 模型。模型未修改，正文未发送；请换关键词或使用完整模型 ID。`);
  throw new UserFacingError(formatAmbiguousMatches(query, matches, " Pi ", false));
}

/** Resolve a target model across all available providers (used for first-message provider selection). */
export function resolveTargetModel(query: string, providers: ProviderChoice[]): ResolvedModel {
  if (!query) throw new UserFacingError("用法：!m 模型关键词（例如 !m argon、!m pi gpt-6.1、!m 4.1 local）；正文可从下一行开始。模型未修改。");
  const candidates = collectModelCandidates(providers);
  if (!candidates.length) throw new UserFacingError("当前没有可查询的可用模型，模型未修改，正文未发送。");
  const matches = matchModels(query, candidates, true);
  if (matches.length === 1) return matches[0]!;
  if (!matches.length) throw new UserFacingError(`没有找到匹配「${query}」的模型。模型未修改，正文未发送；请换关键词或使用完整模型 ID。`);
  throw new UserFacingError(formatAmbiguousMatches(query, matches, "可用", true));
}

/** Resolve within an active Pi session; if only another provider matches, explain cross-provider restriction. */
export function resolveExistingPiModel(query: string, providers: ProviderChoice[]): ResolvedModel {
  if (!query) throw new UserFacingError("用法：!m 模型关键词（例如 !m argon、!m sol a、!m 4.1 local）；正文可从下一行开始。模型未修改。");
  const piCandidates = collectModelCandidates(providers, "pi");
  if (!piCandidates.length) throw new UserFacingError("当前没有可查询的 Pi 模型，模型未修改，正文未发送。");
  const matches = matchModels(query, piCandidates, false);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new UserFacingError(formatAmbiguousMatches(query, matches, " Pi ", false));
  const otherMatches = matchModels(query, collectModelCandidates(providers).filter((entry) => entry.providerId !== "pi"), true);
  if (otherMatches.length) {
    throw new UserFacingError("已有会话不支持跨 provider 切换（当前为 pi）；请新开 thread 在首条消息使用 !m。模型未修改，正文未发送。");
  }
  throw new UserFacingError(`没有找到匹配「${query}」的 Pi 模型。模型未修改，正文未发送；请换关键词或使用完整模型 ID。`);
}
