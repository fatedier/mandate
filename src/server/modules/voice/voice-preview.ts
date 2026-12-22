import type { VoicePreviewResult } from "../../../shared/api/settings.js";
import {
  DEFAULT_OPENAI_VOICE_PRESET,
  DEFAULT_QWEN_VOICE_PRESET,
  inferQwenVoiceRegion,
  resolveQwenLiveWsUrl
} from "../../../shared/settings.js";
import { errorText } from "../../../shared/error-text.js";
import type { Config } from "../../config.js";
import { resolveBunProxyOption, type ResolvedBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { redactSecrets } from "../../platform/text/text.js";
import type { OpenAiLiveProviderDeps } from "./openai-live-provider.js";
import { createVoiceLiveProvider } from "./voice-provider-factory.js";
import { buildVoicePreviewTriggerPcm } from "./voice-preview-triggers.js";
import type { VoiceFrontEvents, VoiceFrontProvider, VoiceProviderError } from "./voice-front.js";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 500;
const DEFAULT_PREVIEW_TIMEOUT_MS = 12_000;
const DEFAULT_POST_SPEECH_SETTLE_MS = 850;
const DEFAULT_MAX_ENERGETIC_MS = 5_500;
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 600;
const DEFAULT_MAX_TRANSIENT_RETRIES = 1;
const FRAME_INTERVAL_MS = 100;
const SILENCE_TRIM_THRESHOLD = 240;
const ENERGETIC_RMS_THRESHOLD = 0.008;

export interface PreviewVoiceOptions {
  signal?: AbortSignal;
  wsFactory?: OpenAiLiveProviderDeps["wsFactory"];
  provider?: VoiceFrontProvider;
  handshakeTimeoutMs?: number;
  closeTimeoutMs?: number;
  totalTimeoutMs?: number;
  postSpeechSettleMs?: number;
  maxEnergeticMs?: number;
  frameIntervalMs?: number;
  retryDelayMs?: number;
  maxTransientRetries?: number;
}

type PreviewVoiceConfig = Pick<Config["voice"], "apiKey" | "model" | "voice" | "language" | "baseURL" | "deployment" | "proxy"> & {
  provider?: Config["voice"]["provider"];
  endpoint?: Config["voice"]["endpoint"];
  region?: Config["voice"]["region"];
  workspaceId?: Config["voice"]["workspaceId"];
};

type VoiceFailureKind = Extract<VoicePreviewResult, { result: "failed" }>["kind"];

function parseVoiceFailure(error: unknown): { kind: VoiceFailureKind; message: string } {
  const cleaned = redactSecrets(errorText(error)).trim();
  const match = /^(auth|rate-limit|network|protocol):\s*(.+)$/i.exec(cleaned);
  if (match) {
    return {
      kind: match[1]!.toLowerCase() as VoiceFailureKind,
      message: match[2]!.trim() || "Voice preview failed"
    };
  }
  return {
    kind: "network",
    message: cleaned || "Voice preview failed"
  };
}

function isValidWebSocketUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "wss:" || parsed.protocol === "ws:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function chunkRms(pcm: ArrayBuffer): number {
  const view = new Int16Array(pcm);
  if (view.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < view.length; i += 1) {
    const s = (view[i] ?? 0) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / view.length);
}

/** Trims leading and trailing near-silence from mono PCM16 chunks and wraps the
 *  result in a standard 44-byte RIFF/WAVE header. Returns null if no audible
 *  speech was present in the chunks. */
export function encodeTrimmedPcm16MonoWav(
  chunks: readonly ArrayBuffer[],
  sampleRate: number
): { wav: Buffer; durationMs: number } | null {
  let totalBytes = 0;
  for (const chunk of chunks) totalBytes += chunk.byteLength;
  const totalSamples = Math.floor(totalBytes / 2);
  if (totalSamples === 0) return null;

  const merged = new Int16Array(totalSamples);
  let sampleOffset = 0;
  for (const chunk of chunks) {
    const count = Math.floor(chunk.byteLength / 2);
    if (count === 0) continue;
    const view = new Int16Array(chunk, 0, count);
    merged.set(view, sampleOffset);
    sampleOffset += count;
  }

  let firstAudible = -1;
  let lastAudible = -1;
  for (let i = 0; i < merged.length; i += 1) {
    if (Math.abs(merged[i] ?? 0) >= SILENCE_TRIM_THRESHOLD) {
      firstAudible = i;
      break;
    }
  }
  if (firstAudible === -1) return null;
  for (let i = merged.length - 1; i >= firstAudible; i -= 1) {
    if (Math.abs(merged[i] ?? 0) >= SILENCE_TRIM_THRESHOLD) {
      lastAudible = i;
      break;
    }
  }

  const leadPad = Math.floor(sampleRate * 0.08);
  const tailPad = Math.floor(sampleRate * 0.16);
  const start = Math.max(0, firstAudible - leadPad);
  const end = Math.min(merged.length, lastAudible + 1 + tailPad);
  const slice = merged.subarray(start, end);
  const dataBytes = slice.length * 2;
  const wav = Buffer.alloc(44 + dataBytes);

  wav.write("RIFF", 0, 4, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8, 4, "ascii");
  wav.write("fmt ", 12, 4, "ascii");
  wav.writeUInt32LE(16, 16); // PCM fmt chunk size
  wav.writeUInt16LE(1, 20);  // PCM linear format
  wav.writeUInt16LE(1, 22);  // Mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  wav.writeUInt16LE(2, 32);  // Block align
  wav.writeUInt16LE(16, 34); // Bits per sample
  wav.write("data", 36, 4, "ascii");
  wav.writeUInt32LE(dataBytes, 40);

  Buffer.from(slice.buffer, slice.byteOffset, dataBytes).copy(wav, 44);
  const durationMs = Math.max(1, Math.round((slice.length / sampleRate) * 1000));
  return { wav, durationMs };
}

const ZH_PREVIEW_PROMPT =
  "你是 Mandate 的语音试听助手。当用户跟你打招呼时，只回复一句简短自然的中文自我介绍（不超过 18 个字，例如：你好，我是你的语音助手，很高兴为你服务。），说完立刻保持安静。";

const EN_PREVIEW_PROMPT =
  "You are a Mandate voice preview assistant. When the user greets you, reply with one brief, natural sentence introducing yourself (under 14 words, e.g. Hi, I'm your Mandate voice assistant, ready to help.), then stay silent.";

/** Resolves the preview trigger clip (`zh` vs `en`) and spoken instruction from
 *  the user's configured language, falling back to Chinese for Qwen and English
 *  for OpenAI only when language is set to Automatic. */
export function resolveVoicePreviewLocale(
  isQwen: boolean,
  language: string
): { trigger: "zh" | "en"; systemPrompt: string } {
  const lang = language.trim();
  const low = lang.toLowerCase();
  if (!lang || low === "auto" || low === "automatic") {
    return isQwen
      ? { trigger: "zh", systemPrompt: ZH_PREVIEW_PROMPT }
      : { trigger: "en", systemPrompt: EN_PREVIEW_PROMPT };
  }
  if (low.includes("chinese") || low.startsWith("zh") || low.includes("中文") || low.includes("mandarin")) {
    return { trigger: "zh", systemPrompt: ZH_PREVIEW_PROMPT };
  }
  if (low.includes("english") || low.startsWith("en")) {
    return { trigger: "en", systemPrompt: EN_PREVIEW_PROMPT };
  }
  return {
    trigger: "en",
    systemPrompt: `You are a Mandate voice preview assistant. When the user greets you, reply in ${lang} with one brief, natural sentence introducing yourself (under 14 words), then stay silent.`
  };
}

function isRetryableModelUnavailable(result: VoicePreviewResult): boolean {
  return (
    result.result === "failed" &&
    result.kind === "rate-limit" &&
    /model is unavailable|modelunavailable/i.test(result.message)
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function previewVoiceSampleOnce(
  voiceCfg: PreviewVoiceConfig,
  opts: PreviewVoiceOptions
): Promise<VoicePreviewResult> {
  const isQwen = voiceCfg.provider === "qwen";
  const apiKey = voiceCfg.apiKey.trim();
  if (!apiKey) return { result: "unchecked", reason: "no-key" };

  const model = voiceCfg.model.trim();
  if (!model) return { result: "unchecked", reason: "no-model" };

  const voice = voiceCfg.voice.trim() || (isQwen ? DEFAULT_QWEN_VOICE_PRESET : DEFAULT_OPENAI_VOICE_PRESET);
  if (!voice) return { result: "unchecked", reason: "no-voice" };

  const baseURL = voiceCfg.baseURL.trim();
  if (isQwen) {
    const region = inferQwenVoiceRegion(voiceCfg);
    const resolvedUrl = resolveQwenLiveWsUrl({
      region,
      workspaceId: voiceCfg.workspaceId,
      baseURL
    });
    if (!resolvedUrl) {
      return {
        result: "failed",
        kind: "network",
        message: region === "custom"
          ? "Voice WebSocket URL must use ws:// or wss://."
          : "Set a valid Qwen workspace ID."
      };
    }
  } else if (baseURL && !isValidWebSocketUrl(baseURL)) {
    return {
      result: "failed",
      kind: "network",
      message: "Voice WebSocket URL must use ws:// or wss://."
    };
  }

  let proxy: ResolvedBunProxyOption | undefined;
  try {
    proxy = resolveBunProxyOption(voiceCfg.proxy);
  } catch (error) {
    return {
      result: "failed",
      kind: "network",
      message: redactSecrets(errorText(error))
    };
  }

  const provider =
    opts.provider ??
    createVoiceLiveProvider(voiceCfg, {
      ...(proxy !== undefined ? { proxy } : {}),
      ...(opts.wsFactory ? { wsFactory: opts.wsFactory } : {}),
      handshakeTimeoutMs: opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
      closeTimeoutMs: opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
    });

  const { trigger, systemPrompt } = resolveVoicePreviewLocale(isQwen, voiceCfg.language);
  const inputSampleRate = isQwen ? 16_000 : 24_000;
  const triggerPcm = buildVoicePreviewTriggerPcm(trigger, inputSampleRate);

  const capturedChunks: ArrayBuffer[] = [];
  let outputSampleRate = 24_000;
  let transcriptParts: string[] = [];
  let energeticSpeechSeen = false;
  let energeticDurationMs = 0;
  let lastError: VoiceProviderError | null = null;
  let doneResolve: (() => void) | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  const postSpeechSettleMs = opts.postSpeechSettleMs ?? DEFAULT_POST_SPEECH_SETTLE_MS;
  const maxEnergeticMs = opts.maxEnergeticMs ?? DEFAULT_MAX_ENERGETIC_MS;
  const totalTimeoutMs = opts.totalTimeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS;
  const frameIntervalMs = opts.frameIntervalMs ?? FRAME_INTERVAL_MS;

  const finishSoon = (delayMs: number) => {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      doneResolve?.();
    }, delayMs);
  };

  const events: VoiceFrontEvents = {
    onAudio: (frame) => {
      if (frame.pcm.byteLength === 0) return;
      outputSampleRate = frame.sampleRate || 24_000;
      capturedChunks.push(frame.pcm);
      const durationMs = (frame.pcm.byteLength / 2 / outputSampleRate) * 1000;
      if (chunkRms(frame.pcm) >= ENERGETIC_RMS_THRESHOLD) {
        energeticSpeechSeen = true;
        energeticDurationMs += durationMs;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        if (energeticDurationMs >= maxEnergeticMs) {
          doneResolve?.();
        }
      } else if (energeticSpeechSeen && !settleTimer) {
        finishSoon(postSpeechSettleMs);
      }
    },
    onTranscript: (evt) => {
      if (evt.speaker === "assistant" && evt.isFinal && evt.text.trim()) {
        transcriptParts.push(evt.text.trim());
      }
    },
    onDelegation: () => {},
    onOutputActiveChange: (speaking) => {
      if (speaking) {
        energeticSpeechSeen = true;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
      } else if (energeticSpeechSeen) {
        finishSoon(postSpeechSettleMs);
      }
    },
    onUsage: () => {},
    onError: (err) => {
      if (!lastError) lastError = err;
      doneResolve?.();
    },
    onClose: () => {
      doneResolve?.();
    }
  };

  let session: Awaited<ReturnType<VoiceFrontProvider["startSession"]>> | null = null;
  let feedTimer: ReturnType<typeof setInterval> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    session = await provider.startSession(
      {
        providerName: "",
        providerType: isQwen ? "qwen" : "openai",
        apiKey,
        model,
        voice,
        language: voiceCfg.language.trim() || "auto",
        systemPrompt,
        delegation: { type: "client" }
      },
      events,
      { replayTurns: [], signal: opts.signal }
    );

    const frameBytes = Math.max(2, Math.floor((inputSampleRate * 2 * frameIntervalMs) / 1000));
    const triggerBytes = new Uint8Array(triggerPcm);
    const silenceFrame = new ArrayBuffer(frameBytes);
    let offset = 0;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        doneResolve = null;
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
        if (feedTimer) { clearInterval(feedTimer); feedTimer = null; }
        if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
        opts.signal?.removeEventListener("abort", done);
        resolve();
      };
      doneResolve = done;
      if (opts.signal?.aborted) {
        done();
        return;
      }
      opts.signal?.addEventListener("abort", done, { once: true });
      totalTimer = setTimeout(done, totalTimeoutMs);

      const pushFrame = () => {
        if (settled || !session) return;
        if (offset < triggerBytes.byteLength) {
          const slice = new Uint8Array(frameBytes);
          const end = Math.min(offset + frameBytes, triggerBytes.byteLength);
          slice.set(triggerBytes.subarray(offset, end), 0);
          offset = end;
          session.sendAudio({ pcm: slice.buffer, sampleRate: inputSampleRate, channels: 1 });
        } else {
          session.sendAudio({ pcm: silenceFrame, sampleRate: inputSampleRate, channels: 1 });
        }
      };

      pushFrame();
      feedTimer = setInterval(pushFrame, frameIntervalMs);
    });

    try {
      await session.close();
    } catch {
      // Ignore transport teardown errors after audio capture.
    }

    if (opts.signal?.aborted) {
      return { result: "failed", kind: "network", message: "Voice preview cancelled." };
    }
    if (lastError !== null) {
      const err = lastError as VoiceProviderError;
      return {
        result: "failed",
        kind: err.kind,
        message: redactSecrets(err.message)
      };
    }

    const encoded = encodeTrimmedPcm16MonoWav(capturedChunks, outputSampleRate);
    if (!encoded) {
      return {
        result: "failed",
        kind: "protocol",
        message: "No audio returned by the voice service for preview."
      };
    }

    const transcript = transcriptParts.join(" ").trim();
    return {
      result: "ok",
      audioBase64: encoded.wav.toString("base64"),
      mimeType: "audio/wav",
      durationMs: encoded.durationMs,
      model: session.model,
      voice,
      ...(transcript ? { transcript } : {})
    };
  } catch (error) {
    if (feedTimer) clearInterval(feedTimer);
    if (totalTimer) clearTimeout(totalTimer);
    if (settleTimer) clearTimeout(settleTimer);
    if (session) {
      try { await session.close(); } catch { /* ignore */ }
    }
    const failure = parseVoiceFailure(error);
    return { result: "failed", kind: failure.kind, message: failure.message };
  }
}

/** Opens a brief, isolated Live voice session using the saved credentials and
 *  selected voice/model, triggers one short spoken greeting, trims silence, and
 *  returns a WAV audio sample ready for browser playback. Retries once on
 *  transient `ModelUnavailable` capacity spikes (common on preview backends). */
export async function previewVoiceSample(
  voiceCfg: PreviewVoiceConfig,
  opts: PreviewVoiceOptions = {}
): Promise<VoicePreviewResult> {
  const maxRetries = Math.max(0, opts.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? DEFAULT_TRANSIENT_RETRY_DELAY_MS);
  let lastResult = await previewVoiceSampleOnce(voiceCfg, opts);
  for (let attempt = 0; attempt < maxRetries && isRetryableModelUnavailable(lastResult); attempt += 1) {
    const ok = await sleepAbortable(retryDelayMs, opts.signal);
    if (!ok) {
      return { result: "failed", kind: "network", message: "Voice preview cancelled." };
    }
    lastResult = await previewVoiceSampleOnce(voiceCfg, opts);
  }
  return lastResult;
}
