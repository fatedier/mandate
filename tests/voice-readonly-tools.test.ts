import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  buildVoiceAssistantTools,
  buildVoiceResponsesToolSpecs,
  VOICE_READONLY_STANDALONE_TOOLS
} from "../src/server/modules/voice/voice-readonly-tools.js";
import {
  buildVoiceAssistantPrompt,
  buildVoiceFrontPrompt,
  buildVoiceResponsesInstructions,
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
    dummyTool("bookmarks"),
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

    // Concurrent identical async handoffs coalesce into a single submission.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const asyncHandoffs: string[] = [];
    const { dispatcher: asyncDisp } = buildVoiceAssistantTools({
      personalTools: [],
      personalDispatcher: {
        registry: { tools: {}, offeredSpecs: () => [] },
        dispatch: async () => ({ result: {} })
      },
      onHandoff: async ({ request }) => {
        asyncHandoffs.push(request);
        await gate;
        return { handoffId: `vho_async_${asyncHandoffs.length}`, status: "started" };
      }
    });
    const p1 = asyncDisp.dispatch({ toolCallId: "tc_c1", toolName: HANDOFF_TOOL_NAME, args: { request: "Deploy build" } }, fakeCtx);
    const p2 = asyncDisp.dispatch({ toolCallId: "tc_c2", toolName: HANDOFF_TOOL_NAME, args: { request: "  deploy   build " } }, fakeCtx);
    release();
    const [c1, c2] = await Promise.all([p1, p2]);
    expect(asyncHandoffs).toEqual(["Deploy build"]);
    expect(c1.result).toEqual({ handoffId: "vho_async_1", status: "started" });
    expect(c2.result).toEqual({ handoffId: "vho_async_1", status: "started", deduplicated: true });
  });

  test("voice prompts and message templates interpolate name, language, and handoff fields", () => {
    const livePrompt = buildVoiceFrontPrompt({ name: "Juno", language: "Chinese" });
    expect(livePrompt).toContain("You are the voice interface for Juno, the user's personal agent in Mandate.");
    expect(livePrompt).toContain("delegate to the client immediately.");
    expect(livePrompt).toContain("Reply in Chinese unless the user explicitly switches to another language.");

    const autoPrompt = buildVoiceFrontPrompt({ name: "Juno", language: "auto" });
    expect(autoPrompt).not.toContain("Reply in auto");

    const responsesPrompt = buildVoiceFrontPrompt({ name: "Juno", language: "auto", delegationMode: "responses" });
    expect(responsesPrompt).toContain("delegate to the backend assistant immediately.");
    expect(responsesPrompt).not.toContain("delegate to the client");

    const assistantPrompt = buildVoiceAssistantPrompt({ name: "Juno", language: "Japanese" });
    expect(assistantPrompt).toContain("You are the voice assistant supporting a live voice call for Juno, the user's personal agent in Mandate.");
    expect(assistantPrompt).toContain("call `handoff_to_personal`");
    expect(assistantPrompt).toContain("Reply in Japanese unless the user explicitly switches to another language.");

    const responsesInstructions = buildVoiceResponsesInstructions({
      name: "Juno",
      language: "Japanese",
      runtimeContext: null,
      recentDialogue: [],
      backendOnlyMode: true
    });
    expect(responsesInstructions).toContain("Reply in Japanese unless the user explicitly switches to another language.");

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

  test("buildVoiceResponsesToolSpecs exports Responses function JSON schemas and respects omitLocalWebSearch", () => {
    const { tools } = buildFixture();
    const webFetch = tools.find((t) => t.name === "web_fetch");
    expect(webFetch?.description).toContain("offset");
    expect(webFetch?.description).not.toMatch(/`read`|`bash`|read\/bash|saved to/i);
    const withSearch = buildVoiceResponsesToolSpecs(tools);
    expect(withSearch.map((t) => t.name)).toContain("web_search");
    expect(withSearch.map((t) => t.name)).toContain(HANDOFF_TOOL_NAME);
    for (const spec of withSearch) {
      expect(spec.type).toBe("function");
      expect(spec.parameters.type).toBe("object");
      expect("$schema" in spec.parameters).toBe(false);
    }

    const withoutSearch = buildVoiceResponsesToolSpecs(tools, { omitLocalWebSearch: true });
    expect(withoutSearch.map((t) => t.name)).not.toContain("web_search");
    expect(withoutSearch.map((t) => t.name)).toContain("threads");
    expect(withoutSearch.map((t) => t.name)).toContain(HANDOFF_TOOL_NAME);

    const instructions = buildVoiceResponsesInstructions({
      name: "Juno",
      runtimeContext: "Active project: alpha",
      recentDialogue: [{ role: "user", text: "Check tests" }]
    });
    expect(instructions).toContain("You are the voice assistant supporting a live voice call for Juno");
    expect(instructions).toContain("[Mandate context snapshot at call start]\nActive project: alpha");
    expect(instructions).toContain("[Recent personal conversation]\nUser: Check tests");

    // When snapshot + older dialogue exceeds maxChars, rules and newest turns survive while older turns drop first.
    const trimmed = buildVoiceResponsesInstructions({
      name: "Juno",
      runtimeContext: `SnapStart ${"x".repeat(4000)} SnapEnd`,
      recentDialogue: [
        { role: "user", text: "OLDEST_TURN_SHOULD_DROP " + "a".repeat(2000) },
        { role: "assistant", text: "OLDER_REPLY_SHOULD_DROP " + "b".repeat(2000) },
        { role: "user", text: "NEWEST_USER_CORRECTION: deploy to staging instead" }
      ],
      maxChars: 2400
    });
    expect(trimmed.length).toBeLessThanOrEqual(2400);
    expect(trimmed).toContain("You are the voice assistant supporting a live voice call for Juno");
    expect(trimmed).toContain("NEWEST_USER_CORRECTION: deploy to staging instead");
    expect(trimmed).not.toContain("OLDEST_TURN_SHOULD_DROP");
  });
});
