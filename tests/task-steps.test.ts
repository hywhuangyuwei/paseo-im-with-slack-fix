import assert from "node:assert/strict";
import { test } from "node:test";
import type { StageEntry } from "../server/staged-replies.ts";
import {
  collectTaskSteps,
  finalizeSteps,
  formatPlanTitle,
  shortPath,
  sliceStepsForWindow,
} from "../server/task-steps.ts";

const row = (seq: number, item: object, seqEnd = seq, turnId = "turn-1"): StageEntry => ({
  seqStart: seq,
  seqEnd,
  turnId,
  item,
});
const origin = row(1, { type: "user_message", messageId: "origin" });

test("collectTaskSteps: maps typed tool details in concise native English without leaking raw content", () => {
  const entries: StageEntry[] = [
    origin,
    row(2, { type: "reasoning", text: "sensitive chain of thought" }),
    row(3, {
      type: "tool_call",
      callId: "c1",
      name: "read",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "/example/workspace/project/server/bridge.ts",
        offset: 10,
        limit: 50,
        content: "SECRET_FILE_BODY_SHOULD_NOT_APPEAR\nline 2\nline 3\n",
      },
    }),
    row(4, {
      type: "tool_call",
      callId: "c2",
      name: "bash",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "npm run typecheck && npm test",
        exitCode: 0,
        output: "RAW_STDOUT_SHOULD_NOT_APPEAR",
      },
    }),
    row(5, {
      type: "tool_call",
      callId: "c3",
      name: "edit",
      status: "completed",
      error: null,
      detail: {
        type: "edit",
        filePath: "server/progress.ts",
        oldString: "SECRET_OLD",
        newString: "SECRET_NEW\nadded line",
      },
    }),
    row(6, {
      type: "tool_call",
      callId: "c4",
      name: "search",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        toolName: "grep",
        query: "chat.startStream",
        numMatches: 4,
        numFiles: 2,
      },
    }),
    row(7, {
      type: "tool_call",
      callId: "c5",
      name: "fetch",
      status: "failed",
      error: { message: "HTTP 503 upstream timeout" },
      detail: { type: "fetch", url: "https://example.com/docs", code: 503 },
    }),
    row(8, {
      type: "tool_call",
      callId: "c6",
      name: "memory_search",
      status: "running",
      error: null,
      detail: { type: "unknown", input: { query: "paseo slack" }, output: null },
    }),
    row(9, {
      type: "tool_call",
      callId: "c7",
      name: "write",
      status: "completed",
      error: null,
      detail: {
        type: "write",
        filePath: "server/new-file.ts",
        content: "a\nb\nc\nd\n",
      },
    }),
  ];

  const snapshot = collectTaskSteps(entries, { identity: "origin" });
  assert.ok(snapshot);
  assert.equal(snapshot.steps.length, 8);

  // Reasoning automatically closes once the next tool starts.
  assert.deepEqual(
    { id: snapshot.steps[0]!.id, title: snapshot.steps[0]!.title, status: snapshot.steps[0]!.status },
    { id: "reasoning:2", title: "Thinking", status: "complete" },
  );
  assert.equal(snapshot.steps[1]!.title, "Read …/project/server/bridge.ts (3 lines)");
  assert.equal(snapshot.steps[1]!.details, undefined);
  assert.equal(snapshot.steps[1]!.status, "complete");

  assert.equal(snapshot.steps[2]!.title, "Run command: npm run typecheck && npm test");
  assert.equal(snapshot.steps[2]!.output, "exit code 0");

  assert.equal(snapshot.steps[3]!.title, "Edit server/progress.ts (+2 / -1 lines)");

  assert.equal(snapshot.steps[4]!.title, "Search (grep): chat.startStream");
  assert.equal(snapshot.steps[4]!.output, "4 matches in 2 files");

  assert.equal(snapshot.steps[5]!.title, "Fetch https://example.com/docs");
  assert.equal(snapshot.steps[5]!.status, "error");
  assert.match(snapshot.steps[5]!.output ?? "", /HTTP 503.*upstream timeout/);

  assert.equal(snapshot.steps[6]!.title, "memory_search: paseo slack");
  assert.equal(snapshot.steps[6]!.status, "in_progress");

  assert.equal(snapshot.steps[7]!.title, "Write server/new-file.ts (4 lines)");

  const serialized = JSON.stringify(snapshot.steps);
  assert.ok(!serialized.includes("SECRET_FILE_BODY"));
  assert.ok(!serialized.includes("RAW_STDOUT"));
  assert.ok(!serialized.includes("SECRET_OLD"));
  assert.ok(!serialized.includes("sensitive chain"));
});

test("collectTaskSteps: shows line counts for edit unifiedDiff and unknown-detail file tools", () => {
  const entries: StageEntry[] = [
    origin,
    row(2, {
      type: "tool_call",
      callId: "u1",
      name: "read",
      status: "running",
      error: null,
      detail: { type: "read", filePath: "a.ts", offset: 100, limit: 80 },
    }),
    row(3, {
      type: "tool_call",
      callId: "u2",
      name: "edit",
      status: "completed",
      error: null,
      detail: {
        type: "edit",
        filePath: "b.ts",
        unifiedDiff: "--- a/b.ts\n+++ b/b.ts\n@@ -1,2 +1,3 @@\n keep\n-old\n+new1\n+new2\n",
      },
    }),
    row(4, {
      type: "tool_call",
      callId: "u3",
      name: "edit",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { path: "c.ts", edits: [{ oldText: "x\ny", newText: "z" }] },
        output: null,
      },
    }),
    row(5, {
      type: "tool_call",
      callId: "u4",
      name: "write",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { path: "d.ts", content: "only one line" },
        output: null,
      },
    }),
  ];
  const snapshot = collectTaskSteps(entries, { identity: "origin" });
  assert.ok(snapshot);
  assert.deepEqual(
    snapshot.steps.map((s) => s.title),
    [
      "Read a.ts (80 lines)",
      "Edit b.ts (+2 / -1 lines)",
      "edit c.ts (+1 / -2 lines)",
      "write d.ts (1 line)",
    ],
  );
});

test("collectTaskSteps: handles compaction, todo (skipping pending), and assistant stageEndSeqs", () => {
  const entries: StageEntry[] = [
    origin,
    row(2, { type: "compaction", status: "loading" }),
    row(3, {
      type: "todo",
      items: [
        { id: "t1", text: "Inspect codebase", completed: true, status: "completed" },
        { id: "t2", text: "Implement plan stream", activeForm: "Implementing plan stream", completed: false, status: "in_progress" },
        { id: "t3", text: "Run tests later", completed: false, status: "pending" },
      ],
    }),
    row(4, { type: "assistant_message", messageId: "stage-1", text: "阶段一" }, 5),
    row(6, { type: "tool_call", callId: "after-stage", name: "bash", status: "running", detail: { type: "shell", command: "npm test" } }),
  ];

  const snapshot = collectTaskSteps(entries, { identity: "origin" });
  assert.ok(snapshot);
  assert.equal(snapshot.stageEndSeqs.get("stage-1"), 5);
  assert.deepEqual(
    snapshot.steps.map((s) => ({ id: s.id, title: s.title, status: s.status })),
    [
      { id: "compaction:2", title: "Compact context", status: "in_progress" },
      { id: "todo:t1", title: "Inspect codebase", status: "complete" },
      { id: "todo:t2", title: "Implementing plan stream", status: "in_progress" },
      { id: "tool:after-stage", title: "Run command: npm test", status: "in_progress" },
    ],
  );

  // Window slicing cleanly partitions steps before and after stage-1 (seqEnd=5).
  const beforeStage = sliceStepsForWindow(snapshot.steps, 0, 5);
  assert.deepEqual(beforeStage.map((s) => s.id), ["compaction:2", "todo:t1", "todo:t2"]);
  const afterStage = sliceStepsForWindow(snapshot.steps, 5);
  assert.deepEqual(afterStage.map((s) => s.id), ["tool:after-stage"]);
});

test("collectTaskSteps: enforces identity/turn isolation and supports after mode for handoff", () => {
  assert.equal(
    collectTaskSteps([row(2, { type: "tool_call", callId: "c1", name: "bash", status: "running" })], {
      identity: "origin",
    }),
    null,
  );
  assert.equal(
    collectTaskSteps([origin, row(2, { type: "user_message", messageId: "other" })], { identity: "origin" }),
    null,
  );
  const beforeWakeup = collectTaskSteps([
    origin,
    row(2, { type: "tool_call", name: "bash", callId: "original", status: "completed" }),
    row(3, { type: "tool_call", name: "background-task-notification", status: "completed" }),
    row(4, { type: "tool_call", name: "bash", callId: "wakeup", status: "completed" }),
  ], { identity: "origin" });
  assert.deepEqual(beforeWakeup?.steps.map((step) => step.id), ["tool:original"]);
  assert.equal(
    collectTaskSteps([origin, row(2, { type: "tool_call", callId: "c1", name: "bash", status: "running" }, 2, "turn-2")], {
      identity: "origin",
    }),
    null,
  );

  // Handoff ("after") mode collects mid-turn steps without an IM user_message.
  const handoff = collectTaskSteps(
    [row(10, { type: "tool_call", callId: "h1", name: "bash", status: "running", detail: { type: "shell", command: "ls" } })],
    { mode: "after" },
  );
  assert.ok(handoff);
  assert.equal(handoff.steps.length, 1);
  assert.equal(handoff.steps[0]!.title, "Run command: ls");
});

test("finalizeSteps, formatPlanTitle, and shortPath", () => {
  assert.equal(shortPath("server/bridge.ts"), "server/bridge.ts");
  assert.equal(shortPath("/a/b/c/d/e.ts"), "…/c/d/e.ts");

  const running = [
    { id: "1", title: "Read a.ts", status: "complete" as const },
    { id: "2", title: "Run npm test", status: "in_progress" as const },
  ];
  assert.deepEqual(
    finalizeSteps(running, "complete").map((s) => s.status),
    ["complete", "complete"],
  );
  assert.deepEqual(
    finalizeSteps(running, "error").map((s) => s.status),
    ["complete", "error"],
  );

  assert.equal(formatPlanTitle({ phase: "working", tasks: [], elapsedSeconds: 3 }), "Working... · 3s");
  assert.equal(formatPlanTitle({ phase: "working", tasks: running, elapsedSeconds: 6 }), "Working (1/2) · 6s");
  assert.equal(
    formatPlanTitle({ phase: "completed", tasks: finalizeSteps(running, "complete"), elapsedSeconds: 9 }),
    "Completed 2 steps · 9s",
  );
  assert.equal(
    formatPlanTitle({ phase: "completed", tasks: finalizeSteps(running, "error"), elapsedSeconds: 9 }),
    "Completed 2 steps (1 failed) · 9s",
  );
  assert.equal(
    formatPlanTitle({ phase: "failed", tasks: finalizeSteps(running, "error"), elapsedSeconds: 12 }),
    "Failed (1/2) · 12s",
  );
  assert.equal(
    formatPlanTitle({ phase: "timeout", tasks: running, elapsedSeconds: 300 }),
    "Timed out; continuing in background · 300s",
  );
});
