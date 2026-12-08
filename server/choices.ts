/** choices RPC 的纯映射：providers.snapshot 的 entries → 选择器模型。
 * 不可用/无模型的 provider 不进选择器（验收期发现 Muse 空模型项导致"随机选到不可用模型"）。 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ProviderChoice {
  id: string;
  label: string;
  models: {
    id: string;
    label: string;
    modes: { id: string; label: string }[];
    thinking: { id: string; label: string }[];
    defaultThinkingOptionId?: string;
    outputPrice?: number;
  }[];
}

interface ProviderEntryLike {
  provider?: string;
  label?: string;
  enabled?: boolean;
  status?: string;
  models?: unknown[];
  modes?: { id?: string; label?: string }[] | null;
}

function validOutputPrice(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function defaultPiModelsPath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  return join(agentDir, "models.json");
}

/** 从 Pi models.json 读取每个模型的输出单价（USD / 1M output tokens），键为 `<provider>/<id>`。 */
export async function readPiOutputPrices(filePath = defaultPiModelsPath()): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch {
    return prices;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return prices;
  }
  const providers =
    parsed !== null && typeof parsed === "object" && "providers" in parsed
      ? (parsed as { providers?: unknown }).providers
      : null;
  if (!providers || typeof providers !== "object") return prices;
  for (const [providerKey, entry] of Object.entries(providers)) {
    if (!entry || typeof entry !== "object" || !("models" in entry)) continue;
    const models = (entry as { models?: unknown }).models;
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      if (!model || typeof model !== "object") continue;
      const record = model as { id?: unknown; cost?: { output?: unknown } | null };
      if (typeof record.id !== "string" || !record.id) continue;
      const outputPrice = validOutputPrice(record.cost?.output);
      if (outputPrice === undefined) continue;
      const catalogId = record.id.startsWith(`${providerKey}/`)
        ? record.id
        : `${providerKey}/${record.id}`;
      prices.set(catalogId, outputPrice);
    }
  }
  return prices;
}

export function mapProviderChoices(providerEntries: unknown[]): ProviderChoice[] {
  return providerEntries.flatMap((entry) => {
    const provider = entry as ProviderEntryLike;
    if (!provider.provider) return [];
    const models = (provider.models ?? []).flatMap((model) => {
      const record = model as {
        model?: string;
        id?: string;
        label?: string;
        modes?: { id?: string; label?: string }[] | null;
        thinkingOptions?: { id?: string; label?: string; isDefault?: boolean }[] | null;
        defaultThinkingOptionId?: unknown;
        cost?: { output?: unknown } | null;
        outputPrice?: unknown;
      };
      const id = record.model ?? record.id;
      if (!id) return [];
      const modes = (record.modes ?? provider.modes ?? []).flatMap((mode) =>
        mode.id ? [{ id: mode.id, label: mode.label ?? mode.id }] : [],
      );
      const thinking = (record.thinkingOptions ?? []).flatMap((option) =>
        option.id ? [{ id: option.id, label: option.label ?? option.id }] : [],
      );
      const defaultThinkingOptionId =
        typeof record.defaultThinkingOptionId === "string" && record.defaultThinkingOptionId
          ? record.defaultThinkingOptionId
          : record.thinkingOptions?.find((option) => option.isDefault && option.id)?.id;
      const outputPrice = validOutputPrice(record.outputPrice ?? record.cost?.output);
      return [
        {
          id,
          label: record.label ?? id,
          modes,
          thinking,
          ...(defaultThinkingOptionId ? { defaultThinkingOptionId } : {}),
          ...(outputPrice !== undefined ? { outputPrice } : {}),
        },
      ];
    });
    // 不可用/无模型的 provider（如未配置的插件 provider）不进选择器
    if (!models.length) return [];
    return [
      {
        id: provider.provider,
        label: provider.label ?? provider.provider,
        models,
      },
    ];
  });
}
