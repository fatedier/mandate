import type { LanguageModel, ModelMessage } from "ai";
import type { MandateStore } from "../app/store.js";
import { findCurrentTurnStartIndex, type AgentMessage, type CurrentTurnBoundaryOptions } from "../modules/agent/agent-store.js";
import { estimateMessagesTokens, estimateTextTokens } from "../modules/agent/compression.js";
import type { WakeTurnCandidate } from "../modules/agent/wake-loop.js";
import { filterEligibleTurnCandidates, turnCandidateRef } from "../modules/agent/wake-step-prompt.js";
import { acpBackendKey } from "../modules/acp/acp-session-store.js";
import type { AcpLiveSessionInfo } from "../modules/acp/acp-turn-runner.js";
import type { AgentLlmCallRecorder } from "../modules/activity/llm-call-recorder.js";
import { prepareAiSdkMessages } from "../modules/agent/wake-message-adapter.js";
import type { ResolvedProviderConfig } from "../config/types.js";
import type { ReasoningEffort } from "../../shared/settings.js";
import { messagesHaveToolResultImages, messagesHaveUserImages } from "../../shared/agent-message-types.js";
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
  /** Declared context window in tokens when configured; unset means unknown
   *  (allowed to run, with provider context-length rejections falling back). */
  contextWindowTokens?: number;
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

/** Maximum fraction of a fast candidate's declared context window that cold
 *  compaction input may occupy before skipping to a larger candidate (leaves
 *  headroom for the summary output and tokenizer variance). */
export const FAST_COLD_COMPACTION_WINDOW_HEADROOM = 0.85;

/**
 * Selects eligible native `Fast tasks` candidates for a cold (0% prompt-cache)
 * compaction:
 * - Drops non-native / unconfigured candidates, excluded refs, and duplicate refs.
 * - Enforces the declared context window guard when `contextWindowTokens` is set
 *   (candidates without a declared window stay eligible and rely on fallback if
 *   the provider rejects the input).
 * - Requires vision capability only when the current unaddressed turn still
 *   contains unanswered user or tool-result images; already-answered historical
 *   images allow text-only fast models to compact from placeholders and the
 *   assistant's prior text analysis.
 */
export function selectFastColdCompactionCandidates(input: {
  candidates: readonly CompressionCandidate[];
  messages: readonly AgentMessage[];
  systemContent: string;
  compactPrompt: string;
  excludeRefs?: ReadonlySet<string>;
  acpTurnBoundary?: CurrentTurnBoundaryOptions;
}): CompressionCandidate[] {
  const usable: CompressionCandidate[] = [];
  const seenRefs = new Set<string>();
  for (const candidate of input.candidates) {
    if (!isUsableNativeCompressionCandidate(candidate)) continue;
    const ref = candidate.recorder.modelRef();
    if (ref) {
      if (input.excludeRefs?.has(ref) || seenRefs.has(ref)) continue;
      seenRefs.add(ref);
    }
    usable.push(candidate);
  }
  if (usable.length === 0) return [];

  const currentTurnStart = findCurrentTurnStartIndex(input.messages, input.acpTurnBoundary);
  const currentTurnMessages = input.messages.slice(currentTurnStart);
  const hasUnansweredUserImages = messagesHaveUserImages(currentTurnMessages);
  const hasUnansweredToolImages = messagesHaveToolResultImages(currentTurnMessages, { onlyNonErrorToolRole: true });
  const requireUserImages = hasUnansweredUserImages || hasUnansweredToolImages;

  let requiredTokens: number | null = null;
  const estimatedRequiredTokens = () => {
    if (requiredTokens === null) {
      requiredTokens =
        estimateMessagesTokens(input.messages as AgentMessage[]) +
        estimateTextTokens(input.systemContent) +
        estimateTextTokens(input.compactPrompt);
    }
    return requiredTokens;
  };

  return usable.filter((candidate) => {
    if (requireUserImages && candidate.supportsImageInput === false) return false;
    if (hasUnansweredToolImages && candidate.supportsToolResultImages === false) return false;
    const windowTokens = candidate.contextWindowTokens;
    if (typeof windowTokens === "number" && Number.isFinite(windowTokens) && windowTokens > 0) {
      const maxInputTokens = Math.floor(windowTokens * FAST_COLD_COMPACTION_WINDOW_HEADROOM);
      if (estimatedRequiredTokens() > maxInputTokens) return false;
    }
    return true;
  });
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

export type CompactionRouteStep =
  | { kind: "acp"; target: ResolvedProviderConfig; supportsImageInput?: boolean }
  | { kind: "native"; modelRef: string | null };

export interface AcpCompactionPlan {
  /** Exact compaction route order: any warm live ACP session first for cache
   *  reuse, followed by the remaining configured turn candidates in order
   *  (preserving interleaved ACP and native steps). */
  steps: CompactionRouteStep[];
  /** ACP targets to try before native compaction: the warm live ACP session
   *  (if any, for prompt-cache reuse) followed by any leading ACP candidates
   *  configured ahead of the first native candidate. */
  targets: ResolvedProviderConfig[];
  targetSupportsImages: Array<boolean | undefined>;
  /** Cold ACP candidates configured after the first native candidate; only
   *  attempted after earlier native candidates in the route fail or are skipped. */
  trailingTargets: ResolvedProviderConfig[];
  trailingTargetSupportsImages: Array<boolean | undefined>;
  preferColdNativeFallback: boolean;
}

/**
 * Selects the ordered ACP compaction targets for a thread while preserving any
 * warm live ACP session first — matching the live backend, model, and effort so
 * compaction never switches a warm fallback session back to a cold sibling model
 * or terminates the fallback subprocess — and keeping every remaining ACP and
 * native candidate in exact configured route order.
 */
export function planAcpCompaction(input: {
  turnCandidates: readonly WakeTurnCandidate[];
  liveSession: AcpLiveSessionInfo | null;
}): AcpCompactionPlan {
  const { turnCandidates, liveSession } = input;
  const sameBackend = (target: ResolvedProviderConfig) =>
    Boolean(liveSession && target.acp) &&
    acpBackendKey(target.providerName, target.acp!) === liveSession!.backendKey;
  let liveTurnIndex = -1;
  if (liveSession) {
    // Prefer exact backend + model + reasoningEffort match first, then backend + model,
    // and finally backend-only if the route no longer lists the previous model.
    if (liveSession.model) {
      if (liveSession.reasoningEffort) {
        liveTurnIndex = turnCandidates.findIndex(
          (c) =>
            c.kind === "acp" &&
            sameBackend(c.target) &&
            c.target.model === liveSession.model &&
            (c.target.reasoningEffort ?? null) === liveSession.reasoningEffort
        );
      }
      if (liveTurnIndex < 0) {
        liveTurnIndex = turnCandidates.findIndex(
          (c) => c.kind === "acp" && sameBackend(c.target) && c.target.model === liveSession.model
        );
      }
    }
    if (liveTurnIndex < 0) {
      liveTurnIndex = turnCandidates.findIndex((c) => c.kind === "acp" && sameBackend(c.target));
    }
  }
  const orderedCandidates =
    liveTurnIndex >= 0
      ? [turnCandidates[liveTurnIndex]!, ...turnCandidates.filter((_, idx) => idx !== liveTurnIndex)]
      : [...turnCandidates];
  const steps: CompactionRouteStep[] = orderedCandidates.map((c) =>
    c.kind === "acp"
      ? { kind: "acp", target: c.target, supportsImageInput: c.supportsImageInput }
      : { kind: "native", modelRef: turnCandidateRef(c) }
  );
  const firstNativeIndex = orderedCandidates.findIndex((c) => c.kind === "native");
  const primaryEntries = orderedCandidates
    .slice(0, firstNativeIndex === -1 ? orderedCandidates.length : firstNativeIndex)
    .flatMap((c) => (c.kind === "acp" ? [{ target: c.target, supportsImageInput: c.supportsImageInput }] : []));
  const trailingEntries =
    firstNativeIndex === -1
      ? []
      : orderedCandidates
          .slice(firstNativeIndex + 1)
          .flatMap((c) => (c.kind === "acp" ? [{ target: c.target, supportsImageInput: c.supportsImageInput }] : []));
  return {
    steps,
    targets: primaryEntries.map((e) => e.target),
    targetSupportsImages: primaryEntries.map((e) => e.supportsImageInput),
    trailingTargets: trailingEntries.map((e) => e.target),
    trailingTargetSupportsImages: trailingEntries.map((e) => e.supportsImageInput),
    preferColdNativeFallback: primaryEntries.length > 0
  };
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

/**
 * Resolves the first eligible unblocked turn candidate for a thread using the
 * same prompt-image eligibility and `blockedUntil` dispatch order as `WakeScheduler`.
 */
export function resolveActiveTurnCandidate(input: {
  turnCandidates: readonly WakeTurnCandidate[];
  activeMessages?: readonly AgentMessage[];
  includeImages?: boolean;
  includeToolResultImages?: boolean;
  acpTurnBoundary?: CurrentTurnBoundaryOptions;
  isBlocked?: (modelRef: string) => boolean;
}): WakeTurnCandidate | null {
  const { turnCandidates, activeMessages, isBlocked } = input;
  if (turnCandidates.length === 0) return null;

  const indexed = turnCandidates.map((candidate, originalIndex) => ({ candidate, originalIndex }));
  const eligible = activeMessages
    ? filterEligibleTurnCandidates(indexed, activeMessages, {
        includeImages: input.includeImages ?? true,
        includeToolResultImages: input.includeToolResultImages ?? (input.includeImages ?? true),
        ...(input.acpTurnBoundary ? { acpTurnBoundary: input.acpTurnBoundary } : {})
      }).eligible
    : indexed;
  if (eligible.length === 0) return null;

  const unblocked = isBlocked
    ? eligible.filter(({ candidate }) => {
        const ref = turnCandidateRef(candidate);
        return !ref || !isBlocked(ref);
      })
    : eligible;
  return (unblocked.length > 0 ? unblocked : eligible)[0]?.candidate ?? null;
}

/**
 * Resolves the active ACP target governing a thread's context budget and
 * full-history replay check using the same prompt-image eligibility and
 * `blockedUntil` dispatch order as `WakeScheduler`.
 */
export function resolveActiveAcpTarget(input: {
  turnCandidates: readonly WakeTurnCandidate[];
  activeMessages?: readonly AgentMessage[];
  includeImages?: boolean;
  includeToolResultImages?: boolean;
  acpTurnBoundary?: CurrentTurnBoundaryOptions;
  isBlocked?: (modelRef: string) => boolean;
}): ResolvedProviderConfig | null {
  const first = resolveActiveTurnCandidate(input);
  return first?.kind === "acp" && first.target.acp ? first.target : null;
}

/**
 * Resolves the active native model ref governing a thread's context budget.
 * Returns `null` when an ACP candidate leads (unless `nativeOnly` is true, e.g.
 * during an ACP-to-native fallback replay).
 */
export function resolveActiveNativeModelRef(input: {
  turnCandidates: readonly WakeTurnCandidate[];
  activeMessages?: readonly AgentMessage[];
  includeImages?: boolean;
  includeToolResultImages?: boolean;
  acpTurnBoundary?: CurrentTurnBoundaryOptions;
  isBlocked?: (modelRef: string) => boolean;
  nativeOnly?: boolean;
}): string | null {
  const candidates = input.nativeOnly
    ? input.turnCandidates.filter((candidate) => candidate.kind === "native")
    : input.turnCandidates;
  const first = resolveActiveTurnCandidate({ ...input, turnCandidates: candidates });
  return first?.kind === "native" ? turnCandidateRef(first) : null;
}

/** The provider's count of the thread's last prompt: its newest wake step's,
 *  a subagent's steps being wake steps under their own purpose. Also surfaces
 *  reported ACP window size and external-compaction markers from metadata. */
export function latestWakeTokenSignalForThread(store: MandateStore, threadId: string) {
  const row = store.db.prepare(`
    select provider, coalesce(provider_id, provider_name) as providerName, model,
           input_tokens as inputTokens, metadata_json as metadataJson
    from llm_calls
    where purpose in ('agent_wake_step', 'subagent_step', 'page_subagent_step')
      and scope_type = 'agent_thread'
      and scope_id = ?
      and status = 'succeeded'
      and input_tokens is not null
    order by created_at desc, id desc
    limit 1
  `).get(threadId) as {
    provider: string | null;
    providerName: string | null;
    model: string | null;
    inputTokens: number | null;
    metadataJson: string | null;
  } | undefined;
  if (!row) return {};

  const metadata = parseJsonRecord(row.metadataJson);
  // The context the model read, where the call billed more (a continued Google reply
  // or a multi-call ACP turn). When an ACP call aggregated multiple model calls without
  // reporting single-step context, fall back to the transcript estimate instead of
  // treating cumulative billing as prompt size.
  const context = metadata ? positiveNumberOrNull(metadata.contextInputTokens) : null;
  const cumulativeOnly = metadata?.inputTokensCumulative === true;
  const acpContextWindowTokens =
    row.provider === "acp" && metadata
      ? positiveNumberOrNull(metadata.acpContextWindowTokens)
      : null;
  return {
    previousInputTokens: context ?? (cumulativeOnly ? null : row.inputTokens),
    previousPromptMaxSeq: metadata ? positiveNumberOrNull(metadata.promptMaxSeq) : null,
    acpContextWindowTokens,
    acpCompacted: metadata?.acpCompacted === true,
    latestProvider: row.provider,
    latestProviderName: row.providerName,
    latestModel: row.model
  };
}
