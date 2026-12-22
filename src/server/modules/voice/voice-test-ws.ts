import { randomUUID } from "node:crypto";
import type { WSContext } from "hono/ws";
import {
  VOICE_CLIENT_MESSAGES,
  VOICE_SERVER_MESSAGES,
  type VoiceClientMessage,
  type VoiceServerMessage
} from "../../../shared/api-contracts.js";
import {
  DEFAULT_OPENAI_VOICE_PRESET,
  DEFAULT_QWEN_VOICE_PRESET,
  inferQwenVoiceRegion,
  resolveQwenLiveWsUrl
} from "../../../shared/settings.js";
import { arrayBufferToBase64, base64ToArrayBuffer } from "../../../shared/base64.js";
import { errorText } from "../../../shared/error-text.js";
import { isRecord } from "../../../shared/guards.js";
import type { Config } from "../../config.js";
import { resolveBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { redactSecrets } from "../../platform/text/text.js";
import { createVoiceLiveProvider } from "./voice-provider-factory.js";
import type { VoiceFrontProvider, VoiceFrontSession } from "./voice-front.js";

const DEFAULT_TEST_CALL_MAX_MS = 60_000;
const DEFAULT_TEST_CALL_IDLE_MS = 25_000;
const MIC_ACTIVITY_RMS_THRESHOLD = 0.012;

export interface VoiceTestWsOptions {
  voiceCfg: Config["voice"];
  maxDurationMs?: number;
  idleTimeoutMs?: number;
  provider?: VoiceFrontProvider;
}

function sendJson(ws: WSContext, message: VoiceServerMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // Ignore sends to already-closed client sockets.
  }
}

function closeWs(ws: WSContext, code = 1000, reason = "closed"): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

function parseJsonMessage(raw: unknown): unknown {
  const text =
    typeof raw === "string"
      ? raw
      : raw instanceof ArrayBuffer
        ? new TextDecoder().decode(raw)
        : ArrayBuffer.isView(raw)
          ? new TextDecoder().decode(raw)
          : null;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function pcmRms(pcm: ArrayBuffer): number {
  const view = new Int16Array(pcm);
  if (view.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < view.length; i += 1) {
    const s = (view[i] ?? 0) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / view.length);
}

function isValidWebSocketUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "wss:" || parsed.protocol === "ws:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function buildTestCallPrompt(isQwen: boolean, language: string): string {
  const lang = language.trim();
  const langHint =
    lang && lang.toLowerCase() !== "auto"
      ? `Reply in ${lang}.`
      : isQwen
        ? "Reply in the user's spoken language (defaulting to Chinese)."
        : "Reply in the user's spoken language.";
  return [
    "You are running a brief, standalone voice test call inside Mandate Settings.",
    langHint,
    "Keep every reply concise and natural (one or two short sentences) so the user can evaluate your voice, microphone clarity, and full-duplex interruption responsiveness.",
    "Do not claim to read or modify Mandate tasks, threads, or tools during this test call."
  ].join(" ");
}

/** Creates WebSocket handlers for an ephemeral, isolated voice test call in
 *  Settings. Never writes to SQLite, never creates a call record or Personal
 *  Agent message, and never attaches workspace tools or delegation. */
export function createVoiceTestWsHandlers(opts: VoiceTestWsOptions) {
  const { voiceCfg } = opts;
  const maxDurationMs = opts.maxDurationMs ?? DEFAULT_TEST_CALL_MAX_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_TEST_CALL_IDLE_MS;

  let wsRef: WSContext | null = null;
  let session: VoiceFrontSession | null = null;
  let ended = false;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const openAbort = new AbortController();

  const clearTimers = () => {
    if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };

  const finalize = async (reason: string, notifyClient: boolean, errorMessage?: string) => {
    if (ended) return;
    ended = true;
    openAbort.abort();
    clearTimers();

    const activeSession = session;
    session = null;
    if (activeSession) {
      try {
        await activeSession.close();
      } catch {
        // Ignore teardown failures.
      }
    }

    const ws = wsRef;
    wsRef = null;
    if (ws && notifyClient) {
      if (errorMessage) {
        sendJson(ws, {
          type: VOICE_SERVER_MESSAGES.error,
          message: errorMessage,
          recoverable: false
        });
      }
      sendJson(ws, {
        type: VOICE_SERVER_MESSAGES.closed,
        reason,
        ...(errorMessage ? { message: errorMessage } : {})
      });
      closeWs(ws, 1000, reason);
    }
  };

  const resetIdleTimer = () => {
    if (ended || idleTimeoutMs <= 0) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      void finalize("idle-timeout", true);
    }, idleTimeoutMs);
  };

  return {
    onOpen: async (_event: unknown, ws: WSContext) => {
      wsRef = ws;
      const isQwen = voiceCfg.provider === "qwen";
      const apiKey = voiceCfg.apiKey.trim();
      const model = voiceCfg.model.trim();
      const voice = voiceCfg.voice.trim() || (isQwen ? DEFAULT_QWEN_VOICE_PRESET : DEFAULT_OPENAI_VOICE_PRESET);

      if (!apiKey) {
        await finalize("not-configured", true, "Save an API key before starting a test call.");
        return;
      }
      if (!model) {
        await finalize("not-configured", true, "Set a voice model before starting a test call.");
        return;
      }
      if (isQwen) {
        const region = inferQwenVoiceRegion(voiceCfg);
        if (!resolveQwenLiveWsUrl({ region, workspaceId: voiceCfg.workspaceId, baseURL: voiceCfg.baseURL })) {
          await finalize(
            "not-configured",
            true,
            region === "custom" ? "Voice WebSocket URL must use ws:// or wss://." : "Set a valid Qwen workspace ID."
          );
          return;
        }
      } else if (voiceCfg.baseURL.trim() && !isValidWebSocketUrl(voiceCfg.baseURL.trim())) {
        await finalize("not-configured", true, "Voice WebSocket URL must use ws:// or wss://.");
        return;
      }

      let proxy;
      try {
        proxy = resolveBunProxyOption(voiceCfg.proxy);
      } catch (err) {
        await finalize("error", true, redactSecrets(errorText(err)));
        return;
      }

      const provider =
        opts.provider ??
        createVoiceLiveProvider(voiceCfg, {
          ...(proxy !== undefined ? { proxy } : {})
        });

      try {
        const started = await provider.startSession(
          {
            providerName: "",
            providerType: isQwen ? "qwen" : "openai",
            apiKey,
            model,
            voice,
            language: voiceCfg.language.trim() || "auto",
            systemPrompt: buildTestCallPrompt(isQwen, voiceCfg.language),
            delegation: { type: "client" }
          },
          {
            onAudio: (frame) => {
              if (ended || !wsRef || frame.pcm.byteLength === 0) return;
              sendJson(wsRef, {
                type: VOICE_SERVER_MESSAGES.audio,
                pcm: arrayBufferToBase64(frame.pcm),
                sampleRate: frame.sampleRate,
                channels: frame.channels
              });
            },
            onTranscript: (evt) => {
              if (ended || !wsRef) return;
              resetIdleTimer();
              sendJson(wsRef, {
                type: VOICE_SERVER_MESSAGES.transcript,
                speaker: evt.speaker,
                text: evt.text,
                isFinal: evt.isFinal
              });
            },
            onDelegation: () => {
              // Ephemeral test calls intentionally run without tools or delegation.
            },
            onOutputActiveChange: (speaking) => {
              if (ended || !wsRef) return;
              if (speaking) resetIdleTimer();
              sendJson(wsRef, {
                type: VOICE_SERVER_MESSAGES.outputActive,
                speaking
              });
            },
            onUsage: () => {},
            onError: (err) => {
              void finalize("provider-error", true, redactSecrets(err.message));
            },
            onClose: (reason) => {
              void finalize(reason || "provider-closed", true);
            }
          },
          { replayTurns: [], signal: openAbort.signal }
        );

        if (ended) {
          try { await started.close(); } catch { /* ignore */ }
          return;
        }
        session = started;
        if (maxDurationMs > 0) {
          maxTimer = setTimeout(() => {
            void finalize("max-session-reached", true);
          }, maxDurationMs);
        }
        resetIdleTimer();
        sendJson(ws, {
          type: VOICE_SERVER_MESSAGES.ready,
          callId: `test_${randomUUID()}`,
          model: started.model,
          startedAtMs: Date.now()
        });
      } catch (err) {
        await finalize("open-failed", true, redactSecrets(errorText(err)));
      }
    },
    onMessage: async (event: { data: unknown }) => {
      if (ended) return;
      const msg = parseJsonMessage(event.data) as Partial<VoiceClientMessage> | null;
      if (!isRecord(msg)) return;
      if (msg.type === VOICE_CLIENT_MESSAGES.stop) {
        await finalize("user-stop", true);
        return;
      }
      if (!session) return;
      if (msg.type === VOICE_CLIENT_MESSAGES.audio && typeof msg.pcm === "string") {
        const pcm = base64ToArrayBuffer(msg.pcm);
        if (pcmRms(pcm) >= MIC_ACTIVITY_RMS_THRESHOLD) {
          resetIdleTimer();
        }
        session.sendAudio({
          pcm,
          sampleRate: typeof msg.sampleRate === "number" ? msg.sampleRate : 24_000,
          channels: 1
        });
      } else if (msg.type === VOICE_CLIENT_MESSAGES.mute && typeof msg.muted === "boolean") {
        session.setMuted(msg.muted);
      }
    },
    onClose: async () => {
      await finalize("client-closed", false);
    },
    onError: async () => {
      await finalize("ws-error", false);
    }
  };
}
