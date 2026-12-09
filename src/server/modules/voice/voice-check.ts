import type { VoiceCheckResult } from "../../../shared/api/settings.js";
import { inferVoiceEndpointMode } from "../../../shared/settings.js";
import { errorText } from "../../../shared/error-text.js";
import type { Config } from "../../config.js";
import { resolveBunProxyOption, type ResolvedBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { redactSecrets } from "../../platform/text/text.js";
import { OpenAiLiveProvider, type OpenAiLiveProviderDeps } from "./openai-live-provider.js";
import type { VoiceFrontEvents } from "./voice-front.js";

const DEFAULT_CHECK_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_CHECK_CLOSE_TIMEOUT_MS = 500;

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
 *  handshake (`session.start` -> `session.started`) and closing immediately.
 *  Never accesses the microphone or streams audio frames. */
export async function checkVoiceConnection(
  voiceCfg: Pick<Config["voice"], "apiKey" | "model" | "voice" | "language" | "baseURL" | "deployment" | "proxy"> & {
    endpoint?: Config["voice"]["endpoint"];
  },
  opts: CheckVoiceConnectionOptions = {}
): Promise<VoiceCheckResult> {
  const apiKey = voiceCfg.apiKey.trim();
  if (!apiKey) return { result: "unchecked", reason: "no-key" };

  const model = voiceCfg.model.trim();
  if (!model) return { result: "unchecked", reason: "no-model" };

  const baseURL = voiceCfg.baseURL.trim();
  if (baseURL && !isValidWebSocketUrl(baseURL)) {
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
  const provider = new OpenAiLiveProvider({
    baseURL: baseURL || undefined,
    deployment: voiceCfg.deployment.trim() || undefined,
    isAzure: inferVoiceEndpointMode(voiceCfg) === "azure",
    ...(proxy !== undefined ? { proxy } : {}),
    ...(opts.wsFactory ? { wsFactory: opts.wsFactory } : {}),
    handshakeTimeoutMs: opts.handshakeTimeoutMs ?? DEFAULT_CHECK_HANDSHAKE_TIMEOUT_MS,
    closeTimeoutMs: opts.closeTimeoutMs ?? DEFAULT_CHECK_CLOSE_TIMEOUT_MS
  });

  try {
    const session = await provider.startSession(
      {
        providerName: "",
        providerType: "openai",
        apiKey,
        model,
        voice: voiceCfg.voice.trim() || "marin",
        language: voiceCfg.language.trim() || "auto",
        systemPrompt: "Connection check."
      },
      NOOP_EVENTS,
      { replayTurns: [], signal: opts.signal }
    );
    const ms = Math.max(1, Math.round(now() - startedAt));
    try {
      await session.close();
    } catch {
      // Handshake already succeeded; ignore transport errors during teardown.
    }
    return { result: "works", ms, model: session.model };
  } catch (error) {
    const failure = parseVoiceFailure(error);
    return { result: "failed", kind: failure.kind, message: failure.message };
  }
}
