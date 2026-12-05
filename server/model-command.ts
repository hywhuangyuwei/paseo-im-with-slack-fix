import { UserFacingError } from "../shared/errors.ts";
import type { ProviderChoice } from "./choices.ts";

export interface ModelCommand {
  query: string;
  body: string;
  setDefault?: true;
}

export interface ResolvedModel {
  providerId: string;
  modelId: string;
  label: string;
  spec: string;
}

export function providerIdOf(spec: string): string {
  const slash = spec.indexOf("/");
  return slash === -1 ? spec : spec.slice(0, slash);
}

export function formatCurrentModelNotice(modelId: string | null | undefined, provider = "pi"): string {
  return `当前模型：${provider}/${modelId || "默认（尚未解析）"}`;
}

export function formatModelSwitchNotice(modelId: string): string {
  return `✅ 已切换模型：${modelId}`;
}

/** Only a first-line !m is control input; prose and fenced examples stay intact. */
export function parseModelCommand(text: string | null | undefined): ModelCommand | null {
  if (!text) return null;
  const [first = "", ...rest] = text.replace(/\r\n/g, "\n").split("\n");
  const match = /^!m(?:[\t ]+(.*))?[\t ]*$/i.exec(first.trim());
  if (!match) return null;
  const query = (match[1] ?? "").trim();
  const body = rest.join("\n").trim();
  const defaultQuery = /^(.+?)\s+default$/i.exec(query);
  return defaultQuery ? { query: defaultQuery[1]!, body, setDefault: true } : { query, body };
}

/** Connection settings and read-only queries do not wait for model turns.
 * Recovery uses the same lanes so neither can supersede an unfinished turn. */
export function deliveryQueueKey(conversationKey: string, text: string | null | undefined): string {
  const command = parseModelCommand(text);
  if (command?.setDefault) return `model-default:${conversationKey}`;
  if (command && !command.query && !command.body) return `model-query:${conversationKey}`;
  return `conversation:${conversationKey}`;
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
