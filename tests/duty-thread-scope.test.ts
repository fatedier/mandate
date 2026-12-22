import { expect, test } from "bun:test";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { freshStoresEnv, withTempDataDir } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";
import { waitUntil } from "./helpers/wait.js";
import { isNoReport } from "../src/server/modules/schedules/duty-reports.js";
import type { ScheduleRunner } from "../src/server/modules/schedules/schedule-manager.js";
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

test("a duty thread's system prompt and runtime context drop ordinary questions/empty-reply/secrets-ask rules", async () => {
  const s = setup();
  try {
    const schedule = await s.duty();
    const prompt = (await s.systemPrompt(schedule.threadId)).replace(/\s+/g, " ");
    for (const expected of [
      "Your `<runtime_state>` lists `## Attention` (every worker whose last wake failed or was stopped, or whose plan has open questions) and `## Passive updates (FYI)` (recent idle workers not already listed in `## Active workers`). Empty sections are omitted. On a sweep wake it also lists `## Sweep (stalled)` for workers that stopped with steps left and nothing to wake them.",
      "A worker's question comes to you first. Answer it now if you can; if it is the user's to decide, put it in your report with what you recommend, and send the worker the answer when it comes back.",
      "Report only when there is something to pass on: what you found, what you did, what is waiting, or a decision that needs the user, with what you recommend. When a turn changed nothing worth reporting, end your reply with NO_REPORT (plain text, no backticks or punctuation) as its last line rather than leaving an empty reply.",
      "A high-risk step needs the user's word: when their saved preferences already decide it, act on them; otherwise put it in your report with what you recommend, and pass their answer to the worker in their exact words, in quotation marks once it comes back.",
      "- Secrets: `secrets` — the keys and tokens the user keeps for agents: `list` them.",
      "- When work needs a key, token or password, look for it with `secrets` (`list`); when it is not there, name it and what it is for in your report. Never ask for the value itself or keep a copy of one."
    ]) expect(prompt).toContain(expected);
    for (const forbidden of [
      "with `questions` (`ask`)",
      "- Questions: `questions`",
      "ask_user",
      "withdraw_question",
      "## Your open questions",
      "Otherwise act without writing anything",
      "with `secrets` (`ask`)",
      "Briefly tell the user the work has been assigned"
    ]) expect(prompt).not.toContain(forbidden);

    expect(isNoReport("NO_REPORT")).toBe(true);
    expect(isNoReport("Dispatched worker.\n`NO_REPORT`")).toBe(true);
    expect(isNoReport("Nothing new.\nNO_REPORT.")).toBe(true);
    expect(isNoReport("Dispatched worker.\n`NO_REPORT`.")).toBe(true);
    expect(isNoReport("Status update: build failed.")).toBe(false);

    const ctx = await s.context(schedule.threadId);
    expect(ctx).not.toContain("## Your open questions");
  } finally { s.close(); }
});

test("duty runtime context demotes ATX headings inside schedule briefs without altering fenced code blocks or template headings", async () => {
  const s = setup();
  try {
    const brief = [
      "# Top heading",
      "## Strict boundary",
      "### Sub rule",
      "##### Deep rule",
      "```bash",
      "# shell comment",
      "## not a heading",
      "```",
      "Plain line"
    ].join("\n");
    const schedule = await s.duty({ brief });
    const ctx = await s.context(schedule.threadId);
    // Template top-level and subheadings stay intact, and no unfenced H1/H2 from the brief leaks out.
    const withoutFences = ctx.replace(/```[\s\S]*?```/g, "");
    const topHeadings = withoutFences.split("\n").filter((line) => /^ {0,3}#{1,2}(?:[ \t]|$)/.test(line));
    expect(topHeadings).toEqual(["## Your duty", "## Your notes"]);
    expect(ctx).toContain("### How you work");
    // Brief headings outside fences are demoted by two levels (capped at ######).
    expect(ctx).toContain("### Top heading");
    expect(ctx).toContain("#### Strict boundary");
    expect(ctx).toContain("##### Sub rule");
    expect(ctx).toContain("###### Deep rule");
    expect(withoutFences).not.toContain("\n## Strict boundary");
    // Fenced code block lines remain untouched.
    expect(ctx).toContain("```bash\n# shell comment\n## not a heading\n```");

    // An unclosed fence in one schedule's brief does not break heading demotion in another schedule.
    await s.duty({
      name: "second check",
      cron: "0 10 * * *",
      brief: "```txt\nunclosed fence",
      thread: { threadId: schedule.threadId }
    });
    await s.duty({
      name: "third check",
      cron: "0 11 * * *",
      brief: "## Independent rule",
      thread: { threadId: schedule.threadId }
    });
    const multiCtx = await s.context(schedule.threadId);
    expect(multiCtx).toContain("#### Independent rule");
    expect(multiCtx).not.toContain("\n## Independent rule");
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
    expect(ordinaryTools).toContain("describe_tools");
    expect(ordinaryTools).toContain("call_tool");
    expect(ordinaryTools).toContain("name_thread");
    const ordinaryDispatcher = s.runtime.scopes.manager.dispatcherForThread!(first.threadId);
    const desc = await ordinaryDispatcher.dispatch(
      { toolCallId: "d1", toolName: "describe_tools", args: { tools: ["questions"] } },
      { threadId: first.threadId, wakeId: "w1", scope: s.runtime.scopes.manager.buildToolScope(first.threadId) }
    );
    expect(desc.isError).toBeFalsy();
    expect(String((desc.result as { specs?: string }).specs)).toContain("### Tool: questions");
  } finally { s.close(); }
});
