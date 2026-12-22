import { expect, spyOn, test } from "bun:test";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { freshStoresEnv, seedProject, seedWorker, withTempDataDir } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import type { ShellCommandRunner } from "../src/server/platform/process/shell-command-runner.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";
import { waitUntil } from "./helpers/wait.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { allMessages } from "./helpers/thread-messages.js";
import type { ScheduleClock, ScheduleRunResult, ScheduleRunner } from "../src/server/modules/schedules/schedule-manager.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { stub } from "./helpers/typed.js";

const QUIET = '{"wake":false}';

function setup(over: {
  model?: boolean;
  disabled?: boolean;
  gate?: Promise<void> | ((threadId: string) => Promise<void> | null);
  replyText?: (threadId: string) => string;
  commandRunner?: ShellCommandRunner;
} = {}) {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-sched-wiring-");
  let now = Date.parse("2026-11-04T08:20:00.000Z");
  const clock: ScheduleClock = {
    now: () => now, setInterval: () => 0, clearInterval: () => {},
    setTimeout: () => 0, clearTimeout: () => {}
  };
  let script: () => Partial<ScheduleRunResult> | Promise<Partial<ScheduleRunResult>> = () => ({ stdout: QUIET });
  const scheduleRunner: ScheduleRunner = {
    run: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false, ...(await script()) })
  };
  const events: Array<{ event: string; data: unknown }> = [];
  const changed: string[] = [];
  const runtime = testAgentRuntime(env, {
    scheduleRunner, scheduleClock: clock,
    sse: stub<AgentSseEmitter>({ emit: (event, data) => { events.push({ event, data }); }, addSink: () => () => {} }),
    onScheduleChanged: (threadId) => { changed.push(threadId); },
    ...(over.disabled ? { schedulesDisabled: true } : {}),
    commandRunner: over.commandRunner ?? testShellRunner(tempDir("shell-home-")),
    ...(over.model ? { ready: Promise.resolve() } : {})
  });
  if (over.model) {
    // Every turn answers in one line, so rounds end and what queued behind them starts.
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    deps.llmForThread = (threadId) => {
      const text = over.replyText ? over.replyText(threadId) : "Noted.";
      const model = createMockLLM(Array.from({ length: 4 }, () => ({ text, finishReason: "stop" as const })));
      const stream = model.doStream.bind(model);
      // A test may hold a turn open until it says so.
      model.doStream = async (options: Parameters<typeof stream>[0]) => {
        const gate = typeof over.gate === "function" ? over.gate(threadId) : over.gate;
        if (gate) await gate;
        return stream(options);
      };
      return { model };
    };
    deps.llmCallRecorder = undefined;
    deps.buildRuntimeContext = () => null;
    deps.buildInitialContext = () => null;
    deps.beforeModelCallHook = undefined;
    deps.supportsInputForThread = () => true;
    deps.supportsToolResultImagesForThread = () => true;
  }
  const close = () => { runtime.dispose(); data.restore(); };
  return { env, runtime, events, changed, close, script: (fn: typeof script) => { script = fn; }, advance: (ms: number) => { now += ms; } };
}

function wakeReasons(env: ReturnType<typeof freshStoresEnv>, threadId: string): string[] {
  return (env.store.db.prepare("select reason from agent_wakes where thread_id = ? order by rowid").all(threadId) as Array<{ reason: string }>).map((r) => r.reason);
}

test("a pause on the On duty page reaches the personal agent as a note, and wakes nothing", async () => {
  const s = setup();
  try {
    const made = await s.runtime.schedules.create({ name: "greenhouse daily check", cron: "0 9 * * *", timezone: "UTC", check: "c", brief: "b", thread: { newTitle: "t" } });
    if (!("schedule" in made)) throw new Error(JSON.stringify(made));
    await s.runtime.schedules.settled();
    const personal = s.env.agentStore.getOrCreatePersonalThread();
    const wakesBefore = wakeReasons(s.env, personal.id).length;
    expect(s.runtime.schedules.ownerPause(made.schedule.id)).toMatchObject({ schedule: { status: "paused" } });
    await Bun.sleep(0);
    const note = '[Schedule] The user paused "greenhouse daily check" from the On duty page.';
    const mail = s.env.store.db.prepare("select content from agent_mailbox where thread_id = ? and source = 'schedule'").all(personal.id) as Array<{ content: string }>;
    const texts = [...mail.map((m) => m.content), ...allMessages(s.env.agentStore, personal.id).map((m) => JSON.stringify(m.content))];
    expect(texts.some((t) => t.includes(note.replace(/"/g, '\\"')) || t.includes(note))).toBe(true);
    expect(wakeReasons(s.env, personal.id).length).toBe(wakesBefore);
  } finally { s.close(); }
});

test("a duty round woken by its schedule reaches the personal agent as its report", async () => {
  const s = setup({ model: true });
  try {
    const made = await s.runtime.schedules.create({ name: "q", cron: "0 9 * * *", timezone: "UTC", check: "c", brief: "b", thread: { newTitle: "t" } });
    if (!("schedule" in made)) throw new Error(JSON.stringify(made));
    await s.runtime.schedules.settled();
    const threadId = made.schedule.threadId;
    const personal = s.env.agentStore.getOrCreatePersonalThread();
    // The brief's round answers the personal agent's wait (while a wait is open, it
    // carries the reply itself); once it has, the schedule's round reports.
    await waitUntil(() => s.runtime.handoffs.waitsOn(threadId) === 0 && !s.runtime.threadActivity.isBusy(threadId), { timeout: 4000, label: "the brief's round" });
    s.script(() => ({ stdout: '{"wake":true,"message":"found it"}' }));
    s.advance(5 * 60_000);
    await s.runtime.schedules.runNow(made.schedule.id);
    const republished = () => s.changed.filter((id) => id === threadId).length;
    const beforeReport = republished();
    const reported = () => {
      const mail = (s.env.store.db.prepare("select content from agent_mailbox where thread_id = ? and source = 'thread-notice'").all(personal.id) as Array<{ content: string }>)
        .map((m) => (JSON.parse(m.content) as { text: string }).text);
      const messages = s.env.agentStore.getActiveMessages(personal.id).filter((m) => m.source === "thread-notice").map((m) => (m.content as { text: string }).text);
      // Mail stays in the mailbox after it is delivered: one notice, counted once.
      return [...new Set([...mail, ...messages])].filter((t) => t.startsWith(`[Thread notice] Duty thread "t" (${threadId}): reports.`));
    };
    await waitUntil(() => reported().length > 0, { timeout: 4000, label: "the duty report" });
    expect(reported()).toHaveLength(1);
    const marks = s.runtime.scheduleStore.reportsFor(allMessages(s.env.agentStore, threadId).map((m) => m.id));
    expect([...marks.values()].sort()).toEqual(["sent", "told_by_wait"]);
    // Each one recorded is announced, so an open chat marks it as it happens.
    const announced = s.events.filter((e) => e.event === SSE_EVENTS.dutyReportRecorded).map((e) => e.data as { threadId: string; messageId: string; outcome: string });
    expect(announced.map((e) => [e.threadId, e.outcome]).sort()).toEqual([[threadId, "sent"], [threadId, "told_by_wait"]]);
    expect(announced.every((e) => marks.get(e.messageId) === e.outcome)).toBe(true);
    // Its row is published again: the page sees the report waiting unread.
    expect(republished()).toBeGreaterThan(beforeReport);
  } finally { s.close(); }
});

/** A worker of the duty thread, its turn held open until the test releases it. */
async function workingWorker(s: ReturnType<typeof setup>, dutyThreadId: string, hold: (workerThreadId: string) => void): Promise<string> {
  const projectId = seedProject(s.env.projects);
  const workerId = seedWorker(s.env.workers, projectId, { ownerThreadId: dutyThreadId } as never);
  const workerThreadId = s.env.agentStore.getOrCreateThread("worker", workerId).id;
  hold(workerThreadId);
  s.runtime.userMessageQueue.submitThreadUserMessage({ threadId: workerThreadId, content: "Look into the dry bed.", source: "user" });
  await waitUntil(() => s.runtime.threadActivity.isBusy(workerThreadId), { timeout: 2000, label: "the worker's turn" });
  return workerThreadId;
}

function noticesTo(s: ReturnType<typeof setup>): string[] {
  const personal = s.env.agentStore.getOrCreatePersonalThread();
  return [...new Set([
    ...(s.env.store.db.prepare("select content from agent_mailbox where thread_id = ? and source = 'thread-notice'").all(personal.id) as Array<{ content: string }>).map((m) => (JSON.parse(m.content) as { text: string }).text),
    ...s.env.agentStore.getActiveMessages(personal.id).filter((m) => m.source === "thread-notice").map((m) => (m.content as { text: string }).text)
  ])];
}

test("a duty thread's reply reaches the personal agent at the end of its turn, while a worker of its still works", async () => {
  let workerThreadId = "";
  let held: Promise<void> | null = null;
  let release = () => {};
  const s = setup({ model: true, gate: (threadId) => (threadId === workerThreadId ? held : null) });
  try {
    const made = await s.runtime.schedules.create({ name: "q", cron: "0 9 * * *", timezone: "UTC", check: "c", brief: "b", thread: { newTitle: "t" } });
    if (!("schedule" in made)) throw new Error(JSON.stringify(made));
    await s.runtime.schedules.settled();
    const threadId = made.schedule.threadId;
    await waitUntil(() => s.runtime.handoffs.waitsOn(threadId) === 0 && !s.runtime.threadActivity.isBusy(threadId), { timeout: 4000, label: "the brief's round" });
    await workingWorker(s, threadId, (id) => {
      workerThreadId = id;
      held = new Promise<void>((resolve) => { release = resolve; });
    });
    s.script(() => ({ stdout: '{"wake":true,"message":"found it"}' }));
    s.advance(5 * 60_000);
    await s.runtime.schedules.runNow(made.schedule.id);
    await waitUntil(() => noticesTo(s).some((t) => t.startsWith(`[Thread notice] Duty thread "t" (${threadId}): reports.`)), { timeout: 4000, label: "the duty report" });
    expect(s.runtime.threadActivity.isBusy(workerThreadId)).toBe(true);
  } finally { release(); s.close(); }
});

test("a schedule change announces its duty thread, whose summary reads the change", async () => {
  const s = setup();
  try {
    const made = await s.runtime.schedules.create({ name: "q", cron: "0 9 * * *", timezone: "UTC", check: "c", brief: "b", thread: { newTitle: "t" } });
    if (!("schedule" in made)) throw new Error(JSON.stringify(made));
    await s.runtime.schedules.settled();
    const threadId = made.schedule.threadId;
    expect(s.changed).toContain(threadId);
    const before = s.changed.length;
    s.runtime.schedules.pause({ id: made.schedule.id }, "the user");
    expect(s.changed.length).toBeGreaterThan(before);
    expect(s.runtime.dutySummary(threadId)).toMatchObject({ schedulesOff: false, schedules: [{ id: made.schedule.id, status: "paused" }] });
    const ordinary = s.env.agentStore.createManagerThread("Release 3.21");
    expect(s.runtime.dutySummary(ordinary.id)).toBeNull();
  } finally { s.close(); }
});

test("draining an earlier queued message before a brief-append failure still rolls back the new schedule and restores the duty level", async () => {
  const s = setup({ model: true });
  try {
    const first = await s.runtime.schedules.create({
      name: "first", cron: "0 9 * * *", timezone: "UTC", check: "c", brief: "first brief",
      level: "investigate", thread: { newTitle: "soil watch" }
    });
    if (!("schedule" in first)) throw new Error(JSON.stringify(first));
    await s.runtime.schedules.settled();
    const threadId = first.schedule.threadId;
    await waitUntil(() => !s.runtime.wakeScheduler.isThreadBusy(threadId), { timeout: 2000 });

    // Queue an earlier user message while the thread appears busy, then let the thread go idle.
    const busySpy = spyOn(s.runtime.wakeScheduler, "isThreadBusy").mockImplementation(() => true);
    s.runtime.userMessageQueue.submitThreadUserMessage({ threadId, content: "earlier queued note", source: "user", sourceThreadId: null });
    busySpy.mockRestore();
    expect(s.runtime.wakeScheduler.isThreadBusy(threadId)).toBe(false);

    // Let the drained earlier message append (advancing lastSeq), then fail on the brief's own append.
    const realAppend = s.env.agentStore.appendMessage.bind(s.env.agentStore);
    const appendSpy = spyOn(s.env.agentStore, "appendMessage").mockImplementation((input) => {
      if (input.threadId === threadId && input.content.type === "text" && input.content.text === "second brief") {
        throw new Error("brief append failed");
      }
      return realAppend(input);
    });
    const seqBefore = s.env.agentStore.lastSeq(threadId);
    try {
      const second = await s.runtime.schedules.create({
        name: "second", cron: "0 10 * * *", timezone: "UTC", check: "c", brief: "second brief",
        level: "fix_for_review", thread: { threadId }
      });
      expect(second).toEqual({ error: "brief append failed" });
    } finally {
      appendSpy.mockRestore();
    }
    // The earlier queued message did advance lastSeq, yet the failed second schedule and its level were rolled back.
    expect(s.env.agentStore.lastSeq(threadId)).toBeGreaterThan(seqBefore);
    expect(s.runtime.scheduleStore.byThread(threadId).map((r) => r.id)).toEqual([first.schedule.id]);
    expect(s.runtime.scheduleStore.dutyThread(threadId)?.level).toBe("investigate");
  } finally { s.close(); }
});
