import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  VoiceAssistantRunner,
  type VoiceAssistantStepResult
} from "../src/server/modules/voice/voice-assistant-runner.js";
import { buildVoiceAssistantTools } from "../src/server/modules/voice/voice-readonly-tools.js";
import { ToolDispatcher, ToolRegistry, type ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import type { WrappedDispatcher } from "../src/server/runtime/scope.js";

function makeReadOnlyEnv() {
  const waitingTool: ToolDefinition = {
    name: "waiting_on_you",
    description: "List waiting items",
    parameters: z.object({}),
    handler: async () => ({ items: [{ title: "Backend deploy", waiting: "question" }] })
  };
  const handoffs: Array<{ request: string; context?: string }> = [];
  const baseDispatcher: WrappedDispatcher = {
    registry: { tools: [waitingTool] as never, offeredSpecs: () => [] },
    dispatch: async (call) => {
      if (call.toolName === "waiting_on_you") {
        return { result: { items: [{ title: "Backend deploy", waiting: "question" }] } };
      }
      return { isError: true, error: `unknown tool ${call.toolName}` };
    }
  };
  const built = buildVoiceAssistantTools({
    personalTools: [waitingTool],
    personalDispatcher: baseDispatcher,
    onHandoff: async (h) => {
      handoffs.push(h);
      return { handoffId: `vho_${handoffs.length}`, status: "started" };
    }
  });
  return { ...built, handoffs };
}

describe("Layer 2 VoiceAssistantRunner", () => {
  const fakeToolCtx = { threadId: "thr_p", wakeId: "voice_call_1", scope: { kind: "manager" as const, managerDir: "/tmp", projectWorkingDirs: [] } };

  test("executes read-only tool loop and returns concise spoken reply while reporting tool callbacks", async () => {
    const env = makeReadOnlyEnv();
    let stepNum = 0;
    const toolEvents: string[] = [];

    const runner = new VoiceAssistantRunner({
      systemPrompt: "You are the voice assistant.",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async ({ messages }) => {
        stepNum += 1;
        if (stepNum === 1) {
          expect(JSON.stringify(messages)).toContain("What is waiting on me?");
          return {
            text: "",
            toolCalls: [{ toolCallId: "tc_1", toolName: "waiting_on_you", args: {} }]
          };
        }
        return {
          text: "Backend deploy has one question waiting on you.",
          toolCalls: []
        };
      }
    });

    runner.seed({
      runtimeContext: "Threads: Backend deploy",
      recentDialogue: [{ role: "user", text: "Earlier check" }]
    });

    const out = await runner.handleDelegation({
      delegationId: "del_1",
      transcriptWindow: [{ speaker: "user", text: "What is waiting on me?" }],
      onToolStart: (name) => toolEvents.push(`start:${name}`),
      onToolEnd: (name, ok) => toolEvents.push(`end:${name}:${ok}`)
    });

    expect(out.stale).toBe(false);
    expect(out.hadHandoff).toBe(false);
    expect(out.spokenText).toBe("Backend deploy has one question waiting on you.");
    expect(toolEvents).toEqual(["start:waiting_on_you", "end:waiting_on_you:true"]);
  });

  test("marks hadHandoff=true when handoff_to_personal is called", async () => {
    const env = makeReadOnlyEnv();
    let stepNum = 0;
    const runner = new VoiceAssistantRunner({
      systemPrompt: "You are the voice assistant.",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async () => {
        stepNum += 1;
        if (stepNum === 1) {
          return {
            text: "",
            toolCalls: [{
              toolCallId: "tc_h",
              toolName: "handoff_to_personal",
              args: { request: "Add a task to review voice PR", context: "From call" }
            }]
          };
        }
        return { text: "I sent that to the personal agent to add the task.", toolCalls: [] };
      }
    });

    const out = await runner.handleDelegation({
      delegationId: "del_2",
      transcriptWindow: [{ speaker: "user", text: "Add a task to review the voice PR" }]
    });

    expect(out.hadHandoff).toBe(true);
    expect(out.stale).toBe(false);
    expect(env.handoffs).toEqual([{ request: "Add a task to review voice PR", context: "From call" }]);
  });

  test("aborts superseded in-flight read-only delegation and marks it stale", async () => {
    const env = makeReadOnlyEnv();
    let releaseFirst!: () => void;
    let calls = 0;
    const runner = new VoiceAssistantRunner({
      systemPrompt: "Assistant",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async ({ signal }): Promise<VoiceAssistantStepResult> => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          if (signal.aborted) throw new Error("aborted");
          return { text: "Late answer", toolCalls: [] };
        }
        return { text: "Fresh answer", toolCalls: [] };
      }
    });

    const first = runner.handleDelegation({
      delegationId: "del_old",
      transcriptWindow: [{ speaker: "user", text: "First topic" }]
    });
    const second = runner.handleDelegation({
      delegationId: "del_new",
      transcriptWindow: [{ speaker: "user", text: "Actually tell me something else" }]
    });
    releaseFirst?.();

    const [res1, res2] = await Promise.all([first, second]);
    expect(res1.stale).toBe(true);
    expect(res2.stale).toBe(false);
    expect(res2.spokenText).toBe("Fresh answer");
  });

  test("summarizeCall runs a 0-tool completion and falls back deterministically on failure", async () => {
    const env = makeReadOnlyEnv();
    let offeredToolCount = -1;
    const runnerOk = new VoiceAssistantRunner({
      systemPrompt: "Assistant",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async ({ withTools }) => {
        offeredToolCount = withTools ? env.tools.length : 0;
        return { text: "- Checked open tasks\n- Handed off deploy run", toolCalls: [] };
      }
    });

    const summary = await runnerOk.summarizeCall({
      entries: [
        { id: 1, callId: "vcall_1", seq: 1, kind: "user", text: "Check tasks", meta: null, createdAt: "2026-11-28T12:00:00Z" },
        { id: 2, callId: "vcall_1", seq: 2, kind: "assistant", text: "Two open.", meta: null, createdAt: "2026-11-28T12:00:03Z" }
      ],
      durationMs: 65_000,
      handoffCount: 1
    });
    expect(offeredToolCount).toBe(0);
    expect(summary).toContain("Checked open tasks");

    const runnerFail = new VoiceAssistantRunner({
      systemPrompt: "Assistant",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async () => { throw new Error("provider down"); }
    });
    const fallback = await runnerFail.summarizeCall({
      entries: [{ id: 1, callId: "vcall_1", seq: 1, kind: "user", text: "Hi", meta: null, createdAt: "2026-11-28T12:00:00Z" }],
      durationMs: 65_000,
      handoffCount: 0
    });
    expect(fallback).toBe("Voice call ended (1m 5s). See the full transcript file for details.");
  });

  test("preserves sdkAssistantMessages and writtenBy across tool-call continuations for reasoning models", async () => {
    const env = makeReadOnlyEnv();
    const seenStep2Messages: Array<unknown> = [];
    let step = 0;

    const runner = new VoiceAssistantRunner({
      systemPrompt: "Assistant",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async ({ buildMessages }) => {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [{ toolCallId: "tc_r1", toolName: "waiting_on_you", args: {} }],
            writtenBy: { provider: "deepseek", model: "deepseek-reasoner" },
            sdkAssistantMessages: [{
              role: "assistant",
              content: [
                { type: "reasoning", text: "Let me check waiting_on_you." },
                { type: "tool-call", toolCallId: "tc_r1", toolName: "waiting_on_you", input: {} }
              ]
            }]
          };
        }
        // Same-model continuation should keep the reasoning part intact
        const replayed = buildMessages!({ replayTo: "deepseek-reasoner" });
        seenStep2Messages.push(...replayed);
        return { text: "Nothing waiting.", toolCalls: [] };
      }
    });

    const out = await runner.handleDelegation({
      delegationId: "del_reason",
      transcriptWindow: [{ speaker: "user", text: "Anything waiting?" }]
    });
    expect(out.spokenText).toBe("Nothing waiting.");
    const assistantMsg = seenStep2Messages.find((m) => (m as { role?: string }).role === "assistant") as { content?: Array<{ type?: string; text?: string }> };
    expect(assistantMsg?.content?.some((p) => p.type === "reasoning" && p.text === "Let me check waiting_on_you.")).toBe(true);
  });

  test("abortCurrent during a multi-tool batch prevents dispatching a second handoff_to_personal", async () => {
    const handoffs: string[] = [];
    let releaseLookup!: () => void;
    let resolveLookupEntered!: () => void;
    const lookupEntered = new Promise<void>((res) => { resolveLookupEntered = res; });

    const personalTools: ToolDefinition[] = [
      {
        name: "waiting_on_you",
        description: "slow lookup",
        parameters: z.object({}),
        handler: async () => {
          resolveLookupEntered();
          await new Promise<void>((res) => { releaseLookup = res; });
          return { waiting: [] };
        }
      }
    ];
    const reg = new ToolRegistry();
    for (const t of personalTools) reg.register(t);
    const personalDispatcher = new ToolDispatcher(reg);
    const wrapped: WrappedDispatcher = {
      registry: { get tools() { return reg.tools; }, offeredSpecs: () => reg.offeredSpecs() },
      dispatch: (c, ctx) => personalDispatcher.dispatch(c, ctx)
    };
    const built = buildVoiceAssistantTools({
      personalTools,
      personalDispatcher: wrapped,
      onHandoff: ({ request }) => {
        handoffs.push(request);
        return { handoffId: `vho_${handoffs.length}`, status: "started" };
      }
    });

    const runner = new VoiceAssistantRunner({
      systemPrompt: "Assistant",
      tools: built.tools,
      dispatcher: built.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async () => ({
        text: "",
        toolCalls: [
          { toolCallId: "tc_1", toolName: "handoff_to_personal", args: { request: "First task" } },
          { toolCallId: "tc_2", toolName: "waiting_on_you", args: {} },
          { toolCallId: "tc_3", toolName: "handoff_to_personal", args: { request: "Second task" } }
        ]
      })
    });

    const running = runner.handleDelegation({
      delegationId: "del_batch",
      transcriptWindow: [{ speaker: "user", text: "Do both" }]
    });
    await lookupEntered;
    // User presses Stop while the slow lookup is running after handoff #1
    runner.abortCurrent();
    releaseLookup();
    const out = await running;
    expect(out.stale).toBe(true);
    expect(out.hadHandoff).toBe(true);
    expect(handoffs).toEqual(["First task"]);
  });

  test("terminal abortCurrent({ force: true }) aborts follow-up Layer 2 LLM stream even after a handoff was submitted", async () => {
    const env = makeReadOnlyEnv();
    let step = 0;
    let step2Signal: AbortSignal | null = null;
    let releaseStep2!: () => void;
    let resolveStep2Entered!: () => void;
    const step2Entered = new Promise<void>((res) => { resolveStep2Entered = res; });

    const runner = new VoiceAssistantRunner({
      systemPrompt: "Assistant",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async ({ signal }) => {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            toolCalls: [{ toolCallId: "tc_ho", toolName: "handoff_to_personal", args: { request: "Add a note" } }]
          };
        }
        step2Signal = signal;
        resolveStep2Entered();
        await new Promise<void>((res) => { releaseStep2 = res; });
        return { text: "Done", toolCalls: [] };
      }
    });

    const running = runner.handleDelegation({
      delegationId: "del_hangup",
      transcriptWindow: [{ speaker: "user", text: "Add a note" }]
    });
    await step2Entered;
    runner.abortCurrent({ force: true });
    expect(step2Signal!.aborted).toBe(true);
    releaseStep2();
    const out = await running;
    expect(out.stale).toBe(true);
    expect(out.hadHandoff).toBe(true);
  });

  test("summarizeCall excludes interrupted assistant entries so unheard words are not summarized", async () => {
    const env = makeReadOnlyEnv();
    let capturedPrompt = "";
    const runner = new VoiceAssistantRunner({
      systemPrompt: "Assistant",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async ({ messages }) => {
        capturedPrompt = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        return { text: "- Checked tasks", toolCalls: [] };
      }
    });

    await runner.summarizeCall({
      durationMs: 30_000,
      handoffCount: 0,
      entries: [
        { id: 1, callId: "vcall_1", seq: 1, kind: "user", text: "Check tasks", meta: null, createdAt: "2026-11-28T12:00:00Z" },
        { id: 2, callId: "vcall_1", seq: 2, kind: "assistant", text: "Unheard interrupted claim [interrupted]", meta: { interrupted: true }, createdAt: "2026-11-28T12:00:01Z" },
        { id: 3, callId: "vcall_1", seq: 3, kind: "assistant", text: "You have two open tasks.", meta: null, createdAt: "2026-11-28T12:00:02Z" }
      ]
    });

    expect(capturedPrompt).toContain("Check tasks");
    expect(capturedPrompt).toContain("You have two open tasks.");
    expect(capturedPrompt).not.toContain("Unheard interrupted claim");
  });
});
