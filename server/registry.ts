import type { Connection, Target } from "../shared/config.ts";
import { maxConnections, profileSchema, registryDocumentSchema } from "../shared/config.ts";
import { UserFacingError } from "../shared/errors.ts";
import { atomicWrite, readJson, WriteChain } from "./files.ts";
import { registryPath } from "./paths.ts";

export function requireDefaultPiTarget(connection: Connection, senderId: string) {
  if (!connection.enabled) throw new UserFacingError("连接已停用，默认模型未修改。");
  if (!connection.policy.operators.includes(senderId)) {
    throw new UserFacingError("只有本 IM 连接的操作员（operator）可以修改新会话的默认模型。");
  }
  const target = connection.target;
  if (target?.kind !== "workspace" || !target.profile.provider.startsWith("pi/")) {
    throw new UserFacingError("连接的默认消息去向必须是使用 Pi 的工作区，默认模型未修改。");
  }
  return target;
}

/** Durable connection registry. Secrets never live here; config writes carry an
 * optimistic revision so two clients cannot clobber each other's edits. */
export class Registry {
  private document = registryDocumentSchema.parse({ version: 1, connections: [] });
  private readonly chain = new WriteChain();
  private readonly path: string;

  constructor(path: string = registryPath()) {
    this.path = path;
  }

  async load(): Promise<void> {
    const stored = await readJson(this.path, registryDocumentSchema.parse);
    if (stored) this.document = stored;
  }

  list(): Connection[] {
    return this.document.connections;
  }

  get(id: string): Connection | undefined {
    return this.document.connections.find((connection) => connection.id === id);
  }

  async add(connection: Connection): Promise<void> {
    await this.chain.run(async () => {
      if (this.document.connections.length >= maxConnections) {
        throw new UserFacingError(`最多支持 ${maxConnections} 个连接。`);
      }
      if (this.document.connections.some((entry) => entry.id === connection.id)) {
        throw new UserFacingError("连接已存在。");
      }
      this.document.connections.push(connection);
      await atomicWrite(this.path, this.document);
    });
  }

  replace(next: Connection): Promise<Connection> {
    return this.edit(next.id, next.revision, () => next);
  }

  async bindConversation(
    id: string,
    conversationKey: string,
    target: Target,
    replaceSameAgent = false,
  ): Promise<Connection> {
    return this.chain.run(async () => {
      const index = this.document.connections.findIndex((entry) => entry.id === id);
      if (index < 0) throw new UserFacingError("连接不存在。");
      const current = this.document.connections[index]!;
      const bindings: Record<string, Target> = {};
      for (const [key, entry] of Object.entries(current.bindings)) {
        if (
          replaceSameAgent &&
          target.kind === "agent" &&
          entry.kind === "agent" &&
          entry.agentId === target.agentId &&
          !entry.sharedHistory &&
          key !== conversationKey
        ) {
          continue;
        }
        bindings[key] = entry;
      }
      bindings[conversationKey] = target;
      const updated = { ...current, bindings, revision: current.revision + 1 } as Connection;
      const connections = this.document.connections.slice();
      connections[index] = updated;
      const document = { ...this.document, connections };
      await atomicWrite(this.path, document);
      this.document = document;
      return updated;
    });
  }

  async unbindConversation(id: string, conversationKey: string): Promise<boolean> {
    return this.chain.run(async () => {
      const index = this.document.connections.findIndex((entry) => entry.id === id);
      if (index < 0) return false;
      const current = this.document.connections[index]!;
      if (!(conversationKey in current.bindings)) return false;
      const bindings = { ...current.bindings };
      delete bindings[conversationKey];
      const updated = { ...current, bindings, revision: current.revision + 1 } as Connection;
      const connections = this.document.connections.slice();
      connections[index] = updated;
      const document = { ...this.document, connections };
      await atomicWrite(this.path, document);
      this.document = document;
      return true;
    });
  }

  setDefaultPiModel(
    id: string,
    revision: number,
    senderId: string,
    modelId: string | null,
    thinkingOptionId?: string,
  ): Promise<Connection> {
    return this.edit(id, revision, (current) => {
      const target = requireDefaultPiTarget(current, senderId);
      const provider = modelId ? `pi/${modelId}` : target.profile.provider;
      const nextThinking = thinkingOptionId ?? target.profile.thinkingOptionId;
      if (target.profile.provider === provider && target.profile.thinkingOptionId === nextThinking) {
        return undefined;
      }
      const profile = profileSchema.safeParse({
        ...target.profile,
        provider,
        ...(nextThinking !== undefined ? { thinkingOptionId: nextThinking } : {}),
      });
      if (!profile.success) throw new UserFacingError("模型或推理强度无法保存到工作区配置，默认配置未修改。");
      // Do not use the route-changing save RPC: live agent bindings must stay put.
      return { ...current, target: { ...target, profile: profile.data } };
    });
  }

  private edit(id: string, revision: number, update: (current: Connection) => Connection | undefined): Promise<Connection> {
    return this.chain.run(async () => {
      const index = this.document.connections.findIndex((entry) => entry.id === id);
      if (index < 0) throw new UserFacingError("连接不存在。");
      const current = this.document.connections[index]!;
      if (current.revision !== revision) {
        throw new UserFacingError("设置已在其他客户端修改，请刷新后重试。");
      }
      const next = update(current);
      if (!next) return current;
      const updated = { ...next, revision: revision + 1 };
      const connections = this.document.connections.slice();
      connections[index] = updated;
      const document = { ...this.document, connections };
      await atomicWrite(this.path, document);
      this.document = document;
      return updated;
    });
  }

  drain(): Promise<void> {
    return this.chain.drain();
  }

  /** Bump revision only when a field the user does not edit changes (status bookkeeping). */
  async mutate(id: string, mutate: (connection: Connection) => Connection): Promise<Connection | undefined> {
    return this.chain.run(async () => {
      const index = this.document.connections.findIndex((entry) => entry.id === id);
      if (index < 0) return undefined;
      const updated = mutate(this.document.connections[index]!);
      this.document.connections[index] = updated;
      await atomicWrite(this.path, this.document);
      return updated;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.chain.run(async () => {
      const before = this.document.connections.length;
      this.document.connections = this.document.connections.filter((entry) => entry.id !== id);
      const removed = this.document.connections.length < before;
      if (removed) await atomicWrite(this.path, this.document);
      return removed;
    });
  }
}
