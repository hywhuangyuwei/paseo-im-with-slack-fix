export interface TimelineEntryLike {
  seqStart: number;
  seqEnd: number;
  item: unknown;
}

export interface ContextSnippet {
  role: "user" | "assistant";
  text: string;
}

export interface HandoffCardInput {
  title: string | null | undefined;
  agentId: string;
  status: string;
  provider: string;
  model?: string | null;
  cwd?: string | null;
  recent: ContextSnippet[];
  watchingActiveTurn: boolean;
}

const DEFAULT_CONTEXT_CAP = 3;
const DEFAULT_CONTEXT_CHARS = 90;

export function parseDetachCommand(text: string | null | undefined): boolean {
  if (!text) return false;
  return /^!detach[\t ]*$/i.test(text.trim());
}

export function truncateContextLine(text: string, maxChars = DEFAULT_CONTEXT_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars).join("").trimEnd()}…`;
}

/** Extract the last N readable user/assistant messages from a Paseo timeline tail,
 * ignoring tool calls, reasoning, todos, and compaction markers, and aggregating
 * split assistant fragments that share a model messageId. */
export function extractRecentContext(
  entries: readonly TimelineEntryLike[],
  maxMessages = DEFAULT_CONTEXT_CAP,
  maxChars = DEFAULT_CONTEXT_CHARS,
): ContextSnippet[] {
  const deduped = new Map<number, TimelineEntryLike>();
  for (const entry of entries) {
    const previous = deduped.get(entry.seqStart);
    if (!previous || entry.seqEnd >= previous.seqEnd) deduped.set(entry.seqStart, entry);
  }
  const ordered = [...deduped.values()].sort((a, b) => a.seqStart - b.seqStart);

  const raw: { role: "user" | "assistant"; messageId?: string; text: string }[] = [];
  for (const entry of ordered) {
    const item = entry.item as { type?: unknown; text?: unknown; messageId?: unknown } | null;
    if (!item || typeof item !== "object") continue;
    if (item.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
      raw.push({ role: "user", text: item.text });
      continue;
    }
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.length) {
      const messageId = typeof item.messageId === "string" && item.messageId ? item.messageId : undefined;
      const last = raw.at(-1);
      if (last && last.role === "assistant" && messageId && last.messageId === messageId) {
        last.text += item.text;
      } else if (item.text.trim()) {
        raw.push({ role: "assistant", messageId, text: item.text });
      }
    }
  }

  return raw
    .map((entry) => ({ role: entry.role, text: truncateContextLine(entry.text, maxChars) }))
    .filter((entry) => entry.text.length > 0)
    .slice(-maxMessages);
}

function sanitizeInlineCode(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim();
}

function statusBadge(status: string, watchingActiveTurn: boolean): string {
  if (watchingActiveTurn) return "⏳ 执行中（本轮完成后将发至本 thread）";
  switch (status) {
    case "closed":
      return "已休眠（回复将自动恢复）";
    case "error":
      return "异常";
    case "initializing":
      return "初始化中";
    default:
      return "空闲 (idle)";
  }
}

export function formatSlackHandoffCard(input: HandoffCardInput): string {
  const shortId = sanitizeInlineCode(input.agentId.slice(0, 7) || input.agentId);
  const title = sanitizeInlineCode(input.title?.trim() || shortId || "未命名对话");
  const modelText = input.model
    ? (input.model.startsWith(`${input.provider}/`) ? input.model : `${input.provider} / ${input.model}`)
    : input.provider;
  const metaParts = [
    `\`id: ${shortId}\``,
    `\`${statusBadge(input.status, input.watchingActiveTurn)}\``,
    `\`${sanitizeInlineCode(modelText)}\``,
  ];
  if (input.cwd?.trim()) {
    metaParts.push(`\`cwd: ${sanitizeInlineCode(input.cwd)}\``);
  }

  const lines: string[] = [
    `🔗 **已接管 Paseo 对话：\`${title}\`**`,
    metaParts.join(" · "),
    "",
  ];

  if (input.recent.length > 0) {
    lines.push(`**近期上下文（最近 ${input.recent.length} 条）**`);
    for (const entry of input.recent) {
      const icon = entry.role === "user" ? "👤" : "🤖";
      lines.push(`- ${icon} ${entry.text}`);
    }
  } else {
    lines.push("**近期上下文**");
    lines.push("- _暂无近期对话消息_");
  }

  lines.push("");
  lines.push(
    input.watchingActiveTurn
      ? "💬 当前回合结束后结果将发至本 thread · `!m` 查看模型 · `!detach` 解除接管"
      : "💬 直接在本 thread 回复即可继续对话 · `!m` 查看模型 · `!detach` 解除接管",
  );
  return lines.join("\n");
}

export function parseSlackThreadKey(conversationKey: string): { chatId: string; threadId: string } | null {
  const match = /^(?:dm|group):([^:]+):(.+)$/.exec(conversationKey);
  if (!match) return null;
  return { chatId: match[1]!, threadId: match[2]! };
}
