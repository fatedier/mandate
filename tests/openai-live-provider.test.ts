import { describe, expect, test } from "bun:test";
import { splitForLiveAppend } from "../src/server/modules/voice/live-append.js";
import { OpenAiLiveProvider, type LiveWebSocket } from "../src/server/modules/voice/openai-live-provider.js";
import type { VoiceFrontEvents } from "../src/server/modules/voice/voice-front.js";
import { arrayBufferToBase64 } from "../src/shared/base64.js";

class FakeLiveSocket implements LiveWebSocket {
  onopen: (() => void) | null = null;
  onmessage: ((msg: { data: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  closed = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
  }

  emitOpen(): void {
    this.onopen?.();
  }

  emitServer(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function pcmFrame(amplitude: number, samples = 480): ArrayBuffer {
  const buf = new ArrayBuffer(samples * 2);
  const view = new Int16Array(buf);
  for (let i = 0; i < samples; i++) {
    view[i] = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * i) / 24));
  }
  return buf;
}

function noopEvents(overrides: Partial<VoiceFrontEvents> = {}): VoiceFrontEvents {
  return {
    onAudio: () => {},
    onTranscript: () => {},
    onDelegation: () => {},
    onOutputActiveChange: () => {},
    onUsage: () => {},
    onError: () => {},
    onClose: () => {},
    ...overrides
  };
}

describe("splitForLiveAppend", () => {
  test("preserves empty string for thinking auto-ack suppression and chunks CJK/ASCII safely under 500 tokens", () => {
    expect(splitForLiveAppend("")).toEqual([""]);
    const cjk = "这是一段很长的中文播报内容，用于验证客户端分片不会超过五百个令牌上限。".repeat(30);
    const chunks = splitForLiveAppend(cjk);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.join("")).toBe(cjk);
    for (const chunk of chunks) {
      expect(Array.from(chunk).length).toBeLessThanOrEqual(400);
    }
  });
});

describe("OpenAiLiveProvider (gpt-live-1)", () => {
  test("handshakes with strict session.start, replayTurns input, auth headers, and waits for session.started", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    const sock = new FakeLiveSocket();
    const provider = new OpenAiLiveProvider({
      wsFactory: (url, headers) => {
        seenUrl = url;
        seenHeaders = headers;
        return sock;
      },
      transcriptPauseMs: 50,
      speakingHangoverMs: 40
    });

    const startPromise = provider.startSession(
      {
        apiKey: "sk-live-test",
        model: "gpt-live-1",
        voice: "marin",
        language: "auto",
        systemPrompt: "Be concise."
      },
      noopEvents(),
      {
        replayTurns: [
          { role: "user", text: "Check open tasks" },
          { role: "assistant", text: "You have two open tasks." }
        ]
      }
    );

    sock.emitOpen();
    expect(seenUrl).toBe("wss://api.openai.com/v1/live/sessions");
    expect(seenHeaders.Authorization).toBe("Bearer sk-live-test");
    expect(sock.sent).toHaveLength(1);
    const startFrame = sock.sent[0]!;
    expect(startFrame.type).toBe("session.start");
    expect(startFrame.session).toEqual({
      model: "gpt-live-1",
      instructions: "Be concise.",
      audio: {
        format: { type: "audio/pcm", rate: 24000 },
        output: { voice: "marin" }
      },
      delegation: { type: "client" },
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Check open tasks" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "You have two open tasks." }] }
      ]
    });

    sock.emitServer({ type: "session.started", session: { id: "lsess_1" } });
    const session = await startPromise;
    expect(session.model).toBe("gpt-live-1");

    // Mute/unmute + audio append
    session.setMuted(true);
    session.setMuted(false);
    session.sendAudio({ pcm: pcmFrame(0.2, 160), sampleRate: 24000, channels: 1 });
    expect(sock.sent.slice(1).map((m) => m.type)).toEqual([
      "session.input_audio.mute",
      "session.input_audio.unmute",
      "session.input_audio.append"
    ]);

    // Close waits for session.closed usage.seconds
    const closePromise = session.close("user-stop");
    expect(sock.sent.at(-1)?.type).toBe("session.close");
    sock.emitServer({ type: "session.closed", reason: "client_closed", usage: { seconds: 19.5 } });
    expect(await closePromise).toEqual({ usageSeconds: 19.5 });
  });

  test("handles Azure auth, RMS speaking detection (ignoring silence), transcripts, delegation, and acked commentary/thinking", async () => {
    let seenHeaders: Record<string, string> = {};
    const sock = new FakeLiveSocket();
    const speakingChanges: boolean[] = [];
    const transcripts: Array<{ speaker: string; text: string; isFinal: boolean }> = [];
    const delegations: Array<{ delegationId: string; offsetMs?: number }> = [];
    const usages: Array<{ seconds?: number }> = [];

    const provider = new OpenAiLiveProvider({
      baseURL: "wss://demo.openai.azure.com/openai/v1/live/sessions",
      deployment: "live-prod",
      wsFactory: (_url, headers) => {
        seenHeaders = headers;
        return sock;
      },
      transcriptPauseMs: 40,
      speakingHangoverMs: 40,
      appendAckTimeoutMs: 500
    });

    const startPromise = provider.startSession(
      { apiKey: "az-key", model: "gpt-live-1", voice: "marin", language: "en", systemPrompt: "Hi" },
      noopEvents({
        onOutputActiveChange: (s) => speakingChanges.push(s),
        onTranscript: (d) => transcripts.push({ speaker: d.speaker, text: d.text, isFinal: d.isFinal }),
        onDelegation: (d) => delegations.push({ delegationId: d.delegationId, offsetMs: d.offsetMs }),
        onUsage: (u) => usages.push(u)
      })
    );
    sock.emitOpen();
    expect(seenHeaders["api-key"]).toBe("az-key");
    expect((sock.sent[0]!.session as Record<string, unknown>).model).toBe("live-prod");
    sock.emitServer({ type: "session.started" });
    const session = await startPromise;

    // Near-silent output audio should NOT trigger speaking=true
    sock.emitServer({ type: "session.output_audio.delta", delta: arrayBufferToBase64(pcmFrame(0.0005)) });
    expect(speakingChanges).toEqual([]);

    // Energetic output audio triggers speaking=true, then returns to false after hangover
    sock.emitServer({ type: "session.output_audio.delta", delta: arrayBufferToBase64(pcmFrame(0.3)) });
    expect(speakingChanges).toEqual([true]);
    await new Promise((r) => setTimeout(r, 70));
    expect(speakingChanges).toEqual([true, false]);

    // User transcript deltas stay open across delegation.created and finalize after normal transcriptPauseMs
    sock.emitServer({ type: "session.input_transcript.delta", delta: "Check ", start_ms: 0, end_ms: 200 });
    sock.emitServer({ type: "session.input_transcript.delta", delta: "tasks", start_ms: 200, end_ms: 500 });
    sock.emitServer({ type: "session.delegation.created", offset_ms: 520, delegation: { id: "del_1", target: "client" } });
    expect(delegations).toEqual([{ delegationId: "del_1", offsetMs: 520 }]);
    expect(transcripts.some((t) => t.speaker === "user" && t.isFinal && t.text === "Check tasks")).toBe(false);
    await new Promise((r) => setTimeout(r, 70));
    expect(transcripts.some((t) => t.speaker === "user" && t.isFinal && t.text === "Check tasks")).toBe(true);

    // Thinking + commentary send `event_id` and await matching `client_event_id` acks
    const thinkPromise = session.deliverThinking({ text: "", delegationId: "del_1" });
    const thinkSent = sock.sent.at(-1)!;
    expect(thinkSent.type).toBe("session.thinking.append");
    expect(thinkSent.delegation_id).toBe("del_1");
    expect(thinkSent.content).toBe("");
    expect(typeof thinkSent.event_id).toBe("string");
    expect(thinkSent.client_event_id).toBeUndefined();
    sock.emitServer({ type: "session.thinking.appended", client_event_id: thinkSent.event_id });
    await thinkPromise;

    const commPromise = session.deliverCommentary({ text: "Two tasks are open.", delegationId: "del_1" });
    const commSent = sock.sent.at(-1)!;
    expect(commSent.type).toBe("session.commentary.append");
    expect(commSent.delegation_id).toBe("del_1");
    expect(typeof commSent.event_id).toBe("string");
    expect(commSent.client_event_id).toBeUndefined();
    sock.emitServer({ type: "session.commentary.appended", client_event_id: commSent.event_id });
    await commPromise;

    sock.emitServer({ type: "session.usage.updated", usage: { seconds: 12 } });
    expect(usages).toEqual([{ seconds: 12 }]);

    const closing = session.close("done");
    sock.emitServer({ type: "session.closed", usage: { seconds: 13 } });
    await closing;
  });

  test("splitForLiveAppend enforces <= 500 UTF-8 bytes even for dense numeric/comma lists, and custom Azure hostname with deployment uses api-key + deployment model", async () => {
    const dense = Array.from({ length: 300 }, (_, i) => String(i % 10)).join(",");
    expect(dense.length).toBe(599);
    const chunks = splitForLiveAppend(dense);
    expect(chunks.length).toBeGreaterThan(1);
    const enc = new TextEncoder();
    for (const chunk of chunks) {
      expect(enc.encode(chunk).length).toBeLessThanOrEqual(500);
    }
    expect(chunks.join("")).toBe(dense);

    let seenHeaders: Record<string, string> = {};
    const sock = new FakeLiveSocket();
    const provider = new OpenAiLiveProvider({
      baseURL: "wss://voice-gateway.corp.example/openai/v1/live/sessions",
      deployment: "my-live-deploy",
      wsFactory: (_url, headers) => {
        seenHeaders = headers;
        return sock;
      }
    });
    const startPromise = provider.startSession(
      { apiKey: "az-custom-key", model: "gpt-live-1", voice: "marin", language: "en", systemPrompt: "Hi" },
      noopEvents()
    );
    sock.emitOpen();
    expect(seenHeaders["api-key"]).toBe("az-custom-key");
    expect(seenHeaders.authorization).toBeUndefined();
    expect((sock.sent[0]!.session as Record<string, unknown>).model).toBe("my-live-deploy");
    sock.emitServer({ type: "session.started" });
    const session = await startPromise;

    // Nested error.client_event_id rejects the pending append immediately (no 4s wait)
    const commPromise = session.deliverCommentary({ text: "Hi", delegationId: "del_e" });
    const commSent = sock.sent.at(-1)!;
    sock.emitServer({ type: "error", error: { message: "bad append", client_event_id: commSent.event_id } });
    await expect(commPromise).rejects.toThrow("bad append");

    // Multi-chunk commentary stops before sending chunk 2 when shouldAbort flips mid-flight
    let aborted = false;
    const twoChunkText = "a".repeat(700);
    const sentBefore = sock.sent.length;
    const multiPromise = session.deliverCommentary({
      text: twoChunkText,
      delegationId: "del_m",
      shouldAbort: () => aborted
    });
    const firstChunk = sock.sent[sentBefore]!;
    aborted = true;
    sock.emitServer({ type: "session.commentary.appended", client_event_id: firstChunk.event_id });
    await multiPromise;
    expect(sock.sent.length).toBe(sentBefore + 1);

    // Transcript delta arriving between session.close and session.closed is flushed
    const lateTranscripts: string[] = [];
    const sock2 = new FakeLiveSocket();
    const provider2 = new OpenAiLiveProvider({
      wsFactory: () => sock2,
      transcriptPauseMs: 5_000,
      closeTimeoutMs: 500
    });
    const p2 = provider2.startSession(
      { apiKey: "k", model: "gpt-live-1", voice: "marin", language: "en", systemPrompt: "Hi" },
      noopEvents({
        onTranscript: (d) => { if (d.isFinal && d.speaker === "user") lateTranscripts.push(d.text); }
      })
    );
    sock2.emitOpen();
    sock2.emitServer({ type: "session.started" });
    const sess2 = await p2;
    const closing2 = sess2.close("user-stop");
    sock2.emitServer({ type: "session.input_transcript.delta", delta: "Late final words" });
    sock2.emitServer({ type: "session.closed", usage: { seconds: 9 } });
    await closing2;
    expect(lateTranscripts).toEqual(["Late final words"]);

    // Provider-initiated session.closed emits final cumulative usage before onClose
    const seenUsage: number[] = [];
    const sock3 = new FakeLiveSocket();
    const provider3 = new OpenAiLiveProvider({ wsFactory: () => sock3 });
    const p3 = provider3.startSession(
      { apiKey: "k", model: "gpt-live-1", voice: "marin", language: "en", systemPrompt: "Hi" },
      noopEvents({ onUsage: (u) => { if (u.seconds !== undefined) seenUsage.push(u.seconds); } })
    );
    sock3.emitOpen();
    sock3.emitServer({ type: "session.started" });
    await p3;
    sock3.emitServer({ type: "session.usage.updated", usage: { seconds: 60 } });
    sock3.emitServer({ type: "session.closed", reason: "timeout", usage: { seconds: 78 } });
    expect(seenUsage).toEqual([60, 78]);

    // Ack timeout does NOT invoke onDelivered (only a confirmed server ack does)
    const sock4 = new FakeLiveSocket();
    const provider4 = new OpenAiLiveProvider({ wsFactory: () => sock4, appendAckTimeoutMs: 25 });
    const p4 = provider4.startSession(
      { apiKey: "k", model: "gpt-live-1", voice: "marin", language: "en", systemPrompt: "Hi" },
      noopEvents()
    );
    sock4.emitOpen();
    sock4.emitServer({ type: "session.started" });
    const sess4 = await p4;
    let deliveredOnTimeout = false;
    await sess4.deliverCommentary({ text: "Unacked update", delegationId: null, onDelivered: () => { deliveredOnTimeout = true; } });
    expect(deliveredOnTimeout).toBe(false);

    // Assistant transcript arriving just before close() without forwarded audio is marked interrupted.
    const assistantFinals: Array<{ text: string; interrupted?: boolean }> = [];
    const sock5 = new FakeLiveSocket();
    const provider5 = new OpenAiLiveProvider({ wsFactory: () => sock5, closeTimeoutMs: 50 });
    const p5 = provider5.startSession(
      { apiKey: "k", model: "gpt-live-1", voice: "marin", language: "en", systemPrompt: "Hi" },
      noopEvents({
        onTranscript: (d) => {
          if (d.speaker === "assistant" && d.isFinal) assistantFinals.push({ text: d.text, interrupted: d.interrupted });
        }
      })
    );
    sock5.emitOpen();
    sock5.emitServer({ type: "session.started" });
    const sess5 = await p5;
    sock5.emitServer({ type: "session.output_transcript.delta", delta: "Unheard pre-close answer", start_ms: 1000, end_ms: 1800 });
    const closing5 = sess5.close("user-stop");
    sock5.emitServer({ type: "session.closed" });
    await closing5;
    expect(assistantFinals).toEqual([{ text: "Unheard pre-close answer", interrupted: true }]);

    // Transport ws.onclose and provider session.closed right after text delta (before audio) mark assistant text interrupted.
    const disconnectFinals: Array<{ text: string; interrupted?: boolean }> = [];
    const sock6 = new FakeLiveSocket();
    const provider6 = new OpenAiLiveProvider({ wsFactory: () => sock6 });
    const p6 = provider6.startSession(
      { apiKey: "k", model: "gpt-live-1", voice: "marin", language: "en", systemPrompt: "Hi" },
      noopEvents({
        onTranscript: (d) => {
          if (d.speaker === "assistant" && d.isFinal) disconnectFinals.push({ text: d.text, interrupted: d.interrupted });
        }
      })
    );
    sock6.emitOpen();
    sock6.emitServer({ type: "session.started" });
    await p6;
    sock6.emitServer({ type: "session.output_transcript.delta", delta: "Unheard on disconnect" });
    sock6.onclose?.({ code: 1006 });
    expect(disconnectFinals).toEqual([{ text: "Unheard on disconnect", interrupted: true }]);
  });

  test("surfaces WebSocket handshake error details, strips URL query strings, and classifies HTTP 401/403/429", async () => {
    const startWithError = (event: unknown) => {
      const sock = new FakeLiveSocket();
      const provider = new OpenAiLiveProvider({ wsFactory: () => sock });
      const p = provider.startSession(
        { apiKey: "k", model: "gpt-live-1", voice: "marin", language: "en", systemPrompt: "Hi" },
        noopEvents()
      );
      sock.onerror?.(event);
      return p;
    };

    await expect(
      startWithError({
        message: "WebSocket connection to 'wss://proxy.example/v1/live/sessions?token=secret123' failed: Expected 101 status code: 403"
      })
    ).rejects.toThrow("auth: WebSocket connection to 'wss://proxy.example/v1/live/sessions' failed: Expected 101 status code: 403");

    await expect(
      startWithError({ error: new Error("Unexpected server response: 429") })
    ).rejects.toThrow("rate-limit: Unexpected server response: 429");

    await expect(
      startWithError({ message: "ECONNREFUSED 127.0.0.1:9" })
    ).rejects.toThrow("network: ECONNREFUSED 127.0.0.1:9");

    await expect(
      startWithError({})
    ).rejects.toThrow("network: voice socket error");
  });

  test("supports server (responses) delegation handshake, function_call collection, usage reporting, and tool output submission", async () => {
    const sock = new FakeLiveSocket();
    const provider = new OpenAiLiveProvider({ wsFactory: () => sock });
    const delegations: Array<{ delegationId: string; target?: string }> = [];
    const toolBatches: Array<{ delegationId: string; cancelled?: boolean; calls: Array<{ callId: string; name: string; argumentsJson: string }> }> = [];
    const completions: Array<{ model?: string; serviceTier?: string; status: string; hasFunctionCalls: boolean; inputTokens: number; cachedInputTokens: number; cacheWriteTokens: number; outputTokens: number; reasoningTokens: number; webSearchRequests: number; hostedWebSearchCalls?: number }> = [];
    const errors: Array<{ kind: string; message: string }> = [];

    const startPromise = provider.startSession(
      {
        apiKey: "sk-live-test",
        model: "gpt-live-1.1",
        voice: "marin",
        language: "English",
        systemPrompt: "Voice front rules.",
        delegation: {
          type: "responses",
          model: "gpt-6-luna",
          instructions: "Use tools accurately.",
          reasoningEffort: "low",
          webSearch: true,
          tools: [
            {
              type: "function",
              name: "threads",
              description: "List threads.",
              parameters: { type: "object", properties: { action: { type: "string" } }, required: ["action"] }
            }
          ]
        }
      },
      noopEvents({
        onDelegation: (d) => delegations.push({ delegationId: d.delegationId, target: d.target }),
        onFunctionCalls: (batch) =>
          toolBatches.push({
            delegationId: batch.delegationId,
            ...(batch.cancelled ? { cancelled: true } : {}),
            calls: batch.calls.map((c) => ({ callId: c.callId, name: c.name, argumentsJson: c.argumentsJson }))
          }),
        onDelegationResponseComplete: (u) => completions.push(u),
        onError: (e) => errors.push(e)
      })
    );

    sock.emitOpen();
    expect(sock.sent[0]!.type).toBe("session.start");
    const sessionCfg = sock.sent[0]!.session as Record<string, unknown>;
    expect(sessionCfg.delegation).toEqual({
      type: "responses",
      responses: {
        model: "gpt-6-luna",
        instructions: "Use tools accurately.",
        reasoning: { effort: "low", summary: "auto" },
        tools: [
          { type: "web_search" },
          {
            type: "function",
            name: "threads",
            description: "List threads.",
            parameters: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
            strict: false
          }
        ]
      }
    });

    sock.emitServer({ type: "session.started" });
    const session = await startPromise;

    sock.emitServer({
      type: "session.delegation.created",
      offset_ms: 3200,
      delegation: { id: "item_del_1", type: "delegation", target: "responses" }
    });
    expect(delegations).toEqual([{ delegationId: "item_del_1", target: "responses" }]);

    // Responses stream emits a function call followed by response.completed.
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_1",
      event: { type: "response.created", response: { id: "resp_1", model: "gpt-6-luna", status: "in_progress" } }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_1",
      event: {
        type: "response.output_item.done",
        item: {
          type: "web_search_call",
          id: "ws_1",
          status: "completed"
        }
      }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_1",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "call_1",
          name: "threads",
          arguments: "{\"action\":\"list\"}"
        }
      }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_1",
      event: {
        type: "response.completed",
        response: {
          id: "resp_1",
          model: "gpt-6-luna",
          service_tier: "priority",
          status: "completed",
          usage: {
            input_tokens: 1200,
            input_tokens_details: { cached_tokens: 800, cache_write_tokens: 400 },
            output_tokens: 30,
            output_tokens_details: { reasoning_tokens: 10 },
            total_tokens: 1230
          },
          tool_usage: { web_search: { num_requests: 0 } }
        }
      }
    });

    expect(toolBatches).toEqual([
      {
        delegationId: "item_del_1",
        calls: [{ callId: "call_1", name: "threads", argumentsJson: "{\"action\":\"list\"}" }]
      }
    ]);
    expect(completions).toEqual([
      expect.objectContaining({
        model: "gpt-6-luna",
        serviceTier: "priority",
        status: "completed",
        hasFunctionCalls: true,
        inputTokens: 1200,
        cachedInputTokens: 800,
        cacheWriteTokens: 400,
        outputTokens: 30,
        reasoningTokens: 10,
        webSearchRequests: 0,
        hostedWebSearchCalls: 1
      })
    ]);

    // submitToolOutputs sends response.item.create + response.create without delegation_id.
    const sentBefore = sock.sent.length;
    session.submitToolOutputs?.([{ callId: "call_1", output: "{\"threads\":[]}" }]);
    expect(sock.sent.slice(sentBefore)).toEqual([
      expect.objectContaining({
        type: "response.item.create",
        item: {
          type: "function_call_output",
          call_id: "call_1",
          output: "{\"threads\":[]}"
        }
      }),
      expect.objectContaining({ type: "response.create" })
    ]);
    expect("delegation_id" in sock.sent[sentBefore]!).toBe(false);
    expect("delegation_id" in sock.sent[sentBefore + 1]!).toBe(false);

    // triggerResponse: false submits response.item.create only (no response.create).
    const sentBeforeCancel = sock.sent.length;
    session.submitToolOutputs?.([{ callId: "call_2", output: "{\"cancelled\":true}" }], { triggerResponse: false });
    expect(sock.sent.slice(sentBeforeCancel)).toEqual([
      expect.objectContaining({
        type: "response.item.create",
        item: {
          type: "function_call_output",
          call_id: "call_2",
          output: "{\"cancelled\":true}"
        }
      })
    ]);

    // Empty outputs with triggerResponse: true emits only response.create (deferred continuation).
    const sentBeforeResume = sock.sent.length;
    session.submitToolOutputs?.([], { triggerResponse: true });
    expect(sock.sent.slice(sentBeforeResume)).toEqual([
      expect.objectContaining({ type: "response.create" })
    ]);

    // Failed delegated response surfaces a protocol error.
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_1",
      event: {
        type: "response.failed",
        response: {
          id: "resp_2",
          status: "failed",
          error: { message: "Upstream delegation error" }
        }
      }
    });
    expect(errors).toEqual([{ kind: "protocol", message: "Upstream delegation error" }]);

    // Nested `error` inside response.event surfaces onError and settles the delegation state.
    const completionsBeforeNestedErr = completions.length;
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_nested_err",
      event: {
        type: "error",
        error: { code: "rate_limit_exceeded", message: "Nested delegation rate limit" }
      }
    });
    expect(errors.at(-1)).toEqual({ kind: "rate-limit", message: "Nested delegation rate limit" });
    expect(completions.length).toBe(completionsBeforeNestedErr + 1);
    expect(completions.at(-1)).toMatchObject({ status: "failed", hasFunctionCalls: false });

    // Incomplete response with a previously completed function_call still emits it as cancelled so call_id is resolved.
    const batchesBeforeIncomplete = toolBatches.length;
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_inc",
      event: { type: "response.created", response: { id: "resp_inc", status: "in_progress" } }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_inc",
      event: {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "call_inc_1", name: "threads", arguments: "{\"action\":\"list\"}" }
      }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "item_del_inc",
      event: { type: "response.incomplete", response: { id: "resp_inc", status: "incomplete" } }
    });
    expect(toolBatches.length).toBe(batchesBeforeIncomplete + 1);
    expect(toolBatches.at(-1)).toEqual({
      delegationId: "item_del_inc",
      cancelled: true,
      calls: [{ callId: "call_inc_1", name: "threads", argumentsJson: "{\"action\":\"list\"}" }]
    });
  });

  test("emits onDelegationProgress events from server (responses) reasoning, web search, function calls, and output text", async () => {
    const sock = new FakeLiveSocket();
    const provider = new OpenAiLiveProvider({ wsFactory: () => sock });
    const progress: Array<Record<string, unknown>> = [];

    const startPromise = provider.startSession(
      {
        apiKey: "sk-live-test",
        model: "gpt-live-1.1",
        voice: "marin",
        language: "English",
        systemPrompt: "Voice front rules.",
        delegation: { type: "responses", model: "gpt-6-luna", webSearch: true }
      },
      noopEvents({
        onDelegationProgress: (ev) => progress.push({ ...ev })
      })
    );

    sock.emitOpen();
    sock.emitServer({ type: "session.started" });
    await startPromise;

    sock.emitServer({
      type: "response.event",
      delegation_id: "del_prog_1",
      event: { type: "response.created", response: { id: "resp_p1", model: "gpt-6-luna" } }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "del_prog_1",
      event: { type: "response.reasoning_summary_text.delta", item_id: "rs_1", delta: "Checking docs first." }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "del_prog_1",
      event: { type: "response.reasoning_summary_text.done", item_id: "rs_1", text: "Checking docs first." }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "del_prog_1",
      event: {
        type: "response.output_item.added",
        item: { type: "web_search_call", id: "ws_1", action: { query: "mandate acp timeout" } }
      }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "del_prog_1",
      event: {
        type: "response.output_item.done",
        item: { type: "web_search_call", id: "ws_1", status: "completed", action: { query: "mandate acp timeout" } }
      }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "del_prog_1",
      event: {
        type: "response.output_item.added",
        item: { type: "function_call", id: "fc_1", call_id: "call_fc_1", name: "task_board" }
      }
    });
    sock.emitServer({
      type: "response.event",
      delegation_id: "del_prog_1",
      event: { type: "response.output_text.delta", delta: "Here is the answer." }
    });

    expect(progress).toEqual([
      { kind: "response-started", delegationId: "del_prog_1", model: "gpt-6-luna" },
      { kind: "reasoning-delta", delegationId: "del_prog_1", itemId: "rs_1", delta: "Checking docs first." },
      { kind: "reasoning-done", delegationId: "del_prog_1", itemId: "rs_1", text: "Checking docs first." },
      { kind: "web-search-started", delegationId: "del_prog_1", itemId: "ws_1", query: "mandate acp timeout" },
      { kind: "web-search-done", delegationId: "del_prog_1", itemId: "ws_1", query: "mandate acp timeout" },
      { kind: "function-call-started", delegationId: "del_prog_1", itemId: "fc_1", callId: "call_fc_1", name: "task_board" },
      { kind: "responding", delegationId: "del_prog_1" }
    ]);
  });

  test("requests reasoning.summary: auto for responses delegation (unless effort is none) and retries without summary if refused", async () => {
    const sockets: FakeLiveSocket[] = [];
    const provider = new OpenAiLiveProvider({
      wsFactory: () => {
        const s = new FakeLiveSocket();
        sockets.push(s);
        return s;
      }
    });

    // 1. provider-default effort asks for summary: "auto", and transparently retries without summary when refused.
    const startP = provider.startSession(
      {
        apiKey: "sk-live-test",
        model: "gpt-live-1.1",
        voice: "marin",
        language: "English",
        systemPrompt: "Voice front rules.",
        delegation: { type: "responses", model: "gpt-6-luna", reasoningEffort: "provider-default" }
      },
      noopEvents()
    );

    sockets[0]!.emitOpen();
    expect((sockets[0]!.sent[0]!.session as Record<string, unknown>).delegation).toEqual({
      type: "responses",
      responses: { model: "gpt-6-luna", reasoning: { summary: "auto" } }
    });
    sockets[0]!.emitServer({
      type: "error",
      error: {
        type: "invalid_request_error",
        param: "reasoning.summary",
        message: "Unsupported parameter: reasoning.summary requires organization verification."
      }
    });

    // Wait a tick for the retry socket to open.
    await new Promise((r) => setTimeout(r, 0));
    expect(sockets).toHaveLength(2);
    sockets[1]!.emitOpen();
    expect((sockets[1]!.sent[0]!.session as Record<string, unknown>).delegation).toEqual({
      type: "responses",
      responses: { model: "gpt-6-luna" }
    });
    sockets[1]!.emitServer({ type: "session.started" });
    await startP;

    // 2. Explicit effort: "none" never requests summary: "auto".
    const sockNone = new FakeLiveSocket();
    const providerNone = new OpenAiLiveProvider({ wsFactory: () => sockNone });
    const startNone = providerNone.startSession(
      {
        apiKey: "sk-live-test",
        model: "gpt-live-1.1",
        voice: "marin",
        language: "English",
        systemPrompt: "Voice front rules.",
        delegation: { type: "responses", model: "gpt-6-luna", reasoningEffort: "none" }
      },
      noopEvents()
    );
    sockNone.emitOpen();
    expect((sockNone.sent[0]!.session as Record<string, unknown>).delegation).toEqual({
      type: "responses",
      responses: { model: "gpt-6-luna", reasoning: { effort: "none" } }
    });
    sockNone.emitServer({ type: "session.started" });
    await startNone;

    // 3. Post-handshake asynchronous reasoning.summary refusal triggers onClose("reasoning-summary-refused")
    // and disables summary on the subsequent session open.
    const asyncSockets: FakeLiveSocket[] = [];
    const closedReasons: string[] = [];
    const errorsAfterStart: unknown[] = [];
    const flushedTranscripts: Array<{ speaker: string; text: string; isFinal: boolean }> = [];
    const asyncProvider = new OpenAiLiveProvider({
      wsFactory: () => {
        const s = new FakeLiveSocket();
        asyncSockets.push(s);
        return s;
      }
    });
    const asyncStart1 = asyncProvider.startSession(
      {
        apiKey: "sk-live-test",
        model: "gpt-live-1.1",
        voice: "marin",
        language: "English",
        systemPrompt: "Voice front rules.",
        delegation: { type: "responses", model: "gpt-6-luna", reasoningEffort: "low" }
      },
      noopEvents({
        onTranscript: (t) => flushedTranscripts.push({ speaker: t.speaker, text: t.text, isFinal: t.isFinal }),
        onClose: (r) => closedReasons.push(r),
        onError: (e) => errorsAfterStart.push(e)
      })
    );
    asyncSockets[0]!.emitOpen();
    asyncSockets[0]!.emitServer({ type: "session.started" });
    await asyncStart1;

    asyncSockets[0]!.emitServer({ type: "session.input_transcript.delta", delta: "Check open tasks" });
    asyncSockets[0]!.emitServer({
      type: "error",
      error: {
        code: "responses_validation_failed",
        param: "reasoning.summary",
        message: "Unsupported parameter: reasoning.summary"
      }
    });
    expect(closedReasons).toEqual(["reasoning-summary-refused"]);
    expect(errorsAfterStart).toEqual([]);
    expect(flushedTranscripts).toContainEqual({ speaker: "user", text: "Check open tasks", isFinal: true });

    const asyncStart2 = asyncProvider.startSession(
      {
        apiKey: "sk-live-test",
        model: "gpt-live-1.1",
        voice: "marin",
        language: "English",
        systemPrompt: "Voice front rules.",
        delegation: { type: "responses", model: "gpt-6-luna", reasoningEffort: "low" }
      },
      noopEvents()
    );
    asyncSockets[1]!.emitOpen();
    expect((asyncSockets[1]!.sent[0]!.session as Record<string, unknown>).delegation).toEqual({
      type: "responses",
      responses: { model: "gpt-6-luna", reasoning: { effort: "low" } }
    });
    asyncSockets[1]!.emitServer({ type: "session.started" });
    await asyncStart2;

    // 4. Non-reasoning model rejecting parent `reasoning` parameter when effort is provider-default retries cleanly.
    const basicSockets: FakeLiveSocket[] = [];
    const basicProvider = new OpenAiLiveProvider({
      wsFactory: () => {
        const s = new FakeLiveSocket();
        basicSockets.push(s);
        return s;
      }
    });
    const basicStart = basicProvider.startSession(
      {
        apiKey: "sk-live-test",
        model: "gpt-live-1.1",
        voice: "marin",
        language: "English",
        systemPrompt: "Voice front rules.",
        delegation: { type: "responses", model: "gpt-4.1", reasoningEffort: "provider-default" }
      },
      noopEvents()
    );
    basicSockets[0]!.emitOpen();
    basicSockets[0]!.emitServer({
      type: "error",
      error: {
        type: "invalid_request_error",
        param: "reasoning",
        message: "Unsupported parameter: 'reasoning' is not supported with this model."
      }
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(basicSockets).toHaveLength(2);
    basicSockets[1]!.emitOpen();
    expect((basicSockets[1]!.sent[0]!.session as Record<string, unknown>).delegation).toEqual({
      type: "responses",
      responses: { model: "gpt-4.1" }
    });
    basicSockets[1]!.emitServer({ type: "session.started" });
    await basicStart;
  });
});
