/** The frozen channel adapter contract. Each channel implements one definition;
 * the bridge and manager only ever see these interfaces. */
import type { Connection } from "../../shared/config.ts";
import type {
  ChannelCapabilities,
  ChannelId,
  GroupMembershipEvent,
  NormalizedMessage,
  OutboundMedia,
  OutboundText,
  SendResult,
} from "../../shared/model.ts";
import type { ImSettings } from "../../shared/settings.ts";

export interface AdapterModelChoice {
  id: string;
  label: string;
  defaultThinkingOptionId?: string;
  outputPrice?: number;
}

export interface AdapterProviderModels {
  id: string;
  label: string;
  models: AdapterModelChoice[];
}

export interface AdapterModelSummary {
  defaultModel: string | null;
  defaultThinkingOptionId?: string | null;
  thinkingSource?: "configured" | "model" | "agent" | null;
  targetKind: "workspace" | "agent" | null;
  providers: AdapterProviderModels[];
}

export interface AdapterContext<C extends Connection = Connection> {
  connectionId: string;
  config: C;
  secrets: Record<string, string>;
  dataDir: string;
  mediaDir: string;
  signal: AbortSignal;
  settings: () => Promise<ImSettings>;
  log: (level: "info" | "warn" | "error", message: string) => void;
  onMessage: (message: NormalizedMessage) => void;
  onGroups: (events: GroupMembershipEvent[]) => void;
  onError: (error: Error) => void;
  /** Report each successful transport handshake, including reconnects. */
  onReady?: () => void;
  /** Persist server-derived identity fields (e.g. botUserId/username) back to
   * the connection config after a successful handshake. */
  updateConfig?: (fields: Partial<Connection>) => Promise<void>;
  /** Read the latest connection config from the registry. */
  configSnapshot?: () => C;
  /** Fetch the current connection's default model and available provider models. */
  modelSummary?: () => Promise<AdapterModelSummary>;
  /** Update the connection's default Pi model on behalf of an operator. */
  setDefaultPiModel?: (senderId: string, modelId: string) => Promise<void>;
}

export type TaskStepStatus = "in_progress" | "complete" | "error";

export interface TaskStepUpdate {
  id: string;
  title: string;
  status: TaskStepStatus;
  details?: string;
  output?: string;
}

export interface TaskStreamHandle {
  readonly streamId: string;
  readonly fallback: boolean;
}

export interface ChannelAdapter {
  readonly channel: ChannelId;
  readonly capabilities: ChannelCapabilities;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendText(outbound: OutboundText): Promise<SendResult>;
  sendMedia?(outbound: OutboundMedia): Promise<SendResult>;
  editMessage?(messageId: string, chatId: string, text: string): Promise<void>;
  streamStart?(chatId: string, threadId?: string): Promise<{ streamId: string }>;
  streamAppend?(streamId: string, text: string): Promise<void>;
  streamFinish?(streamId: string, text: string): Promise<{ messageId?: string }>;
  startTaskStream?(params: {
    chatId: string;
    threadId?: string;
    recipientUserId?: string;
    title: string;
  }): Promise<TaskStreamHandle>;
  updateTaskStream?(
    streamId: string,
    update: {
      title?: string;
      tasks?: TaskStepUpdate[];
      fallbackText?: string;
    },
  ): Promise<void>;
  finishTaskStream?(
    streamId: string,
    params: {
      title?: string;
      tasks?: TaskStepUpdate[];
      markdownText?: string;
      fallbackText?: string;
    },
  ): Promise<{ messageId?: string }>;
  sendTyping?(chatId: string): Promise<void>;
  addReaction?(messageId: string, chatId: string, emoji: string): Promise<void>;
  removeReaction?(messageId: string, chatId: string, emoji: string): Promise<void>;
  leaveChat?(chatId: string): Promise<void>;
  /** Credential/transport sanity check invoked from the settings screen. */
  testConnection?(): Promise<{ ok: boolean; detail?: string }>;
  /** Group administrator check for the "admins" request policy. */
  isAdmin?(chatId: string, senderId: string): Promise<boolean>;
  /** Delivered bot message ids, used by reply-trigger heuristics. */
  remembersOwnMessages?: boolean;
  isOwnMessage?(messageId: string): boolean;
  rememberOwnMessage?(messageId: string): void;
  /** Open or resolve a direct-message chat with a user for proactive handoff. */
  openDirectChat?(userId: string): Promise<string>;
  /** Mark a channel/thread as bot-active so replies without @mention still trigger. */
  rememberThread?(chatId: string, threadId: string): void;
  /** Refresh the channel's status dashboard card when configured. */
  refreshDashboard?(): Promise<void>;
}

export type PairingStatus =
  | { status: "pending"; qrDataUrl?: string; detail?: string }
  | { status: "scanned" }
  | { status: "ok"; fields: Record<string, string>; detail?: string }
  | { status: "expired" }
  | { status: "failed"; detail: string };

export interface PairingSession {
  start(): Promise<void>;
  poll(): Promise<PairingStatus>;
  stop(): Promise<void>;
}

export interface ConfiguredFields {
  config: Record<string, unknown>;
  secrets: Record<string, string>;
}

export interface ChannelDefinition<C extends Connection = Connection> {
  channel: ChannelId;
  create(ctx: AdapterContext<C>): ChannelAdapter;
  /** Validate and split raw connect/pairing fields into config entries and
   * secrets; also derives channel-specific defaults (e.g. callbackSecret). */
  configure(fields: Record<string, string>): ConfiguredFields;
  pairing?(connectionId: string, dataDir: string): PairingSession;
  /** Static platform gate; throws UserFacingError when the host cannot run it. */
  checkPlatform?(): void;
}

export class AdapterStartError extends Error {}
