import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { DEFAULT_CONFIG } from "../../src/server/config/defaults.js";
import type { LiveWebSocket } from "../../src/server/modules/voice/openai-live-provider.js";
import { checkVoiceConnection } from "../../src/server/modules/voice/voice-check.js";
import { mountVoiceCheckRoute } from "../../src/server/modules/voice/voice-routes.js";

function baseVoice(overrides: Partial<typeof DEFAULT_CONFIG.voice> = {}) {
  return {
    ...structuredClone(DEFAULT_CONFIG.voice),
    apiKey: "sk-voice-test",
    model: "gpt-live-1",
    ...overrides
  };
}

describe("checkVoiceConnection", () => {
  test("rejects non-WebSocket custom URLs cleanly without throwing", async () => {
    let opened = false;
    const result = await checkVoiceConnection(baseVoice({ baseURL: "https://voice.example.com/live" }), {
      wsFactory: () => {
        opened = true;
        throw new Error("should not open socket");
      }
    });
    expect(opened).toBe(false);
    expect(result).toEqual({
      result: "failed",
      kind: "network",
      message: "Voice WebSocket URL must use ws:// or wss://."
    });
  });

  test("classifies auth failures and redacts proxy credentials in network errors", async () => {
    const authRes = await checkVoiceConnection(baseVoice(), {
      wsFactory: () => {
        const sock: LiveWebSocket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send() {
            queueMicrotask(() =>
              sock.onmessage?.({
                data: JSON.stringify({
                  type: "error",
                  error: { code: "invalid_api_key", message: "Incorrect API key provided" }
                })
              })
            );
          },
          close() {}
        };
        queueMicrotask(() => sock.onopen?.());
        return sock;
      }
    });
    expect(authRes).toEqual({
      result: "failed",
      kind: "auth",
      message: "Incorrect API key provided"
    });

    const netRes = await checkVoiceConnection(baseVoice({ proxy: "http://user:topsecret@127.0.0.1:7890" }), {
      wsFactory: () => {
        const sock: LiveWebSocket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send() {},
          close() {}
        };
        queueMicrotask(() => {
          sock.onerror?.({ message: "connect failed via http://user:topsecret@127.0.0.1:7890" });
        });
        return sock;
      }
    });
    expect(netRes).toEqual({
      result: "failed",
      kind: "network",
      message: "connect failed via http://[REDACTED]@127.0.0.1:7890"
    });
  });

  test("validates and sends server (responses) delegation settings during handshake", async () => {
    const missingModel = await checkVoiceConnection(
      baseVoice({ delegationMode: "responses", delegationModel: "" })
    );
    expect(missingModel).toEqual({
      result: "failed",
      kind: "protocol",
      message: "Set a delegation model for server (Responses) delegation."
    });

    let sentDelegation: unknown = null;
    const okRes = await checkVoiceConnection(
      baseVoice({
        delegationMode: "responses",
        delegationModel: "gpt-6-luna",
        delegationReasoningEffort: "low",
        delegationWebSearch: true
      }),
      {
        responsesValidationWaitMs: 25,
        wsFactory: () => {
          const sock: LiveWebSocket = {
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send(data: string) {
              const parsed = JSON.parse(data) as { type?: string; session?: { delegation?: unknown } };
              if (parsed.type === "session.start") {
                sentDelegation = parsed.session?.delegation ?? null;
                queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ type: "session.started" }) }));
              } else if (parsed.type === "session.close") {
                queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ type: "session.closed" }) }));
              }
            },
            close() {}
          };
          queueMicrotask(() => sock.onopen?.());
          return sock;
        }
      }
    );
    expect(okRes.result).toBe("works");
    expect(sentDelegation).toEqual({
      type: "responses",
      responses: {
        model: "gpt-6-luna",
        instructions: "Connection check.",
        reasoning: { effort: "low", summary: "auto" },
        tools: [{ type: "web_search" }]
      }
    });

    // Delayed asynchronous responses_validation_failed emitted after session.started fails the check instead of reporting works.
    const asyncFailRes = await checkVoiceConnection(
      baseVoice({
        delegationMode: "responses",
        delegationModel: "bad-delegation-model"
      }),
      {
        responsesValidationWaitMs: 120,
        wsFactory: () => {
          let socketClosed = false;
          const sock: LiveWebSocket = {
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send(data: string) {
              const parsed = JSON.parse(data) as { type?: string };
              if (parsed.type === "session.start") {
                queueMicrotask(() => {
                  sock.onmessage?.({ data: JSON.stringify({ type: "session.started" }) });
                });
                setTimeout(() => {
                  if (socketClosed) return;
                  sock.onmessage?.({
                    data: JSON.stringify({
                      type: "error",
                      error: {
                        code: "responses_validation_failed",
                        message: "Model bad-delegation-model is not supported"
                      }
                    })
                  });
                }, 15);
              } else if (parsed.type === "session.close") {
                queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ type: "session.closed" }) }));
              }
            },
            close() { socketClosed = true; }
          };
          queueMicrotask(() => sock.onopen?.());
          return sock;
        }
      }
    );
    expect(asyncFailRes).toEqual({
      result: "failed",
      kind: "protocol",
      message: "Model bad-delegation-model is not supported"
    });

    // Asynchronous responses_validation_failed rejecting reasoning.summary retries transparently without summary.
    const summaryAttempts: unknown[] = [];
    const summaryFallbackRes = await checkVoiceConnection(
      baseVoice({
        delegationMode: "responses",
        delegationModel: "gpt-6-luna",
        delegationReasoningEffort: "low"
      }),
      {
        responsesValidationWaitMs: 60,
        wsFactory: () => {
          const attemptIdx = summaryAttempts.length;
          let socketClosed = false;
          const sock: LiveWebSocket = {
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send(data: string) {
              const parsed = JSON.parse(data) as { type?: string; session?: { delegation?: unknown } };
              if (parsed.type === "session.start") {
                summaryAttempts.push(parsed.session?.delegation ?? null);
                queueMicrotask(() => {
                  sock.onmessage?.({ data: JSON.stringify({ type: "session.started" }) });
                });
                if (attemptIdx === 0) {
                  setTimeout(() => {
                    if (socketClosed) return;
                    sock.onmessage?.({
                      data: JSON.stringify({
                        type: "error",
                        error: {
                          code: "responses_validation_failed",
                          param: "reasoning.summary",
                          message: "Unsupported parameter: reasoning.summary requires organization verification."
                        }
                      })
                    });
                  }, 10);
                }
              } else if (parsed.type === "session.close") {
                queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ type: "session.closed" }) }));
              }
            },
            close() { socketClosed = true; }
          };
          queueMicrotask(() => sock.onopen?.());
          return sock;
        }
      }
    );
    expect(summaryFallbackRes.result).toBe("works");
    expect(summaryAttempts).toEqual([
      {
        type: "responses",
        responses: {
          model: "gpt-6-luna",
          instructions: "Connection check.",
          reasoning: { effort: "low", summary: "auto" }
        }
      },
      {
        type: "responses",
        responses: {
          model: "gpt-6-luna",
          instructions: "Connection check.",
          reasoning: { effort: "low" }
        }
      }
    ]);
  });

  test("verifies Qwen Live handshake via session.created -> session.update -> session.updated and validates workspace ID", async () => {
    const missingWs = await checkVoiceConnection(
      baseVoice({
        provider: "qwen",
        region: "cn-beijing",
        workspaceId: "",
        model: "qwen-audio-4.0-realtime-preview",
        voice: "yunshu"
      })
    );
    expect(missingWs).toEqual({
      result: "failed",
      kind: "network",
      message: "Set a valid Qwen workspace ID."
    });

    let seenUrl = "";
    let seenAuth = "";
    let sentSession: Record<string, unknown> | null = null;
    const okRes = await checkVoiceConnection(
      baseVoice({
        provider: "qwen",
        region: "cn-beijing",
        workspaceId: "ws-example",
        apiKey: "sk-dash-test",
        model: "qwen-audio-4.0-realtime-preview",
        voice: "yunshu",
        delegationMode: "responses",
        delegationModel: "qwen3.8-flash",
        delegationReasoningEffort: "high",
        delegationWebSearch: true
      }),
      {
        responsesValidationWaitMs: 20,
        wsFactory: (url, headers) => {
          seenUrl = url;
          seenAuth = headers.Authorization ?? "";
          const sock: LiveWebSocket = {
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send(data: string) {
              const parsed = JSON.parse(data) as { type?: string; session?: Record<string, unknown> };
              if (parsed.type === "session.update") {
                sentSession = parsed.session ?? null;
                queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ type: "session.updated" }) }));
              } else if (parsed.type === "session.close") {
                queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ type: "session.closed" }) }));
              }
            },
            close() {}
          };
          queueMicrotask(() => {
            sock.onopen?.();
            sock.onmessage?.({ data: JSON.stringify({ type: "session.created" }) });
          });
          return sock;
        }
      }
    );

    expect(okRes.result).toBe("works");
    if (okRes.result === "works") {
      expect(okRes.model).toBe("qwen-audio-4.0-realtime-preview");
    }
    expect(seenUrl).toBe("wss://ws-example.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live");
    expect(seenAuth).toBe("Bearer sk-dash-test");
    expect(sentSession).toMatchObject({
      model: "qwen-audio-4.0-realtime-preview",
      voice: "yunshu",
      turn_detection: { type: "duplex" },
      delegation: {
        type: "responses",
        responses: {
          model: "qwen3.8-flash",
          instructions: "Connection check.",
          tools: [{ type: "web_search" }]
        }
      }
    });
  });
});

describe("POST /api/settings/voice/check", () => {
  test("returns ok envelope with the voice check result from live config", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.voice.apiKey = "sk-live-check";
    cfg.voice.model = "gpt-live-1";

    const app = new Hono();
    mountVoiceCheckRoute(app, {
      getConfig: () => cfg,
      check: async (voice) => ({
        result: "works",
        ms: 123,
        model: voice.model
      })
    });

    const res = await app.request("/api/settings/voice/check", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      result: "works",
      ms: 123,
      model: "gpt-live-1"
    });
  });
});
