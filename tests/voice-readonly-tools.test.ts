import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  buildVoiceAssistantTools,
  VOICE_READONLY_STANDALONE_TOOLS
} from "../src/server/modules/voice/voice-readonly-tools.js";
import {
  buildVoiceAssistantPrompt,
  buildVoiceFrontPrompt,
  HANDOFF_TOOL_NAME,
  voiceCallFallbackSummary,
  voiceCallSummaryMessage,
  voiceCallSummaryRequest,
  voiceHandoffMessage,
  voicePauseAskUserNotice,
  voicePauseToolReviewNotice
} from "../src/server/modules/voice/voice-texts.js";
import type { ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import type { WrappedDispatcher } from "../src/server/runtime/scope.js";

function dummyTool(name: string, schema: z.ZodType = z.object({ action: z.string().optional() })): ToolDefinition {
  return {
    name,
    description: `Tool ${name}`,
    parameters: schema,
    handler: async (args) => ({ tool: name, args })
  };
}

describe("strict read-only voice tool pack & handoff_to_personal", () => {
  const fakeToolList: ToolDefinition[] = [
    dummyTool("threads"),
    dummyTool("task_board"),
    dummyTool("calendar"),
    dummyTool("canvas"),
    dummyTool("projects"),
    dummyTool("memory"),
    dummyTool("workers"),
    dummyTool("alarms"),
    dummyTool("schedules"),
    ...[...VOICE_READONLY_STANDALONE_TOOLS].map((n) => dummyTool(n)),
    // Forbidden tools that must NEVER enter Layer 2
    dummyTool("bash"),
    dummyTool("read"),
    dummyTool("write"),
    dummyTool("edit"),
    dummyTool("subagent"),
    dummyTool("stop_task"),
    dummyTool("schedule_wake"),
    dummyTool("cancel_alarm"),
    dummyTool("create_project"),
    dummyTool("archive_project"),
    dummyTool("memory_remember"),
    dummyTool("memory_update"),
    dummyTool("memory_forget"),
    dummyTool("manage_skill"),
    dummyTool("request_skill_review"),
    dummyTool("skill"),
    dummyTool("read_skill_reference"),
    dummyTool("notify"),
    dummyTool("questions")
  ];

  function buildFixture() {
    const forwarded: Array<{ toolName: string; args: unknown }> = [];
    const handoffs: Array<{ request: string; context?: string }> = [];
    let handoffSeq = 0;
    const baseDispatcher: WrappedDispatcher = {
      registry: { tools: fakeToolList as never, offeredSpecs: () => [] },
      dispatch: async (call) => {
        forwarded.push({ toolName: call.toolName, args: call.args });
        return { result: { ok: true, tool: call.toolName, args: call.args } };
      }
    };
    let clock = 10_000;
    const built = buildVoiceAssistantTools({
      personalTools: fakeToolList,
      personalDispatcher: baseDispatcher,
      onHandoff: async ({ request, context }) => {
        handoffs.push({ request, context });
        handoffSeq += 1;
        return { handoffId: `vho_${handoffSeq}`, status: "started" };
      },
      now: () => clock
    });
    return { ...built, forwarded, handoffs, advanceClock: (ms: number) => { clock += ms; } };
  }

  const fakeCtx = { threadId: "thr_personal", wakeId: "wake_1", scope: { kind: "manager" as const, managerDir: "/tmp", projectWorkingDirs: [] } };

  test("excludes all mutating and local tools from both schema list and dispatcher", async () => {
    const { tools, dispatcher, forwarded } = buildFixture();
    const names = new Set(tools.map((t) => t.name));

    for (const forbidden of [
      "bash", "read", "write", "edit", "subagent", "stop_task",
      "schedule_wake", "cancel_alarm", "create_project", "archive_project",
      "memory_remember", "memory_update", "memory_forget",
      "manage_skill", "request_skill_review", "skill", "read_skill_reference",
      "notify", "questions"
    ]) {
      expect(names.has(forbidden)).toBe(false);
      const res = await dispatcher.dispatch({ toolCallId: "tc_1", toolName: forbidden, args: {} }, fakeCtx);
      expect(res.isError).toBe(true);
    }
    expect(forwarded).toHaveLength(0);
    expect(names.has(HANDOFF_TOOL_NAME)).toBe(true);
  });

  test("multi-action tools expose ONLY read actions in schema and reject mutating actions at runtime", async () => {
    const { tools, dispatcher, forwarded } = buildFixture();

    const schemaActions = (name: string) => {
      const def = tools.find((t) => t.name === name)!;
      const json = z.toJSONSchema(def.parameters) as { properties?: { action?: { enum?: string[] } } };
      return json.properties?.action?.enum ?? [];
    };

    expect(schemaActions("threads")).toEqual(["list", "read"]);
    expect(schemaActions("task_board")).toEqual(["list", "read"]);
    expect(schemaActions("calendar")).toEqual(["read"]);
    expect(schemaActions("canvas")).toEqual(["read", "outline"]);
    expect(schemaActions("projects")).toEqual(["list"]);
    expect(schemaActions("memory")).toEqual(["search", "read"]);
    expect(schemaActions("workers")).toEqual(["list", "status", "read"]);
    expect(schemaActions("alarms")).toEqual(["list"]);
    expect(schemaActions("schedules")).toEqual(["list"]);

    // Mutating actions hard-rejected at runtime
    for (const [toolName, badAction] of [
      ["threads", "send"],
      ["threads", "create"],
      ["task_board", "create"],
      ["task_board", "set_status"],
      ["calendar", "add"],
      ["calendar", "remove"],
      ["canvas", "publish"],
      ["canvas", "remove_section"],
      ["projects", "create"],
      ["projects", "archive"],
      ["memory", "remember"],
      ["memory", "update"],
      ["memory", "forget"],
      ["workers", "create"],
      ["workers", "archive"],
      ["workers", "restore"],
      ["alarms", "schedule"],
      ["alarms", "cancel"],
      ["schedules", "create"],
      ["schedules", "update"],
      ["schedules", "pause"],
      ["schedules", "resume"],
      ["schedules", "run_now"],
      ["schedules", "delete"]
    ] as const) {
      const res = await dispatcher.dispatch({ toolCallId: "tc_bad", toolName, args: { action: badAction } }, fakeCtx);
      expect(res.isError).toBe(true);
    }
    expect(forwarded).toHaveLength(0);

    // Permitted read actions forward cleanly
    const okThreads = await dispatcher.dispatch({ toolCallId: "tc_ok1", toolName: "threads", args: { action: "list" } }, fakeCtx);
    const okTasks = await dispatcher.dispatch({ toolCallId: "tc_ok2", toolName: "task_board", args: { action: "read", taskId: "tsk_1" } }, fakeCtx);
    const okCal = await dispatcher.dispatch({ toolCallId: "tc_ok3", toolName: "calendar", args: { action: "read" } }, fakeCtx);
    const okCanvas = await dispatcher.dispatch({ toolCallId: "tc_ok4", toolName: "canvas", args: { action: "outline", canvasId: "cnv_1" } }, fakeCtx);
    const okProjects = await dispatcher.dispatch({ toolCallId: "tc_ok5", toolName: "projects", args: { action: "list" } }, fakeCtx);
    const okMemory = await dispatcher.dispatch({ toolCallId: "tc_ok6", toolName: "memory", args: { action: "search", query: "prefs" } }, fakeCtx);
    const okWorkers = await dispatcher.dispatch({ toolCallId: "tc_ok7", toolName: "workers", args: { action: "list" } }, fakeCtx);
    const okAlarms = await dispatcher.dispatch({ toolCallId: "tc_ok8", toolName: "alarms", args: { action: "list" } }, fakeCtx);
    const okSchedules = await dispatcher.dispatch({ toolCallId: "tc_ok9", toolName: "schedules", args: { action: "list" } }, fakeCtx);
    expect(okThreads.isError).toBeUndefined();
    expect(okTasks.isError).toBeUndefined();
    expect(okCal.isError).toBeUndefined();
    expect(okCanvas.isError).toBeUndefined();
    expect(okProjects.isError).toBeUndefined();
    expect(okMemory.isError).toBeUndefined();
    expect(okWorkers.isError).toBeUndefined();
    expect(okAlarms.isError).toBeUndefined();
    expect(okSchedules.isError).toBeUndefined();
    expect(forwarded).toHaveLength(9);
  });

  test("handoff_to_personal submits once and deduplicates identical normalized requests within 10 seconds", async () => {
    const { dispatcher, handoffs, advanceClock } = buildFixture();

    const r1 = await dispatcher.dispatch({
      toolCallId: "tc_h1",
      toolName: HANDOFF_TOOL_NAME,
      args: { request: "Ask backend thread to run tests", context: "Thread thr_1" }
    }, fakeCtx);
    expect(r1.isError).toBeUndefined();
    expect(r1.result).toEqual({ handoffId: "vho_1", status: "started" });

    // Same request (case/whitespace variation) within 10s returns existing handoffId
    advanceClock(4_000);
    const r2 = await dispatcher.dispatch({
      toolCallId: "tc_h2",
      toolName: HANDOFF_TOOL_NAME,
      args: { request: "  ask   backend thread to run tests " }
    }, fakeCtx);
    expect(r2.result).toEqual({ handoffId: "vho_1", status: "started", deduplicated: true });
    expect(handoffs).toHaveLength(1);

    // After 10s window passes, submits a fresh handoff
    advanceClock(7_000);
    const r3 = await dispatcher.dispatch({
      toolCallId: "tc_h3",
      toolName: HANDOFF_TOOL_NAME,
      args: { request: "Ask backend thread to run tests" }
    }, fakeCtx);
    expect(r3.result).toEqual({ handoffId: "vho_2", status: "started" });
    expect(handoffs).toHaveLength(2);
  });

  test("voice prompts and message templates interpolate name, language, and handoff fields", () => {
    const livePrompt = buildVoiceFrontPrompt({ name: "Juno", language: "Chinese" });
    expect(livePrompt).toContain("You are the voice interface for Juno, the user's personal agent in Mandate.");
    expect(livePrompt).toContain("delegate to the client immediately.");
    expect(livePrompt).toContain("Reply in Chinese unless the user explicitly switches to another language.");

    const autoPrompt = buildVoiceFrontPrompt({ name: "Juno", language: "auto" });
    expect(autoPrompt).not.toContain("Reply in auto");

    const assistantPrompt = buildVoiceAssistantPrompt({ name: "Juno" });
    expect(assistantPrompt).toContain("You are the voice assistant supporting a live voice call for Juno, the user's personal agent in Mandate.");
    expect(assistantPrompt).toContain("call `handoff_to_personal`");

    expect(voiceHandoffMessage({ request: "Run tests", context: "Thread thr_1" })).toBe(
      "[Voice call handoff] The user asked for this during an active voice call:\n\nRun tests\n\nContext from the call:\nThread thr_1"
    );
    expect(voiceCallSummaryRequest()).toContain("The voice call has ended. Write a concise summary for the personal agent's main conversation");
    expect(voiceCallSummaryMessage({
      summary: "- Checked tasks",
      transcriptFile: "/tmp/call.md",
      durationLabel: "2m 10s",
      handoffCount: 1
    })).toBe(
      "[Voice call summary] (2m 10s, 1 handoff)\n\n- Checked tasks\n\nFull transcript: /tmp/call.md\n[End of voice call summary]"
    );
    expect(voiceCallFallbackSummary("1m 5s")).toBe(
      "Voice call ended (1m 5s). See the full transcript file for details."
    );
    expect(voicePauseAskUserNotice("Deploy to prod?")).toBe(
      "The personal agent has a question waiting for you on screen: Deploy to prod?"
    );
    expect(voicePauseToolReviewNotice()).toBe(
      "The personal agent paused a tool call for your review on screen."
    );
  });
});
