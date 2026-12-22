import { randomUUID } from "node:crypto";
import type { ResolvedBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { MANDATE_USER_AGENT } from "../../platform/http/user-agent.js";
import { redactSecrets } from "../../platform/text/text.js";
import { arrayBufferToBase64, base64ToArrayBuffer } from "../../../shared/base64.js";
import { isRecord } from "../../../shared/guards.js";
import { resolveQwenLiveWsUrl, type VoiceQwenRegion } from "../../../shared/settings.js";
import { splitForLiveAppend } from "./live-append.js";
import type { LiveWebSocket } from "./openai-live-provider.js";
import type {
  VoiceAudioFrame,
  VoiceFrontConfig,
  VoiceFrontDelegationConfig,
  VoiceFrontEvents,
  VoiceFrontProvider,
  VoiceFrontSession,
  VoiceFrontStartOptions,
  VoiceProviderError,
  VoiceReplayTurn
} from "./voice-front.js";

const QWEN_INPUT_SAMPLE_RATE = 16_000;
const QWEN_OUTPUT_SAMPLE_RATE = 24_000;

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_APPEND_ACK_TIMEOUT_MS = 4_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 1_500;
const DEFAULT_TRANSCRIPT_PAUSE_MS = 1_200;
const DEFAULT_SPEAKING_HANGOVER_MS = 400;
/** PCM16 normalized RMS threshold above which output audio counts as active speech (not silence). */
const SPEAKING_RMS_THRESHOLD = 0.012;

export interface QwenLiveProviderDeps {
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
  region?: VoiceQwenRegion;
  workspaceId?: string;
  baseURL?: string;
  proxy?: ResolvedBunProxyOption;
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

function clampInt16(value: number): number {
  const rounded = Math.round(value);
  if (rounded > 32767) return 32767;
  if (rounded < -32768) return -32768;
  return rounded;
}

/** Linearly resamples mono signed 16-bit little-endian PCM between sample rates
 *  (primarily 24 kHz -> 16 kHz for DashScope Qwen Live input audio). */
export function resamplePcm16Mono(
  pcm: ArrayBuffer,
  fromRate: number,
  toRate: number
): ArrayBuffer {
  if (fromRate <= 0 || toRate <= 0 || fromRate === toRate) return pcm;
  const inCount = Math.floor(pcm.byteLength / 2);
  if (inCount === 0) return new ArrayBuffer(0);
  const input = new Int16Array(pcm, 0, inCount);
  const ratio = fromRate / toRate;
  const outCount = Math.max(1, Math.floor(inCount / ratio));
  const out = new Int16Array(outCount);
  for (let i = 0; i < outCount; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = input[idx]!;
    const s1 = idx + 1 < inCount ? input[idx + 1]! : s0;
    out[i] = clampInt16(s0 + (s1 - s0) * frac);
  }
  return out.buffer;
}

/** Streaming mono PCM16 resampler that preserves phase across arbitrary chunk sizes. */
class Pcm16StreamResampler {
  private prevSample = 0;
  private hasPrev = false;
  private phase = 0;

  constructor(private readonly toRate: number) {}

  push(pcm: ArrayBuffer, fromRate: number): ArrayBuffer {
    if (fromRate <= 0 || this.toRate <= 0 || fromRate === this.toRate) return pcm;
    const inCount = Math.floor(pcm.byteLength / 2);
    if (inCount === 0) return new ArrayBuffer(0);
    const input = new Int16Array(pcm, 0, inCount);
    const step = fromRate / this.toRate;

    // Fast path for cleanly aligned 24 kHz -> 16 kHz frames (exact 3:2 ratio).
    if (this.phase === 0 && fromRate === 24_000 && this.toRate === 16_000 && inCount % 3 === 0) {
      this.prevSample = input[inCount - 1]!;
      this.hasPrev = true;
      return resamplePcm16Mono(pcm, fromRate, this.toRate);
    }

    const estimated = Math.ceil((inCount - this.phase) / step) + 2;
    const tmp = new Int16Array(Math.max(1, estimated));
    let outLen = 0;
    let pos = this.phase;
    while (pos < inCount - 1) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx < 0 ? (this.hasPrev ? this.prevSample : input[0]!) : input[idx]!;
      const s1 = input[idx + 1]!;
      tmp[outLen++] = clampInt16(s0 + (s1 - s0) * frac);
      pos += step;
    }
    this.phase = pos - inCount;
    this.prevSample = input[inCount - 1]!;
    this.hasPrev = true;
    return tmp.slice(0, outLen).buffer;
  }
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

function finiteNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** `qwen-audio-4.0-*` supports full-duplex (`turn_detection: { type: "duplex" }`)
 *  and `session.thinking.append`; `qwen-audio-3.1-realtime-flash` runs on
 *  `server_vad` and rejects `duplex` with `invalid_value`. */
export function supportsQwenDuplex(model: string): boolean {
  return !/3\.1-realtime-flash/i.test(model.trim());
}

function buildQwenInstructions(systemPrompt: string, replayTurns?: readonly VoiceReplayTurn[]): string {
  const base = systemPrompt.trim();
  if (!replayTurns || replayTurns.length === 0) return base;
  const lines = replayTurns
    .filter((t) => t.text.trim().length > 0)
    .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.text.trim()}`);
  if (lines.length === 0) return base;
  return `${base}\n\nRecent conversation before reconnecting (continue naturally without repeating it):\n${lines.join("\n")}`;
}

function buildQwenDelegationPayload(delegation?: VoiceFrontDelegationConfig): Record<string, unknown> {
  if (!delegation || delegation.type === "client") {
    return { type: "client" };
  }
  const responses: Record<string, unknown> = {
    model: delegation.model.trim()
  };
  if (delegation.instructions?.trim()) {
    responses.instructions = delegation.instructions.trim();
  }
  if (delegation.webSearch) {
    responses.tools = [{ type: "web_search" }];
  }
  return { type: "responses", responses };
}

function buildQwenForegroundTools(delegation?: VoiceFrontDelegationConfig): Array<Record<string, unknown>> {
  if (!delegation || delegation.type !== "responses" || !delegation.tools?.length) {
    return [];
  }
  return delegation.tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters
  }));
}

function classifyQwenError(raw: unknown): VoiceProviderError {
  const obj = isRecord(raw) ? raw : {};
  const msg = typeof obj.message === "string" && obj.message.trim()
    ? obj.message.trim()
    : "Qwen Live voice session error";
  const code = typeof obj.code === "string" ? obj.code : "";
  const type = typeof obj.type === "string" ? obj.type : "";
  const combined = `${code} ${type} ${msg}`;
  if (/auth|key|unauthor|forbid|invalidapi/i.test(combined)) {
    return { kind: "auth", message: msg };
  }
  if (/rate|limit|quota|modelunavailable|throttl|busy|overload/i.test(combined)) {
    return { kind: "rate-limit", message: msg };
  }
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

/** Alibaba Cloud DashScope Qwen Live (`qwen-audio-3.1-live`) WebSocket provider.
 *  Resamples Mandate's 24 kHz browser input to DashScope's 16 kHz PCM16 input
 *  format while passing DashScope's native 24 kHz PCM16 output straight through. */
export class QwenLiveProvider implements VoiceFrontProvider {
  constructor(private readonly deps: QwenLiveProviderDeps = {}) {}

  async startSession(
    config: VoiceFrontConfig,
    events: VoiceFrontEvents,
    opts: VoiceFrontStartOptions = {}
  ): Promise<VoiceFrontSession> {
    const { signal, replayTurns } = opts;
    if (signal?.aborted) throw new Error("network: cancelled");

    const wsUrl = resolveQwenLiveWsUrl({
      region: this.deps.region,
      workspaceId: this.deps.workspaceId,
      baseURL: this.deps.baseURL
    });
    if (!wsUrl) {
      throw new Error("network: Set a valid Qwen workspace ID or WebSocket URL.");
    }

    const modelName = config.model.trim();
    if (!modelName) {
      throw new Error("protocol: Set a Qwen Live model ID.");
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.apiKey}`,
      "user-agent": MANDATE_USER_AGENT
    };

    const ws = this.deps.wsFactory
      ? this.deps.wsFactory(wsUrl, headers, this.deps.proxy)
      : createNativeWebSocket(wsUrl, headers, this.deps.proxy);

    const handshakeTimeoutMs = this.deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const appendAckTimeoutMs = this.deps.appendAckTimeoutMs ?? DEFAULT_APPEND_ACK_TIMEOUT_MS;
    const closeTimeoutMs = this.deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    const transcriptPauseMs = this.deps.transcriptPauseMs ?? DEFAULT_TRANSCRIPT_PAUSE_MS;
    const speakingHangoverMs = this.deps.speakingHangoverMs ?? DEFAULT_SPEAKING_HANGOVER_MS;
    const duplexCapable = supportsQwenDuplex(modelName);
    const inputResampler = new Pcm16StreamResampler(QWEN_INPUT_SAMPLE_RATE);

    return new Promise<VoiceFrontSession>((resolve, reject) => {
      let handshakeFinished = false;
      let sessionUpdateSent = false;
      let closed = false;
      let closing = false;
      let assistantAudioSuppressedDuringClose = false;
      let lastUsageSeconds: number | undefined;

      const pendingAcks = new Map<string, {
        kind: "commentary" | "thinking";
        resolve: (acked: boolean) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }>();
      const pendingHostedWebSearches = new Map<string, number>();
      const seenForegroundCallIds = new Set<string>();
      const submittedCallIds = new Set<string>();
      let pendingCloseResolve: ((res: { usageSeconds?: number }) => void) | null = null;
      let closeTimer: ReturnType<typeof setTimeout> | null = null;

      const buffers: Record<"user" | "assistant", { text: string; startMs?: number; endMs?: number; timer: ReturnType<typeof setTimeout> | null }> = {
        user: { text: "", timer: null },
        assistant: { text: "", timer: null }
      };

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
        pendingHostedWebSearches.clear();
      };

      const sendJson = (payload: Record<string, unknown>) => {
        if (closed) return;
        const withEventId = typeof payload.event_id === "string" && payload.event_id
          ? payload
          : { event_id: randomUUID(), ...payload };
        try {
          ws.send(JSON.stringify(withEventId));
        } catch {
          // Socket close/error listener handles transport drop.
        }
      };

      const sendSessionUpdate = () => {
        if (sessionUpdateSent || closed) return;
        sessionUpdateSent = true;
        const foregroundTools = buildQwenForegroundTools(config.delegation);
        const sessionPayload: Record<string, unknown> = {
          model: modelName,
          modalities: ["text", "audio"],
          voice: config.voice,
          instructions: buildQwenInstructions(config.systemPrompt, replayTurns),
          delegation: buildQwenDelegationPayload(config.delegation)
        };
        if (duplexCapable) {
          sessionPayload.turn_detection = { type: "duplex" };
        }
        if (foregroundTools.length > 0) {
          sessionPayload.tools = foregroundTools;
        }
        sendJson({
          event_id: randomUUID(),
          type: "session.update",
          session: sessionPayload
        });
      };

      const sendAppend = async (
        kind: "commentary" | "thinking",
        text: string,
        delegationId?: string | null,
        shouldAbort?: () => boolean
      ): Promise<boolean> => {
        if (closed || shouldAbort?.()) return false;
        const trimmedDelegationId = typeof delegationId === "string" ? delegationId.trim() : "";
        // DashScope rejects `session.thinking.append` without a delegation_id and on 3.1-flash.
        if (kind === "thinking" && (!duplexCapable || !trimmedDelegationId)) {
          return false;
        }
        const type = kind === "commentary" ? "session.commentary.append" : "session.thinking.append";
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
              kind,
              resolve: (ok) => { clearTimeout(timer); res(ok); },
              reject: (err) => { clearTimeout(timer); rej(err); },
              timer
            });
            // Never send `delegation_id: null` — DashScope rejects null with invalid_value.
            sendJson({
              type,
              event_id: eventId,
              ...(trimmedDelegationId ? { delegation_id: trimmedDelegationId } : {}),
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

      const fail = (err: VoiceProviderError, rawCause?: unknown) => {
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
        reject(new Error(`${err.kind}: ${err.message}`, rawCause !== undefined ? { cause: rawCause } : undefined));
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
          const resampled = inputResampler.push(frame.pcm, frame.sampleRate);
          if (resampled.byteLength === 0) return;
          sendJson({
            type: "session.input_audio.append",
            audio: arrayBufferToBase64(resampled)
          });
        },
        setMuted: (muted: boolean) => {
          if (closed || !handshakeFinished) return;
          sendJson({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" });
        },
        deliverCommentary: async ({ text, delegationId, shouldAbort, onDelivered }) => {
          const delivered = await sendAppend("commentary", text, delegationId, shouldAbort);
          if (delivered) onDelivered?.();
        },
        deliverThinking: async ({ text, delegationId, shouldAbort }) => {
          try {
            await sendAppend("thinking", text, delegationId, shouldAbort);
          } catch {
            // Thinking updates are best-effort hints; never disrupt an active call.
          }
        },
        submitToolOutputs: (outputs) => {
          if (closed || outputs.length === 0) return;
          for (const item of outputs) {
            if (submittedCallIds.has(item.callId)) continue;
            submittedCallIds.add(item.callId);
            sendJson({
              type: "session.item.create",
              event_id: randomUUID(),
              item: {
                type: "function_call_output",
                call_id: item.callId,
                output: item.output
              }
            });
          }
        },
        close: async () => {
          if (closed) return { usageSeconds: lastUsageSeconds };
          flushSpeaker("user");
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
          flushSpeaker("user");
          flushSpeaker("assistant", true);
          closed = true;
          clearAllTimers();
          try { ws.close(1000, "client close"); } catch { /* ignore */ }
          return result;
        }
      };

      ws.onopen = () => {
        // DashScope sends `session.created` immediately on open; we trigger
        // `session.update` once `session.created` arrives.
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
          case "session.created": {
            sendSessionUpdate();
            break;
          }
          case "session.updated": {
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
            const durationMs = (pcm.byteLength / 2 / QWEN_OUTPUT_SAMPLE_RATE) * 1000;
            assistantAudioForwardedForUtterance = true;
            assistantPlaybackEndsAt = Math.max(assistantPlaybackEndsAt, now) + durationMs;
            events.onAudio({ pcm, sampleRate: QWEN_OUTPUT_SAMPLE_RATE, channels: 1 });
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
            const nested = isRecord(data.delegation) ? data.delegation : null;
            const delegationId =
              (typeof data.delegation_id === "string" && data.delegation_id.trim())
                ? data.delegation_id.trim()
                : (typeof data.task_id === "string" && data.task_id.trim())
                  ? data.task_id.trim()
                  : (typeof nested?.id === "string" && nested.id.trim())
                    ? nested.id.trim()
                    : randomUUID();
            const offsetMs = typeof data.offset_ms === "number" ? data.offset_ms : undefined;
            const target = config.delegation?.type === "responses" ? "responses" : "client";
            events.onDelegation({ delegationId, offsetMs, target });
            break;
          }
          case "session.event": {
            const inner = isRecord(data.event) ? data.event : null;
            const innerType = typeof inner?.type === "string" ? inner.type : "";
            if (!inner || !innerType) break;
            const item = isRecord(inner.item) ? inner.item : null;
            if (!item || item.type !== "function_call") break;
            const callId = typeof item.call_id === "string" ? item.call_id : "";
            const name = typeof item.name === "string" ? item.name : "";
            const responseId = typeof inner.response_id === "string" ? inner.response_id.trim() : "";
            const fgDelId = responseId || callId || randomUUID();
            if (innerType === "response.output_item.added" && name) {
              events.onDelegationProgress?.({
                kind: "function-call-started",
                delegationId: fgDelId,
                ...(typeof item.id === "string" ? { itemId: item.id } : {}),
                ...(callId ? { callId } : {}),
                name,
                foreground: true
              });
            } else if (innerType === "response.output_item.done" && callId && name) {
              if (seenForegroundCallIds.has(callId)) break;
              seenForegroundCallIds.add(callId);
              // In DashScope Qwen Live, `session.event` emits `response.output_item.done`
              // directly as the terminal foreground invocation event (without a trailing
              // `response.done`), and `VoiceCallOrchestrator` queues sibling calls sequentially.
              const itemStatus = typeof item.status === "string" ? item.status.toLowerCase() : "";
              const itemIncomplete = itemStatus !== "" && itemStatus !== "completed";
              events.onFunctionCalls?.({
                delegationId: fgDelId,
                calls: [{
                  delegationId: fgDelId,
                  callId,
                  name,
                  argumentsJson: typeof item.arguments === "string" ? item.arguments : "{}"
                }],
                foreground: true,
                ...(itemIncomplete
                  ? { cancelled: true, cancelReason: `Foreground function call ended ${itemStatus}.` }
                  : {})
              });
            }
            break;
          }
          case "response.event": {
            const delegationId = typeof data.delegation_id === "string" ? data.delegation_id : "";
            const inner = isRecord(data.event) ? data.event : null;
            const innerType = typeof inner?.type === "string" ? inner.type : "";
            if (!inner || !innerType) break;

            if (innerType === "response.created") {
              pendingHostedWebSearches.set(delegationId, 0);
              const resp = isRecord(inner.response) ? inner.response : null;
              const respModel = typeof resp?.model === "string" ? resp.model : undefined;
              events.onDelegationProgress?.({
                kind: "response-started",
                delegationId,
                ...(respModel ? { model: respModel } : {})
              });
            } else if (
              innerType === "response.reasoning_summary_text.delta"
              || innerType === "response.reasoning_text.delta"
            ) {
              const delta = typeof inner.delta === "string" ? inner.delta : "";
              if (delta) {
                events.onDelegationProgress?.({
                  kind: "reasoning-delta",
                  delegationId,
                  ...(typeof inner.item_id === "string" ? { itemId: inner.item_id } : {}),
                  delta
                });
              }
            } else if (
              innerType === "response.reasoning_summary_text.done"
              || innerType === "response.reasoning_summary_part.done"
              || innerType === "response.reasoning_text.done"
            ) {
              const part = isRecord(inner.part) ? inner.part : null;
              const text = typeof inner.text === "string"
                ? inner.text
                : typeof part?.text === "string"
                  ? part.text
                  : undefined;
              events.onDelegationProgress?.({
                kind: "reasoning-done",
                delegationId,
                ...(typeof inner.item_id === "string" ? { itemId: inner.item_id } : {}),
                ...(text ? { text } : {})
              });
            } else if (innerType === "response.output_item.added") {
              const item = isRecord(inner.item) ? inner.item : null;
              const itemId = typeof item?.id === "string" ? item.id : undefined;
              if (item?.type === "web_search_call") {
                const action = isRecord(item.action) ? item.action : null;
                const query = typeof action?.query === "string" ? action.query : undefined;
                events.onDelegationProgress?.({
                  kind: "web-search-started",
                  delegationId,
                  ...(itemId ? { itemId } : {}),
                  ...(query ? { query } : {})
                });
              } else if (item?.type === "message") {
                events.onDelegationProgress?.({ kind: "responding", delegationId });
              }
            } else if (
              innerType === "response.web_search_call.in_progress"
              || innerType === "response.web_search_call.searching"
            ) {
              events.onDelegationProgress?.({
                kind: "web-search-started",
                delegationId,
                ...(typeof inner.item_id === "string" ? { itemId: inner.item_id } : {})
              });
            } else if (innerType === "response.web_search_call.completed") {
              events.onDelegationProgress?.({
                kind: "web-search-done",
                delegationId,
                ...(typeof inner.item_id === "string" ? { itemId: inner.item_id } : {})
              });
            } else if (innerType === "response.output_text.delta") {
              events.onDelegationProgress?.({ kind: "responding", delegationId });
            } else if (innerType === "response.output_item.done") {
              const item = isRecord(inner.item) ? inner.item : null;
              const itemId = typeof item?.id === "string" ? item.id : undefined;
              if (item?.type === "web_search_call") {
                pendingHostedWebSearches.set(delegationId, (pendingHostedWebSearches.get(delegationId) ?? 0) + 1);
                const action = isRecord(item.action) ? item.action : null;
                const query = typeof action?.query === "string" ? action.query : undefined;
                events.onDelegationProgress?.({
                  kind: "web-search-done",
                  delegationId,
                  ...(itemId ? { itemId } : {}),
                  ...(query ? { query } : {})
                });
              } else if (item?.type === "reasoning") {
                const summaryText = Array.isArray(item.summary)
                  ? item.summary
                      .map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : ""))
                      .filter(Boolean)
                      .join(" ")
                      .trim()
                  : "";
                events.onDelegationProgress?.({
                  kind: "reasoning-done",
                  delegationId,
                  ...(itemId ? { itemId } : {}),
                  ...(summaryText ? { text: summaryText } : {})
                });
              }
            } else if (innerType === "error") {
              const hostedWebSearchCalls = pendingHostedWebSearches.get(delegationId) ?? 0;
              pendingHostedWebSearches.delete(delegationId);
              events.onDelegationResponseComplete?.({
                delegationId,
                status: "failed",
                hasFunctionCalls: false,
                inputTokens: 0,
                cachedInputTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
                totalTokens: 0,
                webSearchRequests: 0,
                hostedWebSearchCalls
              });
              const errObj = isRecord(inner.error) ? inner.error : inner;
              events.onError(classifyQwenError(errObj));
            } else if (
              innerType === "response.completed"
              || innerType === "response.failed"
              || innerType === "response.incomplete"
            ) {
              const hostedWebSearchCalls = pendingHostedWebSearches.get(delegationId) ?? 0;
              pendingHostedWebSearches.delete(delegationId);
              const resp = isRecord(inner.response) ? inner.response : null;
              const usage = isRecord(resp?.usage) ? resp.usage : null;
              const inDetails = isRecord(usage?.input_tokens_details) ? usage.input_tokens_details : null;
              const outDetails = isRecord(usage?.output_tokens_details) ? usage.output_tokens_details : null;
              const toolUsage = isRecord(resp?.tool_usage) ? resp.tool_usage : null;
              const webSearch = isRecord(toolUsage?.web_search) ? toolUsage.web_search : null;
              const status = typeof resp?.status === "string"
                ? resp.status
                : innerType === "response.completed"
                  ? "completed"
                  : innerType === "response.incomplete"
                    ? "incomplete"
                    : "failed";
              events.onDelegationResponseComplete?.({
                delegationId,
                ...(typeof resp?.id === "string" ? { responseId: resp.id } : {}),
                ...(typeof resp?.model === "string" ? { model: resp.model } : {}),
                status,
                hasFunctionCalls: false,
                inputTokens: finiteNonNeg(usage?.input_tokens),
                cachedInputTokens: finiteNonNeg(inDetails?.cached_tokens),
                cacheWriteTokens: finiteNonNeg(inDetails?.cache_write_tokens),
                outputTokens: finiteNonNeg(usage?.output_tokens),
                reasoningTokens: finiteNonNeg(outDetails?.reasoning_tokens),
                totalTokens: finiteNonNeg(usage?.total_tokens),
                webSearchRequests: finiteNonNeg(webSearch?.num_requests),
                hostedWebSearchCalls
              });
              if (innerType === "response.failed") {
                const errObj = isRecord(resp?.error) ? resp.error : { message: "Delegated response failed." };
                events.onError(classifyQwenError(errObj));
              }
            }
            break;
          }
          case "session.commentary.appended":
          case "session.thinking.appended":
          case "session.instruction.appended":
          case "session.instructions.appended": {
            const ackId = typeof data.client_event_id === "string"
              ? data.client_event_id
              : typeof data.event_id === "string"
                ? data.event_id
                : null;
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
            const classified = classifyQwenError(data.error ?? data);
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
                if (pending.kind === "thinking") {
                  // Best-effort thinking hints never surface errors to the user.
                  pending.resolve(false);
                  break;
                }
                pending.reject(new Error(`${classified.kind}: ${classified.message}`));
              }
            }
            fail(classified, data.error ?? data);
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
