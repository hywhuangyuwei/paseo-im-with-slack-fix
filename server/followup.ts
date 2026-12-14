import type { Job } from "./state-store.ts";
import type { StageEntry } from "./staged-replies.ts";

type Watch = NonNullable<Job["followup"]>;
export type FollowupEntry = StageEntry;

export interface BackgroundWakeup {
  task: { id: string; name: unknown; status: unknown; exitCode: unknown };
  toolStatus: unknown;
}

export interface FollowupSegment {
  wakeups: BackgroundWakeup[];
  entries: StageEntry[];
  turnId?: string;
}

function backgroundWakeup(item: Record<string, unknown>): BackgroundWakeup | undefined {
  if (item.type !== "tool_call" || item.name !== "background-task-notification") return undefined;
  const metadata = record(item.metadata);
  const task = record(metadata?.details);
  if (metadata?.synthetic !== true || metadata.customType !== "background-task-notification"
    || task?.triggerOnCompletion !== true || typeof task.id !== "string") return undefined;
  return {
    task: { id: task.id, name: task.name, status: task.status, exitCode: task.exitCode },
    toolStatus: item.status,
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Interpret only Paseo's Pi projection of a background launch/notification.
 * Never infer ownership from a message's text or the most recent agent output. */
export function advanceFollowup(
  watch: Watch, entries: FollowupEntry[], identity: string, segments?: FollowupSegment[],
): "ok" | "superseded" {
  for (const entry of entries) {
    const item = record(entry.item);
    if (!item) continue;
    if (item.type === "user_message") {
      if (!watch.originSeen && (item.messageId === identity || item.clientMessageId === identity)) {
        watch.originSeen = true;
      } else {
        // A subsequent input may be from a different IM conversation or Paseo
        // client. Stop rather than forward any of its potentially private reply.
        return "superseded";
      }
      continue;
    }
    const wakeup = backgroundWakeup(item);
    if (!watch.originSeen) {
      if (wakeup) watch.pendingTasks = watch.pendingTasks.filter((id) => id !== wakeup.task.id);
      continue;
    }
    const current = segments?.at(-1);
    if (wakeup) {
      // A synthetic notification still needs a launch owned by this IM job.
      if (!watch.pendingTasks.includes(wakeup.task.id)) return "superseded";
      watch.pendingTasks = watch.pendingTasks.filter((id) => id !== wakeup.task.id);
      watch.waitingForReply = true;
      watch.candidate = null;
      if (current && entry.turnId && current.turnId === entry.turnId) current.wakeups.push(wakeup);
      else segments?.push({ wakeups: [wakeup], entries: [], turnId: entry.turnId });
      continue;
    }
    if (current) {
      // Ignore other turns even if they have no visible user_message. Never
      // fold their replies/tools into this notification or track their launches.
      if (current.turnId && entry.turnId !== current.turnId) continue;
      if (item.type === "tool_call" && item.name === "background-task-notification") continue;
      current.entries.push(entry);
    }
    if (item.type === "tool_call") {
      const detail = record(item.detail);
      if (item.name === "bg_run" || item.name === "bg_delegate") {
        const output = record(detail?.output);
        const task = record(record(output?.details)?.task);
        if (item.status === "completed" && typeof task?.id === "string"
          && task.notifyOnCompletion === true && task.triggerOnCompletion === true
          && !watch.pendingTasks.includes(task.id)) {
          if (task.id.length > 256 || watch.pendingTasks.length >= 100) return "superseded";
          watch.pendingTasks.push(task.id);
        }
      }
      continue;
    }
    if (item.type === "assistant_message" && watch.waitingForReply
      && typeof item.messageId === "string" && typeof item.text === "string" && item.text.trim()) {
      const text = item.text.trim();
      if (item.messageId.length > 256 || text.length > 200_000) return "superseded";
      watch.candidate = { id: item.messageId, text };
    }
  }
  return "ok";
}
