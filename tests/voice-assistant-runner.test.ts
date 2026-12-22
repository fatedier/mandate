import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  VoiceAssistantRunner,
  type VoiceAssistantStepResult
} from "../src/server/modules/voice/voice-assistant-runner.js";
import { buildVoiceAssistantTools } from "../src/server/modules/voice/voice-readonly-tools.js";
import { type ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import type { WrappedDispatcher } from "../src/server/runtime/scope.js";

function makeReadOnlyEnv() {
  const threadsTool: ToolDefinition = {
    name: "threads",
    description: "List threads",
    parameters: z.object({ action: z.enum(["list", "read"]) }),
    handler: async () => ({ threads: [{ title: "Backend deploy", state: "decision needed" }] })
  };
  const handoffs: Array<{ request: string; context?: string }> = [];
  const baseDispatcher: WrappedDispatcher = {
    registry: { tools: [threadsTool] as never, offeredSpecs: () => [] },
    dispatch: async (call) => {
      if (call.toolName === "threads") {
        return { result: { threads: [{ title: "Backend deploy", state: "decision needed" }] } };
      }
      return { isError: true, error: `unknown tool ${call.toolName}` };
    }
  };
  const built = buildVoiceAssistantTools({
    personalTools: [threadsTool],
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
            toolCalls: [{ toolCallId: "tc_1", toolName: "threads", args: { action: "list" } }]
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
    expect(toolEvents).toEqual(["start:threads", "end:threads:true"]);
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

  test("summarizeCall excludes interrupted assistant entries, omits seedMessages, and uses a dedicated summary prompt", async () => {
    const env = makeReadOnlyEnv();
    let capturedSystem = "";
    let capturedPrompt = "";
    const runner = new VoiceAssistantRunner({
      systemPrompt: "LIVE VOICE ASSISTANT PROMPT — reply aloud with zero markdown.",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async ({ system, messages }) => {
        capturedSystem = system;
        capturedPrompt = messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        return { text: "- Checked tasks", toolCalls: [] };
      }
    });

    runner.seed({
      runtimeContext: "SEED_RUNTIME_CONTEXT_SHOULD_NOT_APPEAR",
      recentDialogue: [{ role: "user", text: "SEED_RECENT_DIALOGUE_SHOULD_NOT_APPEAR" }]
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

    expect(capturedSystem).not.toContain("LIVE VOICE ASSISTANT PROMPT");
    expect(capturedSystem).toContain("Markdown bullet points");
    expect(capturedPrompt).toContain("Check tasks");
    expect(capturedPrompt).toContain("You have two open tasks.");
    expect(capturedPrompt).not.toContain("Unheard interrupted claim");
    expect(capturedPrompt).not.toContain("SEED_RUNTIME_CONTEXT_SHOULD_NOT_APPEAR");
    expect(capturedPrompt).not.toContain("SEED_RECENT_DIALOGUE_SHOULD_NOT_APPEAR");
  });

  test("rolling history stores the last user utterance rather than a trailing assistant ack from transcriptWindow", async () => {
    const env = makeReadOnlyEnv();
    const seenHistories: Array<Array<{ role: string; content: unknown }>> = [];
    const runner = new VoiceAssistantRunner({
      systemPrompt: "Assistant",
      tools: env.tools,
      dispatcher: env.dispatcher,
      buildToolContext: () => fakeToolCtx,
      completeStep: async ({ messages }) => {
        seenHistories.push(messages.map((m) => ({ role: m.role, content: m.content })));
        return { text: "Two tasks are open.", toolCalls: [] };
      }
    });

    await runner.handleDelegation({
      delegationId: "del_1",
      transcriptWindow: [
        { speaker: "user", text: "How many tasks are open?" },
        { speaker: "assistant", text: "One second, checking now." }
      ]
    });
    await runner.handleDelegation({
      delegationId: "del_2",
      transcriptWindow: [{ speaker: "user", text: "Which one is due first?" }]
    });

    const secondCall = seenHistories[1]!;
    expect(secondCall).toContainEqual({ role: "user", content: "How many tasks are open?" });
    expect(secondCall).not.toContainEqual({ role: "user", content: "One second, checking now." });
  });
});
