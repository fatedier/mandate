import type { VoiceCheckResult } from "../../../shared/api/settings.js";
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
import { isReasoningSummaryRefusal } from "../llm/reasoning.js";
import type { VoiceFrontEvents, VoiceProviderError } from "./voice-front.js";

const DEFAULT_CHECK_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_CHECK_CLOSE_TIMEOUT_MS = 500;
/** Bounded window after `session.started` in Responses delegation mode to catch
 *  asynchronous `responses_validation_failed` errors before closing. */
const DEFAULT_RESPONSES_VALIDATION_WAIT_MS = 350;

const NOOP_EVENTS: VoiceFrontEvents = {
  onAudio: () => {},
  onTranscript: () => {},
  onDelegation: () => {},
  onOutputActiveChange: () => {},
  onUsage: () => {},
  onError: () => {},
  onClose: () => {}
};

export interface CheckVoiceConnectionOptions {
  signal?: AbortSignal;
  now?: () => number;
  wsFactory?: OpenAiLiveProviderDeps["wsFactory"];
  handshakeTimeoutMs?: number;
  closeTimeoutMs?: number;
  responsesValidationWaitMs?: number;
}

type VoiceFailureKind = Extract<VoiceCheckResult, { result: "failed" }>["kind"];

function parseVoiceFailure(error: unknown): { kind: VoiceFailureKind; message: string } {
  const cleaned = redactSecrets(errorText(error)).trim();
  const match = /^(auth|rate-limit|network|protocol):\s*(.+)$/i.exec(cleaned);
  if (match) {
    return {
      kind: match[1]!.toLowerCase() as VoiceFailureKind,
      message: match[2]!.trim() || "Connection failed"
    };
  }
  return {
    kind: "network",
    message: cleaned || "Connection failed"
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

/** Verifies the saved Live voice configuration by opening one WebSocket
 *  handshake (`session.start` -> `session.started` for OpenAI/Azure, or
 *  `session.created` -> `session.update` -> `session.updated` for Qwen Live)
 *  and closing immediately. Never accesses the microphone or streams audio frames. */
export async function checkVoiceConnection(
  voiceCfg: Pick<Config["voice"], "apiKey" | "model" | "voice" | "language" | "baseURL" | "deployment" | "proxy"> & {
    provider?: Config["voice"]["provider"];
    endpoint?: Config["voice"]["endpoint"];
    region?: Config["voice"]["region"];
    workspaceId?: Config["voice"]["workspaceId"];
    delegationMode?: Config["voice"]["delegationMode"];
    delegationModel?: Config["voice"]["delegationModel"];
    delegationReasoningEffort?: Config["voice"]["delegationReasoningEffort"];
    delegationWebSearch?: Config["voice"]["delegationWebSearch"];
  },
  opts: CheckVoiceConnectionOptions = {}
): Promise<VoiceCheckResult> {
  const isQwen = voiceCfg.provider === "qwen";
  const apiKey = voiceCfg.apiKey.trim();
  if (!apiKey) return { result: "unchecked", reason: "no-key" };

  const model = voiceCfg.model.trim();
  if (!model) return { result: "unchecked", reason: "no-model" };

  const delegationMode = voiceCfg.delegationMode === "responses" ? "responses" : "client";
  const delegationModel = voiceCfg.delegationModel?.trim() ?? "";
  if (delegationMode === "responses" && !delegationModel) {
    return {
      result: "failed",
      kind: "protocol",
      message: "Set a delegation model for server (Responses) delegation."
    };
  }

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

  const now = opts.now ?? Date.now;
  const startedAt = now();
  const provider = createVoiceLiveProvider(voiceCfg, {
    ...(proxy !== undefined ? { proxy } : {}),
    ...(opts.wsFactory ? { wsFactory: opts.wsFactory } : {}),
    handshakeTimeoutMs: opts.handshakeTimeoutMs ?? DEFAULT_CHECK_HANDSHAKE_TIMEOUT_MS,
    closeTimeoutMs: opts.closeTimeoutMs ?? DEFAULT_CHECK_CLOSE_TIMEOUT_MS
  });

  const maxAttempts = isQwen ? 1 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const asyncState: {
      error: VoiceProviderError | null;
      closedReason: string | null;
      notify: (() => void) | null;
    } = { error: null, closedReason: null, notify: null };
    const checkEvents: VoiceFrontEvents = {
      ...NOOP_EVENTS,
      onError: (err) => {
        if (!asyncState.error) {
          asyncState.error = err;
          asyncState.notify?.();
        }
      },
      onClose: (reason) => {
        if (!asyncState.closedReason) {
          asyncState.closedReason = reason || "session-closed";
          asyncState.notify?.();
        }
      }
    };

    try {
      const session = await provider.startSession(
        {
          providerName: "",
          providerType: isQwen ? "qwen" : "openai",
          apiKey,
          model,
          voice: voiceCfg.voice.trim() || (isQwen ? DEFAULT_QWEN_VOICE_PRESET : DEFAULT_OPENAI_VOICE_PRESET),
          language: voiceCfg.language.trim() || "auto",
          systemPrompt: "Connection check.",
          delegation: delegationMode === "responses"
            ? {
                type: "responses",
                model: delegationModel,
                instructions: "Connection check.",
                ...(!isQwen ? { reasoningEffort: voiceCfg.delegationReasoningEffort } : {}),
                webSearch: Boolean(voiceCfg.delegationWebSearch)
              }
            : { type: "client" }
        },
        checkEvents,
        { replayTurns: [], signal: opts.signal }
      );
      const ms = Math.max(1, Math.round(now() - startedAt));

      if (delegationMode === "responses" && !asyncState.error && !asyncState.closedReason) {
        const waitMs = Math.max(0, opts.responsesValidationWaitMs ?? DEFAULT_RESPONSES_VALIDATION_WAIT_MS);
        if (waitMs > 0) {
          await new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              opts.signal?.removeEventListener("abort", done);
              if (asyncState.notify === done) asyncState.notify = null;
              resolve();
            };
            const timer = setTimeout(done, waitMs);
            asyncState.notify = done;
            if (opts.signal?.aborted) {
              done();
              return;
            }
            opts.signal?.addEventListener("abort", done, { once: true });
          });
        }
      }

      try {
        await session.close();
      } catch {
        // Handshake already succeeded; ignore transport errors during teardown.
      }

      const summaryRefused =
        !isQwen &&
        delegationMode === "responses" &&
        attempt === 0 &&
        !opts.signal?.aborted &&
        (asyncState.closedReason === "reasoning-summary-refused" ||
          (asyncState.error !== null && isReasoningSummaryRefusal(asyncState.error)));
      if (summaryRefused) {
        continue;
      }

      if (asyncState.error) {
        return {
          result: "failed",
          kind: asyncState.error.kind,
          message: redactSecrets(asyncState.error.message)
        };
      }
      if (delegationMode === "responses" && asyncState.closedReason) {
        return {
          result: "failed",
          kind: "protocol",
          message: `Live session closed during delegation validation (${redactSecrets(asyncState.closedReason)}).`
        };
      }
      return { result: "works", ms, model: session.model };
    } catch (error) {
      const failure = parseVoiceFailure(error);
      return { result: "failed", kind: failure.kind, message: failure.message };
    }
  }
  return { result: "failed", kind: "protocol", message: "Connection failed" };
}
