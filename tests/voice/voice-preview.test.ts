import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { WSContext } from "hono/ws";
import { DEFAULT_CONFIG } from "../../src/server/config/defaults.js";
import { buildVoicePreviewTriggerPcm } from "../../src/server/modules/voice/voice-preview-triggers.js";
import { previewVoiceSample, resolveVoicePreviewLocale } from "../../src/server/modules/voice/voice-preview.js";
import { createVoiceTestWsHandlers } from "../../src/server/modules/voice/voice-test-ws.js";
import { mountVoicePreviewRoute } from "../../src/server/modules/voice/voice-routes.js";
import type { VoiceFrontEvents, VoiceFrontProvider, VoiceFrontSession } from "../../src/server/modules/voice/voice-front.js";

function tonePcm(samples: number, amplitude = 8000): ArrayBuffer {
  const arr = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    arr[i] = Math.round(Math.sin(i * 0.15) * amplitude);
  }
  return arr.buffer;
}

describe("voice preview helpers", () => {
  test("buildVoicePreviewTriggerPcm decodes embedded zh/en mu-law triggers to audible PCM16", () => {
    const zh16 = new Int16Array(buildVoicePreviewTriggerPcm("zh", 16_000));
    const en24 = new Int16Array(buildVoicePreviewTriggerPcm("en", 24_000));
    expect(zh16.length).toBeGreaterThan(4_000);
    expect(en24.length).toBeGreaterThan(6_000);
    expect(Math.max(...Array.from(zh16, (s) => Math.abs(s)))).toBeGreaterThan(1000);
    expect(Math.max(...Array.from(en24, (s) => Math.abs(s)))).toBeGreaterThan(1000);
  });

  test("resolveVoicePreviewLocale respects explicit language for Qwen and OpenAI and defaults only on auto", () => {
    expect(resolveVoicePreviewLocale(true, "auto").trigger).toBe("zh");
    expect(resolveVoicePreviewLocale(false, "auto").trigger).toBe("en");
    expect(resolveVoicePreviewLocale(true, "English").trigger).toBe("en");
    expect(resolveVoicePreviewLocale(true, "English").systemPrompt).toContain("Mandate voice assistant");
    expect(resolveVoicePreviewLocale(false, "Simplified Chinese").trigger).toBe("zh");
    const jp = resolveVoicePreviewLocale(true, "Japanese");
    expect(jp.trigger).toBe("en");
    expect(jp.systemPrompt).toContain("reply in Japanese");
  });
});

describe("previewVoiceSample", () => {
  test("streams trigger audio, captures trimmed WAV clip and transcript, and closes provider session", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG).voice;
    cfg.provider = "qwen";
    cfg.region = "cn-beijing";
    cfg.workspaceId = "ws-example";
    cfg.apiKey = "sk-dash-test";
    cfg.model = "qwen-audio-4.0-realtime-preview";
    cfg.voice = "xiaoman";

    let receivedFrames = 0;
    let closed = false;
    let seenVoice = "";
    let seenSampleRate = 0;

    const fakeProvider: VoiceFrontProvider = {
      async startSession(sessionCfg, events: VoiceFrontEvents): Promise<VoiceFrontSession> {
        seenVoice = sessionCfg.voice;
        return {
          model: sessionCfg.model,
          sendAudio(frame) {
            receivedFrames += 1;
            seenSampleRate = frame.sampleRate;
            if (receivedFrames === 2) {
              events.onOutputActiveChange(true);
              events.onAudio({ pcm: tonePcm(4_800), sampleRate: 24_000, channels: 1 });
              events.onTranscript({ speaker: "assistant", text: "你好，我是小满。", isFinal: true });
              events.onOutputActiveChange(false);
            }
          },
          setMuted() {},
          async deliverCommentary() {},
          async deliverThinking() {},
          async close() {
            closed = true;
            return {};
          }
        };
      }
    };

    const res = await previewVoiceSample(cfg, {
      provider: fakeProvider,
      frameIntervalMs: 10,
      postSpeechSettleMs: 30,
      totalTimeoutMs: 2_000
    });

    expect(closed).toBe(true);
    expect(seenVoice).toBe("xiaoman");
    expect(seenSampleRate).toBe(16_000);
    expect(res.result).toBe("ok");
    if (res.result === "ok") {
      expect(res.mimeType).toBe("audio/wav");
      expect(res.voice).toBe("xiaoman");
      expect(res.model).toBe("qwen-audio-4.0-realtime-preview");
      expect(res.transcript).toBe("你好，我是小满。");
      const wavBuf = Buffer.from(res.audioBase64, "base64");
      expect(wavBuf.subarray(0, 4).toString("ascii")).toBe("RIFF");
    }
  });

  test("retries once on transient ModelUnavailable and does not retry protocol errors", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG).voice;
    cfg.provider = "qwen";
    cfg.region = "cn-beijing";
    cfg.workspaceId = "ws-example";
    cfg.apiKey = "sk-dash-test";
    cfg.model = "qwen-audio-4.0-realtime-preview";
    cfg.voice = "wanfeng";

    let attempts = 0;
    const flakyProvider: VoiceFrontProvider = {
      async startSession(sessionCfg, events: VoiceFrontEvents): Promise<VoiceFrontSession> {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("rate-limit: Model is unavailable, please try again later.");
        }
        return {
          model: sessionCfg.model,
          sendAudio() {
            events.onOutputActiveChange(true);
            events.onAudio({ pcm: tonePcm(4_800), sampleRate: 24_000, channels: 1 });
            events.onOutputActiveChange(false);
          },
          setMuted() {},
          async deliverCommentary() {},
          async deliverThinking() {},
          async close() { return {}; }
        };
      }
    };

    const recovered = await previewVoiceSample(cfg, {
      provider: flakyProvider,
      frameIntervalMs: 10,
      postSpeechSettleMs: 30,
      totalTimeoutMs: 2_000,
      retryDelayMs: 0
    });
    expect(attempts).toBe(2);
    expect(recovered.result).toBe("ok");

    let protocolAttempts = 0;
    const protocolErrorProvider: VoiceFrontProvider = {
      async startSession(): Promise<VoiceFrontSession> {
        protocolAttempts += 1;
        throw new Error("protocol: An internal error has occurred, please try again later.");
      }
    };
    const failed = await previewVoiceSample(cfg, {
      provider: protocolErrorProvider,
      retryDelayMs: 0
    });
    expect(protocolAttempts).toBe(1);
    expect(failed).toEqual({
      result: "failed",
      kind: "protocol",
      message: "An internal error has occurred, please try again later."
    });
  });
});

describe("POST /api/settings/voice/preview", () => {
  test("resolves non-active provider profile and applies draft voice/model overrides without mutating config", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.voice.provider = "openai";
    cfg.voice.profiles.qwen.apiKey = "sk-qwen-saved";
    cfg.voice.profiles.qwen.workspaceId = "ws-example";
    cfg.voice.profiles.qwen.model = "qwen-audio-4.0-realtime-preview";
    cfg.voice.profiles.qwen.voice = "yunshu";

    let seen: { provider?: string; apiKey?: string; model?: string; voice?: string } = {};
    const app = new Hono();
    mountVoicePreviewRoute(app, {
      getConfig: () => cfg,
      preview: async (voice) => {
        seen = { provider: voice.provider, apiKey: voice.apiKey, model: voice.model, voice: voice.voice };
        return {
          result: "ok",
          audioBase64: Buffer.from("RIFF").toString("base64"),
          mimeType: "audio/wav",
          durationMs: 1200,
          model: voice.model,
          voice: voice.voice
        };
      }
    });

    const res = await app.request("/api/settings/voice/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "qwen", voice: "wanfeng", model: "qwen-audio-3.1-realtime-flash" })
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual({
      provider: "qwen",
      apiKey: "sk-qwen-saved",
      model: "qwen-audio-3.1-realtime-flash",
      voice: "wanfeng"
    });
    // Saved config remains untouched.
    expect(cfg.voice.provider).toBe("openai");
    expect(cfg.voice.profiles.qwen.voice).toBe("yunshu");

    const bad = await app.request("/api/settings/voice/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "bogus" })
    });
    expect(bad.status).toBe(400);
  });
});

describe("createVoiceTestWsHandlers", () => {
  test("bridges ephemeral mic/audio/transcript without DB persistence and closes cleanly on stop", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG).voice;
    cfg.apiKey = "sk-openai-live";
    cfg.model = "gpt-live-1.1";
    cfg.voice = "cedar";

    let eventsRef: VoiceFrontEvents | null = null;
    let providerClosed = false;
    let mutedVal: boolean | null = null;
    let audioForwarded = 0;

    const fakeProvider: VoiceFrontProvider = {
      async startSession(sessionCfg, events): Promise<VoiceFrontSession> {
        eventsRef = events;
        return {
          model: sessionCfg.model,
          sendAudio() { audioForwarded += 1; },
          setMuted(m) { mutedVal = m; },
          async deliverCommentary() {},
          async deliverThinking() {},
          async close() { providerClosed = true; return {}; }
        };
      }
    };

    const sent: Array<Record<string, unknown>> = [];
    let wsClosed = false;
    const fakeWs = {
      send(raw: string) { sent.push(JSON.parse(raw) as Record<string, unknown>); },
      close() { wsClosed = true; }
    } as unknown as WSContext;

    const handlers = createVoiceTestWsHandlers({
      voiceCfg: cfg,
      provider: fakeProvider,
      maxDurationMs: 10_000,
      idleTimeoutMs: 10_000
    });

    await handlers.onOpen({}, fakeWs);
    expect(sent[0]).toMatchObject({ type: "ready", model: "gpt-live-1.1" });

    // Forward client audio and mute
    await handlers.onMessage({
      data: JSON.stringify({ type: "audio", pcm: Buffer.from(tonePcm(480)).toString("base64"), sampleRate: 24_000 })
    });
    await handlers.onMessage({ data: JSON.stringify({ type: "mute", muted: true }) });
    expect(audioForwarded).toBe(1);
    expect(mutedVal === true).toBe(true);

    // Forward provider output to client
    eventsRef!.onOutputActiveChange(true);
    eventsRef!.onTranscript({ speaker: "assistant", text: "Hello from cedar.", isFinal: true });
    expect(sent.some((m) => m.type === "output-active" && m.speaking === true)).toBe(true);
    expect(sent.some((m) => m.type === "transcript" && m.text === "Hello from cedar.")).toBe(true);

    // Client stop closes both provider session and client socket
    await handlers.onMessage({ data: JSON.stringify({ type: "stop" }) });
    expect(providerClosed).toBe(true);
    expect(wsClosed).toBe(true);
    expect(sent.some((m) => m.type === "closed" && m.reason === "user-stop")).toBe(true);
  });

  test("fails cleanly with error + closed when API key is missing", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG).voice;
    cfg.apiKey = "";
    const sent: Array<Record<string, unknown>> = [];
    let wsClosed = false;
    const fakeWs = {
      send(raw: string) { sent.push(JSON.parse(raw) as Record<string, unknown>); },
      close() { wsClosed = true; }
    } as unknown as WSContext;

    const handlers = createVoiceTestWsHandlers({ voiceCfg: cfg });
    await handlers.onOpen({}, fakeWs);
    expect(wsClosed).toBe(true);
    expect(sent[0]).toMatchObject({ type: "error", recoverable: false });
    expect(sent[1]).toMatchObject({ type: "closed", reason: "not-configured" });
  });
});
