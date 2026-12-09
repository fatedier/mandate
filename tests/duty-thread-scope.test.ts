import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { freshStoresEnv, withTempDataDir } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";
import { waitUntil } from "./helpers/wait.js";
import type { ScheduleRunner } from "../src/server/modules/schedules/schedule-manager.js";
import { threadNotesDir, threadScratchDir } from "../src/server/platform/fs/resources.js";

function setup(over: { model?: boolean } = {}) {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-duty-scope-");
  const scheduleRunner: ScheduleRunner = { run: async () => ({ stdout: '{"wake":false}', stderr: "", exitCode: 0, timedOut: false }) };
  const runtime = testAgentRuntime(env, {
    scheduleRunner,
    scheduleClock: { now: () => Date.parse("2026-11-04T08:20:00.000Z"), setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} },
    commandRunner: testShellRunner(tempDir("shell-home-")),
    ...(over.model ? { ready: Promise.resolve() } : {})
  });
  const offeredOnTurn: Map<string, string[][]> = new Map();
  const systemOnTurn: Map<string, string[]> = new Map();
  if (over.model) {
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    deps.llmForThread = (threadId) => {
      const model = createMockLLM([{ text: "NO_REPORT", finishReason: "stop" as const }]);
      const stream = model.doStream.bind(model);
      model.doStream = async (options: Parameters<typeof stream>[0]) => {
        const names = (options.tools ?? []).map((t) => t.name);
        offeredOnTurn.set(threadId, [...(offeredOnTurn.get(threadId) ?? []), names]);
        const sys = options.prompt.find((m) => m.role === "system");
        const sysText = typeof sys?.content === "string" ? sys.content : "";
        systemOnTurn.set(threadId, [...(systemOnTurn.get(threadId) ?? []), sysText]);
        return stream(options);
      };
      return { model };
    };
    deps.llmCallRecorder = undefined;
    deps.buildInitialContext = () => null;
    deps.beforeModelCallHook = undefined;
    deps.supportsInputForThread = () => true;
    deps.supportsToolResultImagesForThread = () => true;
  }
  const manager = runtime.scopes.manager;
  const toolsOf = (threadId: string) => Object.keys((manager.dispatcherForThread?.(threadId) ?? manager.wrappedDispatcher).registry.tools);
  const systemPrompt = async (threadId: string) => (await manager.buildSystemPrompt(threadId)) ?? "";
  const context = async (threadId: string) => (await manager.buildRuntimeContext?.(threadId)) ?? "";
  const duty = async (over: Record<string, unknown> = {}) => {
    const made = await runtime.schedules.create({ name: "greenhouse daily check", cron: "0 9 * * *", timezone: "UTC", check: "c", brief: "Watch the greenhouse's soil moisture.", thread: { newTitle: "greenhouse watch" }, ...over } as Parameters<typeof runtime.schedules.create>[0]);
    if (!("schedule" in made)) throw new Error(JSON.stringify(made));
    return made.schedule;
  };
  return { env, runtime, toolsOf, systemPrompt, context, duty, offeredOnTurn, systemOnTurn, close: () => { runtime.dispose(); data.restore(); } };
}

test("a duty thread is offered no question to the owner and no name_thread; an ordinary thread is", async () => {
  const s = setup();
  try {
    const schedule = await s.duty();
    const tools = s.toolsOf(schedule.threadId);
    expect(tools).not.toContain("questions");
    expect(tools).not.toContain("ask_user");
    expect(tools).not.toContain("withdraw_question");
    expect(tools).not.toContain("name_thread");
    expect(tools).toEqual(expect.arrayContaining(["bash", "monitor", "alarms"]));
    expect(await s.systemPrompt(schedule.threadId)).not.toContain("name_thread");
    const ordinary = s.env.agentStore.createManagerThread("Release 3.21");
    expect(s.toolsOf(ordinary.id)).toContain("questions");
    expect(s.toolsOf(ordinary.id)).toContain("name_thread");
    expect(await s.systemPrompt(ordinary.id)).toContain("name_thread");
  } finally { s.close(); }
});

test("a duty thread's context carries its briefs, level, notes and how it reports", async () => {
  const s = setup();
  try {
    const schedule = await s.duty({ level: "fix_for_review" });
    const text = await s.context(schedule.threadId);
    expect(text).toContain("## Your duty");
    expect(text).toContain('Schedule "greenhouse daily check" (Daily 09:00):\nWatch the greenhouse\'s soil moisture.');
    expect(text).toContain("Level: fix for review. Workers may fix what you find and open a branch or PR");
    expect(text).toContain(`Your notes are in ${threadNotesDir(schedule.threadId)}.`);
    expect(text).toContain(`Keep notes to concise Markdown only; put temporary files, verification runs, snapshots, or bulky logs in ${threadScratchDir(schedule.threadId)} (automatically swept after 7 days).`);
    expect(fs.statSync(threadScratchDir(schedule.threadId)).isDirectory()).toBe(true);
    expect(text).toContain("index.md as it is now:\n(empty)");
    // Every turn reports, whoever started the work; one with nothing new ends on NO_REPORT.
    expect(text).toContain("- Each of your turns ends with a reply that goes to Mandate as your report, whether a schedule or Mandate started the work: what you found, what you did, what is waiting and on whom, and any decision you need from the user, with what you recommend.");
    expect(text).toContain("- When a turn changed nothing Mandate needs to know, such as while you only wait on workers, end your reply with NO_REPORT as its last line. What you write above it stays in this thread and goes to no one.");
    // The agent's name as it answers to it (unnamed, the default), as relayed messages carry it.
    expect(text).toContain("everything goes to Mandate, who decides what the user sees");
  } finally { s.close(); }
});

test("a changed notes index changes the context, and a long one is cut", async () => {
  const s = setup();
  try {
    const schedule = await s.duty();
    const before = await s.context(schedule.threadId);
    fs.writeFileSync(path.join(threadNotesDir(schedule.threadId), "index.md"), "## Open\n- sig:qwer Dry soil in bed 3");
    const after = await s.context(schedule.threadId);
    expect(after).not.toBe(before);
    expect(after).toContain("- sig:qwer Dry soil in bed 3");
    fs.writeFileSync(path.join(threadNotesDir(schedule.threadId), "index.md"), "x".repeat(9000));
    expect(await s.context(schedule.threadId)).toContain("[Cut at 8000 characters: shorten notes/index.md.]");
  } finally { s.close(); }
});

test("a duty thread's system prompt and runtime context drop ordinary questions/empty-reply/secrets-ask rules", async () => {
  const s = setup();
  try {
    const schedule = await s.duty();
    const prompt = (await s.systemPrompt(schedule.threadId)).replace(/\s+/g, " ");
    for (const expected of [
      "Your runtime context lists `OPEN WORK ITEMS NEEDING ATTENTION` (every worker whose last wake failed or was stopped, or whose plan has open questions) and `RECENT PASSIVE UPDATES (FYI)`. On a sweep wake it also lists workers that stopped with steps left and nothing to wake them.",
      "A worker's question comes to you first. Answer it now if you can; if it is the user's to decide, put it in your report with what you recommend, and send the worker the answer when it comes back.",
      "Report only when there is something to pass on: what you found, what you did, what is waiting, or a decision that needs the user, with what you recommend. When a turn changed nothing worth reporting, end your reply with `NO_REPORT` as its last line rather than leaving an empty reply.",
      "A high-risk step needs the user's word: when their saved preferences already decide it, act on them; otherwise put it in your report with what you recommend, and pass their answer to the worker in their exact words, in quotation marks once it comes back.",
      "- Secrets: `secrets` — the keys and tokens the user keeps for agents: `list` them.",
      "- When work needs a key, token or password, look for it with `secrets` (`list`); when it is not there, name it and what it is for in your report. Never ask for the value itself or keep a copy of one."
    ]) expect(prompt).toContain(expected);
    for (const forbidden of [
      "with `questions` (`ask`)",
      "- Questions: `questions`",
      "ask_user",
      "withdraw_question",
      "YOUR QUESTIONS TO THE USER",
      "Otherwise act without writing anything",
      "with `secrets` (`ask`)"
    ]) expect(prompt).not.toContain(forbidden);

    const ctx = await s.context(schedule.threadId);
    expect(ctx).not.toContain("YOUR QUESTIONS TO THE USER");
  } finally { s.close(); }
});

test("a thread whose last schedule is deleted is an ordinary thread again", async () => {
  const s = setup();
  try {
    const schedule = await s.duty();
    s.runtime.schedules.delete(schedule.id);
    expect(s.toolsOf(schedule.threadId)).toContain("questions");
    expect(s.toolsOf(schedule.threadId)).toContain("name_thread");
    expect(await s.systemPrompt(schedule.threadId)).toContain("name_thread");
    expect(await s.context(schedule.threadId)).not.toContain("## Your duty");
  } finally { s.close(); }
});

test("a newly created duty thread's first wake already sees it as on duty (no name_thread in its stored system prompt or offered tools)", async () => {
  const s = setup({ model: true });
  try {
    const schedule = await s.duty();
    await waitUntil(() => (s.offeredOnTurn.get(schedule.threadId)?.length ?? 0) > 0, { timeout: 2000 });
    const sys = s.env.agentStore.getSystemMessage(schedule.threadId);
    expect(sys).not.toBeNull();
    const text = sys?.content.type === "text" ? sys.content.text : "";
    expect(text).not.toContain("name_thread");
    const firstTurnTools = s.offeredOnTurn.get(schedule.threadId)![0]!;
    expect(firstTurnTools).not.toContain("name_thread");
    expect(firstTurnTools).not.toContain("questions");
  } finally { s.close(); }
});

test("deleting a duty thread's last schedule refreshes its persisted system prompt before its next ordinary wake; deleting one of two does not", async () => {
  const s = setup({ model: true });
  try {
    const first = await s.duty();
    const second = await s.duty({ name: "greenhouse evening check", cron: "0 21 * * *", thread: { threadId: first.threadId } });
    await waitUntil(() => (s.systemOnTurn.get(first.threadId)?.length ?? 0) > 0 && !s.runtime.wakeScheduler.isThreadBusy(first.threadId), { timeout: 2000 });
    expect(s.systemOnTurn.get(first.threadId)![0]!).toContain("NO_REPORT");
    expect(s.systemOnTurn.get(first.threadId)![0]!).not.toContain("with `questions` (`ask`)");

    // Removing one of two schedules keeps it on duty (persisted prompt unchanged).
    s.runtime.schedules.delete(second.id);
    const stillDuty = s.env.agentStore.getSystemMessage(first.threadId);
    expect(stillDuty?.content.type === "text" ? stillDuty.content.text : "").toContain("NO_REPORT");

    // Removing the last schedule turns it ordinary and refreshes its persisted system prompt.
    s.runtime.schedules.delete(first.id);
    const msg = s.env.agentStore.appendMessage({ threadId: first.threadId, role: "user", source: "user", content: { type: "text", text: "Continue as an ordinary thread" } });
    s.runtime.wakeScheduler.wake(first.threadId, "user", msg.id);
    await waitUntil(() => (s.systemOnTurn.get(first.threadId)?.length ?? 0) >= 2 && !s.runtime.wakeScheduler.isThreadBusy(first.threadId), { timeout: 2000 });

    const ordinarySystem = s.systemOnTurn.get(first.threadId)!.at(-1)!;
    const ordinaryTools = s.offeredOnTurn.get(first.threadId)!.at(-1)!;
    expect(ordinarySystem).toContain("with `questions` (`ask`)");
    expect(ordinarySystem).toContain("name_thread");
    expect(ordinarySystem).not.toContain("NO_REPORT");
    expect(ordinarySystem).not.toContain("put it in your report");
    expect(ordinaryTools).toContain("questions");
    expect(ordinaryTools).toContain("name_thread");
  } finally { s.close(); }
});

// The rule for the reply that ends a turn, where the model reads it: after
// each input the duty thread wakes to. An ordinary thread reads no such line.
test("a duty thread's step reads the report reminder after each input it wakes to; an ordinary thread's does not", async () => {
  const s = setup();
  try {
    const schedule = await s.duty();
    const ordinary = s.env.agentStore.createManagerThread("Release 3.21");
    for (const threadId of [schedule.threadId, ordinary.id]) {
      s.env.agentStore.appendMessage({ threadId, role: "user", source: "worker-message", content: { type: "text", text: "Plan written." } });
      s.env.agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text: "Any news?" } });
    }
    const reminder = "[Duty] Your last reply in this turn goes to Mandate as your report. If this turn changed nothing Mandate needs to know, end that reply with NO_REPORT as its last line.";
    const userTexts = async (threadId: string) => (await s.runtime.wakeScheduler.stepPromptFor(threadId)).messages
      .filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : m.content.map((part) => (part.type === "text" ? part.text : "")).join("")));
    const duty = await userTexts(schedule.threadId);
    expect(duty.find((text) => text.includes("Plan written."))).toEndWith(`Plan written.\n\n${reminder}`);
    expect(duty.find((text) => text.includes("Any news?"))).not.toContain("[Duty]");
    expect((await userTexts(ordinary.id)).join("\n")).not.toContain("[Duty]");
  } finally { s.close(); }
});
