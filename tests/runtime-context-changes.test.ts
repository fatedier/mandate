import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  WakeRuntimeContext,
  COMPACT_CONTEXT_MODE,
  LINE_DELTA_MAX_STREAK,
  SECTIONS_CONTEXT_MODE,
  applySelfWritePatch,
  buildSectionLineDelta,
  readPersistedRuntimeSections,
  selfWrittenSectionKeysForCall,
  type RuntimeContextOutput,
  type RuntimeContextSection
} from "../src/server/modules/agent/wake-runtime-context.js";
import { packMessagesToContentBlocks } from "../src/server/modules/acp/acp-turn-helpers.js";
import { answersMetadata } from "../src/shared/questions.js";
import { freshStoresEnv, withTempDataDir, type StoresEnv } from "./helpers/fixtures.js";
import { personalAgentDir } from "../src/server/platform/fs/resources.js";
let env: StoresEnv | null = null;
afterEach(() => {
  env?.cleanup();
  env = null;
});

function makeSections(opts: {
  threads?: string[];
  waiting?: string[];
  notes?: string;
}): RuntimeContextSection[] {
  const out: RuntimeContextSection[] = [];
  if (opts.threads && opts.threads.length > 0) {
    out.push({ key: "threads", heading: "## Threads", body: opts.threads.map((t) => `- ${t}`).join("\n") });
  }
  if (opts.waiting && opts.waiting.length > 0) {
    out.push({ key: "waiting", heading: "## Waiting on the user", body: opts.waiting.map((w) => `- ${w}`).join("\n") });
  }
  if (opts.notes?.trim()) {
    out.push({ key: "notes", heading: "## Your notes", body: opts.notes.trim() });
  }
  return out;
}

function setup(
  changesOnly: (threadId: string) => boolean,
  initial: { context?: string; tasks?: string; state?: RuntimeContextOutput } = {}
) {
  env = freshStoresEnv("md-runtime-context-sections-");
  const e = env;
  let state: RuntimeContextOutput = initial.state ?? makeSections({
    threads: ["Docs overhaul · working", "Release dates · idle"],
    notes: "### Reporting\nApproved:\n- keep stable"
  });
  const context = new WakeRuntimeContext({
    agentStore: e.agentStore,
    buildSystemPrompt: () => "SYSTEM",
    buildRuntimeContext: () => state,
    contextChangesOnly: changesOnly,
    ...(initial.context ? { buildInitialContext: () => initial.context! } : {}),
    ...(initial.tasks ? { buildTasksContext: () => initial.tasks! } : {})
  });
  const thread = e.agentStore.getOrCreatePersonalThread();
  const wake = async (threadId = thread.id) => {
    const w = e.agentStore.createWake({ threadId, reason: "user", triggerMessageId: null });
    context.begin(w.id);
    await context.ensurePromptContextMessages(threadId, w.id);
    context.end(w.id);
  };
  const messages = (threadId = thread.id) => e.agentStore.getActiveMessages(threadId)
    .filter((m) => m.source === "runtime-context");
  const metadataAt = (index: number, threadId = thread.id) => {
    const content = messages(threadId)[index]?.content;
    return content?.type === "text" ? content.metadata : undefined;
  };
  const contexts = (threadId = thread.id) => messages(threadId)
    .map((m) => (m.content.type === "text" ? m.content.text : ""));
  return { e, thread, wake, messages, metadataAt, contexts, set: (next: RuntimeContextOutput) => { state = next; } };
}

test("a window whose last context was written by an older version (no runtimeSectionHashes) upgrades cleanly by refreshing initial_context", async () => {
  const s = setup(() => true, {
    context: "## Identity\n\n- Name: Jarvis\n- Working directory: /srv/personal",
    state: makeSections({
      threads: ["Docs overhaul · working"],
      notes: "- old note"
    })
  });
  s.e.agentStore.appendMessage({
    threadId: s.thread.id,
    role: "user",
    source: "runtime-context",
    content: {
      type: "text",
      text: "[initial_context]\nBaseline.\n\nYour name: Jarvis\nYour working directory: /srv/personal\n\n## Threads\n- Docs overhaul · working",
      metadata: {
        runtimeContextKind: "initial",
        runtimeStateHash: "legacy-hash",
        runtimeStateBody: "Your name: Jarvis\nYour working directory: /srv/personal\n\n## Threads\n- Docs overhaul · working"
      }
    }
  });
  await s.wake();
  expect(s.metadataAt(1)?.runtimeContextKind).toBe("initial");
  expect(s.metadataAt(1)?.runtimeContextMode).toBe(COMPACT_CONTEXT_MODE);
  expect(s.contexts()[1]).toStartWith("[initial_context]\n\n## Identity\n\n- Name: Jarvis\n- Working directory: /srv/personal");
  expect(s.contexts()[1]).toContain("## Threads\n- Docs overhaul · working");
  expect(s.contexts()[1]).toContain("## Your notes\n- old note");

  // Next change uses per-section mode and omits unchanged notes.
  s.set(makeSections({
    threads: ["Docs overhaul · idle"],
    notes: "- old note"
  }));
  await s.wake();
  expect(s.metadataAt(2)?.runtimeContextMode).toBe(SECTIONS_CONTEXT_MODE);
  expect(s.contexts()[2]).toBe("<runtime_state>\n## Threads\n- Docs overhaul · idle\n</runtime_state>");
});

test("buildSectionLineDelta emits subheading-scoped -/+ diffs for large notes/tasks and falls back for short or broad rewrites", () => {
  const stableLines = Array.from({ length: 14 }, (_, i) => `- task_${i} · in review · details ${"x".repeat(40)}`);
  const prevNotes = [
    "## Duty watches",
    ...stableLines.slice(0, 7),
    "",
    "## Development",
    ...stableLines.slice(7, 13),
    "- active item · stage: dev · status: running tests",
    "",
    "## Follow-ups",
    stableLines[13]!
  ].join("\n");
  const nextNotes = prevNotes.replace(
    "- active item · stage: dev · status: running tests",
    "- active item · stage: review · status: MR ready"
  );

  const delta = buildSectionLineDelta(prevNotes, nextNotes);
  expect(delta).not.toBeNull();
  expect(delta).toBe([
    "[## Development]",
    "-- active item · stage: dev · status: running tests",
    "+- active item · stage: review · status: MR ready"
  ].join("\n"));
  expect(delta!.length).toBeLessThan(nextNotes.length * 0.25);

  // Short sections stay full replacements.
  expect(buildSectionLineDelta("- Alpha · working\n- Beta · idle", "- Alpha · idle\n- Beta · idle")).toBeNull();

  // Broad rewrites (>= 60% of section length) fall back to full replacement.
  const rewritten = Array.from({ length: 14 }, (_, i) => `- rewritten_${i} · done · payload ${"y".repeat(40)}`).join("\n");
  expect(buildSectionLineDelta(prevNotes, rewritten)).toBeNull();
});

test("selfWrittenSectionKeysForCall verifies owning notes path and never classifies bash commands as notes writes", () => {
  const owningNotes = "/data/personal-agent/notes/index.md";
  expect([...selfWrittenSectionKeysForCall({ toolName: "edit", args: { path: "/data/personal-agent/notes/matter-a.md" } }, { notesIndexPath: owningNotes }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "edit", args: { path: "/other-project/notes/index.md", oldString: "a", newString: "b" } }, { notesIndexPath: owningNotes }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "write", args: { path: `${owningNotes} `, content: "other" } }, { notesIndexPath: owningNotes }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "edit", args: { path: owningNotes } }, { notesIndexPath: null }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "bash", args: { command: "cat /project/docs/index.md" } }, { notesIndexPath: owningNotes }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "task_board", args: { action: "list" } }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "task_board", args: { action: "read", taskId: "tsk_1" } }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "calendar", args: { action: "read", id: "cal_1" } }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "threads", args: { action: "list" } }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "threads", args: { action: "read", threadId: "thr_1" } }).keys]).toEqual([]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "threads", args: { action: "archive", threadId: "thr_1" } }).keys]).toEqual([]);

  const editNotes = selfWrittenSectionKeysForCall({ toolName: "edit", args: { path: owningNotes, oldString: "a", newString: "b" } }, { notesIndexPath: owningNotes });
  expect([...editNotes.keys]).toEqual(["notes"]);
  expect(editNotes.fullOverwrite).toBe(false);

  const writeNotes = selfWrittenSectionKeysForCall({ toolName: "write", args: { path: owningNotes, content: "# Notes" } }, { notesIndexPath: owningNotes });
  expect([...writeNotes.keys]).toEqual(["notes"]);
  expect(writeNotes.fullOverwrite).toBe(true);

  expect([...selfWrittenSectionKeysForCall({ toolName: "task_board", args: { action: "set_status", taskId: "tsk_1", status: "in review", note: "ready" } }).keys]).toEqual(["tasks"]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "threads", args: { action: "send", threadId: "thr_1", text: "hi" } }).keys]).toEqual(["threads", "waits"]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "threads", args: { action: "send", threadId: "thr_1", taskId: "tsk_1", text: "go" } }).keys]).toEqual(["threads", "waits", "tasks"]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "threads", args: { action: "await_stop", threadId: "thr_1" } }).keys]).toEqual(["waits"]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "threads", args: { action: "rename", threadId: "thr_1", title: "New" } }).keys]).toEqual(["threads"]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "questions", args: { action: "ask", question: "Ship?" } }).keys]).toEqual(["questions", "open-questions"]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "questions", args: { action: "withdraw", questionId: "q_1" } }).keys]).toEqual(["questions", "open-questions"]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "sticky_notes", args: { action: "add", title: "Review PR", body: "Ready", kind: "review" } }).keys]).toEqual(["sticky-notes"]);
  expect([...selfWrittenSectionKeysForCall({ toolName: "calendar", args: { action: "add", title: "Release", at: "2026-12-16 10:00" } }).keys]).toEqual(["calendar"]);
});

test("applySelfWritePatch preserves concurrent external edits in the same section and refuses conflicting overlaps", () => {
  // Agent updates Task A while user concurrently updates Task B.
  const base = "- tsk_A · Alpha · todo\n- tsk_B · Beta · todo";
  const pre = "- tsk_A · Alpha · todo\n- tsk_B · Beta · in review";
  const post = "- tsk_A · Alpha · in progress\n- tsk_B · Beta · in review";
  expect(applySelfWritePatch(base, pre, post)).toEqual({
    ok: true,
    value: "- tsk_A · Alpha · in progress\n- tsk_B · Beta · todo"
  });

  // User marks Sticky Note B done while agent adds Sticky Note A.
  const snBase = "- sn_0 · Existing\n- sn_B · Check build";
  const snPre = "- sn_0 · Existing\n\nDone recently:\n- sn_B · Check build (done)";
  const snPost = "- sn_0 · Existing\n- sn_A · Review PR\n\nDone recently:\n- sn_B · Check build (done)";
  expect(applySelfWritePatch(snBase, snPre, snPost)).toEqual({
    ok: true,
    value: "- sn_0 · Existing\n- sn_A · Review PR\n- sn_B · Check build"
  });

  // Conflicting edit to the exact same line conservatively refuses so user edit is never swallowed.
  expect(applySelfWritePatch(
    "- tsk_A · Alpha · todo",
    "- tsk_A · User renamed · todo",
    "- tsk_A · User renamed · in progress"
  )).toEqual({ ok: false });

  // No-op call absorbs nothing.
  expect(applySelfWritePatch(base, pre, pre)).toEqual({ ok: true, value: base });
});

test("self-written notes, tasks, and sticky-notes advance the baseline without next-wake echo, while concurrent and later external edits still surface", async () => {
  const makeNotes = (line: string) => [
    "#### Duty watches",
    ...Array.from({ length: 8 }, (_, i) => `- watch_${i} · ok · ${"a".repeat(55)}`),
    "",
    "#### Development",
    ...Array.from({ length: 6 }, (_, i) => `- matter_${i} · active · ${"b".repeat(55)}`),
    `- target · ${line}`
  ].join("\n");

  env = freshStoresEnv("md-runtime-context-self-write-");
  const e = env;
  const owningNotesPath = "/tmp/personal/notes/index.md";
  let state: RuntimeContextSection[] = [
    { key: "threads", heading: "## Threads", body: "- Alpha · working" },
    { key: "tasks", heading: "## Tasks", body: "- tsk_1 · Ship v1 · todo\n- tsk_2 · User task · todo" },
    { key: "sticky-notes", heading: "## Sticky notes", body: "- sn_1 · Check logs" },
    { key: "notes", heading: "## Your notes", body: makeNotes("v0") }
  ];
  const makeContext = () => new WakeRuntimeContext({
    agentStore: e.agentStore,
    buildSystemPrompt: () => "SYSTEM",
    buildRuntimeContext: () => state,
    contextChangesOnly: () => true,
    notesIndexPathForThread: () => owningNotesPath
  });
  let context = makeContext();
  const thread = e.agentStore.getOrCreatePersonalThread();
  const runtimeMessages = () => e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context");
  const runtimeTexts = () => runtimeMessages().map((m) => (m.content.type === "text" ? m.content.text : ""));

  // Initial wake captures v0.
  const w0 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w0.id);
  await context.ensurePromptContextMessages(thread.id, w0.id);
  await context.recordSelfWriteBaseline(thread.id, w0.id);
  context.end(w0.id);
  expect(runtimeTexts()).toHaveLength(1);

  // Across LINE_DELTA_MAX_STREAK + 3 self-edit wakes (touching notes, tasks, sticky-notes),
  // ZERO echo <runtime_state> messages are appended and no full re-anchor is triggered.
  for (let i = 1; i <= LINE_DELTA_MAX_STREAK + 3; i++) {
    const w = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    context.begin(w.id);
    await context.ensurePromptContextMessages(thread.id, w.id);
    const prevTag = i === 1 ? "v0" : `self-${i - 1}`;
    await context.observeToolCall(
      thread.id, w.id,
      { toolName: "edit", args: { path: owningNotesPath, oldString: `- target · ${prevTag}`, newString: `- target · self-${i}` } },
      async () => {
        state = state.map((s) => (s.key === "notes" ? { ...s, body: makeNotes(`self-${i}`) } : s));
        return { result: "ok" };
      }
    );
    await context.observeToolCall(
      thread.id, w.id,
      { toolName: "task_board", args: { action: "set_status", taskId: "tsk_1", status: "in progress", note: "go" } },
      async () => {
        state = state.map((s) => (s.key === "tasks" ? { ...s, body: `- tsk_1 · Ship v1 · step ${i}\n- tsk_2 · User task · todo` } : s));
        return { result: "ok" };
      }
    );
    await context.observeToolCall(
      thread.id, w.id,
      { toolName: "sticky_notes", args: { action: "update", noteId: "sn_1", body: "updated" } },
      async () => {
        state = state.map((s) => (s.key === "sticky-notes" ? { ...s, body: `- sn_1 · Check logs rev ${i}` } : s));
        return { result: "ok" };
      }
    );
    await context.recordSelfWriteBaseline(thread.id, w.id);
    context.end(w.id);
  }
  expect(runtimeTexts()).toHaveLength(1);

  // Restart simulation: a brand-new WakeRuntimeContext reads the persisted baseline from SQLite.
  context = makeContext();
  const wAfterRestart = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(wAfterRestart.id);
  await context.ensurePromptContextMessages(thread.id, wAfterRestart.id);
  context.end(wAfterRestart.id);
  expect(runtimeTexts()).toHaveLength(1);

  // Concurrent external edit in the SAME section (Tasks): user edits tsk_2 during a wake where
  // agent updates tsk_1 -> next wake MUST surface tsk_2 while suppressing tsk_1!
  const wConcurrent = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(wConcurrent.id);
  await context.ensurePromptContextMessages(thread.id, wConcurrent.id);
  // External user edit to tsk_2 arrives before agent's task_board call.
  state = state.map((s) => (s.key === "tasks"
    ? { ...s, body: `- tsk_1 · Ship v1 · step ${LINE_DELTA_MAX_STREAK + 3}\n- tsk_2 · User task · in review` }
    : s));
  await context.observeToolCall(
    thread.id, wConcurrent.id,
    { toolName: "task_board", args: { action: "set_status", taskId: "tsk_1", status: "in review", note: "done" } },
    async () => {
      state = state.map((s) => (s.key === "tasks"
        ? { ...s, body: "- tsk_1 · Ship v1 · in review\n- tsk_2 · User task · in review" }
        : s));
      return { result: "ok" };
    }
  );
  await context.recordSelfWriteBaseline(thread.id, wConcurrent.id);
  context.end(wConcurrent.id);

  // Next wake emits ## Tasks because tsk_2 changed externally!
  const wAfterConcurrent = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(wAfterConcurrent.id);
  await context.ensurePromptContextMessages(thread.id, wAfterConcurrent.id);
  context.end(wAfterConcurrent.id);
  expect(runtimeTexts()).toHaveLength(2);
  expect(runtimeTexts()[1]).toContain("## Tasks");
  expect(runtimeTexts()[1]).toContain("- tsk_2 · User task · in review");
  expect(runtimeTexts()[1]).not.toContain("## Your notes");

  // External edit to notes after self-edits: diffs against `self-11` (post-write), NOT `v0`!
  const lastSelf = `self-${LINE_DELTA_MAX_STREAK + 3}`;
  state = state.map((s) => (s.key === "notes" ? { ...s, body: makeNotes("external-edit") } : s));
  const wExt = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(wExt.id);
  await context.ensurePromptContextMessages(thread.id, wExt.id);
  context.end(wExt.id);
  expect(runtimeTexts()).toHaveLength(3);
  expect(runtimeTexts()[2]).toBe([
    "<runtime_state>",
    "## Your notes (changes)",
    "[#### Development]",
    `-- target · ${lastSelf}`,
    "+- target · external-edit",
    "</runtime_state>"
  ].join("\n"));

  // Next self-write changes notes to `self-temp`, then an external actor reverts it back to
  // `external-edit` (matching latest runtime-context's hash): MUST still emit the revert!
  const wSelf2 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(wSelf2.id);
  await context.ensurePromptContextMessages(thread.id, wSelf2.id);
  await context.observeToolCall(
    thread.id, wSelf2.id,
    { toolName: "edit", args: { path: owningNotesPath, oldString: "- target · external-edit", newString: "- target · self-temp" } },
    async () => {
      state = state.map((s) => (s.key === "notes" ? { ...s, body: makeNotes("self-temp") } : s));
      return { result: "ok" };
    }
  );
  await context.recordSelfWriteBaseline(thread.id, wSelf2.id);
  context.end(wSelf2.id);

  state = state.map((s) => (s.key === "notes" ? { ...s, body: makeNotes("external-edit") } : s));
  const wRevert = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(wRevert.id);
  await context.ensurePromptContextMessages(thread.id, wRevert.id);
  context.end(wRevert.id);
  expect(runtimeTexts()).toHaveLength(4);
  expect(runtimeTexts()[3]).toContain("-- target · self-temp");
  expect(runtimeTexts()[3]).toContain("+- target · external-edit");
});

test("self-write creating and completing a task in one wake, failed tool calls, and intra-wake edits behave cleanly", async () => {
  env = freshStoresEnv("md-runtime-context-self-write-edges-");
  const e = env;
  const owningNotesPath = "/tmp/notes/index.md";
  let state: RuntimeContextSection[] = [
    { key: "threads", heading: "## Threads", body: "- Alpha · idle" },
    { key: "notes", heading: "## Your notes", body: "- note v0" }
  ];
  const context = new WakeRuntimeContext({
    agentStore: e.agentStore,
    buildSystemPrompt: () => "SYSTEM",
    buildRuntimeContext: () => state,
    contextChangesOnly: () => true,
    notesIndexPathForThread: () => owningNotesPath
  });
  const thread = e.agentStore.getOrCreatePersonalThread();
  const runtimeTexts = () => e.agentStore.getActiveMessages(thread.id)
    .filter((m) => m.source === "runtime-context")
    .map((m) => (m.content.type === "text" ? m.content.text : ""));

  // Wake 1: initial snapshot (no tasks yet).
  const w1 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w1.id);
  await context.ensurePromptContextMessages(thread.id, w1.id);
  await context.recordSelfWriteBaseline(thread.id, w1.id);
  context.end(w1.id);
  expect(runtimeTexts()).toHaveLength(1);

  // Wake 2: creates first task AND completes it in the same wake (net override empty!) ->
  // step 1 ensurePromptContextMessages MUST NOT emit a redundant full snapshot!
  const w2 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w2.id);
  await context.ensurePromptContextMessages(thread.id, w2.id);
  await context.observeToolCall(
    thread.id, w2.id,
    { toolName: "task_board", args: { action: "create", title: "Temp task" } },
    async () => {
      state = [
        { key: "threads", heading: "## Threads", body: "- Alpha · idle" },
        { key: "tasks", heading: "## Tasks", body: "- tsk_tmp · Temp task · todo" },
        { key: "notes", heading: "## Your notes", body: "- note v0" }
      ];
      return { result: "ok" };
    }
  );
  await context.observeToolCall(
    thread.id, w2.id,
    { toolName: "task_board", args: { action: "set_status", taskId: "tsk_tmp", status: "done", note: "done" } },
    async () => {
      state = [
        { key: "threads", heading: "## Threads", body: "- Alpha · idle" },
        { key: "notes", heading: "## Your notes", body: "- note v0" }
      ];
      return { result: "ok" };
    }
  );
  // Step 1 of same wake: tasks is absent both initially and finally -> ZERO redundant snapshot!
  await context.ensurePromptContextMessages(thread.id, w2.id);
  expect(runtimeTexts()).toHaveLength(1);
  // Edit notes in step 1 -> step 2 must NOT echo notes mid-wake!
  await context.observeToolCall(
    thread.id, w2.id,
    { toolName: "edit", args: { path: owningNotesPath, oldString: "- note v0", newString: "- note v1" } },
    async () => {
      state = [
        { key: "threads", heading: "## Threads", body: "- Alpha · idle" },
        { key: "notes", heading: "## Your notes", body: "- note v1" }
      ];
      return { result: "ok" };
    }
  );
  await context.ensurePromptContextMessages(thread.id, w2.id);
  expect(runtimeTexts()).toHaveLength(1);
  await context.recordSelfWriteBaseline(thread.id, w2.id);
  context.end(w2.id);

  // Wake 3: notes v1 stays silent; a read-only bash mentioning index.md + a refused edit must NOT
  // suppress an external notes edit.
  const w3 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w3.id);
  await context.ensurePromptContextMessages(thread.id, w3.id);
  expect(runtimeTexts()).toHaveLength(1);
  state = [
    { key: "threads", heading: "## Threads", body: "- Alpha · idle" },
    { key: "notes", heading: "## Your notes", body: "- note external" }
  ];
  await context.observeToolCall(
    thread.id, w3.id,
    { toolName: "bash", args: { command: "cat /project/docs/index.md" } },
    async () => ({ result: "readme" })
  );
  await context.observeToolCall(
    thread.id, w3.id,
    { toolName: "edit", args: { path: owningNotesPath, oldString: "- note v1", newString: "- note v2" } },
    async () => ({ result: { error: "oldString not found" } })
  );
  await context.recordSelfWriteBaseline(thread.id, w3.id);
  context.end(w3.id);

  const w4 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w4.id);
  await context.ensurePromptContextMessages(thread.id, w4.id);
  context.end(w4.id);
  expect(runtimeTexts()).toHaveLength(2);
  expect(runtimeTexts()[1]).toBe("<runtime_state>\n## Your notes\n- note external\n</runtime_state>");
});

test("mid-wake handoff, warm omitted-baseline recovery, and side-chat forks all receive the saved self-write baseline", async () => {
  env = freshStoresEnv("md-runtime-context-self-write-handoff-");
  const e = env;
  const owningNotesPath = "/tmp/personal/notes/index.md";
  const rawRewrittenNotes = `## Rewritten\n${"q".repeat(4200)}\n- tail-marker-99`;
  const rewrittenNotes = `#### Rewritten\n${"q".repeat(4200)}\n- tail-marker-99`;
  let state: RuntimeContextSection[] = [
    { key: "threads", heading: "## Threads", body: "- Alpha · idle" },
    { key: "notes", heading: "## Your notes", body: "#### Old\n- stale-notes" }
  ];
  const context = new WakeRuntimeContext({
    agentStore: e.agentStore,
    buildSystemPrompt: () => "SYSTEM",
    buildInitialContext: () => "## Identity\n\n- Name: Nova",
    buildRuntimeContext: () => state,
    contextChangesOnly: () => true,
    notesIndexPathForThread: () => owningNotesPath
  });
  const thread = e.agentStore.getOrCreatePersonalThread();

  // Wake 1: initial context.
  const w1 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w1.id);
  await context.ensurePromptContextMessages(thread.id, w1.id);
  await context.recordSelfWriteBaseline(thread.id, w1.id);
  context.end(w1.id);

  // Add an intervening user message so the copied side-chat seq shifts away from the original.
  e.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "user",
    content: { type: "text", text: "Rewrite my notes" }
  });

  // Wake 2: native step 0 rewrites notes -> baseline is persisted IMMEDIATELY before wake end,
  // so a mid-wake fallback handoff to ACP already sees `- tail-marker-99`!
  const w2 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w2.id);
  await context.ensurePromptContextMessages(thread.id, w2.id);
  await context.observeToolCall(
    thread.id, w2.id,
    { toolName: "write", args: { path: owningNotesPath, content: rawRewrittenNotes } },
    async () => {
      state = [
        { key: "threads", heading: "## Threads", body: "- Alpha · idle" },
        { key: "notes", heading: "## Your notes", body: rewrittenNotes }
      ];
      return { result: "wrote" };
    }
  );
  // Before recordSelfWriteBaseline / wake end: mid-wake ACP fallback reads the persisted baseline.
  const midWakeBaseline = e.agentStore.getRuntimeSectionBaseline(thread.id);
  expect(midWakeBaseline).not.toBeNull();
  const midWakePacked = await packMessagesToContentBlocks({
    messages: e.agentStore.getActiveMessages(thread.id),
    freshSession: true,
    supportsImages: false,
    imageDataDir: null,
    runtimeSectionBaseline: midWakeBaseline
  });
  const midWakeText = midWakePacked.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(midWakeText).toContain("- tail-marker-99");
  expect(midWakeText).not.toContain("- stale-notes");

  // Warm omitted-baseline recovery (`freshSession: false`, `runtimeBaselineMissing: true`)
  // also overlays the saved self-write baseline onto the recovered initial context.
  const warmRecoveryPacked = await packMessagesToContentBlocks({
    messages: e.agentStore.getActiveMessages(thread.id),
    freshSession: false,
    supportsImages: false,
    imageDataDir: null,
    runtimeBaselineMissing: true,
    runtimeSectionBaseline: midWakeBaseline
  });
  const warmRecoveryText = warmRecoveryPacked.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(warmRecoveryText).toContain("- tail-marker-99");
  expect(warmRecoveryText).not.toContain("- stale-notes");
  await context.recordSelfWriteBaseline(thread.id, w2.id);
  context.end(w2.id);

  // Side-chat fork copies the saved baseline with its remapped `afterSeq`.
  const sideChat = e.agentStore.createSideChatThread();
  e.agentStore.copyConversation(thread.id, sideChat.id);
  const sideBaseline = e.agentStore.getRuntimeSectionBaseline(sideChat.id);
  expect(sideBaseline).not.toBeNull();
  const sidePacked = await packMessagesToContentBlocks({
    messages: e.agentStore.getActiveMessages(sideChat.id),
    freshSession: true,
    supportsImages: false,
    imageDataDir: null,
    runtimeSectionBaseline: sideBaseline
  });
  const sideText = sidePacked.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(sideText).toContain("- tail-marker-99");
  expect(sideText).not.toContain("- stale-notes");

  // Full-history cold compaction (`allowHistoryOmission: false`) retains historical
  // runtime-context snapshots verbatim, so a self-cleared section must emit `(none)`.
  const clearedPacked = await packMessagesToContentBlocks({
    messages: e.agentStore.getActiveMessages(thread.id),
    freshSession: true,
    supportsImages: false,
    imageDataDir: null,
    allowHistoryOmission: false,
    runtimeSectionBaseline: {
      afterSeq: midWakeBaseline!.afterSeq,
      sections: [
        { key: "threads", heading: "## Threads", body: null, hash: null },
        { key: "notes", heading: "## Your notes", body: null, hash: null }
      ]
    }
  });
  const clearedText = clearedPacked.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(clearedText).toContain("## Your notes\n(none)");
  expect(clearedText).toContain("## Threads\n(none)");

  // Returning to a warm ACP session after an intervening native turn that rewrote notes:
  // `unsynced` contains only the native turn + new user prompt (no runtime-context message),
  // so warm catch-up MUST still deliver the saved baseline's full post-write notes.
  const nativeAssistant = e.agentStore.appendMessage({
    threadId: thread.id, role: "assistant", source: "self", wakeId: w2.id,
    content: { type: "assistant", text: "Notes updated on native." }
  });
  const nextUser = e.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "user",
    content: { type: "text", text: "Back on ACP: read the tail of my notes." }
  });
  const warmCatchupPacked = await packMessagesToContentBlocks({
    messages: [nativeAssistant, nextUser],
    freshSession: false,
    supportsImages: false,
    imageDataDir: null,
    runtimeSectionBaseline: midWakeBaseline
  });
  const warmCatchupText = warmCatchupPacked.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(warmCatchupText).toContain("<runtime_state>\n## Your notes\n");
  expect(warmCatchupText).toContain("- tail-marker-99");

  // Warm compaction (`allowHistoryOmission: false`) catching up after an external turn
  // also receives the saved self-write baseline.
  const warmCompactionPacked = await packMessagesToContentBlocks({
    messages: [nativeAssistant, nextUser],
    freshSession: false,
    supportsImages: false,
    imageDataDir: null,
    allowHistoryOmission: false,
    catchingUpExternalTurn: true,
    runtimeSectionBaseline: midWakeBaseline
  });
  const warmCompactionText = warmCompactionPacked.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(warmCompactionText).toContain("<runtime_state>\n## Your notes\n");
  expect(warmCompactionText).toContain("- tail-marker-99");

  // When a later section update (e.g. Threads) already absorbed the self-write into
  // `metadata.runtimeSections` and cleared the saved baseline, warm external-turn
  // catch-up expands that single section update from authoritative metadata.
  state = [
    { key: "threads", heading: "## Threads", body: "- Alpha · result to read" },
    { key: "notes", heading: "## Your notes", body: rewrittenNotes }
  ];
  const wAbsorb = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(wAbsorb.id);
  await context.ensurePromptContextMessages(thread.id, wAbsorb.id);
  context.end(wAbsorb.id);
  expect(e.agentStore.getRuntimeSectionBaseline(thread.id)).toBeNull();
  const absorbedRc = e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context").at(-1)!;
  const warmAbsorbedPacked = await packMessagesToContentBlocks({
    messages: [nativeAssistant, absorbedRc, nextUser],
    freshSession: false,
    supportsImages: false,
    imageDataDir: null,
    catchingUpExternalTurn: true,
    runtimeSectionBaseline: null
  });
  const warmAbsorbedText = warmAbsorbedPacked.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(warmAbsorbedText).toContain("## Threads\n- Alpha · result to read");
  expect(warmAbsorbedText).toContain("- tail-marker-99");

  // Retrying an omitted warm update (`runtimeUpdateMissing: true`) also expands absorbed metadata.
  const warmRetryUpdatePacked = await packMessagesToContentBlocks({
    messages: [absorbedRc, nextUser],
    freshSession: false,
    supportsImages: false,
    imageDataDir: null,
    runtimeUpdateMissing: true,
    runtimeSectionBaseline: null
  });
  const warmRetryUpdateText = warmRetryUpdatePacked.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(warmRetryUpdateText).toContain("## Threads\n- Alpha · result to read");
  expect(warmRetryUpdateText).toContain("- tail-marker-99");

  // Cold full-history compaction (`freshSession: true`, `allowHistoryOmission: false`) also
  // expands absorbed `runtimeSections` metadata after the saved baseline table was cleared.
  const coldAbsorbedCompaction = await packMessagesToContentBlocks({
    messages: e.agentStore.getActiveMessages(thread.id),
    freshSession: true,
    supportsImages: false,
    imageDataDir: null,
    allowHistoryOmission: false,
    runtimeSectionBaseline: null
  });
  const coldAbsorbedText = coldAbsorbedCompaction.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  expect(coldAbsorbedText).toContain("- tail-marker-99");
});

test("notes edit with replaceAll across fenced and unfenced headings renders the exact post-edit file, and symlink aliases are tracked", async () => {
  const data = withTempDataDir();
  env = freshStoresEnv("md-runtime-context-replaceall-notes-");
  const e = env;
  try {
    const notesDir = path.join(personalAgentDir(), "notes");
    fs.mkdirSync(notesDir, { recursive: true });
    const indexPath = path.join(notesDir, "index.md");
    const aliasPath = path.join(notesDir, "alias.md");
    fs.writeFileSync(indexPath, "## Old\n- item\n```md\n## Old\n```\n");
    fs.symlinkSync(indexPath, aliasPath);
    // Both `edit` and `write` write in place and follow leaf symlinks, so a
    // symlink pointing to index.md is attributed to `notes`.
    expect([...selfWrittenSectionKeysForCall(
      { toolName: "edit", args: { path: aliasPath, oldString: "Old", newString: "New" } },
      { notesIndexPath: indexPath }
    ).keys]).toEqual(["notes"]);
    expect([...selfWrittenSectionKeysForCall(
      { toolName: "write", args: { path: aliasPath, content: "## New\n" } },
      { notesIndexPath: indexPath }
    ).keys]).toEqual(["notes"]);
    const { readNotesIndex, renderNotesIndex } = await import("../src/server/modules/personal/personal-context.js");
    const context = new WakeRuntimeContext({
      agentStore: e.agentStore,
      buildSystemPrompt: () => "SYSTEM",
      buildRuntimeContext: () => [{ key: "notes", heading: "## Your notes", body: renderNotesIndex(readNotesIndex(notesDir)) }],
      contextChangesOnly: () => true,
      notesIndexPathForThread: () => indexPath
    });
    const thread = e.agentStore.getOrCreatePersonalThread();
    const w1 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    context.begin(w1.id);
    await context.ensurePromptContextMessages(thread.id, w1.id);
    await context.observeToolCall(
      thread.id, w1.id,
      { toolName: "edit", args: { path: indexPath, oldString: "## Old", newString: "## New", replaceAll: true } },
      async () => {
        const next = fs.readFileSync(indexPath, "utf8").split("## Old").join("## New");
        fs.writeFileSync(indexPath, next);
        return { result: "ok" };
      }
    );
    await context.recordSelfWriteBaseline(thread.id, w1.id);
    context.end(w1.id);

    const baseline = e.agentStore.getRuntimeSectionBaseline(thread.id);
    expect(baseline?.sections[0]?.body).toBe("#### New\n- item\n```md\n## New\n```");

    // Next wake sees zero diff because baseline matches the rendered file exactly.
    const w2 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    context.begin(w2.id);
    await context.ensurePromptContextMessages(thread.id, w2.id);
    context.end(w2.id);
    const rcMessages = e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context");
    expect(rcMessages).toHaveLength(1);
  } finally {
    data.restore();
  }
});

test("self-clear marker is preserved in metadata even when all remaining sections change", async () => {
  env = freshStoresEnv("md-runtime-context-self-clear-compact-");
  const e = env;
  const owningNotesPath = "/tmp/personal/notes/index.md";
  let state: RuntimeContextSection[] = [
    { key: "threads", heading: "## Threads", body: "- Alpha · working" },
    { key: "notes", heading: "## Your notes", body: "- note v0" }
  ];
  const context = new WakeRuntimeContext({
    agentStore: e.agentStore,
    buildSystemPrompt: () => "SYSTEM",
    buildRuntimeContext: () => state,
    contextChangesOnly: () => true,
    notesIndexPathForThread: () => owningNotesPath
  });
  const thread = e.agentStore.getOrCreatePersonalThread();

  const w1 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w1.id);
  await context.ensurePromptContextMessages(thread.id, w1.id);
  // Agent clears notes completely.
  await context.observeToolCall(
    thread.id, w1.id,
    { toolName: "write", args: { path: owningNotesPath, content: "" } },
    async () => {
      state = [{ key: "threads", heading: "## Threads", body: "- Alpha · working" }];
      return { result: "ok" };
    }
  );
  context.end(w1.id);

  // Next wake: the ONLY remaining section (`threads`) changes -> must keep mode `sections`
  // and preserve `{ key: "notes", body: null }` in `runtimeSections` for warm ACP catch-up!
  state = [{ key: "threads", heading: "## Threads", body: "- Alpha · idle" }];
  const w2 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w2.id);
  await context.ensurePromptContextMessages(thread.id, w2.id);
  context.end(w2.id);

  const rc = e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context").at(-1)!;
  expect(rc.content.type === "text" ? rc.content.text : "").toBe("<runtime_state>\n## Threads\n- Alpha · idle\n</runtime_state>");
  expect(rc.content.type === "text" ? rc.content.metadata?.runtimeContextMode : undefined).toBe(SECTIONS_CONTEXT_MODE);
  expect(readPersistedRuntimeSections(rc)).toEqual([
    { key: "threads", heading: "## Threads", body: "- Alpha · idle" },
    { key: "notes", heading: "## Your notes", body: null }
  ]);
});

test("self-written notes/index.md suppression supports batch edits[] while surfacing concurrent external edits", async () => {
  const data = withTempDataDir();
  env = freshStoresEnv("md-runtime-context-notes-batch-edit-");
  const e = env;
  try {
    const { editFileTool } = await import("../src/server/modules/agent/tools/edit-file.js");
    const { readNotesIndex, renderNotesIndex } = await import("../src/server/modules/personal/personal-context.js");

    const notesDir = path.join(personalAgentDir(), "notes");
    fs.mkdirSync(notesDir, { recursive: true });
    const indexPath = path.join(notesDir, "index.md");
    fs.writeFileSync(indexPath, "# Active\n- Matter A · open\n- Matter B · open\n- Matter C · open\n");

    // Malformed / mixed batch args must not be classified as notes edits.
    expect([
      ...selfWrittenSectionKeysForCall(
        { toolName: "edit", args: { path: indexPath, oldString: "a", edits: [{ oldString: "a", newString: "b" }] } },
        { notesIndexPath: indexPath }
      ).keys
    ]).toEqual([]);
    expect([
      ...selfWrittenSectionKeysForCall(
        { toolName: "edit", args: { path: indexPath, edits: [] } },
        { notesIndexPath: indexPath }
      ).keys
    ]).toEqual([]);
    // Single edit with edits: [] and batch edits with blank/null/false sibling filler fields ARE recognized.
    expect([
      ...selfWrittenSectionKeysForCall(
        { toolName: "edit", args: { path: indexPath, oldString: "a", newString: "b", replaceAll: null, edits: [] } },
        { notesIndexPath: indexPath }
      ).keys
    ]).toEqual(["notes"]);
    expect([
      ...selfWrittenSectionKeysForCall(
        {
          toolName: "edit",
          args: {
            path: indexPath,
            oldString: "",
            newString: "",
            replaceAll: false,
            edits: [{ oldString: "a", newString: "b", replaceAll: null }]
          }
        },
        { notesIndexPath: indexPath }
      ).keys
    ]).toEqual(["notes"]);

    const thread = e.agentStore.getOrCreatePersonalThread();
    const context = new WakeRuntimeContext({
      agentStore: e.agentStore,
      buildSystemPrompt: () => "SYSTEM",
      buildRuntimeContext: () => [{ key: "notes", heading: "## Your notes", body: renderNotesIndex(readNotesIndex(notesDir)) }],
      contextChangesOnly: () => true,
      notesIndexPathForThread: () => indexPath
    });

    const w1 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    context.begin(w1.id);
    await context.ensurePromptContextMessages(thread.id, w1.id);

    const batchArgs = {
      path: indexPath,
      edits: [
        { oldString: "- Matter A · open", newString: "- Matter A · done" },
        { oldString: "- Matter C · open", newString: "- Matter C · done" }
      ]
    };
    const editRes = await context.observeToolCall(
      thread.id,
      w1.id,
      { toolName: "edit", args: batchArgs },
      async () => {
        const res = await editFileTool.handler(batchArgs, {
          threadId: thread.id,
          wakeId: w1.id,
          scope: { kind: "manager", managerDir: personalAgentDir(), projectWorkingDirs: [] }
        });
        // Simulate a concurrent external edit to Matter B right after the agent's batch edit.
        const afterEdit = fs.readFileSync(indexPath, "utf8");
        fs.writeFileSync(indexPath, afterEdit.replace("- Matter B · open", "- Matter B · urgent"));
        return { result: res };
      }
    );
    expect(String(editRes.result)).toContain("2 replacements");
    await context.recordSelfWriteBaseline(thread.id, w1.id);
    context.end(w1.id);

    // Saved baseline absorbs Matter A & Matter C (agent edits), leaving Matter B as open so the external edit still surfaces!
    const baseline = e.agentStore.getRuntimeSectionBaseline(thread.id);
    expect(baseline?.sections[0]?.body).toBe("### Active\n- Matter A · done\n- Matter B · open\n- Matter C · done");

    // Next wake surfaces ONLY the external edit to Matter B, without echoing Matter A or C.
    const w2 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    context.begin(w2.id);
    await context.ensurePromptContextMessages(thread.id, w2.id);
    context.end(w2.id);
    const rcMessages = e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context");
    expect(rcMessages).toHaveLength(2);
    const w2Text = rcMessages[1]!.content.type === "text" ? rcMessages[1]!.content.text : "";
    expect(w2Text).toContain("Matter B · urgent");
  } finally {
    data.restore();
  }
});

test("runtime-context messages omit duplicate runtimeStateBody metadata while keeping runtimeSections", async () => {
  const s = setup(() => false, {
    context: "## Identity\n\n- Name: Jarvis",
    state: makeSections({
      threads: ["Docs overhaul · working"],
      notes: "- note 1"
    })
  });

  await s.wake();
  expect(s.metadataAt(0)?.runtimeContextKind).toBe("initial");
  expect(s.metadataAt(0)?.runtimeStateBody).toBeUndefined();
  expect(Array.isArray(s.metadataAt(0)?.runtimeSections)).toBe(true);

  // Compact full-snapshot update omits runtimeStateBody too.
  s.set(makeSections({
    threads: ["Docs overhaul · done"],
    notes: "- note 2"
  }));
  await s.wake();
  expect(s.metadataAt(1)?.runtimeContextKind).toBe("update");
  expect(s.metadataAt(1)?.runtimeContextMode).toBe(COMPACT_CONTEXT_MODE);
  expect(s.metadataAt(1)?.runtimeStateBody).toBeUndefined();
  expect(Array.isArray(s.metadataAt(1)?.runtimeSections)).toBe(true);
});

test("questions ask/withdraw (including concurrent asks) advances baseline when tool_result persists after observeToolCall", async () => {
  env = freshStoresEnv("md-runtime-context-questions-");
  const e = env;

  for (const scope of ["personal", "manager"] as const) {
    const thread = scope === "personal"
      ? e.agentStore.getOrCreatePersonalThread()
      : e.agentStore.createManagerThread("Deploy review");
    const sectionKey = scope === "personal" ? "questions" : "open-questions";
    const heading = scope === "personal" ? "## What you asked the user" : "## Your open questions";
    const formatLine = (id: string, q: string) => (scope === "personal" ? `- ${id} · ${q}` : `[${id}] ${q}`);

    const context = new WakeRuntimeContext({
      agentStore: e.agentStore,
      buildSystemPrompt: () => "SYSTEM",
      buildInitialContext: () => `## Identity\n\n- Scope: ${scope}`,
      contextChangesOnly: () => true,
      buildRuntimeContext: (tid) => {
        const open = e.agentStore.openQuestions(tid);
        return open.length > 0
          ? [{ key: sectionKey, heading, body: open.map((q) => formatLine(q.id, q.question)).join("\n") }]
          : [];
      }
    });

    // Wake 1 establishes the initial runtime-context message before any questions exist.
    const w1 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    context.begin(w1.id);
    await context.ensurePromptContextMessages(thread.id, w1.id);
    const rcInitial = e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context");
    expect(rcInitial).toHaveLength(1);
    expect(rcInitial[0]!.content.type === "text" ? rcInitial[0]!.content.text : "").not.toContain("Ship now?");

    // Two concurrent questions.ask calls dispatch before EITHER tool_result is persisted.
    const ask1 = { asked: true, questionId: "q_111111", question: "Ship now?", options: [] };
    const ask2 = { asked: true, questionId: "q_222222", question: "Tag release?", options: [] };
    await Promise.all([
      context.observeToolCall(
        thread.id,
        w1.id,
        { toolName: "questions", args: { action: "ask", question: "Ship now?" } },
        async () => ({ result: ask1 })
      ),
      context.observeToolCall(
        thread.id,
        w1.id,
        { toolName: "questions", args: { action: "ask", question: "Tag release?" } },
        async () => ({ result: ask2 })
      )
    ]);
    // Persist both tool results after observeToolCall returns (real wake-loop / ACP order).
    e.agentStore.appendMessage({
      threadId: thread.id,
      role: "tool",
      source: "self",
      wakeId: w1.id,
      content: { type: "tool_result", toolCallId: "tc_ask1", toolName: "questions", result: ask1 }
    });
    e.agentStore.appendMessage({
      threadId: thread.id,
      role: "tool",
      source: "self",
      wakeId: w1.id,
      content: { type: "tool_result", toolCallId: "tc_ask2", toolName: "questions", result: ask2 }
    });
    await context.recordSelfWriteBaseline(thread.id, w1.id);
    context.end(w1.id);

    // Saved baseline contains BOTH questions.
    const baselineAfterAsk = e.agentStore.getRuntimeSectionBaseline(thread.id);
    expect(baselineAfterAsk?.sections.find((s) => s.key === sectionKey)?.body).toBe(
      `${formatLine("q_111111", "Ship now?")}\n${formatLine("q_222222", "Tag release?")}`
    );

    // Wake 2: next wake must NOT append a second runtime-context message echoing the questions.
    const w2 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    context.begin(w2.id);
    await context.ensurePromptContextMessages(thread.id, w2.id);
    expect(e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context")).toHaveLength(1);

    // Withdraw both questions in wake 2 before persisting tool results.
    const wd1 = { withdrawn: true, questionId: "q_111111" };
    const wd2 = { withdrawn: true, questionId: "q_222222" };
    await Promise.all([
      context.observeToolCall(
        thread.id,
        w2.id,
        { toolName: "questions", args: { action: "withdraw", questionId: "q_111111" } },
        async () => ({ result: wd1 })
      ),
      context.observeToolCall(
        thread.id,
        w2.id,
        { toolName: "questions", args: { action: "withdraw", questionId: "q_222222" } },
        async () => ({ result: wd2 })
      )
    ]);
    e.agentStore.appendMessage({
      threadId: thread.id,
      role: "tool",
      source: "self",
      wakeId: w2.id,
      content: { type: "tool_result", toolCallId: "tc_wd1", toolName: "questions", result: wd1 }
    });
    e.agentStore.appendMessage({
      threadId: thread.id,
      role: "tool",
      source: "self",
      wakeId: w2.id,
      content: { type: "tool_result", toolCallId: "tc_wd2", toolName: "questions", result: wd2 }
    });
    await context.recordSelfWriteBaseline(thread.id, w2.id);
    context.end(w2.id);

    // Wake 3: next wake must NOT append a `(none)` clearing echo for our own withdraws.
    const w3 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    context.begin(w3.id);
    await context.ensurePromptContextMessages(thread.id, w3.id);
    context.end(w3.id);
    expect(e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context")).toHaveLength(1);
  }
});

test("deferred call_tool question results retire pending ops before a later withdraw in the same wake", async () => {
  env = freshStoresEnv("md-runtime-context-deferred-questions-");
  const e = env;
  const thread = e.agentStore.getOrCreatePersonalThread();
  const context = new WakeRuntimeContext({
    agentStore: e.agentStore,
    buildSystemPrompt: () => "SYSTEM",
    buildInitialContext: () => "## Identity\n\n- Scope: personal",
    contextChangesOnly: () => true,
    buildRuntimeContext: (tid) => {
      const open = e.agentStore.openQuestions(tid);
      return open.length > 0
        ? [{ key: "questions", heading: "## What you asked the user", body: open.map((q) => `- ${q.id} · ${q.question}`).join("\n") }]
        : [];
    }
  });

  const w1 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w1.id);
  await context.ensurePromptContextMessages(thread.id, w1.id);

  // Two deferred asks persisted with toolName: "call_tool".
  const ask1 = { asked: true, questionId: "q_aaa111", question: "First?", options: [] };
  const ask2 = { asked: true, questionId: "q_bbb222", question: "Second?", options: [] };
  await context.observeToolCall(
    thread.id,
    w1.id,
    { toolName: "call_tool", args: { tool: "questions", arguments: { action: "ask", question: "First?" } } },
    async () => ({ result: ask1 })
  );
  e.agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    wakeId: w1.id,
    content: { type: "tool_result", toolCallId: "tc_1", toolName: "call_tool", result: ask1 }
  });
  await context.observeToolCall(
    thread.id,
    w1.id,
    { toolName: "call_tool", args: { tool: "questions", arguments: { action: "ask", question: "Second?" } } },
    async () => ({ result: ask2 })
  );
  e.agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    wakeId: w1.id,
    content: { type: "tool_result", toolCallId: "tc_2", toolName: "call_tool", result: ask2 }
  });

  // User answers the first question mid-wake.
  e.agentStore.appendMessage({
    threadId: thread.id,
    role: "user",
    source: "user",
    content: {
      type: "text",
      text: "Yes to first",
      metadata: answersMetadata([{ id: "q_aaa111", question: "First?" }])
    }
  });

  // Agent withdraws the second question via deferred call_tool in the same wake.
  const wd2 = { withdrawn: true, questionId: "q_bbb222" };
  await context.observeToolCall(
    thread.id,
    w1.id,
    { toolName: "call_tool", args: { tool: "questions", arguments: { action: "withdraw", questionId: "q_bbb222" } } },
    async () => ({ result: wd2 })
  );
  e.agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    wakeId: w1.id,
    content: { type: "tool_result", toolCallId: "tc_3", toolName: "call_tool", result: wd2 }
  });
  await context.recordSelfWriteBaseline(thread.id, w1.id);
  context.end(w1.id);

  // Baseline must NOT still contain the withdrawn second question.
  const baseline = e.agentStore.getRuntimeSectionBaseline(thread.id);
  const qSection = baseline?.sections.find((s) => s.key === "questions");
  expect(qSection?.body ?? "").not.toContain("q_bbb222");
});

test("concurrent questions.ask preserves both questions when call 1 persists while call 2 is running", async () => {
  env = freshStoresEnv("md-runtime-context-interleaved-questions-");
  const e = env;
  const thread = e.agentStore.getOrCreatePersonalThread();
  const context = new WakeRuntimeContext({
    agentStore: e.agentStore,
    buildSystemPrompt: () => "SYSTEM",
    buildInitialContext: () => "## Identity\n\n- Scope: personal",
    contextChangesOnly: () => true,
    buildRuntimeContext: (tid) => {
      const open = e.agentStore.openQuestions(tid);
      return open.length > 0
        ? [{ key: "questions", heading: "## What you asked the user", body: open.map((q) => `- ${q.id} · ${q.question}`).join("\n") }]
        : [];
    }
  });

  const w1 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w1.id);
  await context.ensurePromptContextMessages(thread.id, w1.id);

  const ask1 = { asked: true, questionId: "q_one111", question: "Question 1?", options: [] };
  const ask2 = { asked: true, questionId: "q_two222", question: "Question 2?", options: [] };
  let releaseCall2!: () => void;
  let markCall2Started!: () => void;
  const call2Started = new Promise<void>((resolve) => { markCall2Started = resolve; });

  const p1 = context.observeToolCall(
    thread.id,
    w1.id,
    { toolName: "questions", args: { action: "ask", question: "Question 1?" } },
    async () => ({ result: ask1 })
  ).then(async () => {
    // Call 1's caller persists ask1 AFTER call 2 has already taken its `pre` snapshot and entered `run()`.
    await call2Started;
    e.agentStore.appendMessage({
      threadId: thread.id,
      role: "tool",
      source: "self",
      wakeId: w1.id,
      content: { type: "tool_result", toolCallId: "tc_q1", toolName: "questions", result: ask1 }
    });
    releaseCall2();
  });

  const p2 = context.observeToolCall(
    thread.id,
    w1.id,
    { toolName: "questions", args: { action: "ask", question: "Question 2?" } },
    async () => {
      markCall2Started();
      await new Promise<void>((done) => { releaseCall2 = done; });
      return { result: ask2 };
    }
  ).then(() => {
    e.agentStore.appendMessage({
      threadId: thread.id,
      role: "tool",
      source: "self",
      wakeId: w1.id,
      content: { type: "tool_result", toolCallId: "tc_q2", toolName: "questions", result: ask2 }
    });
  });

  await Promise.all([p1, p2]);
  await context.recordSelfWriteBaseline(thread.id, w1.id);
  context.end(w1.id);

  const baseline = e.agentStore.getRuntimeSectionBaseline(thread.id);
  expect(baseline?.sections.find((s) => s.key === "questions")?.body).toBe(
    "- q_one111 · Question 1?\n- q_two222 · Question 2?"
  );

  // Next wake must NOT echo either question.
  const w2 = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  context.begin(w2.id);
  await context.ensurePromptContextMessages(thread.id, w2.id);
  context.end(w2.id);
  expect(e.agentStore.getActiveMessages(thread.id).filter((m) => m.source === "runtime-context")).toHaveLength(1);
});
