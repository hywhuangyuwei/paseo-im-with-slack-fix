import type { PaseoApi } from "@getpaseo/client";
import { createHash } from "node:crypto";
import type { Connection } from "../shared/config.ts";
import { UserFacingError, userMessage } from "../shared/errors.ts";
import type { ImSettings } from "../shared/settings.ts";
import { conversationKey as keyOf, type NormalizedMessage } from "../shared/model.ts";
import {
  questionAnswers,
  questionText,
  refreshLinkedAgent,
  waitForAnswerTurn,
  waitForTask,
  type ParsedQuestion,
} from "./agents.ts";
import type { ChannelAdapter, TaskStepUpdate } from "./channels/types.ts";
import { AgentQueue } from "./queue.ts";
import { splitChunks } from "./format/chunks.ts";
import { isAuthorized, deniedHint } from "./policy.ts";
import { createProgressSink, type ProgressSink } from "./progress.ts";
import { requireDefaultPiTarget } from "./registry.ts";
import { CONNECTION_LABEL, CONVERSATION_LABEL, Router, buildConversationTitle } from "./routing.ts";
import { mapProviderChoices } from "./choices.ts";
import {
  deliveryQueueKey,
  formatCurrentModelNotice,
  formatModelSwitchNotice,
  modelIdOf,
  parseModelCommand,
  providerIdOf,
  resolveExistingPiModel,
  resolvePiModel,
  resolveTargetModel,
  resolveThinkingOption,
  type EffortLevel,
} from "./model-command.ts";
import type { Job, StateStore } from "./state-store.ts";
import { advanceFollowup, type FollowupSegment } from "./followup.ts";
import { parseDetachCommand } from "./handoff.ts";
import { collectSettledReplies, collectStagedReplies, type StageEntry } from "./staged-replies.ts";
import {
  collectTaskSteps,
  describeBackgroundWakeup,
  finalizeSteps,
  formatPlanTitle,
  sliceStepsForWindow,
} from "./task-steps.ts";

const maxInputChars = 12_000;
export const progressIntervalMs = 5_000;
export const taskStreamIntervalMs = 2_000;
const timelineScanLimit = 200;
const SLACK_WORKING_REACTION = "eyes";
const SLACK_DONE_REACTION = "white_check_mark";
const SLACK_FAILED_REACTION = "x";

interface TaskProgressTracker {
  stepBoundarySeq: number;
  lastWindowTasks: TaskStepUpdate[];
}

interface TurnSyncResult {
  duplicate: boolean;
  // A fast wakeup may have overtaken the agent-wide lastMessage.
  originalAnswer?: string | null;
  tasks: TaskStepUpdate[];
  generatingReply: boolean;
  activity?: string;
}

export interface BridgeDeps {
  connectionId: string;
  config: () => Connection;
  adapter: () => ChannelAdapter;
  state: StateStore;
  queue: AgentQueue;
  daemon: () => Promise<PaseoApi>;
  setAgentModel?: (agentId: string, modelId: string) => Promise<void>;
  setAgentThinkingOption?: (agentId: string, thinkingOptionId: string | null) => Promise<void>;
  setDefaultPiModel?: (revision: number, senderId: string, modelId: string | null, thinkingOptionId?: string) => Promise<void>;
  unbindConversation?: (conversationKey: string) => Promise<boolean>;
  settings: () => Promise<ImSettings>;
  deferred: { track(jobId: string): void; resolve(jobId: string): void };
  followups?: { track(jobId: string): void };
  signal: AbortSignal;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

export function messageIdentity(connectionId: string, messageId: string): string {
  const hex = createHash("sha256").update(`${connectionId}:${messageId}`).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isCommandOnlyJob(job: Job): boolean {
  const command = parseModelCommand(job.text);
  return command !== null && (command.setDefault === true || !command.body);
}

function supersedesFollowup(entry: Job, conversationKey: string): boolean {
  if (entry.conversationKey !== conversationKey) return false;
  if (isCommandOnlyJob(entry)) return false;
  if (entry.failure !== null && entry.dispatch === null) return false;
  return true;
}

export class Bridge {
  private readonly deps: BridgeDeps;
  private readonly router: Router;
  private readonly handoffAborts = new Map<string, AbortController>();

  constructor(deps: BridgeDeps, router: Router) {
    this.deps = deps;
    this.router = router;
  }

  async handle(message: NormalizedMessage): Promise<void> {
    const { state, config: readConfig } = this.deps;
    if (state.hasSeen(message.messageId)) return;
    const config = readConfig();
    if (message.text && message.text.length > maxInputChars) {
      message = { ...message, text: `${message.text.slice(0, maxInputChars)}\n…（超长已截断）` };
    }

    const isAdmin =
      message.kind === "group" && config.policy.groupUsers === "admins"
        ? await this.deps.adapter().isAdmin?.(message.chatId, message.senderId) === true
        : false;
    if (!isAuthorized({ message, policy: config.policy, isAdmin })) {
      if (message.kind === "dm" && message.trigger.command) {
        await this.deps.adapter().sendText({ chatId: message.chatId, text: deniedHint(config.policy) }).catch(() => {});
      }
      return;
    }

    if (parseDetachCommand(message.text)) {
      const convKey = keyOf(message);
      await state.mutate((draft) => {
        draft.seenMessageIds = [...draft.seenMessageIds.slice(-999), message.messageId];
      });
      this.deps.queue.run(
        `detach:${convKey}`,
        () => this.detachConversation(message),
        this.deps.signal,
      );
      return;
    }

    const command = parseModelCommand(message.text);
    // A reply to a pending question form is control input, never a new task.
    if (message.replyTo?.id && !command) {
      let matched = Object.values(state.get().jobs).find(
        (job) =>
          job.question !== null &&
          job.question.messageId === message.replyTo?.id &&
          job.question.status !== "answered",
      );
      if (!matched) {
        // sendText 无平台回执 id 的渠道（如 wecom-app）里 question.messageId
        // 为 null，回复卡片的引用 id 无法精确命中。兜底：仅当本连接恰有一个
        // 未答问题、且其会话与当前消息相同时按该问题处理；多于一个不猜，仍按
        // 新任务处理，避免吞掉无关消息。
        const pending = Object.values(state.get().jobs).filter(
          (job) => job.question !== null && job.question.status === "pending",
        );
        const inConversation = pending.filter((job) => job.conversationKey === keyOf(message));
        if (pending.length === 1 && inConversation.length === 1) matched = inConversation[0];
      }
      const source = matched;
      if (source && source.question && source.agentId) {
        const answers = questionAnswers(
          { requestId: source.question.requestId, fields: source.question.fields },
          message.text ?? "",
        );
        if (!answers) {
          await this.deps
            .adapter()
            .sendText({
              chatId: message.chatId,
              threadId: message.threadId,
              text: "回答格式无法解析：请回复选项序号或按提示逐行回答。",
            })
            .catch(() => {});
          return;
        }
        await state.mutate((draft) => {
          const replyJob = draft.jobs[message.messageId];
          if (!replyJob) {
            const now = Date.now();
            draft.jobs[message.messageId] = {
              messageId: message.messageId,
              conversationKey: keyOf(message),
              chatId: message.chatId,
              threadId: message.threadId ?? null,
              senderId: message.senderId,
              text: message.text ?? null,
              routeKey: null,
              agentId: source.agentId,
              dispatch: null,
              after: null,
              answer: null,
              delivery: null,
              followup: null,
              progressMessageId: null,
              question: null,
              questionReply: { sourceJobId: source.messageId, answers, followUpAfter: null },
              failure: null,
              deadlineAt: null,
              createdAt: now,
              updatedAt: now,
            };
          }
          draft.seenMessageIds = [...draft.seenMessageIds.slice(-999), message.messageId];
        });
        this.deps.queue.run(
          `conversation:${keyOf(message)}`,
          () => this.deliver(message.messageId),
          this.deps.signal,
        );
        return;
      }
    }

    await state.mutate((draft) => {
      const now = Date.now();
      draft.jobs[message.messageId] = {
        messageId: message.messageId,
        conversationKey: keyOf(message),
        chatId: message.chatId,
        threadId: message.threadId ?? null,
        senderId: message.senderId,
        text: message.text ?? null,
        routeKey: null,
        // agentId 不预填：统一由 prepare 解析并负责归档轮换
        agentId: null,
        ...(command?.setDefault ? { defaultModelRevision: config.revision } : {}),
        dispatch: null,
        after: null,
        answer: null,
        delivery: null,
        followup: null,
        progressMessageId: null,
        question: null,
        questionReply: null,
        failure: null,
        deadlineAt: null,
        createdAt: now,
        updatedAt: now,
      };
      draft.seenMessageIds = [...draft.seenMessageIds.slice(-999), message.messageId];
      const conversation = draft.conversations[keyOf(message)];
      if (conversation) conversation.updatedAt = now;
    });
    this.deps.queue.run(
      deliveryQueueKey(keyOf(message), message.text),
      () => this.deliver(message.messageId),
      this.deps.signal,
    );
  }

  private progress(job: Job): ProgressSink {
    const adapter = this.deps.adapter();
    return createProgressSink(
      adapter,
      job.chatId,
      job.threadId ?? undefined,
      this.deps.log,
      adapter.channel === "slack" ? job.progressMessageId : null,
      { recipientUserId: job.handoff ? undefined : job.senderId },
    );
  }

  private supportsSlackReactions(): boolean {
    const adapter = this.deps.adapter();
    return (
      adapter.channel === "slack" &&
      adapter.capabilities.reactions &&
      Boolean(adapter.addReaction && adapter.removeReaction)
    );
  }

  private async markWorkingReaction(jobId: string): Promise<void> {
    if (!this.supportsSlackReactions()) return;
    const job = this.deps.state.job(jobId);
    if (!job || job.handoff || isCommandOnlyJob(job)) return;
    if (job.reaction === "working" || job.reaction === "done") return;
    try {
      await this.deps.adapter().addReaction!(job.messageId, job.chatId, SLACK_WORKING_REACTION);
      this.deps.state.updateJob(jobId, { reaction: "working" });
    } catch (error) {
      this.deps.log("warn", `Slack 工作中表情标记失败：${(error as Error).message}`);
    }
  }

  private async settleReaction(jobId: string, outcome: "done" | "failed"): Promise<void> {
    if (!this.supportsSlackReactions()) return;
    const job = this.deps.state.job(jobId);
    if (!job || job.handoff || job.reaction !== "working") return;
    const adapter = this.deps.adapter();
    try {
      await adapter.removeReaction!(job.messageId, job.chatId, SLACK_WORKING_REACTION);
    } catch (error) {
      this.deps.log("warn", `Slack 移除工作中表情失败：${(error as Error).message}`);
    }
    const nextEmoji = outcome === "done" ? SLACK_DONE_REACTION : SLACK_FAILED_REACTION;
    try {
      await adapter.addReaction!(job.messageId, job.chatId, nextEmoji);
    } catch (error) {
      this.deps.log("warn", `Slack 完成表情标记失败：${(error as Error).message}`);
    }
    this.deps.state.updateJob(jobId, { reaction: outcome });
  }

  private async startProgress(jobId: string, sink: ProgressSink): Promise<void> {
    await this.markWorkingReaction(jobId);
    await sink.start();
    const persistentId = sink.persistentMessageId;
    if (persistentId && this.deps.state.job(jobId)?.progressMessageId !== persistentId) {
      this.deps.state.updateJob(jobId, { progressMessageId: persistentId });
    }
  }

  private async refreshProgress(
    jobId: string,
    sink: ProgressSink,
    elapsed: number,
    tracker: TaskProgressTracker,
  ): Promise<void> {
    const mode = this.deps.adapter().capabilities.progress;
    if (mode === "none") return;
    if (mode === "typing") {
      await sink.refresh(elapsed);
      return;
    }
    if (!sink.messageId) return;
    const current = this.deps.state.job(jobId);
    if (!current || current.delivery === "done") return;
    const sync = await this.syncTurnProgress(jobId, sink, elapsed, tracker).catch((error) => {
      this.deps.log("warn", `阶段回复读取失败：${(error as Error).message}`);
      return null;
    });
    if (this.deps.signal.aborted) return;
    if (sink.usesNativeTaskStream) {
      const tasks = sync?.tasks ?? tracker.lastWindowTasks;
      const title = formatPlanTitle({
        phase: "working",
        tasks,
        elapsedSeconds: elapsed,
        generatingReply: sync?.generatingReply,
      });
      await sink.refreshTasks(elapsed, {
        title,
        tasks,
        activity: sync?.activity,
      });
      return;
    }
    const activity = await this.describeActivity(current).catch(() => undefined);
    if (!this.deps.signal.aborted) {
      if (this.deps.adapter().startTaskStream) {
        await sink.refreshTasks(elapsed, {
          title: "",
          tasks: [],
          activity: activity ?? sync?.activity,
        });
      } else {
        await sink.refresh(elapsed, activity);
      }
    }
  }

  private async scanTurnEntries(job: Job): Promise<StageEntry[] | null> {
    if (!job.after || !job.agentId || job.dispatch !== "sent") return null;
    const { signal } = this.deps;
    const agent = (await this.deps.daemon()).agents.ref(job.agentId);
    let cursor = { ...job.after };
    const rows = new Map<number, StageEntry>();
    let pages = 0;
    while (true) {
      signal.throwIfAborted();
      const page = await agent.timeline.refetch({ direction: "after", cursor, limit: 200 });
      if (page.error || page.epoch !== job.after.epoch || page.reset || page.staleCursor || page.gap) {
        return null;
      }
      // An overlapping row can have grown since an earlier page. Replace its
      // snapshot version rather than discarding it or appending duplicate text.
      for (const entry of page.entries) {
        if (entry.seqStart <= job.after.seq) continue;
        const previous = rows.get(entry.seqStart);
        if (!previous || entry.seqEnd >= previous.seqEnd) rows.set(entry.seqStart, entry);
      }
      if (!page.hasNewer) break;
      if (!page.endCursor || page.endCursor.seq <= cursor.seq || ++pages >= 100) return null;
      cursor = page.endCursor;
    }
    return [...rows.values()].sort((a, b) => a.seqStart - b.seqStart);
  }

  /** One snapshot scan per clock tick (also once before finalization). Extracts
   * both sealed staged replies and live Agent working steps from the same
   * projected snapshot, never consuming mutable rows with a cursor or relaying
   * output belonging to a different input/automatic wakeup. */
  private async syncTurnProgress(
    jobId: string,
    sink: ProgressSink,
    elapsed: number,
    tracker: TaskProgressTracker,
    answer?: string,
  ): Promise<TurnSyncResult> {
    const empty: TurnSyncResult = { duplicate: false, tasks: [], generatingReply: false };
    const { state, signal } = this.deps;
    const adapter = this.deps.adapter();
    const job = state.job(jobId);
    if (
      adapter.channel !== "slack" ||
      adapter.capabilities.progress !== "edit" ||
      !job?.after ||
      !job.agentId ||
      job.dispatch !== "sent"
    ) {
      return empty;
    }

    const canStage = Boolean(
      !job.questionReply &&
        !job.handoff &&
        !job.stagedReplies?.uncertain &&
        !job.stagedReplies?.sending,
    );
    const wantsSteps = sink.usesNativeTaskStream;
    const needsOriginalAnswer = answer !== undefined && !job.questionReply && !job.handoff;
    if (!canStage && !wantsSteps && !needsOriginalAnswer) return empty;

    const entries = await this.scanTurnEntries(job);
    if (!entries) return empty;

    const identity = messageIdentity(this.deps.connectionId, jobId);
    const stepSnapshot = wantsSteps
      ? collectTaskSteps(entries, { identity, mode: job.handoff ? "after" : "identity" })
      : null;

    const snapshot = canStage || needsOriginalAnswer ? collectStagedReplies(entries, identity) : null;
    const originalAnswer = snapshot?.wakeupBoundary ? snapshot.last?.text ?? null : undefined;
    let duplicate = false;
    if (canStage) {
      if (snapshot) {
        const recorded = structuredClone(
          job.stagedReplies ?? { delivered: [], last: null, sending: null, uncertain: false },
        );
        for (const stage of snapshot.stages) {
          if (recorded.delivered.includes(stage.id)) {
            const deliveredEnd = stepSnapshot?.stageEndSeqs.get(stage.id);
            if (deliveredEnd !== undefined) {
              tracker.stepBoundarySeq = Math.max(tracker.stepBoundarySeq, deliveredEnd);
            }
            continue;
          }
          if (recorded.delivered.length >= 1000) break;
          signal.throwIfAborted();
          const stageEnd = stepSnapshot?.stageEndSeqs.get(stage.id);
          const stageTasks =
            stepSnapshot && stageEnd !== undefined
              ? finalizeSteps(
                  sliceStepsForWindow(stepSnapshot.steps, tracker.stepBoundarySeq, stageEnd),
                  "complete",
                )
              : [];
          const stageTitle = formatPlanTitle({
            phase: "completed",
            tasks: stageTasks,
            elapsedSeconds: elapsed,
          });
          recorded.sending = stage.id;
          await state.mutate((draft) => {
            draft.jobs[jobId]!.stagedReplies = structuredClone(recorded);
          });
          try {
            await sink.stage(
              stage.text,
              elapsed,
              sink.usesNativeTaskStream ? { title: stageTitle, tasks: stageTasks } : undefined,
            );
          } catch (error) {
            recorded.uncertain = true;
            await state.mutate((draft) => {
              draft.jobs[jobId]!.stagedReplies = structuredClone(recorded);
              draft.jobs[jobId]!.progressMessageId = null;
            });
            this.deps.log(
              "warn",
              `阶段回复投递状态不确定，停止阶段重发但保留最终回复：${(error as Error).message}`,
            );
            return { ...empty, originalAnswer };
          }
          recorded.delivered.push(stage.id);
          recorded.last = stage;
          recorded.sending = null;
          if (stageEnd !== undefined) {
            tracker.stepBoundarySeq = Math.max(tracker.stepBoundarySeq, stageEnd);
          }
          await state.mutate((draft) => {
            draft.jobs[jobId]!.stagedReplies = structuredClone(recorded);
            draft.jobs[jobId]!.progressMessageId = sink.persistentMessageId;
          });
        }
        // A tool-only ending may leave lastMessage equal to an already delivered
        // stage. Close the trailing clock, don't emit that same message twice.
        const turnAnswer = originalAnswer === undefined ? answer : originalAnswer;
        duplicate = Boolean(
          turnAnswer &&
            snapshot.last &&
            recorded.last?.id === snapshot.last.id &&
            recorded.last.text === turnAnswer &&
            snapshot.last.text === turnAnswer,
        );
      }
    }

    const tasks = stepSnapshot
      ? sliceStepsForWindow(stepSnapshot.steps, tracker.stepBoundarySeq)
      : [];
    tracker.lastWindowTasks = tasks;
    return {
      duplicate,
      originalAnswer,
      tasks,
      generatingReply: stepSnapshot?.generatingReply ?? false,
      activity: stepSnapshot?.activity,
    };
  }

  private async describeActivity(job: Job): Promise<string | undefined> {
    if (!job.agentId || !job.dispatch) return "正在准备会话…";
    if (job.dispatch === "sending" || !job.after) return "正在发送请求…";
    const api = await this.deps.daemon();
    const agent = api.agents.ref(job.agentId);
    const timeline = await agent.timeline.refetch({ direction: "tail", limit: 15 });
    if (timeline.epoch !== job.after.epoch) return "正在处理…";
    const entries = timeline.entries.filter((entry) => entry.seqEnd > job.after!.seq);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const item = entries[i]?.item as { type?: string; name?: string; status?: string; text?: string } | undefined;
      if (!item || item.type === "user_message") continue;
      if (item.type === "compaction") return "正在整理上下文…";
      if (item.type === "tool_call") {
        const label = typeof item.name === "string" && item.name ? item.name : "工具";
        if (item.status === "running") return `正在执行 ${label}…`;
        return `已完成 ${label}，继续处理中…`;
      }
      if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
        return "正在生成回复…";
      }
      if (item.type === "reasoning") return "正在思考…";
      if (item.type === "todo") return "正在推进步骤…";
    }
    return "正在思考…";
  }

  private async answerWithTimeout(
    job: Job,
    sink: ProgressSink,
    budgetMs: number,
    signal: AbortSignal = this.deps.signal,
  ): Promise<string> {
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(new DeferredTimeoutError()), budgetMs);
    const wait = this.answer(job, sink, signal);
    if (parseModelCommand(job.text)) {
      // A command can time out while queued behind an external turn. Its own
      // result (including command-only receipts/errors) must survive for the
      // deferred sweep; never mistake the preceding turn's answer for it.
      void wait.then(
        (answer) => this.deps.state.updateJob(job.messageId, { answer }),
        (error) => {
          if (!signal.aborted) this.deps.state.updateJob(job.messageId, { answer: userMessage(error) });
        },
      );
    }
    try {
      return await Promise.race([wait, timeout.promise]);
    } catch (error) {
      if (isDeferredTimeout(error)) {
        // The underlying wait keeps running; the deferred sweep picks up its result.
        void wait.catch(() => {});
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async detachConversation(message: NormalizedMessage): Promise<void> {
    const config = this.deps.config();
    if (config.policy.operators.length > 0 && !config.policy.operators.includes(message.senderId)) {
      await this.deps
        .adapter()
        .sendText({
          chatId: message.chatId,
          threadId: message.threadId,
          text: "只有本 IM 连接的操作员（operator）可以执行 !detach。",
        })
        .catch(() => {});
      return;
    }
    const convKey = keyOf(message);
    this.handoffAborts.get(convKey)?.abort(new Error("已解除接管"));
    this.handoffAborts.delete(convKey);
    const hadBinding = Boolean(config.bindings[convKey]);
    const hadConversation = Boolean(this.deps.state.get().conversations[convKey]?.agentId);
    if (hadBinding && this.deps.unbindConversation) {
      await this.deps.unbindConversation(convKey);
    }
    await this.deps.state.mutate((draft) => {
      delete draft.conversations[convKey];
      for (const job of Object.values(draft.jobs)) {
        if (job.conversationKey !== convKey) continue;
        if (job.followup) job.followup = null;
        if (job.handoff && job.delivery === null) job.failure = "已解除接管";
      }
    });
    const reply =
      hadBinding || hadConversation
        ? "✅ 已解除当前 thread 与 Paseo 对话的接管绑定。之后在此 thread 发送新消息将按连接默认配置处理。"
        : "当前 thread 未绑定任何 Paseo 对话。";
    const sent = await this.deps
      .adapter()
      .sendText({ chatId: message.chatId, threadId: message.threadId, text: reply })
      .catch(() => null);
    if (sent?.messageId) this.deps.adapter().rememberOwnMessage?.(sent.messageId);
  }

  /** Watch a turn that was already running when `/slack` handoff occurred and
   * deliver its final reply into the new Slack thread without starting followup. */
  async observeHandoffTurn(params: {
    messageId: string;
    conversationKey: string;
    chatId: string;
    threadId: string;
    agentId: string;
    after: { epoch: string; seq: number };
  }): Promise<void> {
    const { state } = this.deps;
    await state.mutate((draft) => {
      if (draft.jobs[params.messageId]) return;
      const now = Date.now();
      draft.jobs[params.messageId] = {
        messageId: params.messageId,
        conversationKey: params.conversationKey,
        chatId: params.chatId,
        threadId: params.threadId,
        senderId: "paseo-handoff",
        text: null,
        routeKey: params.conversationKey,
        agentId: params.agentId,
        handoff: true,
        dispatch: "sent",
        after: params.after,
        answer: null,
        delivery: null,
        followup: null,
        progressMessageId: null,
        question: null,
        questionReply: null,
        failure: null,
        deadlineAt: null,
        createdAt: now,
        updatedAt: now,
      };
    });
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(this.deps.signal.reason);
    if (this.deps.signal.aborted) controller.abort(this.deps.signal.reason);
    else this.deps.signal.addEventListener("abort", onParentAbort, { once: true });
    this.handoffAborts.set(params.conversationKey, controller);
    try {
      await this.deps.queue.run(
        `conversation:${params.conversationKey}`,
        (queueSignal) => this.deliver(params.messageId, queueSignal),
        controller.signal,
      );
    } finally {
      this.deps.signal.removeEventListener("abort", onParentAbort);
      if (this.handoffAborts.get(params.conversationKey) === controller) {
        this.handoffAborts.delete(params.conversationKey);
      }
    }
  }

  private async deliver(jobId: string, signal: AbortSignal = this.deps.signal): Promise<void> {
    const { state, adapter: readAdapter } = this.deps;
    let job = state.job(jobId);
    if (!job || job.delivery === "done") return;
    if (job.stagedReplies?.sending) {
      // A crash may have happened anywhere between editing the old placeholder
      // and receiving the new one. Never overwrite/replay either uncertain send.
      await state.mutate((draft) => {
        const entry = draft.jobs[jobId]!;
        entry.stagedReplies!.uncertain = true;
        entry.stagedReplies!.sending = null;
        entry.progressMessageId = null;
      });
      job = state.job(jobId)!;
    }
    const sink = this.progress(job);
    const tracker: TaskProgressTracker = { stepBoundarySeq: 0, lastWindowTasks: [] };
    let refreshing: Promise<void> | null = null;
    const createdAt = job.createdAt;
    const elapsed = () => Math.max(1, Math.round((Date.now() - createdAt) / 1000));
    const intervalMs = readAdapter().startTaskStream ? taskStreamIntervalMs : progressIntervalMs;
    const timer = setInterval(() => {
      // Serialize the ENTIRE read/rotate/refresh cycle, not just chat.update.
      // Slow timeline/API calls skip ticks instead of building a backlog.
      if (refreshing || signal.aborted) return;
      refreshing = this.refreshProgress(jobId, sink, elapsed(), tracker)
        .catch(() => {})
        .finally(() => {
          refreshing = null;
        });
    }, intervalMs);
    try {
      if (!parseModelCommand(job.text)) {
        await this.startProgress(jobId, sink);
      }
      const settings = await this.deps.settings();
      const budgetMs = Math.max(60_000, settings.deferTimeoutMinutes * 60_000);
      const answer = await this.answerWithTimeout(job, sink, budgetMs, signal);
      clearInterval(timer);
      await refreshing;
      await this.finishAnswer(job, answer, sink, tracker, signal);
    } catch (error) {
      clearInterval(timer);
      await refreshing;
      if (this.deps.signal.aborted) return;
      if (signal.aborted) {
        const stoppedTasks = finalizeSteps(tracker.lastWindowTasks, "error");
        await sink
          .abandon(
            formatPlanTitle({ phase: "stopped", tasks: stoppedTasks, elapsedSeconds: elapsed() }),
            stoppedTasks,
          )
          .catch(() => {});
        await this.settleReaction(jobId, "failed");
        return;
      }
      if (error instanceof DeferredTimeoutError) {
        await sink
          .abandon(
            formatPlanTitle({
              phase: "timeout",
              tasks: tracker.lastWindowTasks,
              elapsedSeconds: elapsed(),
            }),
            tracker.lastWindowTasks,
          )
          .catch(() => {});
        const raw = error instanceof Error ? (error.stack ?? error.message) : String(error);
        this.deps.log("error", `投递失败（${jobId}）：${raw}`);
        this.deps.log("error", `投递失败原因（${jobId}）：${userMessage(error)}`);
        await state.mutate((draft) => {
          const entry = draft.jobs[jobId];
          if (entry) entry.deadlineAt = Date.now() + 60_000;
        });
        this.deps.deferred.track(jobId);
        await readAdapter()
          .sendText({
            chatId: job.chatId,
            threadId: job.threadId ?? undefined,
            text: "等待模型回复超时。任务仍在后台运行，完成后会把结果补发到这里。",
          })
          .catch(() => {});
        return;
      }
      const failedTasks = finalizeSteps(tracker.lastWindowTasks, "error");
      await sink
        .abandon(
          formatPlanTitle({ phase: "failed", tasks: failedTasks, elapsedSeconds: elapsed() }),
          failedTasks,
        )
        .catch(() => {});
      await this.settleReaction(jobId, "failed");
      const raw = error instanceof Error ? (error.stack ?? error.message) : String(error);
      this.deps.log("error", `投递失败（${jobId}）：${raw}`);
      this.deps.log("error", `投递失败原因（${jobId}）：${userMessage(error)}`);
      const text = userMessage(error);
      const current = state.updateJob(jobId, { failure: text });
      if (current?.dispatch !== null) {
        await state.mutate((draft) => {
          for (const other of Object.values(draft.jobs)) {
            if (other.messageId === jobId) break;
            if (other.conversationKey === current?.conversationKey && other.followup) {
              other.followup = null;
            }
          }
        });
      } else if (current) {
        for (const other of Object.values(state.get().jobs)) {
          if (other.messageId === jobId) break;
          if (other.conversationKey === current.conversationKey && other.delivery === "done" && other.followup && !other.followup.uncertain) {
            this.deps.followups?.track(other.messageId);
          }
        }
      }
      await readAdapter()
        .sendText({ chatId: job.chatId, threadId: job.threadId ?? undefined, text })
        .catch(() => {});
    } finally {
      clearInterval(timer);
    }
  }

  /** Marked on the job so the sweep can recover an answer after a timeout. */
  async resumeDeferred(jobId: string): Promise<boolean> {
    const { state, adapter: readAdapter } = this.deps;
    const job = state.job(jobId);
    if (!job || job.delivery === "done") return true;
    if (parseModelCommand(job.text)) {
      if (job.failure || job.answer) {
        await this.deliverAnswer(job, job.failure || job.answer!);
        return true;
      }
      // answer() still owns this command's agent queue and tracks its result.
      return false;
    }
    if (!job.agentId) return true;
    const api = await this.deps.daemon();
    const agent = api.agents.ref(job.agentId);
    const result = await waitForTask(agent, this.deps.signal);
    if (result.status !== "idle" || !result.lastMessage?.trim()) return false;
    await this.deliverAnswer(job, result.lastMessage.trim());
    return true;
  }

  /** Reload recovery for abort-frozen jobs (conversation-queued, agent-queued,
   * or dispatched-never-answered): re-run the full deliver pipeline. The
   * findDispatch identity check makes agent dispatch idempotent, so a
   * "sending" job cannot double-send. Unstarted jobs (dispatch null) reset
   * their binding so prepare re-resolves the current routing — the agent
   * never received anything, and archive rotation is prepare's job anyway. */
  async rerunQueued(jobId: string): Promise<void> {
    const job = this.deps.state.job(jobId);
    if (!job || job.delivery === "done") return;
    if (job.dispatch === null && !job.questionReply && !job.modelChange?.applied && job.agentId !== null) {
      this.deps.state.updateJob(jobId, { agentId: null, routeKey: null });
    }
    await this.deps.queue.run(
      deliveryQueueKey(job.conversationKey, job.text),
      () => this.deliver(jobId),
      this.deps.signal,
    );
  }

  /** Normal and deferred Slack completion share stage catch-up/dedup and
   * finalization. Deferred completion starts a fresh trailing placeholder so
   * the result stays AFTER the already-sent timeout notice. */
  private async finishAnswer(
    job: Job,
    answer: string,
    sink: ProgressSink,
    tracker: TaskProgressTracker,
    signal: AbortSignal = this.deps.signal,
  ): Promise<void> {
    const elapsed = () => Math.max(1, Math.round((Date.now() - job.createdAt) / 1000));
    const sync: TurnSyncResult = await this.syncTurnProgress(job.messageId, sink, elapsed(), tracker, answer).catch(
      () => ({ duplicate: false, tasks: tracker.lastWindowTasks, generatingReply: false }),
    );
    signal.throwIfAborted();
    const completion = `✅ 已完成 · ${elapsed()}s`;
    const turnAnswer = sync.originalAnswer === undefined ? answer : sync.originalAnswer ?? completion;
    const text = sync.duplicate ? completion : turnAnswer;
    const adapter = this.deps.adapter();
    const chunks = splitChunks(text, adapter.capabilities.maxChunkChars);
    const finalTasks = finalizeSteps(sync.tasks, "complete");
    const finalTitle = formatPlanTitle({
      phase: "completed",
      tasks: finalTasks,
      elapsedSeconds: elapsed(),
    });
    const replaced = await sink
      .finish(
        chunks[0] ?? text,
        sink.usesNativeTaskStream ? { title: finalTitle, tasks: finalTasks } : undefined,
      )
      .catch((error) => {
        this.deps.log("warn", `进度消息改写失败：${(error as Error).message}`);
        return null;
      });
    for (const chunk of replaced ? chunks.slice(1) : chunks) {
      const sent = await adapter.sendText({
        chatId: job.chatId,
        threadId: job.threadId ?? undefined,
        text: chunk,
        replyToId: replaced ? undefined : job.messageId,
      });
      if (sent.messageId) adapter.rememberOwnMessage?.(sent.messageId);
    }
    await this.completeDelivery(job.messageId, turnAnswer);
    this.deps.deferred.resolve(job.messageId);
  }

  private async deliverAnswer(job: Job, answer: string): Promise<void> {
    const { adapter: readAdapter } = this.deps;
    const adapter = readAdapter();
    if (
      adapter.channel === "slack" &&
      adapter.capabilities.progress === "edit" &&
      job.dispatch === "sent" &&
      job.after &&
      !job.questionReply &&
      !job.failure
    ) {
      const sink = createProgressSink(
        adapter,
        job.chatId,
        job.threadId ?? undefined,
        this.deps.log,
        null,
        { recipientUserId: job.handoff ? undefined : job.senderId },
      );
      const tracker: TaskProgressTracker = { stepBoundarySeq: 0, lastWindowTasks: [] };
      await this.startProgress(job.messageId, sink);
      await this.finishAnswer(job, answer, sink, tracker);
      return;
    }
    const chunks = splitChunks(answer, readAdapter().capabilities.maxChunkChars);
    for (const chunk of chunks) {
      const sent = await readAdapter().sendText({
        chatId: job.chatId,
        threadId: job.threadId ?? undefined,
        text: chunk,
        replyToId: job.messageId,
      });
      if (sent.messageId) readAdapter().rememberOwnMessage?.(sent.messageId);
    }
    await this.completeDelivery(job.messageId, answer, Boolean(job.failure));
    this.deps.deferred.resolve(job.messageId);
  }

  /** Persist the first delivery and its timeline cursor together. The watcher
   * starts only for newly delivered IM jobs, never retroactively for old jobs.
   * Unconsumed pendingTasks from the same conversation and agent are caught up
   * to this job's pre-dispatch cursor and handed off to the new watcher. */
  private async completeDelivery(jobId: string, answer: string, failed = false): Promise<void> {
    const { state, followups } = this.deps;
    const current = state.job(jobId);
    const tracksFollowup = Boolean(followups && current && current.after && current.dispatch === "sent" && !current.questionReply && !current.handoff);
    const pendingTasks = tracksFollowup && current ? await this.collectInheritedTasks(current) : [];
    await state.mutate((draft) => {
      const entry = draft.jobs[jobId];
      if (!entry) return;
      entry.answer = answer;
      entry.delivery = "done";
      if (tracksFollowup && entry.after) {
        for (const other of Object.values(draft.jobs)) {
          if (other.messageId === jobId) break;
          if (other.conversationKey === entry.conversationKey && other.followup) {
            other.followup = null;
          }
        }
        entry.followup = {
          cursor: { ...entry.after }, originSeen: false, pendingTasks,
          waitingForReply: false, candidate: null, lastAnswer: answer,
          sending: null, uncertain: false, expiresAt: Date.now() + 7 * 24 * 60 * 60_000,
        };
      }
      entry.updatedAt = Date.now();
    });
    await this.settleReaction(jobId, failed ? "failed" : "done");
    if (state.job(jobId)?.followup) followups?.track(jobId);
  }

  private async collectInheritedTasks(job: Job): Promise<string[]> {
    if (!job.agentId || !job.after) return [];
    const jobs = Object.values(this.deps.state.get().jobs);
    const index = jobs.findIndex((entry) => entry.messageId === job.messageId);
    if (index <= 0) return [];
    const prior = [...jobs.slice(0, index)]
      .reverse()
      .find((entry) => entry.conversationKey === job.conversationKey && entry.followup !== null);
    if (!prior?.followup || prior.agentId !== job.agentId) return [];
    const watch = structuredClone(prior.followup);
    if (watch.uncertain || watch.sending || Date.now() > watch.expiresAt || watch.cursor.epoch !== job.after.epoch) {
      return [];
    }
    try {
      const agent = (await this.deps.daemon()).agents.ref(job.agentId);
      let pages = 0;
      while (watch.cursor.seq < job.after.seq) {
        this.deps.signal.throwIfAborted();
        const previous = watch.cursor.seq;
        const page = await agent.timeline.refetch({ direction: "after", cursor: watch.cursor, limit: 200 });
        if (page.error || page.epoch !== watch.cursor.epoch || page.reset || page.staleCursor || page.gap) {
          return [];
        }
        const entries = page.entries.filter((entry) => entry.seqStart > previous && entry.seqStart <= job.after!.seq);
        if (advanceFollowup(watch, entries, messageIdentity(this.deps.connectionId, prior.messageId)) === "superseded") {
          return [];
        }
        if (page.endCursor && page.endCursor.seq > previous) {
          watch.cursor = { epoch: page.epoch, seq: Math.min(page.endCursor.seq, job.after.seq) };
        }
        if (!page.hasNewer || page.entries.some((entry) => entry.seqStart > job.after!.seq)) break;
        if (watch.cursor.seq <= previous || ++pages >= 100) return [];
      }
      return watch.pendingTasks.slice(0, 100);
    } catch {
      return [];
    }
  }

  /** Poll only an IM dispatch's own timeline. A matched Pi background-task
   * notification opens a follow-up; any later human input closes the watch.
   * Sends are serialized with new IM messages for the same conversation. */
  async resumeFollowup(jobId: string): Promise<boolean> {
    const job = this.deps.state.job(jobId);
    if (!job?.followup || !job.agentId || job.delivery !== "done") return true;
    // Do not queue behind a newer, possibly long-running IM request: a single
    // blocked watcher would otherwise hold up this connection's whole sweep.
    const jobs = Object.values(this.deps.state.get().jobs);
    const index = jobs.findIndex((entry) => entry.messageId === jobId);
    if (index < 0) return true;
    const later = jobs.slice(index + 1).filter((entry) => supersedesFollowup(entry, job.conversationKey));
    if (later.length > 0) {
      if (later.some((entry) => entry.delivery === "done" || entry.failure !== null)) {
        await this.deps.state.mutate((draft) => { if (draft.jobs[jobId]) draft.jobs[jobId]!.followup = null; });
      }
      return true;
    }
    return this.deps.queue.run(`conversation:${job.conversationKey}`, () => this.scanFollowup(jobId), this.deps.signal);
  }

  private async scanFollowup(jobId: string): Promise<boolean> {
    const { state, signal, log } = this.deps;
    const job = state.job(jobId);
    if (!job?.followup || !job.agentId) return true;
    const watch = structuredClone(job.followup);
    const close = async (reason: string): Promise<boolean> => {
      log("warn", `后台续跑跟踪结束（${jobId}）：${reason}`);
      await state.mutate((draft) => { if (draft.jobs[jobId]) draft.jobs[jobId]!.followup = null; });
      return true;
    };
    if (watch.uncertain) return true;
    if (watch.sending) {
      // No channel-wide idempotency key exists: after a crash mid-send we
      // cannot distinguish delivered from not delivered. Never blindly resend.
      await state.mutate((draft) => {
        const current = draft.jobs[jobId]?.followup;
        if (current) current.uncertain = true;
      });
      log("warn", `后台续跑投递状态不确定（${jobId}），请人工核对渠道消息。`);
      return true;
    }
    if (Date.now() > watch.expiresAt) return close("跟踪期限已到");
    const jobs = Object.values(state.get().jobs);
    const ownIndex = jobs.findIndex((entry) => entry.messageId === jobId);
    const later = jobs.slice(ownIndex + 1).filter((entry) => supersedesFollowup(entry, job.conversationKey));
    if (later.length > 0) {
      if (later.some((entry) => entry.delivery === "done" || entry.failure !== null)) {
        return close("同一会话已有新消息");
      }
      return true;
    }
    const bound = state.get().conversations[job.conversationKey];
    if (!bound || bound.agentId !== job.agentId) return close("会话绑定已变化");
    const agent = (await this.deps.daemon()).agents.ref(job.agentId);
    const snapshot = await agent.refresh();
    if (!snapshot || snapshot.agent.archivedAt || snapshot.agent.status === "closed") return close("关联聊天不可用或已关闭");
    if (snapshot.agent.status !== "idle" || snapshot.agent.activeTurn) return false;

    const adapter = this.deps.adapter();
    const segments: FollowupSegment[] | undefined = adapter.channel === "slack" && adapter.startTaskStream && adapter.finishTaskStream ? [] : undefined;
    // Use endCursor (not max seqEnd): projected tool calls may overlap other
    // entries, and jumping to max seqEnd skips those entries.
    let pages = 0;
    while (true) {
      signal.throwIfAborted();
      const previous = watch.cursor.seq;
      const page = await agent.timeline.refetch({ direction: "after", cursor: watch.cursor, limit: 200 });
      if (page.error) throw new Error(page.error);
      if (page.epoch !== watch.cursor.epoch || page.reset || page.staleCursor || page.gap) {
        return close("时间线已重置或出现缺口");
      }
      const entries = page.entries.filter((entry) => entry.seqStart > previous);
      if (advanceFollowup(watch, entries, messageIdentity(this.deps.connectionId, job.messageId), segments) === "superseded") {
        return close("时间线出现新的用户输入或无法关联的自动唤醒");
      }
      if (page.endCursor && page.endCursor.seq > previous) watch.cursor = page.endCursor;
      if (!page.hasNewer) break;
      if (watch.cursor.seq <= previous || ++pages >= 100) return close("时间线分页不完整");
    }
    if (!watch.originSeen) return close("找不到原 IM 消息，无法安全关联");
    // Refetch can race with a new turn. Never commit a partial running turn,
    // or send an old answer after another IM request entered this conversation.
    const tail = await agent.timeline.refetch({ direction: "after", cursor: watch.cursor, limit: 1 });
    if (tail.error) throw new Error(tail.error);
    if (tail.epoch !== watch.cursor.epoch || tail.reset || tail.staleCursor || tail.gap) {
      return close("时间线已重置或出现缺口");
    }
    if (tail.entries.some((entry) => entry.seqStart > watch.cursor.seq) || tail.hasNewer) return false;
    const latest = await agent.refresh();
    if (!latest || latest.agent.status !== "idle" || latest.agent.activeTurn) return false;
    const currentJobs = Object.values(state.get().jobs);
    const currentIndex = currentJobs.findIndex((entry) => entry.messageId === jobId);
    if (currentIndex < 0) return true;
    const currentLater = currentJobs.slice(currentIndex + 1).filter((entry) => supersedesFollowup(entry, job.conversationKey));
    if (currentLater.length > 0) {
      if (currentLater.some((entry) => entry.delivery === "done" || entry.failure !== null)) {
        return close("同一会话已有新消息");
      }
      return true;
    }
    const hasCards = Boolean(segments?.length);
    if (!hasCards && watch.candidate?.text === watch.lastAnswer) {
      watch.candidate = null;
      watch.waitingForReply = false;
    }
    const candidate = watch.candidate;
    if (!candidate && !hasCards) {
      const finished = !watch.pendingTasks.length && !watch.waitingForReply;
      await state.mutate((draft) => {
        const current = draft.jobs[jobId];
        if (current) current.followup = finished ? null : watch;
      });
      return finished;
    }

    // Persist an in-flight marker *before* any external side effect. On a
    // crash or ambiguous transport error, prefer manual reconciliation to a
    // potentially duplicated multi-chunk message.
    watch.sending = candidate?.id ?? `wakeup:${watch.cursor.seq}`;
    await state.mutate((draft) => { if (draft.jobs[jobId]) draft.jobs[jobId]!.followup = watch; });
    try {
      if (segments?.length) {
        for (const segment of segments) await this.deliverFollowupSegment(job, adapter, segment);
      } else if (candidate) {
        await this.sendFollowupText(job, adapter, candidate.text);
      }
    } catch (error) {
      await state.mutate((draft) => {
        const current = draft.jobs[jobId]?.followup;
        if (current) current.uncertain = true;
      });
      log("error", `后台续跑投递状态不确定（${jobId}）：${(error as Error).message}`);
      return true;
    }
    watch.sending = null;
    if (candidate) watch.lastAnswer = candidate.text;
    watch.candidate = null;
    watch.waitingForReply = false;
    const finished = watch.pendingTasks.length === 0;
    await state.mutate((draft) => {
      const current = draft.jobs[jobId];
      if (current) current.followup = finished ? null : watch;
    });
    return finished;
  }

  private async sendFollowupText(job: Job, adapter: ChannelAdapter, text: string): Promise<void> {
    for (const chunk of splitChunks(text, adapter.capabilities.maxChunkChars)) {
      this.deps.signal.throwIfAborted();
      const sent = await adapter.sendText({
        chatId: job.chatId, threadId: job.threadId ?? undefined, text: chunk, replyToId: job.messageId,
      });
      if (sent.uncertain) throw new Error("后台续跑发送状态不确定");
      if (sent.messageId) adapter.rememberOwnMessage?.(sent.messageId);
    }
  }

  /** Render a settled wakeup. Preserve each assistant stage in order, and
   * show the terminal notification even if the model produced no prose. */
  private async deliverFollowupSegment(job: Job, adapter: ChannelAdapter, segment: FollowupSegment): Promise<void> {
    const messages = collectSettledReplies(segment.entries);
    const steps = collectTaskSteps(segment.entries, { mode: "after" });
    const notices = segment.wakeups.map(describeBackgroundWakeup);
    const noticeText = notices.map(({ title, output }) => output ? `${title} (${output})` : title).join("\n");
    let boundary = 0;
    // If tools ran after the last model message, keep them on its card too.
    for (let i = 0; i < Math.max(1, messages.length); i += 1) {
      const message = messages[i];
      const end = i + 1 < messages.length && message ? steps?.stageEndSeqs.get(message.id) : undefined;
      const tasks = [
        ...(i === 0 ? notices : []),
        ...finalizeSteps(sliceStepsForWindow(steps?.steps ?? [], boundary, end), "complete"),
      ];
      if (end !== undefined) boundary = end;
      const text = message?.text ?? "";
      const fallback = [i === 0 ? noticeText : "", text].filter(Boolean).join("\n\n");
      if (!fallback) continue;
      this.deps.signal.throwIfAborted();
      const title = i === 0 ? "Background task update" : "Background task follow-up";
      const stream = await adapter.startTaskStream!({
        chatId: job.chatId, threadId: job.threadId ?? job.messageId, recipientUserId: job.senderId, title,
      }).catch((error: Error) => {
        // No prose has been sent at this point; it is safe to fall back.
        this.deps.log("warn", `后台续跑任务卡片启动失败，改用普通消息：${error.message}`);
        return null;
      });
      if (!stream) {
        await this.sendFollowupText(job, adapter, fallback);
        continue;
      }
      await adapter.finishTaskStream!(stream.streamId, {
        tasks,
        markdownText: stream.fallback ? undefined : text,
        fallbackText: fallback,
      });
    }
  }

  private async setDefaultModel(
    job: Job,
    query: string,
    effort: EffortLevel | undefined,
    body: string,
  ): Promise<string> {
    if (body) {
      throw new UserFacingError("用法：请单独发送 !m [模型关键词] [推理强度] default，不要附带正文。默认配置未修改，正文未发送。");
    }
    const config = this.deps.config();
    const target = requireDefaultPiTarget(config, job.senderId);
    if (job.defaultModelRevision !== config.revision) {
      throw new UserFacingError("连接设置已更新，请核对当前默认模型后重新发送命令。");
    }
    if (!this.deps.setDefaultPiModel) throw new UserFacingError("当前桥接不支持修改新会话默认模型。");
    const api = await this.deps.daemon();
    const snapshot = await api.providers.snapshot();
    const choices = mapProviderChoices(snapshot.entries);
    const model = query ? resolvePiModel(query, choices) : null;
    const effectiveModelId = model?.id ?? modelIdOf(target.profile.provider);
    const thinkingOptionId = effort
      ? resolveThinkingOption("pi", effectiveModelId, effort, choices)
      : undefined;
    this.deps.signal.throwIfAborted();
    await this.deps.setDefaultPiModel(
      job.defaultModelRevision,
      job.senderId,
      model ? model.id : null,
      thinkingOptionId,
    );
    if (model && thinkingOptionId) {
      return `✅ 本 IM 连接新会话的默认模型已设为：pi/${model.id}，推理强度：${thinkingOptionId}（已有会话不变）`;
    }
    if (model) {
      return `✅ 本 IM 连接新会话的默认模型已设为：pi/${model.id}（已有会话不变）`;
    }
    return `✅ 本 IM 连接新会话的默认推理强度已设为：${thinkingOptionId}（已有会话不变）`;
  }

  private async answer(job: Job, sink: ProgressSink, signal: AbortSignal = this.deps.signal): Promise<string> {
    const command = parseModelCommand(job.text);
    if (command && job.answer) return job.answer;
    if (command?.setDefault) return this.setDefaultModel(job, command.query, command.effort, command.body);
    const api = await this.deps.daemon();
    if (command && !command.query && !command.effort) {
      if (command.body) throw new UserFacingError("用法：!m 单独发送以查询当前模型；如需发送正文，请指定模型关键词或另发一条消息。");
      const target = this.router.targetFor(this.deps.config(), job.conversationKey);
      const known = this.deps.state.get().conversations[job.conversationKey]?.agentId ??
        (target?.kind === "agent" ? target.agentId : null);
      if (known) {
        // Read only: no resume, model discovery, queueing on the agent, or switch.
        const snapshot = await api.agents.ref(known).refresh();
        if (snapshot && !snapshot.agent.archivedAt) {
          this.deps.state.updateJob(job.messageId, { agentId: known, routeKey: job.conversationKey });
          const model = snapshot.agent.runtimeInfo?.model;
          const thinking = snapshot.agent.runtimeInfo?.thinkingOptionId;
          return formatCurrentModelNotice(model, snapshot.agent.provider, thinking);
        }
      }
      if (target?.kind === "workspace") {
        const thinking = target.profile.thinkingOptionId;
        return thinking
          ? `当前模型（新会话默认）：${target.profile.provider}（推理：${thinking}）`
          : `当前模型（新会话默认）：${target.profile.provider}`;
      }
      throw new UserFacingError("当前没有可查询的聊天模型，请先配置消息去向或创建会话。");
    }
    let providerOverride: string | undefined;
    let thinkingOverride: string | undefined;
    if (command && job.dispatch !== "sent") {
      const target = this.router.targetFor(this.deps.config(), job.conversationKey);
      if (target?.kind !== "workspace") {
        throw new UserFacingError("!m 仅支持工作区创建的独立会话；已有/共享聊天可能影响其他 thread，因此未切换，正文未发送。请使用工作区消息去向。");
      }
      const defaultProviderId = providerIdOf(target.profile.provider);
      const knownId = job.agentId ?? this.deps.state.get().conversations[job.conversationKey]?.agentId ?? null;
      const knownSnap = knownId ? await refreshLinkedAgent(api.agents.ref(knownId)) : null;
      const hasLiveAgent = Boolean(knownSnap && !knownSnap.agent.archivedAt && knownSnap.agent.status !== "closed");
      if (hasLiveAgent && command.query && knownSnap!.agent.provider !== "pi") {
        throw new UserFacingError("!m 仅支持在首条消息切换 provider，或在同一 Pi 会话内切换模型。模型未修改，正文未发送。");
      }
      if (!job.modelChange) {
        const snapshot = await api.providers.snapshot();
        const choices = mapProviderChoices(snapshot.entries);
        if (command.query) {
          const model = hasLiveAgent
            ? resolveExistingPiModel(command.query, choices)
            : resolveTargetModel(command.query, choices);
          const thinkingOptionId = command.effort
            ? resolveThinkingOption(model.providerId, model.modelId, command.effort, choices)
            : undefined;
          const directCreate = !hasLiveAgent && (model.providerId !== defaultProviderId || defaultProviderId !== "pi");
          await this.deps.state.mutate((draft) => {
            draft.jobs[job.messageId]!.modelChange = {
              providerId: model.providerId,
              modelId: model.modelId,
              ...(thinkingOptionId ? { thinkingOptionId } : {}),
              ...(directCreate ? { directCreate: true } : {}),
              applied: false,
              notified: false,
            };
          });
        } else {
          const providerId = hasLiveAgent ? knownSnap!.agent.provider : defaultProviderId;
          const currentModelId = hasLiveAgent
            ? knownSnap!.agent.runtimeInfo?.model
            : modelIdOf(target.profile.provider);
          if (!currentModelId) {
            throw new UserFacingError("当前会话尚未解析模型，无法校验推理强度，推理强度未修改，正文未发送。");
          }
          const thinkingOptionId = resolveThinkingOption(providerId, currentModelId, command.effort!, choices);
          const directCreate = !hasLiveAgent;
          await this.deps.state.mutate((draft) => {
            draft.jobs[job.messageId]!.modelChange = {
              providerId,
              thinkingOptionId,
              ...(directCreate ? { directCreate: true } : {}),
              applied: false,
              notified: false,
            };
          });
        }
        job = this.deps.state.job(job.messageId)!;
      }
      const changeProviderId = job.modelChange!.providerId ?? "pi";
      if (hasLiveAgent && job.modelChange!.modelId && changeProviderId !== knownSnap!.agent.provider) {
        throw new UserFacingError(
          `已有会话不支持跨 provider 切换（当前为 ${knownSnap!.agent.provider}，目标为 ${changeProviderId}）；请新开 thread 在首条消息使用 !m。模型未修改，正文未发送。`,
        );
      }
      if (job.modelChange!.directCreate && !hasLiveAgent) {
        if (job.modelChange!.modelId) {
          providerOverride = `${changeProviderId}/${job.modelChange!.modelId}`;
        }
        if (job.modelChange!.thinkingOptionId) {
          thinkingOverride = job.modelChange!.thinkingOptionId;
        }
      }
    }
    if (!job.agentId) {
      const firstText = command ? command.body : job.text;
      const prepareOverride =
        providerOverride || thinkingOverride
          ? {
              ...(providerOverride ? { provider: providerOverride } : {}),
              ...(thinkingOverride ? { thinkingOptionId: thinkingOverride } : {}),
            }
          : undefined;
      const prepared = await this.router.prepare(
        this.deps.config(),
        this.deps.state,
        job.conversationKey,
        buildConversationTitle(firstText),
        prepareOverride,
      );
      job = this.deps.state.updateJob(job.messageId, { agentId: prepared.agentId, routeKey: job.conversationKey }) ?? job;
    }
    if (job.questionReply) {
      const receipt = await this.deps.queue.run(
        `question:${job.agentId}:${this.deps.state.job(job.questionReply.sourceJobId)?.question?.requestId ?? "unknown"}`,
        () => this.respondToQuestion(job, api, sink),
      );
      if (receipt) return receipt;
      const source = this.deps.state.job(job.questionReply.sourceJobId);
      if (source?.question?.status !== "answered") {
        throw new UserFacingError("回答未能确认送达，请在 Paseo 中检查该聊天。");
      }
      if (job.questionReply.followUpAfter) {
        await waitForAnswerTurn(api.agents.ref(job.agentId!), job.questionReply.followUpAfter, signal);
      }
    }
    return this.deps.queue.run(`agent:${job.agentId}`, async () => {
      const agent = api.agents.ref(job.agentId!);
      if (!job.questionReply && job.dispatch !== "sent") {
        const snapshot = await refreshLinkedAgent(agent);
        if (!snapshot || snapshot.agent.archivedAt || snapshot.agent.status === "closed") {
          throw new UserFacingError("关联的 Paseo 聊天当前不可用。");
        }
        const targetProviderId = job.modelChange?.providerId ?? "pi";
        const createdDirect = Boolean(job.modelChange?.directCreate);
        if (command) {
          if (!createdDirect && job.modelChange?.modelId && snapshot.agent.provider !== "pi") {
            throw new UserFacingError("!m 仅支持在首条消息切换 provider，或在同一 Pi 会话内切换模型。模型未修改，正文未发送。");
          }
          if (createdDirect && job.modelChange?.modelId && snapshot.agent.provider !== targetProviderId) {
            throw new UserFacingError(
              `已有会话不支持跨 provider 切换（当前为 ${snapshot.agent.provider}，目标为 ${targetProviderId}）；请新开 thread 在首条消息使用 !m。模型未修改，正文未发送。`,
            );
          }
          if (snapshot.agent.pendingPermissions?.length) {
            throw new UserFacingError("当前会话等待权限/回答，请先在 Paseo 中处理，再重新发送 !m。模型未修改，正文未发送。");
          }
          const labels = snapshot.agent.labels;
          const shared = Object.entries(this.deps.state.get().conversations).some(
            ([key, entry]) => key !== job.conversationKey && entry.agentId === job.agentId,
          );
          if (labels?.[CONNECTION_LABEL] !== this.deps.connectionId || labels?.[CONVERSATION_LABEL] !== job.conversationKey || shared) {
            throw new UserFacingError("该聊天不是本 thread 独占的 IM agent，为避免影响其他 thread，模型未修改，正文未发送。");
          }
        }
        if (snapshot.agent.activeTurn) {
          const priorTurn = await waitForTask(agent, signal);
          if (command && priorTurn.status !== "idle") {
            throw new UserFacingError("当前任务尚未正常结束（可能等待权限/回答），请先在 Paseo 中处理，再重新发送 !m。模型未修改，正文未发送。");
          }
        }
        const identity = messageIdentity(this.deps.connectionId, job.messageId);
        const alreadySent = await this.findDispatch(agent, identity);
        // Crash recovery: a found dispatch must not reapply an old model change.
        if (!alreadySent && command) {
          job = this.deps.state.job(job.messageId)!;
          const change = job.modelChange!;
          if (!change.applied) {
            if (createdDirect) {
              if (
                change.modelId &&
                (snapshot.agent.provider !== targetProviderId ||
                  (snapshot.agent.runtimeInfo?.model && snapshot.agent.runtimeInfo.model !== change.modelId))
              ) {
                throw new UserFacingError("模型切换未能确认，正文未发送；请在 Paseo 中核对当前模型。");
              }
              if (
                change.thinkingOptionId &&
                snapshot.agent.runtimeInfo?.thinkingOptionId &&
                snapshot.agent.runtimeInfo.thinkingOptionId !== change.thinkingOptionId
              ) {
                throw new UserFacingError("推理强度切换未能确认，正文未发送；请在 Paseo 中核对当前推理强度。");
              }
              await this.deps.state.mutate((draft) => { draft.jobs[job.messageId]!.modelChange!.applied = true; });
            } else {
              if (change.modelId) {
                if (!this.deps.setAgentModel) throw new UserFacingError("当前桥接不支持模型切换，正文未发送。");
                try {
                  await this.deps.setAgentModel(job.agentId!, change.modelId);
                } catch {
                  throw new UserFacingError("Pi 模型切换失败，正文未发送；请在 Paseo 查看详情或换模型重试。");
                }
                const confirmed = await agent.refresh();
                if (confirmed?.agent.runtimeInfo?.model !== change.modelId) {
                  throw new UserFacingError("Pi 模型切换未能确认，正文未发送；请在 Paseo 中核对当前模型。");
                }
              }
              if (change.thinkingOptionId) {
                if (!this.deps.setAgentThinkingOption) {
                  throw new UserFacingError("当前桥接不支持推理强度切换，正文未发送。");
                }
                try {
                  await this.deps.setAgentThinkingOption(job.agentId!, change.thinkingOptionId);
                } catch {
                  throw new UserFacingError(
                    change.modelId
                      ? "模型已切换，但推理强度切换失败，正文未发送；请在 Paseo 查看详情或重试。"
                      : "推理强度切换失败，正文未发送；请在 Paseo 查看详情或重试。",
                  );
                }
                const confirmed = await agent.refresh();
                if (confirmed?.agent.runtimeInfo?.thinkingOptionId !== change.thinkingOptionId) {
                  throw new UserFacingError("推理强度切换未能确认，正文未发送；请在 Paseo 中核对当前推理强度。");
                }
              }
              await this.deps.state.mutate((draft) => { draft.jobs[job.messageId]!.modelChange!.applied = true; });
            }
          }
          const noticeModelId = change.modelId
            ? createdDirect || targetProviderId !== "pi"
              ? `${targetProviderId}/${change.modelId}`
              : change.modelId
            : null;
          const notice = formatModelSwitchNotice(noticeModelId, change.thinkingOptionId);
          if (!command.body) return notice;
          if (!change.notified) {
            // Do not execute the body silently if the receipt cannot be delivered.
            let sent;
            try {
              sent = await this.deps.adapter().sendText({ chatId: job.chatId, threadId: job.threadId ?? undefined, text: notice });
            } catch {
              const targetLabel = [
                noticeModelId,
                change.thinkingOptionId ? `推理：${change.thinkingOptionId}` : null,
              ]
                .filter(Boolean)
                .join(" / ");
              throw new UserFacingError(`已切换为 ${targetLabel}，但切换回执发送失败，正文未发送。请核对后重试。`);
            }
            if (sent.messageId) this.deps.adapter().rememberOwnMessage?.(sent.messageId);
            await this.deps.state.mutate((draft) => { draft.jobs[job.messageId]!.modelChange!.notified = true; });
          }
        }
        await this.startProgress(job.messageId, sink);
        if (!alreadySent) {
          const after = await this.timelineAfter(agent);
          this.deps.state.updateJob(job.messageId, { dispatch: "sending", after });
          const text = command ? command.body : job.text ?? "";
          const prompt = text || "（此消息只包含附件）";
          await agent.send(prompt, { messageId: identity, activeTurnBehavior: "steer" });
        }
        this.deps.state.updateJob(job.messageId, { dispatch: "sent" });
      }
      await this.startProgress(job.messageId, sink);
      const prior = new Set(this.pendingQuestionIds(job.agentId!));
      const result = await waitForTask(agent, signal, async (question) => {
        prior.add(question.requestId);
        await this.notifyQuestion(job, api, question);
      }, prior);
      if (result.status === "idle") {
        const text = result.lastMessage?.trim();
        if (!text) throw new UserFacingError("任务已完成，但没有产生文本回复。");
        return text;
      }
      if (result.status === "permission") {
        throw new UserFacingError("任务正在等待权限确认，请在 Paseo 中处理。");
      }
      if (result.status === "error") {
        const detail = result.error?.trim() || result.lastMessage?.trim() || "";
        throw new UserFacingError(detail ? `任务执行失败：${detail.slice(0, 500)}` : "任务执行失败，请在 Paseo 中查看详情。");
      }
      throw new UserFacingError("任务未能完成，请在 Paseo 中查看详情。");
    }, signal);
  }

  private async timelineAfter(agent: ReturnType<PaseoApi["agents"]["ref"]>): Promise<{ epoch: string; seq: number }> {
    const timeline = await agent.timeline.refetch({ direction: "tail", limit: 1 });
    const seq = Math.max(0, ...timeline.entries.map((entry) => entry.seqEnd));
    return { epoch: timeline.epoch, seq };
  }

  private async findDispatch(agent: ReturnType<PaseoApi["agents"]["ref"]>, identity: string): Promise<boolean> {
    const timeline = await agent.timeline.refetch({ direction: "tail", limit: timelineScanLimit });
    for (const entry of timeline.entries) {
      const item = entry.item;
      if (item.type === "user_message" && "messageId" in item && item.messageId === identity) {
        return true;
      }
    }
    return false;
  }

  private pendingQuestionIds(agentId: string): string[] {
    // Questions observed before this dispatch must not be re-notified; the
    // bridge only knows its own job table, which is the persistence layer.
    const jobs = this.deps.state.get().jobs;
    return Object.values(jobs)
      .filter((entry) => entry.agentId === agentId && entry.question && entry.question.status !== "answered")
      .map((entry) => entry.question!.requestId);
  }

  private async notifyQuestion(job: Job, api: PaseoApi, question: ParsedQuestion): Promise<void> {
    const adapter = this.deps.adapter();
    const sent = await adapter
      .sendText({
        chatId: job.chatId,
        threadId: job.threadId ?? undefined,
        text: questionText(question),
        replyToId: job.progressMessageId ?? undefined,
      })
      .catch(() => null);
    this.deps.state.updateJob(job.messageId, {
      question: {
        requestId: question.requestId,
        fields: question.fields,
        messageId: sent?.messageId ?? null,
        notified: true,
        status: "pending",
      },
    });
  }

  private async respondToQuestion(job: Job, api: PaseoApi, sink: ProgressSink): Promise<string | undefined> {
    const reply = job.questionReply!;
    const state = this.deps.state;
    const source = state.job(reply.sourceJobId);
    if (!source?.question || source.question.status === "answered") {
      return "该问题已回答过；发送新消息即可继续。";
    }
    const agent = api.agents.ref(source.agentId ?? job.agentId!);
    const snapshot = await refreshLinkedAgent(agent);
    if (!snapshot || snapshot.agent.archivedAt || snapshot.agent.status === "closed") {
      throw new UserFacingError("关联的 Paseo 聊天当前不可用。");
    }
    const request = snapshot.agent.pendingPermissions?.find(
      (entry) => entry.id === source.question!.requestId && entry.kind === "question",
    );
    if (!request) {
      state.updateJob(source.messageId, {
        question: { ...source.question, status: "answered" },
      });
      return "该问题已在 Paseo 中处理。";
    }
    if (request.name === "request_user_input_async") {
      reply.followUpAfter = await this.timelineAfter(agent);
    }
    state.updateJob(source.messageId, {
      question: { ...source.question, status: "responding" },
    });
    await agent.respondToPermission({
      requestId: source.question!.requestId,
      response: { behavior: "allow", updatedInput: { answers: reply.answers } },
    });
    const continuesInPlace = Object.values(state.get().jobs).some(
      (other) =>
        other.messageId !== job.messageId &&
        other.agentId === job.agentId &&
        other.dispatch === "sent" &&
        !other.delivery &&
        !other.answer,
    );
    for (const other of Object.values(state.get().jobs)) {
      if (other.agentId === job.agentId && other.question?.requestId === source.question!.requestId) {
        state.updateJob(other.messageId, {
          question: other.question ? { ...other.question, status: "answered" } : null,
        });
      }
    }
    if (continuesInPlace) {
      return "已收到回答，任务正在继续。";
    }
    return undefined;
  }

  /** Called from the manager hook when a question is answered in Paseo. */
  async onPermissionResolved(agentId: string, requestId: string): Promise<void> {
    const { state } = this.deps;
    const jobs = Object.values(state.get().jobs).filter(
      (entry) => entry.agentId === agentId && entry.question?.requestId === requestId && entry.question.status !== "answered",
    );
    if (!jobs.length) return;
    await state.mutate((draft) => {
      for (const job of jobs) {
        const entry = draft.jobs[job.messageId];
        if (entry?.question) entry.question.status = "answered";
      }
    });
  }
}

export class DeferredTimeoutError extends Error {}

export function isDeferredTimeout(error: unknown): error is DeferredTimeoutError {
  return error instanceof DeferredTimeoutError;
}
