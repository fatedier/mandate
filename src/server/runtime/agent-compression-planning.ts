import type { LanguageModel, ModelMessage } from "ai";
import type { MandateStore } from "../app/store.js";
import type { AgentMessage } from "../modules/agent/agent-store.js";
import type { WakeTurnCandidate } from "../modules/agent/wake-loop.js";
import { acpBackendKey } from "../modules/acp/acp-session-store.js";
import type { AcpLiveSessionInfo } from "../modules/acp/acp-turn-runner.js";
import type { AgentLlmCallRecorder } from "../modules/activity/llm-call-recorder.js";
import { prepareAiSdkMessages } from "../modules/agent/wake-message-adapter.js";
import type { ResolvedProviderConfig } from "../config/types.js";
import type { ReasoningEffort } from "../../shared/settings.js";
import { parseJsonRecord } from "../platform/json.js";
import { positiveNumberOrNull } from "../../shared/positive-number.js";

export interface CompressionHandle {
  model: LanguageModel;
  provider: string;
  reasoningEffort?: ReasoningEffort;
  /** Required, even when undefined: absent means reasoning on, so a dropped
   *  forward would silently turn a model's "off" back on. */
  supportsReasoning: boolean | undefined;
  /** Whether this compaction model accepts image inputs (may differ from the
   *  thread's primary model when personal runs on an ACP provider). */
  supportsImageInput?: boolean;
  /** Whether this compaction model accepts tool-result image parts (`view_image_result`). */
  supportsToolResultImages?: boolean;
  recorder: AgentLlmCallRecorder;
  candidates?: CompressionCandidate[];
}

export interface CompressionCandidate {
  model: LanguageModel;
  provider: string;
  reasoningEffort?: ReasoningEffort;
  /** Required, even when undefined: absent means reasoning on, so a dropped
   *  forward would silently turn a model's "off" back on. */
  supportsReasoning: boolean | undefined;
  supportsImageInput?: boolean;
  supportsToolResultImages?: boolean;
  recorder: AgentLlmCallRecorder;
}

export function buildLocalCompressionMessages(
  messages: AgentMessage[],
  opts: {
    compactPrompt: string;
    includeImages: boolean;
    includeToolResultImages?: boolean;
    timeZone?: string;
    reasoningPlaceholderFor?: string;
    imageForModel?: (image: { id: string; data: string; blobId?: string; mediaType: string }, messageId: string) => { data: string; mediaType: string } | null;
    imageDataDir?: string | null;
  }
): ModelMessage[] {
  const history = prepareAiSdkMessages(messages, {
    includeImages: opts.includeImages,
    ...(opts.imageForModel ? { imageForModel: opts.imageForModel } : {}),
    ...(opts.imageDataDir !== undefined ? { imageDataDir: opts.imageDataDir } : {}),
    includeToolResultImages: opts.includeToolResultImages ?? false,
    includeProviderState: false,
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
    ...(opts.reasoningPlaceholderFor !== undefined ? { reasoningPlaceholderFor: opts.reasoningPlaceholderFor } : {})
  });
  return [
    ...history,
    { role: "user", content: opts.compactPrompt }
  ];
}

export function selectImageEligibleCompressionCandidates(
  candidates: CompressionCandidate[],
  hasImages: boolean
): CompressionCandidate[] {
  if (!hasImages) return candidates;
  const vision = candidates.filter((candidate) => candidate.supportsImageInput !== false);
  return vision.length > 0 ? vision : candidates;
}

export function isUsableNativeCompressionCandidate(candidate: CompressionCandidate): boolean {
  if (candidate.provider === "acp") return false;
  const model = candidate.model;
  if (
    typeof model === "object" &&
    model !== null &&
    "provider" in model &&
    "modelId" in model &&
    model.provider === "mandate" &&
    model.modelId === "not-configured"
  ) {
    return false;
  }
  return true;
}

/**
 * Selects the ordered ACP compaction targets for a thread while preserving any
 * warm live ACP session first — matching the live backend, model, and effort so
 * compaction never switches a warm fallback session back to a cold sibling model
 * or terminates the fallback subprocess.
 */
export function planAcpCompaction(input: {
  turnCandidates: readonly WakeTurnCandidate[];
  liveSession: AcpLiveSessionInfo | null;
}): {
  targets: ResolvedProviderConfig[];
  targetSupportsImages: Array<boolean | undefined>;
  preferColdNativeFallback: boolean;
} {
  const { turnCandidates, liveSession } = input;
  const acpEntries = turnCandidates.flatMap((c) =>
    c.kind === "acp" ? [{ target: c.target, supportsImageInput: c.supportsImageInput }] : []
  );
  const sameBackend = (target: ResolvedProviderConfig) =>
    Boolean(liveSession && target.acp) &&
    acpBackendKey(target.providerName, target.acp!) === liveSession!.backendKey;
  let liveMatchIndex = -1;
  if (liveSession) {
    // Prefer exact backend + model + reasoningEffort match first, then backend + model,
    // and finally backend-only if the route no longer lists the previous model.
    if (liveSession.model) {
      if (liveSession.reasoningEffort) {
        liveMatchIndex = acpEntries.findIndex(
          ({ target }) =>
            sameBackend(target) &&
            target.model === liveSession.model &&
            (target.reasoningEffort ?? null) === liveSession.reasoningEffort
        );
      }
      if (liveMatchIndex < 0) {
        liveMatchIndex = acpEntries.findIndex(
          ({ target }) => sameBackend(target) && target.model === liveSession.model
        );
      }
    }
    if (liveMatchIndex < 0) {
      liveMatchIndex = acpEntries.findIndex(({ target }) => sameBackend(target));
    }
  }
  if (turnCandidates[0]?.kind === "acp") {
    const ordered =
      liveMatchIndex > 0
        ? [acpEntries[liveMatchIndex]!, ...acpEntries.filter((_, idx) => idx !== liveMatchIndex)]
        : acpEntries;
    return {
      targets: ordered.map((e) => e.target),
      targetSupportsImages: ordered.map((e) => e.supportsImageInput),
      preferColdNativeFallback: true
    };
  }
  if (liveMatchIndex >= 0) {
    const match = acpEntries[liveMatchIndex]!;
    return {
      targets: [match.target],
      targetSupportsImages: [match.supportsImageInput],
      preferColdNativeFallback: true
    };
  }
  return { targets: [], targetSupportsImages: [], preferColdNativeFallback: false };
}

export function normalizeCompressionCandidates(compression: CompressionHandle): CompressionCandidate[] {
  if (compression.candidates?.length) return compression.candidates;
  return [{
    model: compression.model,
    provider: compression.provider,
    reasoningEffort: compression.reasoningEffort,
    supportsReasoning: compression.supportsReasoning,
    ...(compression.supportsImageInput !== undefined ? { supportsImageInput: compression.supportsImageInput } : {}),
    ...(compression.supportsToolResultImages !== undefined
      ? { supportsToolResultImages: compression.supportsToolResultImages }
      : {}),
    recorder: compression.recorder
  }];
}

/**
 * Returns the `providerName/model` ref of the native model that most recently
 * served a wake step on `threadId`, or null if the latest step ran on ACP or
 * no native step has run yet. Used to decide whether native fallback compaction
 * can ride a warm step-prompt cache vs avoiding cold cache-write breakpoints.
 */
export function latestWarmNativeModelRefForThread(
  store: MandateStore,
  threadId: string,
  messages: readonly AgentMessage[],
  acpTargets: readonly ResolvedProviderConfig[]
): string | null {
  const row = store.db.prepare(`
    select provider, coalesce(provider_id, provider_name) as providerName, model
    from llm_calls
    where purpose in ('agent_wake_step', 'subagent_step', 'page_subagent_step')
      and scope_type = 'agent_thread'
      and scope_id = ?
      and status = 'succeeded'
    order by created_at desc, id desc
    limit 1
  `).get(threadId) as { provider: string | null; providerName: string | null; model: string | null } | undefined;
  if (row) {
    if (row.provider === "acp") return null;
    return row.providerName && row.model ? `${row.providerName}/${row.model}` : null;
  }
  const acpProviders = new Set(acpTargets.map((target) => target.providerName).filter(Boolean));
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "assistant" && msg.content.type === "assistant" && msg.content.writtenBy) {
      const { provider, model } = msg.content.writtenBy;
      if (acpProviders.has(provider)) return null;
      return provider && model ? `${provider}/${model}` : null;
    }
  }
  return null;
}

/** The provider's count of the thread's last prompt: its newest wake step's,
 *  a subagent's steps being wake steps under their own purpose. */
export function latestWakeTokenSignalForThread(store: MandateStore, threadId: string) {
  const row = store.db.prepare(`
    select input_tokens as inputTokens, metadata_json as metadataJson
    from llm_calls
    where purpose in ('agent_wake_step', 'subagent_step', 'page_subagent_step')
      and scope_type = 'agent_thread'
      and scope_id = ?
      and status = 'succeeded'
      and input_tokens is not null
    order by created_at desc, id desc
    limit 1
  `).get(threadId) as { inputTokens: number | null; metadataJson: string | null } | undefined;
  if (!row) return {};

  const metadata = parseJsonRecord(row.metadataJson);
  // The context the model read, where the call billed more (a continued Google reply
  // or a multi-call ACP turn). When an ACP call aggregated multiple model calls without
  // reporting single-step context, fall back to the transcript estimate instead of
  // treating cumulative billing as prompt size.
  const context = metadata ? positiveNumberOrNull(metadata.contextInputTokens) : null;
  const cumulativeOnly = metadata?.inputTokensCumulative === true;
  return {
    previousInputTokens: context ?? (cumulativeOnly ? null : row.inputTokens),
    previousPromptMaxSeq: metadata ? positiveNumberOrNull(metadata.promptMaxSeq) : null
  };
}
