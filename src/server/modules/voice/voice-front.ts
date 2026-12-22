import type { ReasoningEffort } from "../../../shared/settings.js";

/** Single audio frame in PCM16 (signed 16-bit, little-endian) at 24 kHz mono. */
export interface VoiceAudioFrame {
  pcm: ArrayBuffer;
  sampleRate: number;
  channels: 1;
}

export interface VoiceTranscriptDelta {
  speaker: "user" | "assistant";
  text: string;
  /** Marks the tail of an utterance so the client can flush its on-screen line. */
  isFinal: boolean;
}

export type VoiceProviderError =
  | { kind: "auth"; message: string }
  | { kind: "rate-limit"; message: string }
  | { kind: "network"; message: string }
  | { kind: "protocol"; message: string };

export interface VoiceReplayTurn {
  role: "user" | "assistant";
  text: string;
}

export interface VoiceResponsesToolSpec {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type VoiceFrontDelegationConfig =
  | { type: "client" }
  | {
      type: "responses";
      model: string;
      instructions?: string;
      reasoningEffort?: ReasoningEffort;
      webSearch?: boolean;
      tools?: readonly VoiceResponsesToolSpec[];
    };

export interface VoiceFrontConfig {
  providerName?: string;
  providerType?: string;
  apiKey: string;
  model: string;
  voice: string;
  language: string;
  systemPrompt: string;
  delegation?: VoiceFrontDelegationConfig;
}

export interface VoiceFrontTranscriptDelta extends VoiceTranscriptDelta {
  startMs?: number;
  endMs?: number;
  /** True when the utterance was cut off by close/disconnect before audio finished playing. */
  interrupted?: boolean;
}

export interface VoiceFrontDelegation {
  delegationId: string;
  offsetMs?: number;
  target?: "client" | "responses";
}

export interface VoiceFrontFunctionCall {
  delegationId: string;
  callId: string;
  name: string;
  argumentsJson: string;
}

export type VoiceFrontDelegationProgressEvent =
  | { kind: "response-started"; delegationId: string; model?: string }
  | { kind: "reasoning-delta"; delegationId: string; itemId?: string; delta: string }
  | { kind: "reasoning-done"; delegationId: string; itemId?: string; text?: string }
  | { kind: "web-search-started"; delegationId: string; itemId?: string; query?: string }
  | { kind: "web-search-done"; delegationId: string; itemId?: string; query?: string }
  | { kind: "function-call-started"; delegationId: string; itemId?: string; callId?: string; name: string; foreground?: boolean }
  | { kind: "responding"; delegationId: string };

export interface VoiceFrontResponseUsage {
  delegationId: string;
  responseId?: string;
  model?: string;
  serviceTier?: string;
  status: string;
  hasFunctionCalls: boolean;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  webSearchRequests: number;
  /** Number of completed hosted `web_search_call` output items in this response
   *  (tracked independently of billable `tool_usage.web_search.num_requests`). */
  hostedWebSearchCalls?: number;
}

export interface VoiceFrontUsage {
  seconds?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface VoiceFrontEvents {
  onAudio: (frame: VoiceAudioFrame) => void;
  onTranscript: (delta: VoiceFrontTranscriptDelta) => void;
  onDelegation: (delegation: VoiceFrontDelegation) => void;
  /** Emitted in server (`responses`) delegation mode as the remote Responses
   *  turn streams reasoning, web search, tool calls, or final reply text. */
  onDelegationProgress?: (event: VoiceFrontDelegationProgressEvent) => void;
  /** Emitted in server (`responses`) delegation mode once a delegated response
   *  completes with one or more custom `function_call` items to execute locally
   *  (or with `cancelled: true` when an incomplete/failed turn left completed
   *  call IDs that must still be resolved without executing tools). */
  onFunctionCalls?: (input: {
    delegationId: string;
    calls: readonly VoiceFrontFunctionCall[];
    cancelled?: boolean;
    cancelReason?: string;
    /** True for foreground session tools (e.g. Qwen Live `session.tools`) whose
     *  lifecycle is independent of backend Responses delegation IDs. */
    foreground?: boolean;
  }) => void;
  /** Emitted in server (`responses`) delegation mode when a delegated response
   *  finishes (completed, failed, or incomplete), carrying its token usage. */
  onDelegationResponseComplete?: (usage: VoiceFrontResponseUsage) => void;
  /** Speaking / Listening signal derived from Live PCM RMS + hangover. */
  onOutputActiveChange: (speaking: boolean) => void;
  onUsage: (usage: VoiceFrontUsage) => void;
  onError: (err: VoiceProviderError) => void;
  onClose: (reason: string) => void;
}

export interface VoiceFrontSession {
  readonly model: string;
  sendAudio(frame: VoiceAudioFrame): void;
  setMuted(muted: boolean): void;
  deliverCommentary(input: {
    text: string;
    delegationId?: string | null;
    shouldAbort?: () => boolean;
    onDelivered?: () => void;
  }): Promise<void>;
  deliverThinking(input: {
    text: string;
    delegationId?: string | null;
    shouldAbort?: () => boolean;
  }): Promise<void>;
  /** Submits local function tool outputs back to a server (`responses`) delegation
   *  turn (`response.item.create`, plus `response.create` unless `triggerResponse` is false). */
  submitToolOutputs?: (
    outputs: ReadonlyArray<{ callId: string; output: string }>,
    opts?: { triggerResponse?: boolean }
  ) => void;
  close(reason?: string): Promise<{ usageSeconds?: number }>;
}

export interface VoiceFrontStartOptions {
  replayTurns?: readonly VoiceReplayTurn[];
  signal?: AbortSignal;
}

export interface VoiceFrontProvider {
  startSession(
    config: VoiceFrontConfig,
    events: VoiceFrontEvents,
    opts?: VoiceFrontStartOptions
  ): Promise<VoiceFrontSession>;
}
