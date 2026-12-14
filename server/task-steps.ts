/** Extract structured Agent working steps from Paseo projected timeline rows
 * for Slack native Plan / Task Card streaming. Descriptions stay in concise
 * native English and avoid exposing large raw file/stdout payloads. */
import type { TaskStepStatus, TaskStepUpdate } from "./channels/types.ts";
import type { StageEntry } from "./staged-replies.ts";
import type { BackgroundWakeup } from "./followup.ts";

export interface TrackedTaskStep extends TaskStepUpdate {
  seqStart: number;
  kind: "tool" | "reasoning" | "compaction" | "todo";
}

export interface TaskStepSnapshot {
  steps: TrackedTaskStep[];
  stageEndSeqs: Map<string, number>;
  activity?: string;
  generatingReply: boolean;
}

const MAX_TITLE_CHARS = 120;
const MAX_DETAIL_CHARS = 240;
const MAX_ID_CHARS = 64;

function compactLine(value: string, maxChars: number): string {
  const single = value.replace(/\s+/g, " ").trim();
  if (!single) return "";
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(1, maxChars - 1))}…`;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, MAX_ID_CHARS);
  return cleaned || "step";
}

/** Keep file paths concise and readable (last 2–3 segments for deep paths). */
export function shortPath(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, "/");
  if (!normalized) return "";
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 3) return compactLine(normalized, 80);
  return compactLine(`…/${parts.slice(-3).join("/")}`, 80);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function errorSummary(error: unknown): string | undefined {
  if (typeof error === "string") return compactLine(error, 160) || undefined;
  if (error && typeof error === "object" && "message" in error) {
    const message = asString((error as { message?: unknown }).message);
    if (message) return compactLine(message, 160);
  }
  return undefined;
}

function mapToolStatus(status: unknown): TaskStepStatus {
  if (status === "completed") return "complete";
  if (status === "failed" || status === "canceled") return "error";
  return "in_progress";
}

function countLines(text: string): number {
  if (!text) return 0;
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (!trimmed) return 1;
  return trimmed.split("\n").length;
}

function formatLineCount(count: number): string {
  return count === 1 ? "1 line" : `${count} lines`;
}

function formatDeltaLines(added: number, removed: number): string | undefined {
  if (added > 0 && removed > 0) return `+${added} / -${removed} lines`;
  if (added > 0) return `+${added} ${added === 1 ? "line" : "lines"}`;
  if (removed > 0) return `-${removed} ${removed === 1 ? "line" : "lines"}`;
  return undefined;
}

function summarizeDiffLines(unifiedDiff: string): string | undefined {
  let added = 0;
  let removed = 0;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return formatDeltaLines(added, removed);
}

function summarizeEditLines(detail: Record<string, unknown>): string | undefined {
  const diff = typeof detail.unifiedDiff === "string" ? detail.unifiedDiff : undefined;
  if (diff) {
    const diffSummary = summarizeDiffLines(diff);
    if (diffSummary) return diffSummary;
  }
  const oldStr = typeof detail.oldString === "string" ? detail.oldString : undefined;
  const newStr = typeof detail.newString === "string" ? detail.newString : undefined;
  if (oldStr !== undefined || newStr !== undefined) {
    return formatDeltaLines(countLines(newStr ?? ""), countLines(oldStr ?? ""));
  }
  return undefined;
}

function summarizeUnknownFileLines(
  tool: string,
  obj: Record<string, unknown>,
  rawOutput: unknown,
): string | undefined {
  const lower = tool.toLowerCase();
  if (lower === "write" && typeof obj.content === "string") {
    const lines = countLines(obj.content);
    if (lines > 0) return formatLineCount(lines);
  }
  if (lower === "read") {
    if (typeof rawOutput === "string" && rawOutput.length > 0) {
      return formatLineCount(countLines(rawOutput));
    }
    const limit = asNumber(obj.limit);
    if (limit !== undefined && limit > 0) return formatLineCount(limit);
  }
  if (lower === "edit") {
    if (Array.isArray(obj.edits)) {
      let added = 0;
      let removed = 0;
      for (const entry of obj.edits) {
        if (!entry || typeof entry !== "object") continue;
        const item = entry as Record<string, unknown>;
        if (typeof item.newText === "string") added += countLines(item.newText);
        if (typeof item.oldText === "string") removed += countLines(item.oldText);
      }
      const summary = formatDeltaLines(added, removed);
      if (summary) return summary;
    }
    if (typeof obj.oldText === "string" || typeof obj.newText === "string") {
      return formatDeltaLines(
        countLines(typeof obj.newText === "string" ? obj.newText : ""),
        countLines(typeof obj.oldText === "string" ? obj.oldText : ""),
      );
    }
  }
  return undefined;
}

function summarizeUnknownInput(
  name: string,
  input: unknown,
  rawOutput?: unknown,
): { title: string; details?: string } {
  const tool = name.trim() || "tool";
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    const command = asString(obj.command);
    if (command) return { title: compactLine(`${tool}: ${command}`, MAX_TITLE_CHARS) };
    const path = asString(obj.path) ?? asString(obj.filePath) ?? asString(obj.file_path);
    if (path) {
      const lineSummary = summarizeUnknownFileLines(tool, obj, rawOutput);
      const base = `${tool} ${shortPath(path)}`;
      return {
        title: compactLine(lineSummary ? `${base} (${lineSummary})` : base, MAX_TITLE_CHARS),
      };
    }
    const query = asString(obj.query);
    if (query) return { title: compactLine(`${tool}: ${query}`, MAX_TITLE_CHARS) };
    const url = asString(obj.url);
    if (url) return { title: compactLine(`${tool}: ${url}`, MAX_TITLE_CHARS) };
    const action = asString(obj.action);
    const targetName = asString(obj.name) ?? asString(obj.skill_id) ?? asString(obj.target);
    if (action && targetName) {
      return { title: compactLine(`${tool} ${action}: ${targetName}`, MAX_TITLE_CHARS) };
    }
    if (action) return { title: compactLine(`${tool}: ${action}`, MAX_TITLE_CHARS) };
    if (targetName) return { title: compactLine(`${tool}: ${targetName}`, MAX_TITLE_CHARS) };
  }
  return { title: compactLine(`Run ${tool}`, MAX_TITLE_CHARS) };
}

function describeToolCall(item: {
  name?: string;
  status?: string;
  detail?: Record<string, unknown>;
  error?: unknown;
}): { title: string; details?: string; output?: string } {
  const name = asString(item.name) ?? "tool";
  const detail = item.detail && typeof item.detail === "object" ? item.detail : undefined;
  const detailType = asString(detail?.type);
  const status = mapToolStatus(item.status);
  let title = `Run ${name}`;
  let details: string | undefined;
  let output: string | undefined;

  if (detail && detailType === "shell") {
    const command = asString(detail.command);
    title = command
      ? compactLine(`Run command: ${command}`, MAX_TITLE_CHARS)
      : compactLine(`Run ${name}`, MAX_TITLE_CHARS);
    const exitCode = asNumber(detail.exitCode);
    if (status !== "in_progress" && exitCode !== undefined) {
      output = `exit code ${exitCode}`;
    }
  } else if (detail && detailType === "read") {
    const path = asString(detail.filePath);
    const base = path ? `Read ${shortPath(path)}` : "Read file";
    const content = typeof detail.content === "string" ? detail.content : undefined;
    const limit = asNumber(detail.limit);
    const lineCount =
      content && content.length > 0
        ? countLines(content)
        : limit !== undefined && limit > 0
          ? limit
          : undefined;
    title = compactLine(
      lineCount !== undefined ? `${base} (${formatLineCount(lineCount)})` : base,
      MAX_TITLE_CHARS,
    );
  } else if (detail && detailType === "edit") {
    const path = asString(detail.filePath);
    const base = path ? `Edit ${shortPath(path)}` : "Edit file";
    const lineSummary = summarizeEditLines(detail);
    title = compactLine(lineSummary ? `${base} (${lineSummary})` : base, MAX_TITLE_CHARS);
  } else if (detail && detailType === "write") {
    const path = asString(detail.filePath);
    const base = path ? `Write ${shortPath(path)}` : "Write file";
    const content = typeof detail.content === "string" ? detail.content : undefined;
    const lineCount = content && content.length > 0 ? countLines(content) : undefined;
    title = compactLine(
      lineCount !== undefined ? `${base} (${formatLineCount(lineCount)})` : base,
      MAX_TITLE_CHARS,
    );
  } else if (detail && detailType === "search") {
    const verb = asString(detail.toolName) ?? name;
    const query = asString(detail.query);
    title = query
      ? compactLine(`Search (${verb}): ${query}`, MAX_TITLE_CHARS)
      : compactLine(`Search (${verb})`, MAX_TITLE_CHARS);
    const numMatches = asNumber(detail.numMatches);
    const numFiles = asNumber(detail.numFiles);
    if (status !== "in_progress") {
      if (numMatches !== undefined && numFiles !== undefined) {
        output = `${numMatches} matches in ${numFiles} files`;
      } else if (numMatches !== undefined) {
        output = `${numMatches} matches`;
      } else if (numFiles !== undefined) {
        output = `${numFiles} files`;
      }
    }
  } else if (detail && detailType === "fetch") {
    const url = asString(detail.url);
    title = url ? compactLine(`Fetch ${url}`, MAX_TITLE_CHARS) : "Fetch URL";
    const code = asNumber(detail.code);
    if (status !== "in_progress" && code !== undefined) {
      output = `HTTP ${code}`;
    }
  } else if (detail && detailType === "sub_agent") {
    const subType = asString(detail.subAgentType);
    const description = asString(detail.description);
    const prefix = subType ? `Sub-agent (${subType})` : "Sub-agent";
    title = description
      ? compactLine(`${prefix}: ${description}`, MAX_TITLE_CHARS)
      : compactLine(prefix, MAX_TITLE_CHARS);
  } else if (detail && detailType === "worktree_setup") {
    const branch = asString(detail.branchName);
    title = branch ? compactLine(`Setup worktree: ${branch}`, MAX_TITLE_CHARS) : "Setup worktree";
  } else if (detail && detailType === "plan") {
    title = "Update plan";
  } else if (detail && detailType === "plain_text") {
    const label = asString(detail.label) ?? name;
    title = compactLine(label, MAX_TITLE_CHARS);
  } else if (detail && detailType === "unknown") {
    const summary = summarizeUnknownInput(name, detail.input, detail.output);
    title = summary.title;
    details = summary.details;
  } else {
    title = compactLine(`Run ${name}`, MAX_TITLE_CHARS);
  }

  if (status === "error") {
    const err = errorSummary(item.error);
    if (err) output = output ? compactLine(`${output} — ${err}`, MAX_DETAIL_CHARS) : err;
    else if (item.status === "canceled" && !output) output = "canceled";
  }

  return {
    title,
    ...(details ? { details: compactLine(details, MAX_DETAIL_CHARS) } : {}),
    ...(output ? { output: compactLine(output, MAX_DETAIL_CHARS) } : {}),
  };
}

export function collectTaskSteps(
  entries: StageEntry[],
  options: { identity?: string; mode?: "identity" | "after" } = {},
): TaskStepSnapshot | null {
  const mode = options.mode ?? "identity";
  const identity = options.identity;
  let originSeen = mode === "after";
  let turnId: string | undefined;
  const stepsById = new Map<string, TrackedTaskStep>();
  const stageEndSeqs = new Map<string, number>();
  let openReasoningId: string | null = null;
  let activity: string | undefined;
  let generatingReply = false;

  const closeReasoning = () => {
    if (!openReasoningId) return;
    const step = stepsById.get(openReasoningId);
    if (step && step.status === "in_progress") {
      step.status = "complete";
    }
    openReasoningId = null;
  };

  for (const entry of entries) {
    const item = entry.item as Record<string, unknown> | null;
    if (!item || typeof item !== "object") continue;
    const type = asString(item.type);
    if (!type) continue;

    if (type === "user_message") {
      if (mode === "after") return null;
      const msgId = asString(item.messageId);
      const clientMsgId = asString(item.clientMessageId);
      if (originSeen || !identity || (msgId !== identity && clientMsgId !== identity)) return null;
      originSeen = true;
      turnId = entry.turnId;
      continue;
    }
    if (!originSeen) continue;
    // The notification starts a separate wakeup. Keep this turn's steps.
    if (type === "tool_call" && item.name === "background-task-notification") break;
    if (turnId && entry.turnId && entry.turnId !== turnId) return null;

    if (type === "reasoning") {
      const id = `reasoning:${entry.seqStart}`;
      if (openReasoningId && openReasoningId !== id) closeReasoning();
      if (!stepsById.has(id)) {
        stepsById.set(id, {
          id,
          title: "Thinking",
          status: "in_progress",
          seqStart: entry.seqStart,
          kind: "reasoning",
        });
      }
      openReasoningId = id;
      generatingReply = false;
      activity = "Thinking...";
      continue;
    }

    if (type === "tool_call") {
      closeReasoning();
      const callId = asString(item.callId) ?? String(entry.seqStart);
      const id = `tool:${sanitizeId(callId)}`;
      const status = mapToolStatus(item.status);
      const described = describeToolCall(item as Parameters<typeof describeToolCall>[0]);
      const existing = stepsById.get(id);
      stepsById.set(id, {
        id,
        title: described.title,
        status,
        ...(described.details ? { details: described.details } : {}),
        ...(described.output ? { output: described.output } : {}),
        seqStart: existing ? Math.min(existing.seqStart, entry.seqStart) : entry.seqStart,
        kind: "tool",
      });
      generatingReply = false;
      activity = status === "in_progress" ? `${described.title}...` : `Completed ${described.title}`;
      continue;
    }

    if (type === "compaction") {
      closeReasoning();
      const id = `compaction:${entry.seqStart}`;
      const status: TaskStepStatus = item.status === "loading" ? "in_progress" : "complete";
      stepsById.set(id, {
        id,
        title: "Compact context",
        status,
        seqStart: entry.seqStart,
        kind: "compaction",
      });
      generatingReply = false;
      activity = status === "in_progress" ? "Compacting context..." : "Context compacted";
      continue;
    }

    if (type === "todo" && Array.isArray(item.items)) {
      closeReasoning();
      for (const [index, rawTodo] of item.items.entries()) {
        if (!rawTodo || typeof rawTodo !== "object") continue;
        const todo = rawTodo as Record<string, unknown>;
        const completed = todo.completed === true || todo.status === "completed";
        const inProgress = !completed && todo.status === "in_progress";
        if (!completed && !inProgress) continue;
        const label =
          (inProgress ? asString(todo.activeForm) : undefined) ??
          asString(todo.text);
        if (!label) continue;
        const rawTodoId = asString(todo.id) ?? String(index);
        const id = `todo:${sanitizeId(rawTodoId)}`;
        const existing = stepsById.get(id);
        stepsById.set(id, {
          id,
          title: compactLine(label, MAX_TITLE_CHARS),
          status: completed ? "complete" : "in_progress",
          seqStart: existing ? Math.min(existing.seqStart, entry.seqStart) : entry.seqStart,
          kind: "todo",
        });
      }
      generatingReply = false;
      activity = "Updating plan...";
      continue;
    }

    if (type === "assistant_message") {
      const text = asString(item.text);
      const messageId = asString(item.messageId);
      if (text && messageId) {
        closeReasoning();
        const prevEnd = stageEndSeqs.get(messageId) ?? 0;
        stageEndSeqs.set(messageId, Math.max(prevEnd, entry.seqEnd));
        generatingReply = true;
        activity = "Generating reply...";
      }
    }
  }

  if (!originSeen) return null;
  const steps = [...stepsById.values()].sort((a, b) => a.seqStart - b.seqStart);
  return { steps, stageEndSeqs, activity, generatingReply };
}

/** Render only bounded, structured terminal metadata, not the notification's
 * raw prompt, stdout, filesystem path or delegate answer. */
export function describeBackgroundWakeup(wakeup: BackgroundWakeup): TaskStepUpdate {
  const status = wakeup.task.status;
  const outcome = status === "failed" ? "failed"
    : status === "killed" ? "stopped"
    : status === "canceled" ? "canceled"
    : status === "completed" ? "completed" : "finished";
  const name = asString(wakeup.task.name);
  const title = compactLine(
    name ? `Background task ${outcome}: ${name}` : `Background task ${outcome}`,
    MAX_TITLE_CHARS,
  );
  const exitCode = asNumber(wakeup.task.exitCode);
  return {
    id: `background:${sanitizeId(wakeup.task.id)}`,
    title,
    status: wakeup.toolStatus === "failed" || wakeup.toolStatus === "canceled"
      || outcome === "failed" || outcome === "stopped" || outcome === "canceled" ? "error" : "complete",
    ...(exitCode !== undefined && { output: `exit code ${exitCode}` }),
  };
}

export function sliceStepsForWindow(
  steps: readonly TrackedTaskStep[],
  minSeqExclusive: number,
  maxSeqInclusive?: number,
): TaskStepUpdate[] {
  return steps
    .filter((step) => {
      if (step.seqStart <= minSeqExclusive) return false;
      if (maxSeqInclusive !== undefined && step.seqStart > maxSeqInclusive) return false;
      return true;
    })
    .map(({ id, title, status, details, output }) => ({
      id,
      title,
      status,
      ...(details ? { details } : {}),
      ...(output ? { output } : {}),
    }));
}

export function finalizeSteps(
  tasks: readonly TaskStepUpdate[],
  outcome: "complete" | "error",
): TaskStepUpdate[] {
  return tasks.map((task) => ({
    ...task,
    status: task.status === "in_progress" ? outcome : task.status,
  }));
}

export function formatPlanTitle(params: {
  phase: "working" | "completed" | "failed" | "timeout" | "stopped";
  tasks: readonly TaskStepUpdate[];
  elapsedSeconds: number;
  generatingReply?: boolean;
}): string {
  const elapsed = `${Math.max(1, Math.round(params.elapsedSeconds))}s`;
  const total = params.tasks.length;
  const done = params.tasks.filter((task) => task.status === "complete").length;
  const failed = params.tasks.filter((task) => task.status === "error").length;

  if (params.phase === "completed") {
    if (total === 0) return `Completed · ${elapsed}`;
    const noun = total === 1 ? "step" : "steps";
    if (failed > 0) return `Completed ${total} ${noun} (${failed} failed) · ${elapsed}`;
    return `Completed ${total} ${noun} · ${elapsed}`;
  }
  if (params.phase === "failed") {
    return total > 0 ? `Failed (${done}/${total}) · ${elapsed}` : `Failed · ${elapsed}`;
  }
  if (params.phase === "timeout") {
    return `Timed out; continuing in background · ${elapsed}`;
  }
  if (params.phase === "stopped") {
    return `Stopped · ${elapsed}`;
  }

  // phase === "working"
  if (total === 0) {
    return params.generatingReply ? `Generating reply... · ${elapsed}` : `Working... · ${elapsed}`;
  }
  const hasRunning = params.tasks.some((task) => task.status === "in_progress");
  if (!hasRunning && params.generatingReply) {
    return `Generating reply... (${total} ${total === 1 ? "step" : "steps"}) · ${elapsed}`;
  }
  if (total === 1 && params.tasks[0]?.title === "Thinking" && hasRunning) {
    return `Thinking... · ${elapsed}`;
  }
  return `Working (${done + failed}/${total}) · ${elapsed}`;
}
