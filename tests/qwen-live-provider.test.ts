import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { arrayBufferToBase64, base64ToArrayBuffer } from "../src/shared/base64.js";
import type { LiveWebSocket } from "../src/server/modules/voice/openai-live-provider.js";
import {
  QwenLiveProvider
} from "../src/server/modules/voice/qwen-live-provider.js";
import {
  buildVoiceFrontPrompt,
  buildVoiceResponsesInstructions
} from "../src/server/modules/voice/voice-texts.js";
import { VoiceCallOrchestrator } from "../src/server/modules/voice/voice-call-orchestrator.js";
import { VoiceCallStore } from "../src/server/modules/voice/voice-call-store.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { tempDir } from "./helpers/temp.js";
import type {
  VoiceAudioFrame,
  VoiceFrontDelegation,
  VoiceFrontDelegationProgressEvent,
  VoiceFrontEvents,
  VoiceFrontFunctionCall,
  VoiceFrontResponseUsage,
  VoiceFrontTranscriptDelta,
  VoiceProviderError
} from "../src/server/modules/voice/voice-front.js";

function createFakeSocket() {
  const sent: Array<Record<string, unknown>> = [];
  let closed = false;
  const sock: LiveWebSocket = {
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (raw: string) => {
      sent.push(JSON.parse(raw) as Record<string, unknown>);
    },
    close: (code?: number, reason?: string) => {
      if (closed) return;
      closed = true;
      sock.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
    }
  };
  return {
    sock,
    sent,
    emit: (payload: Record<string, unknown>) => {
      sock.onmessage?.({ data: JSON.stringify(payload) });
    },
    open: () => {
      sock.onopen?.();
    }
  };
}

function collectEvents() {
  const audio: VoiceAudioFrame[] = [];
  const transcripts: VoiceFrontTranscriptDelta[] = [];
  const delegations: VoiceFrontDelegation[] = [];
  const progress: VoiceFrontDelegationProgressEvent[] = [];
  const functionCalls: Array<{ delegationId: string; calls: readonly VoiceFrontFunctionCall[] }> = [];
  const responseCompletions: VoiceFrontResponseUsage[] = [];
  const speakingChanges: boolean[] = [];
  const usages: number[] = [];
  const errors: VoiceProviderError[] = [];
  const closes: string[] = [];

  const events: VoiceFrontEvents = {
    onAudio: (f) => audio.push(f),
    onTranscript: (t) => transcripts.push(t),
    onDelegation: (d) => delegations.push(d),
    onDelegationProgress: (p) => progress.push(p),
    onFunctionCalls: (fc) => functionCalls.push({ delegationId: fc.delegationId, calls: fc.calls }),
    onDelegationResponseComplete: (u) => responseCompletions.push(u),
    onOutputActiveChange: (s) => speakingChanges.push(s),
    onUsage: (u) => {
      if (u.seconds !== undefined) usages.push(u.seconds);
    },
    onError: (e) => errors.push(e),
    onClose: (r) => closes.push(r)
  };
  return {
    events,
    audio,
    transcripts,
    delegations,
    progress,
    functionCalls,
    responseCompletions,
    speakingChanges,
    usages,
    errors,
    closes
  };
}

describe("QwenLiveProvider helpers", () => {
  test("Qwen Responses prompts align foreground local tools with backend reasoning split", () => {
    const fgWithBackendWeb = buildVoiceFrontPrompt({ name: "Juno", language: "auto", foregroundToolsMode: true, webSearch: true });
    expect(fgWithBackendWeb).toContain("handoff_to_personal");
    expect(fgWithBackendWeb).toContain("or web search, delegate to the backend model");
    expect(fgWithBackendWeb).toContain("When the client sends commentary or an update, relay the substance naturally");
    expect(fgWithBackendWeb).not.toContain("You do not look up workspace state");

    const fgWithoutBackendWeb = buildVoiceFrontPrompt({ name: "Juno", language: "auto", foregroundToolsMode: true, webSearch: false });
    expect(fgWithoutBackendWeb).toContain("including web search and web fetch when configured");
    expect(fgWithoutBackendWeb).not.toContain("or web search, delegate to the backend model");

    const bg = buildVoiceResponsesInstructions({
      name: "Juno",
      runtimeContext: "Active project: Mandate",
      recentDialogue: [],
      backendOnlyMode: true,
      webSearch: true
    });
    expect(bg).toContain("built-in web search tool");
    expect(bg).toContain("handled directly by the foreground voice model");
    expect(bg).not.toContain("Read freely using your available read-only tools");
  });
});

describe("QwenLiveProvider", () => {
  test("handshakes via session.created -> session.update -> session.updated, resamples 24kHz input to 16kHz, and handles client delegation", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    const fake = createFakeSocket();
    const collected = collectEvents();

    const provider = new QwenLiveProvider({
      region: "cn-beijing",
      workspaceId: "ws-example",
      transcriptPauseMs: 40,
      speakingHangoverMs: 40,
      wsFactory: (url, headers) => {
        seenUrl = url;
        seenHeaders = headers;
        queueMicrotask(() => {
          fake.open();
          fake.emit({ type: "session.created", session: { id: "sess_1" } });
        });
        return fake.sock;
      }
    });

    const startPromise = provider.startSession(
      {
        apiKey: "sk-dash-test",
        model: "qwen-audio-4.0-realtime-preview",
        voice: "yunshu",
        language: "auto",
        systemPrompt: "Be helpful.",
        delegation: { type: "client" }
      },
      collected.events,
      { replayTurns: [{ role: "user", text: "Prior question" }] }
    );

    // Wait for session.update to be sent after session.created.
    await new Promise((r) => setTimeout(r, 10));
    expect(seenUrl).toBe("wss://ws-example.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live");
    expect(seenHeaders.Authorization).toBe("Bearer sk-dash-test");
    expect(fake.sent).toHaveLength(1);
    const updateMsg = fake.sent[0]!;
    expect(updateMsg.type).toBe("session.update");
    const sessionCfg = updateMsg.session as Record<string, unknown>;
    expect(sessionCfg.model).toBe("qwen-audio-4.0-realtime-preview");
    expect(sessionCfg.voice).toBe("yunshu");
    expect(sessionCfg.turn_detection).toEqual({ type: "duplex" });
    expect(sessionCfg.delegation).toEqual({ type: "client" });
    expect(String(sessionCfg.instructions)).toContain("Prior question");
    expect("input" in sessionCfg).toBe(false);

    fake.emit({ type: "session.updated", session: { id: "sess_1" } });
    const session = await startPromise;

    // 24 kHz input (480 samples = 960 bytes) is downsampled to 16 kHz (320 samples = 640 bytes).
    const pcm24k = new Int16Array(480).fill(1000);
    session.sendAudio({ pcm: pcm24k.buffer, sampleRate: 24_000, channels: 1 });
    const audioMsg = fake.sent.find((m) => m.type === "session.input_audio.append");
    expect(audioMsg).toBeDefined();
    expect(typeof audioMsg!.event_id).toBe("string");
    expect(base64ToArrayBuffer(String(audioMsg!.audio)).byteLength).toBe(640);

    // Incoming 24 kHz output audio triggers onAudio and RMS speaking detection.
    const loudOut = new Int16Array(240).fill(4000);
    fake.emit({
      type: "session.output_audio.delta",
      delta: arrayBufferToBase64(loudOut.buffer),
      start_ms: 0,
      end_ms: 10
    });
    expect(collected.audio).toHaveLength(1);
    expect(collected.audio[0]!.sampleRate).toBe(24_000);
    expect(collected.speakingChanges).toEqual([true]);

    // Client delegation reads top-level delegation_id.
    fake.emit({
      type: "session.delegation.created",
      delegation_id: "control_abc",
      offset_ms: 500
    });
    expect(collected.delegations).toEqual([
      { delegationId: "control_abc", offsetMs: 500, target: "client" }
    ]);

    // Commentary without delegationId omits delegation_id (never sends null).
    let delivered = false;
    const commentaryPromise = session.deliverCommentary({
      text: "Here is your answer.",
      delegationId: null,
      onDelivered: () => {
        delivered = true;
      }
    });
    await new Promise((r) => setTimeout(r, 5));
    const commentaryMsg = fake.sent.find((m) => m.type === "session.commentary.append")!;
    expect(commentaryMsg.content).toBe("Here is your answer.");
    expect("delegation_id" in commentaryMsg).toBe(false);
    fake.emit({ type: "session.commentary.appended", client_event_id: commentaryMsg.event_id });
    await commentaryPromise;
    expect(delivered).toBe(true);

    // Thinking without delegationId is a clean no-op; with delegationId sends and swallows ack error.
    await session.deliverThinking({ text: "Ignored without id", delegationId: null });
    expect(fake.sent.filter((m) => m.type === "session.thinking.append")).toHaveLength(0);

    const thinkingPromise = session.deliverThinking({ text: "Checking...", delegationId: "control_abc" });
    await new Promise((r) => setTimeout(r, 5));
    const thinkingMsg = fake.sent.find((m) => m.type === "session.thinking.append")!;
    expect(thinkingMsg.delegation_id).toBe("control_abc");
    fake.emit({
      type: "error",
      error: { type: "invalid_request_error", code: "invalid_value", message: "bad hint", event_id: thinkingMsg.event_id }
    });
    await thinkingPromise;
    expect(collected.errors).toHaveLength(0);

    // Usage & clean close.
    fake.emit({ type: "session.usage.updated", usage: { seconds: 12.5 } });
    expect(collected.usages).toEqual([12.5]);

    const closePromise = session.close("user-stop");
    await new Promise((r) => setTimeout(r, 5));
    const closeMsg = fake.sent.find((m) => m.type === "session.close");
    expect(closeMsg).toBeDefined();
    expect(typeof closeMsg!.event_id).toBe("string");
    fake.emit({ type: "session.closed", reason: "client_closed", usage: { seconds: 14.2 } });
    const closeResult = await closePromise;
    expect(closeResult.usageSeconds).toBe(14.2);
  });

  test("responses mode omits reasoning, places web_search in delegation.responses.tools and local tools in session.tools, and submits function_call_output via session.item.create", async () => {
    const fake = createFakeSocket();
    const collected = collectEvents();

    const provider = new QwenLiveProvider({
      region: "ap-southeast-1",
      workspaceId: "ws-sg",
      wsFactory: () => {
        queueMicrotask(() => {
          fake.open();
          fake.emit({ type: "session.created" });
        });
        return fake.sock;
      }
    });

    const startPromise = provider.startSession(
      {
        apiKey: "sk-dash-test",
        model: "qwen-audio-3.1-realtime-flash",
        voice: "longanqian_v3.1",
        language: "Simplified Chinese",
        systemPrompt: "Voice assistant.",
        delegation: {
          type: "responses",
          model: "qwen3.8-flash",
          instructions: "Backend instructions.",
          reasoningEffort: "high",
          webSearch: true,
          tools: [
            {
              type: "function",
              name: "read_notes",
              description: "Read user notes",
              parameters: { type: "object", properties: { query: { type: "string" } } }
            }
          ]
        }
      },
      collected.events
    );

    await new Promise((r) => setTimeout(r, 10));
    const updateSession = fake.sent[0]!.session as Record<string, unknown>;
    expect(updateSession.model).toBe("qwen-audio-3.1-realtime-flash");
    expect("turn_detection" in updateSession).toBe(false);
    expect(updateSession.delegation).toEqual({
      type: "responses",
      responses: {
        model: "qwen3.8-flash",
        instructions: "Backend instructions.",
        tools: [{ type: "web_search" }]
      }
    });
    expect(updateSession.tools).toEqual([
      {
        type: "function",
        name: "read_notes",
        description: "Read user notes",
        parameters: { type: "object", properties: { query: { type: "string" } } }
      }
    ]);

    fake.emit({ type: "session.updated" });
    const session = await startPromise;

    // Foreground function call via session.event deduplicates repeated call_ids.
    const fgCallItem = {
      id: "f0:item_1",
      type: "function_call",
      status: "completed",
      call_id: "f0:call_1",
      name: "read_notes",
      arguments: '{"query":"shopping"}'
    };
    fake.emit({
      type: "session.event",
      event: { type: "response.output_item.added", response_id: "f0:resp_1", item: fgCallItem }
    });
    fake.emit({
      type: "session.event",
      event: { type: "response.output_item.done", response_id: "f0:resp_1", item: fgCallItem }
    });
    fake.emit({
      type: "session.event",
      event: { type: "response.output_item.done", response_id: "f0:resp_1", item: fgCallItem }
    });
    // Flush batch cleanly (either via response.done or micro-batch timer).
    await new Promise((r) => setTimeout(r, 30));

    expect(collected.progress).toContainEqual({
      kind: "function-call-started",
      delegationId: "f0:resp_1",
      itemId: "f0:item_1",
      callId: "f0:call_1",
      name: "read_notes",
      foreground: true
    });
    expect(collected.functionCalls).toEqual([
      {
        delegationId: "f0:resp_1",
        calls: [
          {
            delegationId: "f0:resp_1",
            callId: "f0:call_1",
            name: "read_notes",
            argumentsJson: '{"query":"shopping"}'
          }
        ]
      }
    ]);

    // Submitting tool output uses session.item.create (and never response.create), without synthetic completion.
    session.submitToolOutputs?.([{ callId: "f0:call_1", output: '{"items":["milk"]}' }], { triggerResponse: true });
    const itemCreates = fake.sent.filter((m) => m.type === "session.item.create");
    expect(itemCreates).toHaveLength(1);
    expect(itemCreates[0]!.item).toEqual({
      type: "function_call_output",
      call_id: "f0:call_1",
      output: '{"items":["milk"]}'
    });
    expect(fake.sent.some((m) => m.type === "response.create")).toBe(false);
    expect(collected.responseCompletions).toHaveLength(0);

    // Backend response.event streams reasoning + usage cleanly.
    fake.emit({
      type: "response.event",
      delegation_id: "task_99",
      event: { type: "response.created", response: { id: "resp_99", model: "qwen3.8-flash" } }
    });
    fake.emit({
      type: "response.event",
      delegation_id: "task_99",
      event: { type: "response.reasoning_text.delta", item_id: "rs_1", delta: "Thinking..." }
    });
    fake.emit({
      type: "response.event",
      delegation_id: "task_99",
      event: {
        type: "response.completed",
        response: {
          id: "resp_99",
          model: "qwen3.8-flash",
          status: "completed",
          usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 }
        }
      }
    });
    expect(collected.responseCompletions[0]).toMatchObject({
      delegationId: "task_99",
      responseId: "resp_99",
      model: "qwen3.8-flash",
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165
    });

    await session.close();
  });

  test("orchestrator executes Qwen foreground calls after backend delegation without superseding or aborting sibling calls", async () => {
    const dir = tempDir("md-qwen-orch-");
    const db = new Database(":memory:");
    const callStore = new VoiceCallStore(db);
    const sse = new AgentSseEmitter();
    const fake = createFakeSocket();
    const provider = new QwenLiveProvider({
      region: "cn-beijing",
      workspaceId: "ws-example",
      closeTimeoutMs: 50,
      wsFactory: () => {
        queueMicrotask(() => {
          fake.open();
          fake.emit({ type: "session.created" });
          queueMicrotask(() => fake.emit({ type: "session.updated" }));
        });
        return fake.sock;
      }
    });

    const executed: string[] = [];
    const aborted: string[] = [];
    const recordedUsageStatuses: string[] = [];
    const orchestrator = new VoiceCallOrchestrator({
      activationId: "act_qwen_1",
      personalThreadId: "thr_personal",
      agentStore: {
        getOrCreatePersonalThread: () => ({ id: "thr_personal" }),
        appendMessage: () => ({ id: "msg_1" })
      } as never,
      callStore,
      sse,
      archiveDir: dir,
      timeZone: "UTC",
      model: "qwen-audio-4.0-realtime-preview",
      voice: "yunshu",
      idleTimeoutMs: 0,
      maxSessionMs: 0,
      delegationMode: "responses",
      delegationModel: "qwen3.8-flash",
      openFront: (events, replayTurns, signal) =>
        provider.startSession(
          {
            apiKey: "sk-dash-test",
            model: "qwen-audio-4.0-realtime-preview",
            voice: "yunshu",
            language: "auto",
            systemPrompt: "Voice assistant.",
            delegation: {
              type: "responses",
              model: "qwen3.8-flash",
              tools: [
                { type: "function", name: "read_notes", description: "Read notes", parameters: { type: "object" } },
                { type: "function", name: "read_tasks", description: "Read tasks", parameters: { type: "object" } }
              ]
            }
          },
          events,
          { replayTurns, signal }
        ),
      executeServerToolCall: async (call, signal) => {
        signal.addEventListener("abort", () => aborted.push(call.callId));
        await new Promise((r) => setTimeout(r, 25));
        executed.push(call.callId);
        return { ok: true, output: JSON.stringify({ tool: call.name, callId: call.callId }) };
      },
      onServerDelegationUsage: (u) => {
        recordedUsageStatuses.push(u.status);
      },
      handleDelegation: async () => ({ spokenText: "", stale: false, hadHandoff: false }),
      summarizeCall: async () => "summary"
    });

    const assistantStates: string[] = [];
    await orchestrator.attach({
      onAudio: () => {},
      onTranscript: () => {},
      onOutputActive: () => {},
      onAssistantState: (s) => assistantStates.push(s),
      onCallEntry: () => {},
      onError: () => {},
      onClose: () => {},
      onReconnecting: () => {},
      onResumed: () => {}
    });

    // 1. Trigger a backend Responses delegation first (sets activeServerDelegationId = "control_backend").
    fake.emit({ type: "session.delegation.created", delegation_id: "control_backend" });
    fake.emit({
      type: "response.event",
      delegation_id: "control_backend",
      event: { type: "error", error: { message: "Backend hiccup" } }
    });
    expect(recordedUsageStatuses).toEqual(["failed"]);

    // 2. While another backend delegation is active, fire two foreground tool calls across separate waves.
    fake.emit({ type: "session.delegation.created", delegation_id: "control_backend_2" });
    fake.emit({
      type: "session.event",
      event: {
        type: "response.output_item.done",
        response_id: "f0:resp_a",
        item: { id: "fc_1", type: "function_call", call_id: "f0:call_1", name: "read_notes", arguments: "{}" }
      }
    });
    // Wait until first foreground call is in-flight, then emit a second foreground call.
    await new Promise((r) => setTimeout(r, 20));
    fake.emit({
      type: "session.event",
      event: {
        type: "response.output_item.done",
        response_id: "f0:resp_b",
        item: { id: "fc_2", type: "function_call", call_id: "f0:call_2", name: "read_tasks", arguments: "{}" }
      }
    });

    // Wait for both queued foreground calls to finish.
    await new Promise((r) => setTimeout(r, 120));
    expect(aborted).toEqual([]);
    expect(executed).toEqual(["f0:call_1", "f0:call_2"]);

    const submittedOutputs = fake.sent
      .filter((m) => m.type === "session.item.create")
      .map((m) => (m.item as { call_id: string }).call_id);
    expect(submittedOutputs).toEqual(["f0:call_1", "f0:call_2"]);

    // Complete backend delegation 2 and verify assistant returns to idle.
    fake.emit({
      type: "response.event",
      delegation_id: "control_backend_2",
      event: { type: "response.completed", response: { id: "resp_2", status: "completed" } }
    });
    expect(assistantStates[assistantStates.length - 1]).toBe("idle");

    await orchestrator.endCall("user-stop");
    db.close();
  });

  test("classifies ModelUnavailable as rate-limit during handshake", async () => {
    const fake = createFakeSocket();
    const collected = collectEvents();
    const provider = new QwenLiveProvider({
      region: "cn-beijing",
      workspaceId: "ws-example",
      wsFactory: () => {
        queueMicrotask(() => {
          fake.open();
          fake.emit({ type: "session.created" });
          queueMicrotask(() => {
            fake.emit({
              type: "error",
              error: { type: "server_error", code: "ModelUnavailable", message: "Model is unavailable, please try again later." }
            });
          });
        });
        return fake.sock;
      }
    });

    await expect(
      provider.startSession(
        {
          apiKey: "sk-dash-test",
          model: "qwen-audio-4.0-realtime-preview",
          voice: "yunshu",
          language: "auto",
          systemPrompt: "Test"
        },
        collected.events
      )
    ).rejects.toThrow(/rate-limit: Model is unavailable/);
  });

  test("routes incomplete foreground function calls through cancellation and settles orchestrator activity", async () => {
    const dir = tempDir("md-qwen-cancel-");
    const db = new Database(":memory:");
    const callStore = new VoiceCallStore(db);
    const sse = new AgentSseEmitter();
    const fake = createFakeSocket();
    const provider = new QwenLiveProvider({
      region: "cn-beijing",
      workspaceId: "ws-example",
      closeTimeoutMs: 50,
      wsFactory: () => {
        queueMicrotask(() => {
          fake.open();
          fake.emit({ type: "session.created" });
          queueMicrotask(() => fake.emit({ type: "session.updated" }));
        });
        return fake.sock;
      }
    });

    const executed: string[] = [];
    const activities: Array<{ active: boolean; steps: Array<{ status: string }> } | null> = [];
    const states: string[] = [];
    const orchestrator = new VoiceCallOrchestrator({
      activationId: "act_qwen_cancel",
      personalThreadId: "thr_personal",
      agentStore: {
        getOrCreatePersonalThread: () => ({ id: "thr_personal" }),
        appendMessage: () => ({ id: "msg_1" })
      } as never,
      callStore,
      sse,
      archiveDir: dir,
      timeZone: "UTC",
      model: "qwen-audio-4.0-realtime-preview",
      voice: "yunshu",
      idleTimeoutMs: 0,
      maxSessionMs: 0,
      delegationMode: "responses",
      delegationModel: "qwen3.8-flash",
      openFront: (events, replayTurns, signal) =>
        provider.startSession(
          {
            apiKey: "sk-dash-test",
            model: "qwen-audio-4.0-realtime-preview",
            voice: "yunshu",
            language: "auto",
            systemPrompt: "Test",
            delegation: { type: "responses", model: "qwen3.8-flash" }
          },
          events,
          { replayTurns, signal }
        ),
      executeServerToolCall: async (call) => {
        executed.push(call.callId);
        return { ok: true, output: "{}" };
      },
      handleDelegation: async () => ({ spokenText: "", stale: false, hadHandoff: false }),
      summarizeCall: async () => "summary"
    });

    await orchestrator.attach({
      onAudio: () => {},
      onTranscript: () => {},
      onOutputActive: () => {},
      onAssistantState: (s) => states.push(s),
      onLiveActivity: (a) => activities.push(a),
      onCallEntry: () => {},
      onError: () => {},
      onClose: () => {},
      onReconnecting: () => {},
      onResumed: () => {}
    });

    // Incomplete foreground call after function-call-started submits cancellation output and settles activity.
    fake.emit({
      type: "session.event",
      event: {
        type: "response.output_item.added",
        response_id: "resp_inc",
        item: { id: "fc_inc", type: "function_call", status: "in_progress", call_id: "call_inc", name: "threads", arguments: "" }
      }
    });
    fake.emit({
      type: "session.event",
      event: {
        type: "response.output_item.done",
        response_id: "resp_inc",
        item: { id: "fc_inc", type: "function_call", status: "incomplete", call_id: "call_inc", name: "threads", arguments: "{}" }
      }
    });

    expect(executed).toEqual([]);
    const itemCreates = fake.sent.filter((m) => m.type === "session.item.create");
    expect(itemCreates).toHaveLength(1);
    expect(JSON.parse((itemCreates[0]!.item as { output: string }).output)).toMatchObject({ cancelled: true });
    const latestActivity = activities[activities.length - 1];
    expect(latestActivity?.active).toBe(false);
    expect(latestActivity?.steps.every((s) => s.status !== "running")).toBe(true);
    expect(states[states.length - 1]).toBe("idle");

    await orchestrator.endCall("user-stop");
    db.close();
  });
});
