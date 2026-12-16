import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { Connection, Target } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import { refreshLinkedAgent } from "./agents.ts";
import { providerIdOf } from "./model-command.ts";
import type { StateStore } from "./state-store.ts";

export const CONNECTION_LABEL = "im/connection";
export const CONVERSATION_LABEL = "im/conversation";
const TITLE_PREVIEW_CHARS = 5;
const FALLBACK_PREVIEW = "新对话";

export function conversationKind(conversationKey: string): "dm" | "group" | null {
  if (conversationKey.startsWith("dm:")) return "dm";
  if (conversationKey.startsWith("group:")) return "group";
  return null;
}

export function summarizeConversationText(text?: string | null, maxChars = TITLE_PREVIEW_CHARS): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return FALLBACK_PREVIEW;
  return Array.from(normalized).slice(0, maxChars).join("").trim() || FALLBACK_PREVIEW;
}

export function buildConversationTitle(text?: string | null, shortId = randomUUID().slice(0, 2)): string {
  return `${shortId} · ${summarizeConversationText(text)}`;
}

export function formatAgentTitle(connectionName: string, conversationKey: string, title: string): string {
  if (!title) return `${connectionName} · ${conversationKey}`;
  const kind = conversationKind(conversationKey);
  return kind ? `${connectionName} · ${kind} · ${title}` : `${connectionName} · ${title}`;
}

export interface PrepareResult {
  agentId: string;
  context: string;
}

/** Resolve the message destination and make sure a live agent exists for it. */
export class Router {
  private readonly daemon: () => Promise<PaseoApi>;
  private readonly log: (level: "info" | "warn" | "error", message: string) => void;

  constructor(daemon: () => Promise<PaseoApi>, log?: (level: "info" | "warn" | "error", message: string) => void) {
    this.daemon = daemon;
    this.log = log ?? (() => {});
  }

  private api(): Promise<PaseoApi> {
    return this.daemon();
  }

  targetFor(config: Connection, conversationKey: string): Target | null {
    const binding = (config.bindings as Record<string, Target | null>)[conversationKey];
    return binding ?? config.target;
  }

  async prepare(
    config: Connection,
    state: StateStore,
    conversationKey: string,
    title: string,
    override?: { provider?: string; thinkingOptionId?: string },
  ): Promise<PrepareResult> {
    const api = await this.api();
    const target = this.targetFor(config, conversationKey);
    if (!target) {
      throw new UserFacingError("尚未配置消息去向：请在 Paseo → IM 中为该会话选择聊天或工作区。");
    }

    const known = state.get().conversations[conversationKey]?.agentId ?? null;
    let recreateSuffix = "";
    if (known) {
      const snapshot = await refreshLinkedAgent((await this.api()).agents.ref(known));
      if (snapshot && !snapshot.agent.archivedAt && snapshot.agent.status !== "closed") {
        return { agentId: known, context: "" };
      }
      // 已归档/关闭：按归档时间轮换幂等键，否则幂等创建会退回同一个死 agent
      const archivedAt = snapshot?.agent.archivedAt;
      recreateSuffix = archivedAt ? `-r${new Date(archivedAt).getTime()}` : "-r1";
      await state.mutate((draft) => {
        delete draft.conversations[conversationKey];
      });
    }

    if (target.kind === "agent") {
      if (!target.sharedHistory) {
        const reused = Object.entries(state.get().conversations).find(
          ([key, entry]) => entry.agentId === target.agentId && key !== conversationKey,
        );
        if (reused) {
          throw new UserFacingError(
            "该 Paseo 聊天已绑定其他 IM 会话。如需共享历史请在路由设置中显式开启，或另选聊天。",
          );
        }
      }
      const snapshot = await refreshLinkedAgent(api.agents.ref(target.agentId));
      if (!snapshot || snapshot.agent.archivedAt || snapshot.agent.status === "closed") {
        throw new UserFacingError("所选的 Paseo 聊天当前不可用（可能已归档）。");
      }
      await state.mutate((draft) => {
        draft.conversations[conversationKey] = {
          title: title || null,
          agentId: target.agentId,
          workspaceId: snapshot.agent.workspaceId ?? null,
          updatedAt: Date.now(),
        };
      });
      return { agentId: target.agentId, context: "" };
    }

    const workspace = api.workspaces.ref(target.workspaceId);
    const source = await workspace.refresh();
    if (!source || source.archivingAt) {
      throw new UserFacingError("所选工作区不可用（可能已归档）。");
    }
    const profile = target.profile;
    const effectiveProvider = override?.provider ?? profile.provider;
    const sameProvider = providerIdOf(effectiveProvider) === providerIdOf(profile.provider);
    const effectiveThinkingOptionId =
      override?.thinkingOptionId !== undefined
        ? override.thinkingOptionId
        : sameProvider
          ? profile.thinkingOptionId
          : undefined;
    const buildPayload = (idempotencyKey: string) => ({
      idempotencyKey,
      config: {
        provider: effectiveProvider,
        ...(sameProvider && profile.modeId ? { modeId: profile.modeId } : {}),
        ...(effectiveThinkingOptionId ? { thinkingOptionId: effectiveThinkingOptionId } : {}),
        systemPrompt: profile.systemPrompt,
      },
      labels: { [CONNECTION_LABEL]: config.id, [CONVERSATION_LABEL]: conversationKey },
      title: formatAgentTitle(config.name, conversationKey, title),
    });

    const isAlive = (
      snap: { agent: { archivedAt?: string | null; status?: string | null } } | null | undefined,
    ) => Boolean(snap && !snap.agent.archivedAt && snap.agent.status !== "closed");

    // 首选幂等键创建；若 daemon 幂等返回了已归档/关闭实例，换随机键重建一次
    let agent = await workspace.agents.create(buildPayload(`im-agent-${config.id}-${conversationKey}${recreateSuffix}`));
    let created = await agent.refresh().catch(() => null);
    if (!isAlive(created)) {
      this.log("warn", `幂等创建返回了不可用实例（${agent.id.slice(0, 8)}，status=${created?.agent?.status ?? "null"}），换随机键重建`);
      const retry = await workspace.agents.create(buildPayload(`im-agent-${config.id}-${conversationKey}-g${Date.now().toString(36)}`));
      created = await retry.refresh().catch(() => null);
      if (!isAlive(created)) {
        throw new UserFacingError("无法在该工作区创建新的 IM 会话聊天（重复返回已归档实例），请检查工作区后重试。");
      }
      agent = retry;
    }
    const aliveId = agent.id;
    this.log("info", `会话 agent 就绪：${aliveId.slice(0, 8)} (conv=${conversationKey.slice(0, 40)})`);
    await state.mutate((draft) => {
      draft.conversations[conversationKey] = {
        title: title || null,
        agentId: aliveId,
        workspaceId: created?.agent.workspaceId ?? null,
        updatedAt: Date.now(),
      };
    });
    return { agentId: aliveId, context: "" };
  }
}

/** 改连接去向时迁移「跟随旧 agent」的会话绑定：agent→agent 整体改绑新 agent，
 * agent→workspace 解除绑定（会话回归默认去向重新派发）。不迁移手动绑到其他
 * agent 的会话——那些是用户显式的细粒度路由。 */
export function migrateConversationTargets(
  conversations: Record<string, { agentId: string | null }>,
  fromAgentId: string,
  next: Target | null,
): void {
  const nextAgentId = next?.kind === "agent" ? next.agentId : null;
  for (const conversation of Object.values(conversations)) {
    if (conversation.agentId !== fromAgentId) continue;
    conversation.agentId = nextAgentId;
  }
}

export function migrateBindingTargets(
  bindings: Record<string, Target>,
  fromAgentId: string,
  next: Target | null,
): Record<string, Target> {
  const nextAgentId = next?.kind === "agent" ? next.agentId : null;
  const migrated: Record<string, Target> = {};
  for (const [key, binding] of Object.entries(bindings)) {
    if (binding?.kind === "agent" && binding.agentId === fromAgentId) {
      // 改到 workspace 时解除旧 agent 绑定，让该会话回归默认去向。
      if (nextAgentId === null) continue;
      migrated[key] = { ...binding, agentId: nextAgentId };
      continue;
    }
    migrated[key] = binding;
  }
  return migrated;
}
