import { randomUUID } from "node:crypto";
import type { ResolvedBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { MANDATE_USER_AGENT } from "../../platform/http/user-agent.js";
import { redactSecrets } from "../../platform/text/text.js";
import { arrayBufferToBase64, base64ToArrayBuffer } from "../../../shared/base64.js";
import { isRecord } from "../../../shared/guards.js";
import { splitForLiveAppend } from "./live-append.js";
import type {
  VoiceAudioFrame,
  VoiceFrontConfig,
  VoiceFrontEvents,
  VoiceFrontProvider,
  VoiceFrontSession,
  VoiceFrontStartOptions,
  VoiceProviderError,
  VoiceReplayTurn
} from "./voice-front.js";

export const DEFAULT_OPENAI_LIVE_URL = "wss://api.openai.com/v1/live/sessions";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_APPEND_ACK_TIMEOUT_MS = 4_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 1_500;
const DEFAULT_TRANSCRIPT_PAUSE_MS = 1_200;
const DEFAULT_SPEAKING_HANGOVER_MS = 400;
/** PCM16 normalized RMS threshold above which output audio counts as active speech (not silence). */
const SPEAKING_RMS_THRESHOLD = 0.012;

export interface LiveWebSocket {
  onopen: (() => void) | null;
  onmessage: ((msg: { data: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface OpenAiLiveProviderDeps {
  wsFactory?: (
    url: string,
    headers: Record<string, string>,
    proxy?: ResolvedBunProxyOption
  ) => LiveWebSocket;
  handshakeTimeoutMs?: number;
  appendAckTimeoutMs?: number;
  closeTimeoutMs?: number;
  transcriptPauseMs?: number;
  speakingHangoverMs?: number;
  resolveAuthHeaders?: (
    config: VoiceFrontConfig,
    context: { baseURL: string; isAzure: boolean }
  ) => Promise<Record<string, string>> | Record<string, string>;
  baseURL?: string;
  deployment?: string;
  /** Explicit Azure Foundry mode (overrides hostname/deployment heuristic so
   *  custom Azure hostnames with blank deployment still authenticate with `api-key`). */
  isAzure?: boolean;
  proxy?: ResolvedBunProxyOption;
}

function defaultAuthHeaders(config: VoiceFrontConfig, isAzure: boolean): Record<string, string> {
  return isAzure
    ? { "api-key": config.apiKey }
    : { Authorization: `Bearer ${config.apiKey}` };
}

function createNativeWebSocket(
  url: string,
  headers: Record<string, string>,
  proxy?: ResolvedBunProxyOption
): LiveWebSocket {
  type BunWebSocketCtor = new (
    u: string,
    opts: { headers: Record<string, string>; proxy?: ResolvedBunProxyOption }
  ) => LiveWebSocket;
  return new (WebSocket as unknown as BunWebSocketCtor)(url, {
    headers,
    ...(proxy !== undefined ? { proxy } : {})
  });
}

function pcm16Rms(pcm: ArrayBuffer): number {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new Int16Array(pcm, 0, sampleCount);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const norm = view[i]! / 32768;
    sumSq += norm * norm;
  }
  return Math.sqrt(sumSq / sampleCount);
}

function toStartInput(replayTurns?: readonly VoiceReplayTurn[]) {
  if (!replayTurns || replayTurns.length === 0) return [];
  return replayTurns
    .filter((t) => t.text.trim().length > 0)
    .map((turn) => ({
      type: "message",
      role: turn.role,
      content: [
        {
          type: turn.role === "user" ? "input_text" : "output_text",
          text: turn.text
        }
      ]
    }));
}

function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("network: cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("network: cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); }
    );
  });
}

function classifyError(raw: unknown): VoiceProviderError {
  const obj = isRecord(raw) ? raw : {};
  const msg = typeof obj.message === "string" ? obj.message : "Live voice session error";
  const code = typeof obj.code === "string" ? obj.code : "";
  const type = typeof obj.type === "string" ? obj.type : "";
  if (/auth|key|unauthor|forbid/i.test(`${code} ${type} ${msg}`)) return { kind: "auth", message: msg };
  if (/rate|limit|quota/i.test(`${code} ${type} ${msg}`)) return { kind: "rate-limit", message: msg };
  return { kind: "protocol", message: msg };
}

function classifySocketError(event: unknown): VoiceProviderError {
  let raw = "";
  if (isRecord(event)) {
    if (typeof event.message === "string" && event.message.trim()) {
      raw = event.message.trim();
    } else if (event.error instanceof Error && event.error.message.trim()) {
      raw = event.error.message.trim();
    } else if (typeof event.error === "string" && event.error.trim()) {
      raw = event.error.trim();
    }
  } else if (event instanceof Error && event.message.trim()) {
    raw = event.message.trim();
  }
  const message = raw
    ? redactSecrets(raw.replace(/((?:wss?|https?):\/\/[^\s'"?]+)\?[^\s'"]*/gi, "$1"))
    : "voice socket error";
  if (/\b(401|403)\b|unauthor|forbid/i.test(message)) {
    return { kind: "auth", message };
  }
  if (/\b429\b|rate.?limit|quota/i.test(message)) {
    return { kind: "rate-limit", message };
  }
  return { kind: "network", message };
}

/** OpenAI / Azure Foundry full-duplex Live API (`gpt-live-1`) provider. */
export class OpenAiLiveProvider implements VoiceFrontProvider {
  constructor(private readonly deps: OpenAiLiveProviderDeps = {}) {}

  async startSession(
    config: VoiceFrontConfig,
    events: VoiceFrontEvents,
    opts: VoiceFrontStartOptions = {}
  ): Promise<VoiceFrontSession> {
    const { signal, replayTurns } = opts;
    if (signal?.aborted) throw new Error("network: cancelled");

    const baseURL = this.deps.baseURL || DEFAULT_OPENAI_LIVE_URL;
    const isAzure = this.deps.isAzure ?? (baseURL.includes(".azure.com") || Boolean(this.deps.deployment?.trim()));
    const modelName = isAzure && this.deps.deployment?.trim() ? this.deps.deployment.trim() : config.model;
    const auth = this.deps.resolveAuthHeaders
      ? await untilAborted(Promise.resolve(this.deps.resolveAuthHeaders(config, { baseURL, isAzure })), signal)
      : defaultAuthHeaders(config, isAzure);
    const headers = { ...auth, "user-agent": MANDATE_USER_AGENT };
    if (signal?.aborted) throw new Error("network: cancelled");

    const ws = this.deps.wsFactory
      ? this.deps.wsFactory(baseURL, headers, this.deps.proxy)
      : createNativeWebSocket(baseURL, headers, this.deps.proxy);

    const handshakeTimeoutMs = this.deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const appendAckTimeoutMs = this.deps.appendAckTimeoutMs ?? DEFAULT_APPEND_ACK_TIMEOUT_MS;
    const closeTimeoutMs = this.deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    const transcriptPauseMs = this.deps.transcriptPauseMs ?? DEFAULT_TRANSCRIPT_PAUSE_MS;
    const speakingHangoverMs = this.deps.speakingHangoverMs ?? DEFAULT_SPEAKING_HANGOVER_MS;

    return new Promise<VoiceFrontSession>((resolve, reject) => {
      let handshakeFinished = false;
      let closed = false;
      let closing = false;
      let assistantAudioSuppressedDuringClose = false;
      let lastUsageSeconds: number | undefined;

      // Pending event_id acks for commentary/thinking appends.
      const pendingAcks = new Map<string, {
        resolve: (acked: boolean) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }>();
      let pendingCloseResolve: ((res: { usageSeconds?: number }) => void) | null = null;
      let closeTimer: ReturnType<typeof setTimeout> | null = null;

      // Full-duplex transcript assembly per speaker.
      const buffers: Record<"user" | "assistant", { text: string; startMs?: number; endMs?: number; timer: ReturnType<typeof setTimeout> | null }> = {
        user: { text: "", timer: null },
        assistant: { text: "", timer: null }
      };

      // PCM RMS speaking detector with hangover + forwarded audio tracking.
      let speaking = false;
      let speakingTimer: ReturnType<typeof setTimeout> | null = null;
      let assistantAudioForwardedForUtterance = false;
      let assistantPlaybackEndsAt = 0;

      const setSpeaking = (next: boolean) => {
        if (speaking === next) return;
        speaking = next;
        events.onOutputActiveChange(next);
      };

      const noteEnergeticOutput = () => {
        if (speakingTimer) clearTimeout(speakingTimer);
        setSpeaking(true);
        speakingTimer = setTimeout(() => {
          speakingTimer = null;
          setSpeaking(false);
        }, speakingHangoverMs);
      };

      const flushSpeaker = (speaker: "user" | "assistant", forceInterrupted = false) => {
        const buf = buffers[speaker];
        if (buf.timer) {
          clearTimeout(buf.timer);
          buf.timer = null;
        }
        const text = buf.text.trim();
        const startMs = buf.startMs;
        const endMs = buf.endMs;
        buf.text = "";
        buf.startMs = undefined;
        buf.endMs = undefined;
        if (speaker === "assistant") {
          assistantAudioForwardedForUtterance = false;
        }
        if (text) {
          const interrupted = speaker === "assistant"
            ? (forceInterrupted || (closing && assistantAudioSuppressedDuringClose))
            : forceInterrupted;
          events.onTranscript({
            speaker,
            text,
            isFinal: true,
            startMs,
            endMs,
            ...(interrupted ? { interrupted: true } : {})
          });
        }
      };

      const pushTranscriptDelta = (speaker: "user" | "assistant", delta: string, startMs?: number, endMs?: number) => {
        if (!delta) return;
        const buf = buffers[speaker];
        if (buf.startMs === undefined && startMs !== undefined) buf.startMs = startMs;
        if (endMs !== undefined) buf.endMs = endMs;
        buf.text += delta;
        events.onTranscript({ speaker, text: delta, isFinal: false, startMs, endMs });
        if (buf.timer) clearTimeout(buf.timer);
        buf.timer = setTimeout(() => flushSpeaker(speaker), transcriptPauseMs);
      };

      const clearAllTimers = () => {
        if (speakingTimer) { clearTimeout(speakingTimer); speakingTimer = null; }
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
        for (const speaker of ["user", "assistant"] as const) {
          if (buffers[speaker].timer) { clearTimeout(buffers[speaker].timer); buffers[speaker].timer = null; }
        }
        for (const [, entry] of pendingAcks) {
          clearTimeout(entry.timer);
          entry.resolve(false);
        }
        pendingAcks.clear();
      };

      const sendJson = (payload: Record<string, unknown>) => {
        if (closed) return;
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          // Socket close/error listener handles transport drop.
        }
      };

      const sendAppend = async (
        type: "session.commentary.append" | "session.thinking.append",
        text: string,
        delegationId?: string | null,
        shouldAbort?: () => boolean
      ): Promise<boolean> => {
        if (closed || shouldAbort?.()) return false;
        const chunks = splitForLiveAppend(text);
        let allAcked = true;
        for (const chunk of chunks) {
          if (closed || shouldAbort?.()) return false;
          const eventId = randomUUID();
          const acked = await new Promise<boolean>((res, rej) => {
            const timer = setTimeout(() => {
              pendingAcks.delete(eventId);
              res(false);
            }, appendAckTimeoutMs);
            pendingAcks.set(eventId, {
              resolve: (ok) => { clearTimeout(timer); res(ok); },
              reject: (err) => { clearTimeout(timer); rej(err); },
              timer
            });
            sendJson({
              type,
              event_id: eventId,
              delegation_id: delegationId ?? null,
              content: chunk
            });
          });
          if (!acked) allAcked = false;
        }
        return allAcked && !closed && !shouldAbort?.();
      };

      const settleHandshake = () => {
        handshakeFinished = true;
        clearTimeout(deadline);
        signal?.removeEventListener("abort", onAbort);
      };

      const fail = (err: VoiceProviderError) => {
        if (handshakeFinished) {
          events.onError(err);
          return;
        }
        settleHandshake();
        clearAllTimers();
        closed = true;
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try { ws.close(1000, "opening failed"); } catch { /* ignore */ }
        reject(new Error(`${err.kind}: ${err.message}`));
      };

      const onAbort = () => fail({ kind: "network", message: "cancelled" });
      const deadline = setTimeout(
        () => fail({ kind: "network", message: "the voice service did not answer in time" }),
        handshakeTimeoutMs
      );
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort);

      const sessionObj: VoiceFrontSession = {
        model: modelName,
        sendAudio: (frame: VoiceAudioFrame) => {
          if (closed || !handshakeFinished) return;
          if (frame.pcm.byteLength === 0) return;
          sendJson({
            type: "session.input_audio.append",
            audio: arrayBufferToBase64(frame.pcm)
          });
        },
        setMuted: (muted: boolean) => {
          if (closed || !handshakeFinished) return;
          sendJson({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" });
        },
        deliverCommentary: async ({ text, delegationId, shouldAbort, onDelivered }) => {
          const delivered = await sendAppend("session.commentary.append", text, delegationId, shouldAbort);
          if (delivered) onDelivered?.();
        },
        deliverThinking: async ({ text, delegationId, shouldAbort }) => {
          await sendAppend("session.thinking.append", text, delegationId, shouldAbort);
        },
        close: async () => {
          if (closed) return { usageSeconds: lastUsageSeconds };
          flushSpeaker("user");
          // If buffered assistant text has no forwarded audio yet or its audio
          // is still draining in the browser, mark it interrupted on close so
          // unheard words do not enter reconnect replay or hang-up summaries.
          const assistantUnheard = !assistantAudioForwardedForUtterance || assistantPlaybackEndsAt > Date.now();
          flushSpeaker("assistant", assistantUnheard);
          closing = true;
          assistantAudioSuppressedDuringClose = false;
          setSpeaking(false);
          const result = await new Promise<{ usageSeconds?: number }>((res) => {
            pendingCloseResolve = res;
            sendJson({ type: "session.close" });
            closeTimer = setTimeout(() => {
              pendingCloseResolve = null;
              closeTimer = null;
              res({ usageSeconds: lastUsageSeconds });
            }, closeTimeoutMs);
          });
          // Flush again AFTER session.closed wait so any late user transcript
          // is persisted, while any assistant text arriving after close started
          // (whose audio was never played) is marked interrupted.
          flushSpeaker("user");
          flushSpeaker("assistant", true);
          closed = true;
          clearAllTimers();
          try { ws.close(1000, "client close"); } catch { /* ignore */ }
          return result;
        }
      };

      ws.onopen = () => {
        const startPayload = {
          type: "session.start",
          event_id: randomUUID(),
          session: {
            model: modelName,
            instructions: config.systemPrompt,
            audio: {
              format: { type: "audio/pcm", rate: 24000 },
              output: { voice: config.voice }
            },
            delegation: { type: "client" },
            input: toStartInput(replayTurns)
          }
        };
        sendJson(startPayload);
      };

      ws.onmessage = (msg) => {
        let data: unknown;
        try {
          data = JSON.parse(msg.data);
        } catch {
          return;
        }
        if (!isRecord(data) || typeof data.type !== "string") return;

        switch (data.type) {
          case "session.started": {
            if (!handshakeFinished) {
              settleHandshake();
              resolve(sessionObj);
            }
            break;
          }
          case "session.output_audio.delta": {
            const delta = typeof data.delta === "string" ? data.delta : "";
            if (!delta) break;
            if (closing) {
              assistantAudioSuppressedDuringClose = true;
              break;
            }
            const pcm = base64ToArrayBuffer(delta);
            if (pcm.byteLength === 0) break;
            const now = Date.now();
            const durationMs = (pcm.byteLength / 2 / 24_000) * 1000;
            assistantAudioForwardedForUtterance = true;
            assistantPlaybackEndsAt = Math.max(assistantPlaybackEndsAt, now) + durationMs;
            events.onAudio({ pcm, sampleRate: 24000, channels: 1 });
            if (pcm16Rms(pcm) >= SPEAKING_RMS_THRESHOLD) {
              noteEnergeticOutput();
            }
            break;
          }
          case "session.input_transcript.delta": {
            const delta = typeof data.delta === "string" ? data.delta : "";
            const startMs = typeof data.start_ms === "number" ? data.start_ms : undefined;
            const endMs = typeof data.end_ms === "number" ? data.end_ms : undefined;
            pushTranscriptDelta("user", delta, startMs, endMs);
            break;
          }
          case "session.output_transcript.delta": {
            const delta = typeof data.delta === "string" ? data.delta : "";
            const startMs = typeof data.start_ms === "number" ? data.start_ms : undefined;
            const endMs = typeof data.end_ms === "number" ? data.end_ms : undefined;
            pushTranscriptDelta("assistant", delta, startMs, endMs);
            break;
          }
          case "session.delegation.created": {
            // Keep buffered user speech open until the normal utterance pause so
            // a single sentence is not split across two transcript entries.
            const delegation = isRecord(data.delegation) ? data.delegation : null;
            const delegationId = typeof delegation?.id === "string" ? delegation.id : randomUUID();
            const offsetMs = typeof data.offset_ms === "number" ? data.offset_ms : undefined;
            events.onDelegation({ delegationId, offsetMs });
            break;
          }
          case "session.commentary.appended":
          case "session.thinking.appended":
          case "session.instructions.appended": {
            const ackId = typeof data.client_event_id === "string" ? data.client_event_id : null;
            if (ackId) {
              const pending = pendingAcks.get(ackId);
              if (pending) {
                pendingAcks.delete(ackId);
                pending.resolve(true);
              }
            }
            break;
          }
          case "session.usage.updated": {
            const usage = isRecord(data.usage) ? data.usage : null;
            const seconds = typeof usage?.seconds === "number" ? usage.seconds : undefined;
            if (seconds !== undefined) {
              lastUsageSeconds = seconds;
              events.onUsage({ seconds });
            }
            break;
          }
          case "session.closed": {
            const usage = isRecord(data.usage) ? data.usage : null;
            const seconds = typeof usage?.seconds === "number" ? usage.seconds : undefined;
            if (seconds !== undefined) lastUsageSeconds = seconds;
            const reason = typeof data.reason === "string" ? data.reason : "session-closed";
            if (pendingCloseResolve) {
              const done = pendingCloseResolve;
              pendingCloseResolve = null;
              if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
              done({ usageSeconds: lastUsageSeconds });
            } else if (!closed) {
              if (seconds !== undefined) {
                events.onUsage({ seconds });
              }
              const assistantUnheard = !assistantAudioForwardedForUtterance || assistantPlaybackEndsAt > Date.now();
              closed = true;
              // Disconnect flush of buffered user text is archival only (marked interrupted).
              flushSpeaker("user", true);
              flushSpeaker("assistant", assistantUnheard);
              setSpeaking(false);
              clearAllTimers();
              events.onClose(reason);
            }
            break;
          }
          case "error": {
            const errObj = isRecord(data.error) ? data.error : null;
            const classified = classifyError(data.error ?? data);
            const ackId = typeof data.client_event_id === "string"
              ? data.client_event_id
              : typeof errObj?.client_event_id === "string"
                ? errObj.client_event_id
                : typeof errObj?.event_id === "string"
                  ? errObj.event_id
                  : null;
            if (ackId) {
              const pending = pendingAcks.get(ackId);
              if (pending) {
                pendingAcks.delete(ackId);
                pending.reject(new Error(`${classified.kind}: ${classified.message}`));
              }
            }
            fail(classified);
            break;
          }
        }
      };

      ws.onerror = (event) => {
        fail(classifySocketError(event));
      };

      ws.onclose = (ev) => {
        if (!handshakeFinished) {
          fail({ kind: "network", message: ev?.reason || `voice socket closed (${ev?.code ?? "unknown"})` });
          return;
        }
        if (pendingCloseResolve) {
          const done = pendingCloseResolve;
          pendingCloseResolve = null;
          if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
          done({ usageSeconds: lastUsageSeconds });
        }
        if (!closed) {
          const assistantUnheard = !assistantAudioForwardedForUtterance || assistantPlaybackEndsAt > Date.now();
          closed = true;
          // Disconnect flush of buffered user text is archival only (marked interrupted).
          flushSpeaker("user", true);
          flushSpeaker("assistant", assistantUnheard);
          setSpeaking(false);
          clearAllTimers();
          events.onClose(ev?.reason || "provider-closed");
        }
      };
    });
  }
}
