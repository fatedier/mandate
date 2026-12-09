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
  test("returns unchecked without opening a socket when API key or model is missing", async () => {
    let opened = false;
    const wsFactory = () => {
      opened = true;
      throw new Error("should not open socket");
    };

    expect(await checkVoiceConnection(baseVoice({ apiKey: "" }), { wsFactory })).toEqual({
      result: "unchecked",
      reason: "no-key"
    });
    expect(await checkVoiceConnection(baseVoice({ model: "   " }), { wsFactory })).toEqual({
      result: "unchecked",
      reason: "no-model"
    });
    expect(opened).toBe(false);
  });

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

  test("completes one handshake, closes immediately, and reports latency and proxy", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenProxy: unknown;
    const sentTypes: string[] = [];
    let closedSocket = false;
    let tick = 1_000;

    const result = await checkVoiceConnection(
      baseVoice({
        baseURL: "wss://voice-gateway.example.com/v1/live/sessions",
        model: "openai/gpt-live-1",
        proxy: "http://127.0.0.1:7890"
      }),
      {
        now: () => tick,
        wsFactory: (url, headers, proxy) => {
          seenUrl = url;
          seenHeaders = headers;
          seenProxy = proxy;
          const sock: LiveWebSocket = {
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send(data: string) {
              const parsed = JSON.parse(data) as { type?: string };
              if (parsed.type) sentTypes.push(parsed.type);
              if (parsed.type === "session.start") {
                tick = 1_245;
                queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ type: "session.started" }) }));
              } else if (parsed.type === "session.close") {
                queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ type: "session.closed" }) }));
              }
            },
            close() {
              closedSocket = true;
            }
          };
          queueMicrotask(() => sock.onopen?.());
          return sock;
        }
      }
    );

    expect(result).toEqual({ result: "works", ms: 245, model: "openai/gpt-live-1" });
    expect(seenUrl).toBe("wss://voice-gateway.example.com/v1/live/sessions");
    expect(seenHeaders.Authorization).toBe("Bearer sk-voice-test");
    expect(seenProxy).toBe("http://127.0.0.1:7890");
    expect(sentTypes).toEqual(["session.start", "session.close"]);
    expect(closedSocket).toBe(true);
  });

  test("uses Azure api-key header and deployment name when configured for Azure", async () => {
    let seenHeaders: Record<string, string> = {};
    let sentModel = "";

    const result = await checkVoiceConnection(
      baseVoice({
        baseURL: "wss://acme-voice.openai.azure.com/openai/v1/live/sessions",
        deployment: "gpt-live-prod",
        proxy: "direct"
      }),
      {
        wsFactory: (_url, headers, proxy) => {
          seenHeaders = headers;
          expect(proxy).toBe(false);
          const sock: LiveWebSocket = {
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send(data: string) {
              const parsed = JSON.parse(data) as { type?: string; session?: { model?: string } };
              if (parsed.type === "session.start") {
                sentModel = parsed.session?.model ?? "";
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

    expect(result.result).toBe("works");
    if (result.result === "works") expect(result.model).toBe("gpt-live-prod");
    expect(seenHeaders["api-key"]).toBe("sk-voice-test");
    expect(seenHeaders.Authorization).toBeUndefined();
    expect(sentModel).toBe("gpt-live-prod");
  });

  test("preserves Azure api-key auth on a custom hostname when endpoint is azure and deployment is blank", async () => {
    let seenHeaders: Record<string, string> = {};
    let sentModel = "";

    const result = await checkVoiceConnection(
      baseVoice({
        endpoint: "azure",
        baseURL: "wss://azure-frontdoor.example.com/openai/v1/live/sessions",
        deployment: "",
        model: "gpt-live-1"
      }),
      {
        wsFactory: (_url, headers) => {
          seenHeaders = headers;
          const sock: LiveWebSocket = {
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send(data: string) {
              const parsed = JSON.parse(data) as { type?: string; session?: { model?: string } };
              if (parsed.type === "session.start") {
                sentModel = parsed.session?.model ?? "";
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

    expect(result.result).toBe("works");
    expect(seenHeaders["api-key"]).toBe("sk-voice-test");
    expect(seenHeaders.Authorization).toBeUndefined();
    expect(sentModel).toBe("gpt-live-1");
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
