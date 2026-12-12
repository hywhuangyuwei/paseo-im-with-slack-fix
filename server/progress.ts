import type { ChannelAdapter, AdapterContext, TaskStepUpdate } from "./channels/types.ts";
import type { SendResult } from "../shared/model.ts";
import { splitChunks } from "./format/chunks.ts";

const PLACEHOLDER = "⏳ 正在处理…";

export interface TaskProgressPayload {
  title: string;
  tasks: TaskStepUpdate[];
  activity?: string;
  forceTitle?: boolean;
}

export interface TaskFinalPayload {
  title?: string;
  tasks?: TaskStepUpdate[];
}

/** Per-conversation progress lifecycle driven by the bridge. The backend
 * follows the channel capability: native task stream (Slack Plan/Task cards),
 * edit in place, native text stream, typing indicator, or nothing. */
export interface ProgressSink {
  readonly messageId: string | null;
  /** Persistent edit-placeholder message id safe to resume after a reload. */
  readonly persistentMessageId: string | null;
  /** True when backed by a live native task stream (not fallback edit mode). */
  readonly usesNativeTaskStream: boolean;
  start(): Promise<void>;
  refresh(elapsedSeconds: number, activity?: string): Promise<void>;
  refreshTasks(elapsedSeconds: number, payload: TaskProgressPayload): Promise<void>;
  /** Slack only: preserve the current placeholder/plan card as a completed
   * stage, then move progress to a new trailing message in the same thread. */
  stage(text: string, elapsedSeconds: number, finalContext?: TaskFinalPayload): Promise<void>;
  /** In-place completion for edit/stream/task-stream channels; null means the
   * bridge must deliver every chunk itself. */
  finish(answer: string, finalContext?: TaskFinalPayload): Promise<SendResult | null>;
  abandon(reason?: string, tasks?: TaskStepUpdate[]): Promise<void>;
}

export function createProgressSink(
  adapter: ChannelAdapter,
  chatId: string,
  threadId: string | undefined,
  log: AdapterContext["log"],
  existingMessageId?: string | null,
  options?: { recipientUserId?: string },
): ProgressSink {
  const mode = adapter.capabilities.progress;
  const supportsTaskStream = Boolean(
    mode === "edit" && adapter.startTaskStream && adapter.updateTaskStream && adapter.finishTaskStream,
  );
  let messageId: string | null = mode === "edit" ? existingMessageId ?? null : null;
  let taskStreamId: string | null = null;
  let taskStreamFallback = false;
  let streamId: string | null = null;
  let started = messageId !== null;
  let closed = false;
  let lastLine = "";
  let lastTaskSignature = "";
  let lastTitleElapsed = 0;
  let lastFallbackActivity: string | undefined;
  let lastFallbackElapsed = 0;
  let inFlight: Promise<void> | null = null;

  function track(task: Promise<void>): Promise<void> {
    const wrapped = task.finally(() => {
      if (inFlight === wrapped) inFlight = null;
    });
    inFlight = wrapped;
    return wrapped;
  }

  async function editInPlace(text: string): Promise<void> {
    if (!messageId) return;
    await adapter.editMessage!(messageId, chatId, text).catch((error) => {
      log("warn", `进度消息更新失败：${(error as Error).message}`);
    });
  }

  async function refreshLegacy(elapsedSeconds: number, activity?: string): Promise<void> {
    if (mode === "none" || closed || !started || inFlight !== null) return;
    if (mode === "typing") {
      await track(adapter.sendTyping?.(chatId).catch(() => {}) ?? Promise.resolve());
      return;
    }
    const line = activity ? `⏳ ${elapsedSeconds}s · ${activity}` : `⏳ ${elapsedSeconds}s`;
    if (line === lastLine) return;
    if (mode === "edit") {
      await track(
        (async () => {
          if (closed || !messageId) return;
          await editInPlace(line);
          lastLine = line;
        })(),
      );
      return;
    }
    if (streamId && adapter.streamAppend) {
      const id = streamId;
      await track(
        (async () => {
          if (closed) return;
          await adapter.streamAppend!(id, line).catch((error) => {
            log("warn", `流式进度更新失败：${(error as Error).message}`);
          });
          lastLine = line;
        })(),
      );
    }
  }

  return {
    get messageId() {
      return messageId ?? taskStreamId ?? streamId;
    },
    get persistentMessageId() {
      return messageId ?? streamId;
    },
    get usesNativeTaskStream() {
      return Boolean(taskStreamId && !taskStreamFallback);
    },
    async start() {
      if (mode === "none" || closed || started) return;
      await track(
        (async () => {
          if (mode === "typing") {
            await adapter.sendTyping?.(chatId).catch(() => {});
            started = true;
            return;
          }
          if (mode === "edit" && supportsTaskStream && !messageId) {
            const handle = await adapter.startTaskStream!({
              chatId,
              threadId,
              recipientUserId: options?.recipientUserId,
              title: "Working...",
            });
            taskStreamId = handle.streamId;
            taskStreamFallback = handle.fallback;
            if (handle.fallback) {
              messageId = handle.streamId;
              lastLine = PLACEHOLDER;
              lastFallbackElapsed = 0;
            } else {
              lastTitleElapsed = 0;
              lastTaskSignature = "";
            }
            started = true;
            return;
          }
          if (mode === "edit") {
            const sent = await adapter.sendText({ chatId, threadId, text: PLACEHOLDER });
            messageId = sent.messageId ?? null;
            if (messageId) adapter.rememberOwnMessage?.(messageId);
            lastLine = PLACEHOLDER;
            started = true;
            return;
          }
          if (adapter.streamStart) {
            const stream = await adapter.streamStart(chatId, threadId);
            streamId = stream.streamId;
            started = true;
          }
        })(),
      );
    },
    async refresh(elapsedSeconds, activity) {
      await refreshLegacy(elapsedSeconds, activity);
    },
    async refreshTasks(elapsedSeconds, payload) {
      if (mode === "none" || closed || !started || inFlight !== null) return;
      if (!taskStreamId) {
        await refreshLegacy(elapsedSeconds, payload.activity);
        return;
      }
      const id = taskStreamId;
      if (taskStreamFallback) {
        const activityChanged = payload.activity !== lastFallbackActivity;
        const dueForClock = elapsedSeconds - lastFallbackElapsed >= 5;
        if (!activityChanged && !dueForClock) return;
        const line = payload.activity ? `⏳ ${elapsedSeconds}s · ${payload.activity}` : `⏳ ${elapsedSeconds}s`;
        if (line === lastLine) return;
        await track(
          (async () => {
            if (closed || taskStreamId !== id) return;
            await adapter.updateTaskStream!(id, { fallbackText: line }).catch((error) => {
              log("warn", `进度消息更新失败：${(error as Error).message}`);
            });
            lastLine = line;
            lastFallbackActivity = payload.activity;
            lastFallbackElapsed = elapsedSeconds;
          })(),
        );
        return;
      }
      const taskSignature = JSON.stringify(payload.tasks);
      const tasksChanged = taskSignature !== lastTaskSignature;
      const shouldUpdateTitle = Boolean(
        payload.forceTitle || tasksChanged || elapsedSeconds - lastTitleElapsed >= 5,
      );
      if (!tasksChanged && !shouldUpdateTitle) return;
      await track(
        (async () => {
          if (closed || taskStreamId !== id) return;
          await adapter
            .updateTaskStream!(id, {
              ...(shouldUpdateTitle ? { title: payload.title } : {}),
              tasks: payload.tasks,
            })
            .catch((error) => {
              log("warn", `任务状态流更新失败：${(error as Error).message}`);
            });
          lastTaskSignature = taskSignature;
          if (shouldUpdateTitle) lastTitleElapsed = elapsedSeconds;
        })(),
      );
    },
    async stage(text, elapsedSeconds, finalContext) {
      if (closed || !started || adapter.channel !== "slack" || mode !== "edit") return;
      const previous = inFlight;
      await track(
        (async () => {
          if (previous) await previous.catch(() => {});
          const chunks = splitChunks(text, adapter.capabilities.maxChunkChars);
          if (taskStreamId && !taskStreamFallback) {
            const oldStreamId = taskStreamId;
            // Detach BEFORE any external effect: if finish/start fails
            // ambiguously, finalization must never overwrite a preserved stage.
            taskStreamId = null;
            messageId = null;
            lastTaskSignature = "";
            await adapter.finishTaskStream!(oldStreamId, {
              title: finalContext?.title,
              tasks: finalContext?.tasks,
              markdownText: chunks[0] ?? text,
            });
            for (const chunk of chunks.slice(1)) {
              const sent = await adapter.sendText({ chatId, threadId, text: chunk });
              if (sent.uncertain) throw new Error("阶段回复发送状态不确定");
              if (sent.messageId) adapter.rememberOwnMessage?.(sent.messageId);
            }
            const next = await adapter.startTaskStream!({
              chatId,
              threadId,
              recipientUserId: options?.recipientUserId,
              title: `Continuing... · ${elapsedSeconds}s`,
            });
            taskStreamId = next.streamId;
            taskStreamFallback = next.fallback;
            if (next.fallback) {
              messageId = next.streamId;
              lastLine = PLACEHOLDER;
              lastFallbackElapsed = elapsedSeconds;
            } else {
              lastTitleElapsed = elapsedSeconds;
            }
            return;
          }

          const oldFallbackStreamId = taskStreamFallback ? taskStreamId : null;
          const oldId = messageId;
          // Detach BEFORE any external effect: if an edit/send fails ambiguously,
          // finalization must never overwrite a possibly preserved stage.
          taskStreamId = null;
          taskStreamFallback = false;
          messageId = null;
          for (const [index, chunk] of chunks.entries()) {
            if (index === 0 && oldFallbackStreamId) {
              await adapter.finishTaskStream!(oldFallbackStreamId, { fallbackText: chunk });
            } else if (index === 0 && oldId) {
              await adapter.editMessage!(oldId, chatId, chunk);
            } else {
              const sent = await adapter.sendText({ chatId, threadId, text: chunk });
              if (sent.uncertain) throw new Error("阶段回复发送状态不确定");
              if (sent.messageId) adapter.rememberOwnMessage?.(sent.messageId);
            }
          }
          const line = `⏳ ${elapsedSeconds}s · 继续处理中…`;
          const sent = await adapter.sendText({ chatId, threadId, text: line });
          if (sent.uncertain) throw new Error("进度消息发送状态不确定");
          messageId = sent.messageId ?? null;
          if (messageId) adapter.rememberOwnMessage?.(messageId);
          lastLine = line;
        })(),
      );
    },
    async finish(answer, finalContext): Promise<SendResult | null> {
      closed = true;
      if (mode === "none" || mode === "typing") return null;
      if (inFlight) await inFlight.catch(() => {});
      if (taskStreamId) {
        const id = taskStreamId;
        taskStreamId = null;
        messageId = null;
        const result = await adapter.finishTaskStream!(id, {
          title: finalContext?.title,
          tasks: finalContext?.tasks,
          markdownText: answer,
          fallbackText: answer,
        });
        return { messageId: result.messageId };
      }
      if (mode === "edit" && messageId) {
        await adapter.editMessage!(messageId, chatId, answer);
        return { messageId };
      }
      if (mode === "stream" && streamId && adapter.streamFinish) {
        const result = await adapter.streamFinish(streamId, answer);
        return { messageId: result.messageId };
      }
      return null;
    },
    async abandon(reason, tasks) {
      closed = true;
      if (mode === "none" || mode === "typing") return;
      if (inFlight) await inFlight.catch(() => {});
      if (taskStreamId) {
        const id = taskStreamId;
        const wasFallback = taskStreamFallback;
        taskStreamId = null;
        messageId = null;
        await adapter
          .finishTaskStream!(id, {
            ...(wasFallback
              ? { fallbackText: "任务未完成，请在 Paseo 中查看详情。" }
              : { title: reason || "Stopped", tasks }),
          })
          .catch((error) => {
            log("warn", `任务状态流收口失败：${(error as Error).message}`);
          });
        return;
      }
      if (mode === "edit" && messageId) {
        await editInPlace("任务未完成，请在 Paseo 中查看详情。");
      }
    },
  };
}
