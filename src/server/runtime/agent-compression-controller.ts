import type { ModelPauses } from "../modules/llm/model-pauses.js";
import { wakeCandidateRef } from "../modules/agent/wake-llm-attempts.js";
import type { ModelMessage } from "ai";
import type { IdleCompactOptions, IdleCompactOutcome } from "../modules/agent/idle-compaction/types.js";
import { logError } from "../platform/logger.js";
import type { MandateStore } from "../app/store.js";
import type { AgentMessage, AgentStore, CurrentTurnBoundaryOptions } from "../modules/agent/agent-store.js";
import type { BeforeModelCallInfo, StepPrompt } from "../modules/agent/wake-loop.js";
import { AcpImageUnsupportedError } from "../modules/acp/acp-turn-runner.js";
import { effectiveCompressionThresholdTokens } from "../modules/acp/acp-turn-helpers.js";
import type { AgentSseEmitter } from "../modules/sse/sse-events.js";
import type { AgentLlmCallRecorder } from "../modules/activity/llm-call-recorder.js";
import {
  EmptyCompressionSummaryError,
  estimateMessagesTokens,
  getCompressionGateDecision,
  hasSomethingToCompact,
  type ManualCompactionOutcome,
  normalizeCompressionSummaryText,
  runCompression
} from "../modules/agent/compression.js";
import { needsReasoningPlaceholder } from "../modules/llm/open-responses-model.js";
import type { Config } from "../config.js";
import type { ResolvedProviderConfig } from "../config/types.js";
import { WakeCanceledError } from "../modules/agent/wake-canceled-error.js";
import { SSE_EVENTS } from "../../shared/api-contracts.js";
import {
  messagesHaveToolResultImages,
  messagesHaveUserImages,
  type ModelInputType
} from "../../shared/agent-message-types.js";
import { newId } from "../platform/ids.js";
import { renderPromptFile } from "../platform/prompts/prompt-template.js";
import { runAgentCompressionLlm, runAgentCompressionOnStepPrompt } from "./agent-compression-llm.js";
import {
  buildLocalCompressionMessages,
  isUsableNativeCompressionCandidate,
  latestWakeTokenSignalForThread,
  latestWarmNativeModelRefForThread,
  normalizeCompressionCandidates,
  planAcpCompaction,
  selectFastColdCompactionCandidates,
  selectImageEligibleCompressionCandidates,
  type CompactionRouteStep,
  type CompressionCandidate,
  type CompressionHandle
} from "./agent-compression-planning.js";
import type { TextModelCallResult } from "../modules/llm/text-model.js";
import { llmAttemptMetadata, runLlmCandidates, type FallbackOrigin, type LlmAttempt } from "../modules/llm/run-candidates.js";
import compressionPromptPath from "../modules/agent/prompts/agent-compression-system.md" with { type: "file" };
import { errorText } from "../../shared/error-text.js";
import { localTimeZone } from "../platform/time/agent-time.js";
import { modelImages } from "../modules/agent/model-images.js";

export { buildLocalCompressionMessages, planAcpCompaction };

interface AgentCompressionControllerDeps {
  config: Config;
  /** The models paused now (model-pauses.ts); absent, none is skipped. */
  modelPauses?: ModelPauses;
  getConfig?: () => Config;
  store: MandateStore;
  agentStore: AgentStore;
  sse: AgentSseEmitter;
  compressionForThread: (threadId: string) => CompressionHandle;
  buildSystemPrompt: (threadId: string) => string | Promise<string>;
  supportsInputForThread?: (threadId: string, input: ModelInputType) => boolean;
  /** Memories from the messages a compression hid: each leaves the model's
   *  context once, so each is read once. */
  extractWindow: (threadId: string, trigger: "compression", messages: AgentMessage[]) => void;
  /** Pane read cursors to drop when a thread is compressed. */
  cursors: { resetThread(threadId: string): void };
  /** Takes a thread's wake lock, as a turn does: null when it is held. The
   *  function returned lets it go and starts what queued behind. A compaction
   *  started by hand runs under it. Absent (tests that never compact by
   *  hand): every thread is found busy. */
  holdThread?: (threadId: string) => (() => void) | null;
  /** The prompt the thread's next step would send, which a compaction is
   *  sent on to read the step's prompt cache. Absent, or throwing (no
   *  candidate can take it): the compaction is sent on its own. */
  stepPromptForThread?: (threadId: string) => StepPrompt | Promise<StepPrompt>;
  /** The cache seal: a compaction is a call of the thread (it drops a seal
   *  waiting on it) and rewrites it (its next step is not judged). */
  cacheSeal?: { noteCallStarted(threadId: string): void; noteCompacted(threadId: string): void };
  /** Called right after a thread's window is compacted (used to reset ACP sessions). */
  onCompacted?: (threadId: string, meta?: { idle: boolean }) => void;
  /** Optional ACP warm-session compaction hook. When a thread is running on ACP,
   *  compacting on its warm ACP session avoids cold-cache writes on a native
   *  fallback; if ACP fails or is paused, native fallback skips step-prompt
   *  cache-write marks via `summarizeAlone`. */
  acpCompaction?: {
    planForThread(threadId: string): {
      /** Optional exact interleaved route steps (ACP and native) from `planAcpCompaction`. */
      steps?: CompactionRouteStep[];
      targets: ResolvedProviderConfig[];
      /** Optional per-target image-input capability aligned with `targets`. */
      targetSupportsImages?: Array<boolean | undefined>;
      /** Optional cold ACP fallbacks configured after the first native candidate. */
      trailingTargets?: ResolvedProviderConfig[];
      /** Optional per-target image-input capability aligned with `trailingTargets`. */
      trailingTargetSupportsImages?: Array<boolean | undefined>;
      preferColdNativeFallback: boolean;
      hasNativeFallback?: boolean;
    };
    compactSession(input: {
      threadId: string;
      target: ResolvedProviderConfig;
      compactPrompt: string;
      metadata?: Record<string, unknown>;
      requireImageSupport?: boolean;
    }): Promise<{ summaryText: string }>;
    /** Reported context window size of the active ACP model for `threadId`, or null. */
    contextWindowForThread?: (threadId: string) => number | null;
    /** Whether the thread's next ACP turn has no warm live session and may
     *  replay the full active SQLite transcript into a fresh `session/new`. */
    willReplayFullHistory?: (threadId: string) => boolean;
    /** Inherited native context size and remapped sync cursor for a fresh side
     *  chat that is eligible for native ACP forking before its first turn. */
    forkTokenBaselineForThread?: (
      threadId: string
    ) => { previousInputTokens: number; previousPromptMaxSeq: number } | null;
  };
  /** Configured context window in tokens of the active native model for
   *  `threadId` (or the requested/first eligible native fallback when
   *  `nativeOnly` or `modelRef` is provided), or null when unset or when an
   *  ACP model is active. */
  nativeContextWindowForThread?: (
    threadId: string,
    opts?: { nativeOnly?: boolean; modelRef?: string }
  ) => number | null;
  /** Native `Fast tasks` candidates preferred for cold (0% prompt-cache)
   *  compactions when explicitly configured (`fastRouteSet === true`). */
  fastColdCompactionCandidates?: () => CompressionCandidate[];
  /** Active turn boundary options for `threadId` so fast cold compaction can
   *  distinguish unanswered current-turn images from already-answered history. */
  acpTurnBoundaryForThread?: (threadId: string) => CurrentTurnBoundaryOptions;
  /** The zone a compaction sent on its own writes the history's times in,
   *  as the thread's steps do. Unset: the machine's. */
  timeZone?: string;
}

interface AgentCompressionController {
  readonly contextBudgetTokens: number;
  /** Effective compaction threshold for `threadId`, capped to 90% of its
   *  active ACP reported context window or configured native model context
   *  window when smaller than the global setting. */
  contextBudgetTokensForThread(threadId: string): number;
  beforeModelCallHook(
    threadId: string,
    info: BeforeModelCallInfo
  ): Promise<{ historyChanged: boolean }>;
  /** Rechecks the full-transcript budget when a turn falls back to a full
   *  SQLite replay (failed ACP `session/load`, or mid-step fallback from a warm
   *  ACP session to native or another ACP backend), compacting before the
   *  replay prompt is built if the active transcript exceeds budget. */
  compactBeforeFullReplay(
    threadId: string,
    wakeId: string,
    opts?: { targetKind?: "acp" | "native"; targetModelRef?: string }
  ): Promise<boolean>;
  /** Starts the compaction the gate would run, by hand. Returns at once; the
   *  run reports through the compaction events. The thread is held for its
   *  duration (see holdThread). */
  compactNow(threadId: string): ManualCompactionOutcome;
  /** Whether any compaction (manual, idle, or wake-gated) is running on the thread now. */
  isCompacting(threadId: string): boolean;
  /** Starts an idle compaction: under the thread's
   *  lock, over the minimum only, on the candidate whose cache is warm only
   *  (no other candidate, no compaction route), its summary tagged. Returns
   *  at once; a failure is logged and goes out as the failed event. */
  compactIdle(threadId: string, opts: IdleCompactOptions): IdleCompactOutcome;
}

/** An idle compaction's limits, carried to its summarizer and its summary. */
interface IdleRun {
  only: IdleCompactOptions["only"];
  summaryTag: { trigger: "idle"; idleMinutes: number };
}

export function createAgentCompressionController(
  deps: AgentCompressionControllerDeps
): AgentCompressionController {
  const {
    config,
    getConfig,
    store,
    agentStore,
    sse,
    compressionForThread,
    buildSystemPrompt,
    supportsInputForThread,
    extractWindow,
    cursors,
    holdThread,
    stepPromptForThread,
    cacheSeal
  } = deps;
  const inFlightCompressionByThread = new Map<string, Promise<unknown>>();
  /** Threads with any compaction currently running (manual, idle, or gate). */
  const activeCompressions = new Set<string>();
  /** Threads a compaction started by hand or idle has now. */
  const compacting = new Set<string>();

  /** The system prompt the thread's steps are sent with; a thread that has
   *  none yet gets one built. */
  const systemContentForThread = async (threadId: string): Promise<string> => {
    const existing = agentStore.getSystemMessage(threadId);
    if (existing?.content.type === "text") return existing.content.text;
    return await buildSystemPrompt(threadId);
  };

  /** Compression is a context-reset boundary, so the thread goes on with
   *  the system prompt built from today's template instead of the one it was
   *  born with (a long-lived thread otherwise keeps that forever). Done once
   *  the summary is in: it is asked with the prompt the steps were sent. */
  const refreshSystemPrompt = async (threadId: string): Promise<void> => {
    const generated = await buildSystemPrompt(threadId);
    if (generated.trim()) agentStore.ensureSystemMessage(threadId, generated);
  };

  const stepPromptOf = async (threadId: string): Promise<StepPrompt | null> => {
    if (!stepPromptForThread) return null;
    try {
      return await stepPromptForThread(threadId);
    } catch {
      // No candidate takes the step's prompt (its images): the compaction
      // goes on its own, which leaves out what a model cannot take.
      return null;
    }
  };

  /** One attempt, filed in Activity as a compaction. */
  const recordedAttempt = async (
    recorder: AgentLlmCallRecorder,
    threadId: string,
    metadata: Record<string, unknown>,
    call: () => Promise<TextModelCallResult>
  ) => {
    const startedAt = Date.now();
    const callId = recorder.startCall({
      purpose: "agent_compression",
      scopeType: "agent_thread",
      scopeId: threadId,
      metadata
    });
    // The reply, once it came: a blank one fails here, and its record still
    // keeps when the reply started.
    let reply: TextModelCallResult | null = null;
    try {
      const result = await call();
      reply = result;
      const summaryText = normalizeCompressionSummaryText(result.text);
      recorder.finishCall(callId, {
        status: "succeeded",
        result,
        latencyMs: Date.now() - startedAt
      });
      return { summaryText };
    } catch (err) {
      recorder.finishCall(callId, {
        status: "failed",
        error: err,
        ...(reply ? { result: reply, ttftMs: reply.firstOutputMs } : {}),
        latencyMs: Date.now() - startedAt
      });
      throw err;
    }
  };

  // The shared policy reads an empty summary as a non-retryable failure; the
  // runner still caps this at one retry per model.
  const retryEmptySummary = (failure: { error: unknown }) =>
    (failure.error instanceof EmptyCompressionSummaryError ? "retry" as const : undefined);

  /** The compaction sent as the thread's next step: the same candidates,
   *  tools, system prompt and history, the compaction prompt after it. */
  const summarizeOnStepPrompt = (
    prompt: StepPrompt,
    threadId: string,
    compactPrompt: string,
    baseMetadata: Record<string, unknown>,
    fallbackContext?: {
      candidateIndexOffset?: number;
      candidateIndices?: readonly number[];
      initialSkipped?: ReadonlyArray<{ model: string; until: string }>;
      hasExternalFallback?: boolean;
      hasExternalUnpaused?: boolean;
      fallbackOrigin?: { current: FallbackOrigin | null };
      onSkip?: (skipped: { model: string; until: string }, candidateIndex: number) => void;
    }
  ) => {
    const ask: ModelMessage = { role: "user", content: compactPrompt };
    const indexOffset = fallbackContext?.candidateIndexOffset ?? 0;
    const candidateIndices = fallbackContext?.candidateIndices;
    const initialSkipped = fallbackContext?.initialSkipped ?? [];
    return runLlmCandidates<StepPrompt["candidates"][number], { summaryText: string }>({
      candidates: prompt.candidates,
      ...(fallbackContext?.hasExternalFallback ? { hasExternalFallback: true } : {}),
      ...(deps.modelPauses
        ? {
            pauses: {
              record: deps.modelPauses,
              modelOf: wakeCandidateRef,
              ...(fallbackContext?.hasExternalUnpaused ? { hasExternalUnpaused: true } : {}),
              ...(fallbackContext?.fallbackOrigin ? { fallbackOrigin: fallbackContext.fallbackOrigin } : {}),
              fallbackScope: { scopeType: "agent_thread", scopeId: threadId, scopeLabel: "Compaction" }
            }
          }
        : {}),
      ...(fallbackContext?.onSkip ? { onSkip: (_c, idx, skipped) => fallbackContext.onSkip!(skipped, idx) } : {}),
      onFailure: retryEmptySummary,
      attempt: (candidate, at) => {
        // Each attempt's record is the history it sends.
        const messages = [...prompt.messagesFor(candidate), ask];
        const mergedSkipped = [...initialSkipped, ...(at.skipped ?? [])];
        const effectiveAt: LlmAttempt = {
          ...at,
          candidateIndex: candidateIndices?.[at.candidateIndex] ?? (indexOffset + at.candidateIndex),
          ...(mergedSkipped.length > 0 ? { skipped: mergedSkipped } : {})
        };
        return recordedAttempt(
          candidate.llmCallRecorder ?? compressionForThread(threadId).recorder,
          threadId,
          {
            ...baseMetadata,
            stepPrompt: true,
            ...llmAttemptMetadata(effectiveAt, { provider: candidate.meta?.provider, model: candidate.meta?.model })
          },
          () => runAgentCompressionOnStepPrompt({ candidate, threadId, prompt, messages })
        );
      }
    });
  };

  /** The compaction on its own: the history without provider state, no
   *  tools, on the compaction route's candidates. When image-bearing history
   *  has vision-capable candidates available, text-only candidates are filtered
   *  out so images are not silently omitted. */
  const summarizeAlone = async (
    messages: AgentMessage[],
    threadId: string,
    compactPrompt: string,
    baseMetadata: Record<string, unknown>,
    fallbackContext?: {
      candidateIndexOffset?: number;
      candidateIndices?: readonly number[];
      initialSkipped?: ReadonlyArray<{ model: string; until: string }>;
      candidatesOverride?: CompressionCandidate[];
      preserveToolResultImages?: boolean;
      hasExternalFallback?: boolean;
      hasExternalUnpaused?: boolean;
      fallbackOrigin?: { current: FallbackOrigin | null };
      onSkip?: (skipped: { model: string; until: string }, candidateIndex: number) => void;
      onAttempt?: (candidate: CompressionCandidate) => void;
      /** When true (optional fast cold-compaction pass), non-fallback input
       *  rejections such as context-length or image rejections move on to the
       *  next candidate instead of aborting compaction. */
      fallbackOnRejectedInput?: boolean;
    }
  ) => {
    const systemContent = await systemContentForThread(threadId);
    const imageDataDir = agentStore.dataDir();
    // Its images made small enough for a model, as a step's are.
    const fitted = await modelImages.prepare(messages, { dataDir: imageDataDir });
    const historyFor = (candidate: CompressionCandidate) => {
      // A model that needs its reasoning back gets a placeholder on the steps
      // other models wrote (open-responses-model.ts).
      const placeholder = needsReasoningPlaceholder(candidate.model, candidate);
      const includeImages = candidate.supportsImageInput ?? supportsInputForThread?.(threadId, "image") ?? true;
      const includeToolResultImages = Boolean(
        fallbackContext?.preserveToolResultImages &&
        includeImages &&
        candidate.supportsToolResultImages !== false
      );
      return buildLocalCompressionMessages(messages, {
        compactPrompt,
        includeImages,
        includeToolResultImages,
        imageForModel: (image, messageId) => fitted.forModel(image, messageId),
        imageDataDir,
        // The times the thread's steps read, as they read them.
        timeZone: deps.timeZone ?? localTimeZone(),
        ...(placeholder && typeof candidate.model !== "string" ? { reasoningPlaceholderFor: candidate.model.modelId } : {})
      });
    };
    const rawCandidates = fallbackContext?.candidatesOverride ?? normalizeCompressionCandidates(compressionForThread(threadId));
    const hasImages = messagesHaveUserImages(messages);
    const eligibleCandidates = fallbackContext?.candidatesOverride
      ? rawCandidates
      : selectImageEligibleCompressionCandidates(rawCandidates, hasImages);
    const indexOffset = fallbackContext?.candidateIndexOffset ?? 0;
    const candidateIndices = fallbackContext?.candidateIndices;
    const initialSkipped = fallbackContext?.initialSkipped ?? [];
    return runLlmCandidates<CompressionCandidate, { summaryText: string }>({
      candidates: eligibleCandidates,
      ...(fallbackContext?.hasExternalFallback ? { hasExternalFallback: true } : {}),
      ...(deps.modelPauses
        ? {
            pauses: {
              record: deps.modelPauses,
              modelOf: (candidate: CompressionCandidate) => candidate.recorder.modelRef(),
              ...(fallbackContext?.hasExternalUnpaused ? { hasExternalUnpaused: true } : {}),
              ...(fallbackContext?.fallbackOrigin ? { fallbackOrigin: fallbackContext.fallbackOrigin } : {}),
              fallbackScope: { scopeType: "agent_thread", scopeId: threadId, scopeLabel: "Compaction" }
            }
          }
        : {}),
      ...(fallbackContext?.onSkip ? { onSkip: (_c, idx, skipped) => fallbackContext.onSkip!(skipped, idx) } : {}),
      onFailure: (failure) => {
        if (failure.error instanceof EmptyCompressionSummaryError) return "retry";
        if (
          fallbackContext?.fallbackOnRejectedInput &&
          failure.decision === "throw" &&
          !(failure.error instanceof WakeCanceledError)
        ) {
          return "fallback";
        }
        return undefined;
      },
      attempt: (candidate, at) => {
        fallbackContext?.onAttempt?.(candidate);
        // Each attempt's record is the history it sends.
        const llmMessages = historyFor(candidate);
        const mergedSkipped = [...initialSkipped, ...(at.skipped ?? [])];
        const effectiveAt: LlmAttempt = {
          ...at,
          candidateIndex: candidateIndices?.[at.candidateIndex] ?? (indexOffset + at.candidateIndex),
          ...(mergedSkipped.length > 0 ? { skipped: mergedSkipped } : {})
        };
        return recordedAttempt(
          candidate.recorder,
          threadId,
          { ...baseMetadata, ...llmAttemptMetadata(effectiveAt, { provider: candidate.provider }) },
          () => runAgentCompressionLlm({
            model: candidate.model,
            provider: candidate.provider,
            reasoningEffort: candidate.reasoningEffort,
            supportsReasoning: candidate.supportsReasoning,
            system: systemContent,
            messages: llmMessages
          })
        );
      }
    });
  };

  const summarize = async (
    messages: AgentMessage[],
    threadId: string,
    compressionMetadata: Record<string, unknown> = {},
    idle?: IdleRun
  ) => {
    const compactPrompt = renderPromptFile(compressionPromptPath);
    const baseMetadata = { messageCount: messages.length, ...compressionMetadata };
    cacheSeal?.noteCallStarted(threadId);
    let fastColdCompactionAttempted = false;
    const fastAttemptedRefs = new Set<string>();
    const rawFastCandidates = !idle && deps.fastColdCompactionCandidates ? deps.fastColdCompactionCandidates() : [];
    const hasToolResultImages = messagesHaveToolResultImages(messages, { onlyNonErrorToolRole: true });
    let cachedSystemContent: string | undefined;
    const getSystemContent = async (): Promise<string> => {
      if (cachedSystemContent === undefined) {
        cachedSystemContent = await systemContentForThread(threadId);
      }
      return cachedSystemContent;
    };
    const resolveEligibleFastColdCandidates = async (excludeRefs?: ReadonlySet<string>): Promise<CompressionCandidate[]> => {
      if (idle || fastColdCompactionAttempted || rawFastCandidates.length === 0) return [];
      const systemContent = await getSystemContent();
      return selectFastColdCompactionCandidates({
        candidates: rawFastCandidates,
        messages,
        systemContent,
        compactPrompt,
        excludeRefs,
        acpTurnBoundary: deps.acpTurnBoundaryForThread?.(threadId)
      });
    };
    const runFastColdCompaction = async (opts: {
      eligibleFast: CompressionCandidate[];
      candidateIndexOffset: number;
      hasExternalFallback: boolean;
      hasExternalUnpaused: boolean;
      fallbackOrigin?: { current: FallbackOrigin | null };
      pausedSkipped?: Array<{ model: string; until: string }>;
    }): Promise<{ summary: { summaryText: string } | null; error: unknown }> => {
      if (opts.eligibleFast.length === 0 || fastColdCompactionAttempted) {
        return { summary: null, error: null };
      }
      fastColdCompactionAttempted = true;
      let skippedInFast = 0;
      try {
        const summary = await summarizeAlone(
          messages,
          threadId,
          compactPrompt,
          { ...baseMetadata, coldCompactionFastRoute: true },
          {
            candidateIndexOffset: opts.candidateIndexOffset,
            initialSkipped: opts.pausedSkipped ? [...opts.pausedSkipped] : [],
            candidatesOverride: opts.eligibleFast,
            preserveToolResultImages: hasToolResultImages,
            hasExternalFallback: opts.hasExternalFallback,
            hasExternalUnpaused: opts.hasExternalUnpaused,
            ...(opts.fallbackOrigin ? { fallbackOrigin: opts.fallbackOrigin } : {}),
            onSkip: (skipped) => {
              skippedInFast += 1;
              opts.pausedSkipped?.push(skipped);
            },
            onAttempt: (candidate) => {
              const ref = candidate.recorder.modelRef();
              if (ref) fastAttemptedRefs.add(ref);
            },
            fallbackOnRejectedInput: true
          }
        );
        return { summary, error: null };
      } catch (err) {
        if (err instanceof WakeCanceledError) throw err;
        return { summary: null, error: skippedInFast < opts.eligibleFast.length ? err : null };
      }
    };
    const isUnpausedRef = (ref: string | null): boolean =>
      !deps.modelPauses || !ref || deps.modelPauses.blockedUntil(ref) === null;
    const stepCandidateToCompression = (
      candidate: StepPrompt["candidates"][number],
      fallbackRecorder: AgentLlmCallRecorder
    ): CompressionCandidate => ({
      model: candidate.model,
      provider: candidate.meta?.provider ?? "",
      reasoningEffort: candidate.meta?.reasoningEffort,
      supportsReasoning: candidate.meta?.supportsReasoning,
      ...(candidate.supportsImageInput !== undefined ? { supportsImageInput: candidate.supportsImageInput } : {}),
      ...(candidate.supportsToolResultImages !== undefined
        ? { supportsToolResultImages: candidate.supportsToolResultImages }
        : {}),
      recorder: candidate.llmCallRecorder ?? fallbackRecorder
    });
    const acpPlan = !idle && deps.acpCompaction ? deps.acpCompaction.planForThread(threadId) : null;
    const trailingTargets = acpPlan?.trailingTargets ?? [];
    const trailingSupports = acpPlan?.trailingTargetSupportsImages;
    const hasAnyAcpRoute = Boolean(
      acpPlan &&
      (acpPlan.targets.length > 0 ||
        trailingTargets.length > 0 ||
        acpPlan.preferColdNativeFallback ||
        acpPlan.steps?.some((step) => step.kind === "acp"))
    );
    const refOfTarget = (target: ResolvedProviderConfig): string | null =>
      target.modelRef || (target.providerName && target.model ? `${target.providerName}/${target.model}` : null);
    if (acpPlan && hasAnyAcpRoute && deps.acpCompaction) {
      type CompactionEntry =
        | { kind: "acp"; target: ResolvedProviderConfig; supportsImageInput?: boolean; ref: string | null }
        | { kind: "native"; candidate: CompressionCandidate; ref: string | null };

      const rawCompression = compressionForThread(threadId);
      const allowNativeFallback = acpPlan.hasNativeFallback !== false;
      const usableNativeCandidates = allowNativeFallback
        ? (rawCompression.candidates !== undefined ? rawCompression.candidates : [rawCompression]).filter(
            isUsableNativeCompressionCandidate
          )
        : [];
      const remainingNative = [...usableNativeCandidates];
      const takeNativeForRef = (modelRef: string | null, remainingStepNativeRefs: ReadonlySet<string>): CompressionCandidate | null => {
        if (remainingNative.length === 0) return null;
        if (modelRef) {
          const exactIdx = remainingNative.findIndex((c) => c.recorder.modelRef() === modelRef);
          if (exactIdx >= 0) return remainingNative.splice(exactIdx, 1)[0]!;
        }
        // Fallback for synthetic mocks whose compressionForThread recorder ref
        // differs from turnCandidates: claim the next unclaimed native candidate
        // only if no later route step explicitly names it.
        const unclaimedIdx = remainingNative.findIndex((c) => {
          const ref = c.recorder.modelRef();
          return !ref || !remainingStepNativeRefs.has(ref);
        });
        return unclaimedIdx >= 0 ? remainingNative.splice(unclaimedIdx, 1)[0]! : null;
      };

      const rawEntries: CompactionEntry[] = [];
      if (acpPlan.steps && acpPlan.steps.length > 0) {
        for (let i = 0; i < acpPlan.steps.length; i++) {
          const step = acpPlan.steps[i]!;
          if (step.kind === "acp") {
            rawEntries.push({
              kind: "acp",
              target: step.target,
              supportsImageInput: step.supportsImageInput,
              ref: refOfTarget(step.target)
            });
          } else if (allowNativeFallback) {
            const laterRefs = new Set<string>();
            for (let j = i + 1; j < acpPlan.steps.length; j++) {
              const later = acpPlan.steps[j]!;
              if (later.kind === "native" && later.modelRef) laterRefs.add(later.modelRef);
            }
            const candidate = takeNativeForRef(step.modelRef, laterRefs);
            if (candidate) {
              rawEntries.push({ kind: "native", candidate, ref: candidate.recorder.modelRef() });
            }
          }
        }
        for (const extraNative of remainingNative) {
          rawEntries.push({ kind: "native", candidate: extraNative, ref: extraNative.recorder.modelRef() });
        }
      } else {
        for (let i = 0; i < acpPlan.targets.length; i++) {
          const target = acpPlan.targets[i]!;
          rawEntries.push({
            kind: "acp",
            target,
            supportsImageInput: acpPlan.targetSupportsImages?.[i],
            ref: refOfTarget(target)
          });
        }
        for (const candidate of remainingNative) {
          rawEntries.push({ kind: "native", candidate, ref: candidate.recorder.modelRef() });
        }
        for (let i = 0; i < trailingTargets.length; i++) {
          const target = trailingTargets[i]!;
          rawEntries.push({
            kind: "acp",
            target,
            supportsImageInput: trailingSupports?.[i],
            ref: refOfTarget(target)
          });
        }
      }

      const hasUserImages = messagesHaveUserImages(messages);
      const hasToolImages = messagesHaveToolResultImages(messages, { onlyNonErrorToolRole: true });
      const hasAnyImages = hasUserImages || hasToolImages;
      const isVisionEntry = (entry: CompactionEntry): boolean =>
        entry.kind === "acp"
          ? entry.supportsImageInput !== false
          : entry.candidate.supportsImageInput !== false &&
            (!hasToolImages || entry.candidate.supportsToolResultImages !== false);
      // Apply image eligibility across the COMBINED ACP + native pool before pause
      // selection and fallback: when any vision candidate exists (ACP or native),
      // exclude config-time text-only ACP AND text-only native candidates so a
      // paused vision candidate is never skipped for a text-only fallback.
      // Preserve each entry's original route index when filtering so Activity
      // always classifies fallbacks past filtered ACP or native entries accurately.
      const preserveImages = hasAnyImages && rawEntries.some(isVisionEntry);
      type IndexedCompactionEntry = CompactionEntry & { candidateIndex: number };
      const eligibleEntries: IndexedCompactionEntry[] = rawEntries.flatMap((entry, candidateIndex) =>
        !preserveImages || isVisionEntry(entry) ? [{ ...entry, candidateIndex }] : []
      );

      const pauses = deps.modelPauses;
      const isUnpausedEntry = (entry: CompactionEntry): boolean =>
        !pauses || !entry.ref || pauses.blockedUntil(entry.ref) === null;
      const isPendingEntry = (entry: CompactionEntry): boolean =>
        entry.kind === "acp" || !entry.ref || !fastAttemptedRefs.has(entry.ref);
      const allAcpTargets = rawEntries.flatMap((entry) => (entry.kind === "acp" ? [entry.target] : []));
      const warmNativeRef =
        acpPlan.preferColdNativeFallback || (allowNativeFallback && rawFastCandidates.length > 0)
          ? latestWarmNativeModelRefForThread(store, threadId, messages, allAcpTargets)
          : null;
      const warmInRoute = Boolean(
        warmNativeRef && eligibleEntries.some((e) => e.kind === "native" && e.ref === warmNativeRef)
      );
      let cachedStepPrompt: StepPrompt | null | undefined;
      const getStepPrompt = async (): Promise<StepPrompt | null> => {
        if (cachedStepPrompt === undefined) {
          cachedStepPrompt = await stepPromptOf(threadId);
        }
        return cachedStepPrompt;
      };

      const pausedSkipped: Array<{ model: string; until: string }> = [];
      const skippedPausedEntries: Array<
        | { kind: "acp"; entry: Extract<IndexedCompactionEntry, { kind: "acp" }>; candidateIndex: number }
        | { kind: "native"; entry: Extract<IndexedCompactionEntry, { kind: "native" }>; useStepPrompt: boolean }
      > = [];
      const fallbackOrigin: { current: FallbackOrigin | null } = { current: null };
      let lastError: unknown = null;
      let sawRuntimeImageUnsupported = false;
      let skippedPausedForFastOnly = false;
      let fastInsertedCandidateCount = 0;
      const attemptedNativeRefs = new Set<string>();
      const fastExcludeRefs = (extraExcludes?: ReadonlySet<string>): ReadonlySet<string> | undefined => {
        const excluded = new Set<string>(attemptedNativeRefs);
        // Never hijack a route's known-warm native model into a cold fast pass
        // (whether it is still pending in a later segment, already attempted, or
        // pause-skipped awaiting a warm step-prompt retry).
        if (warmInRoute && warmNativeRef) excluded.add(warmNativeRef);
        if (extraExcludes) {
          for (const ref of extraExcludes) excluded.add(ref);
        }
        return excluded.size > 0 ? excluded : undefined;
      };
      const hasEligibleFastRoute =
        allowNativeFallback &&
        rawFastCandidates.length > 0 &&
        (await resolveEligibleFastColdCandidates(fastExcludeRefs())).length > 0;
      const hasUnpausedFastColdCandidate = async (
        excludeRefs?: ReadonlySet<string>
      ): Promise<boolean> => {
        if (!hasEligibleFastRoute || fastColdCompactionAttempted) {
          return false;
        }
        const eligibleFast = await resolveEligibleFastColdCandidates(fastExcludeRefs(excludeRefs));
        return eligibleFast.some((c) => isUnpausedRef(c.recorder.modelRef()));
      };
      const tryFastBeforeColdEntries = async (
        remainingEntries: readonly IndexedCompactionEntry[],
        candidateIndexOffset: number,
        hasSkippedLastResort = false
      ): Promise<{ summaryText: string } | null> => {
        if (!hasEligibleFastRoute || fastColdCompactionAttempted) {
          return null;
        }
        const eligibleFast = await resolveEligibleFastColdCandidates(fastExcludeRefs());
        if (eligibleFast.length === 0) return null;
        const fastRefSet = new Set(eligibleFast.map((c) => c.recorder.modelRef()).filter(Boolean));
        const externalEntries = remainingEntries.filter((e) => !e.ref || !fastRefSet.has(e.ref));
        fastInsertedCandidateCount += eligibleFast.length;
        const fastResult = await runFastColdCompaction({
          eligibleFast,
          candidateIndexOffset,
          hasExternalFallback: externalEntries.length > 0 || hasSkippedLastResort,
          hasExternalUnpaused: externalEntries.some(isUnpausedEntry),
          fallbackOrigin,
          pausedSkipped
        });
        if (fastResult.summary) return fastResult.summary;
        if (fastResult.error) lastError = fastResult.error;
        return null;
      };

      const tryAcpEntry = async (
        entry: Extract<CompactionEntry, { kind: "acp" }>,
        candidateIndex: number,
        hasLater: boolean
      ) => {
        const ref = entry.ref;
        const attemptMetadata = llmAttemptMetadata(
          {
            candidateIndex,
            attempt: 1,
            hasNext: hasLater,
            ...(pausedSkipped.length > 0 ? { skipped: [...pausedSkipped] } : {})
          },
          { provider: "acp", model: entry.target.model }
        );
        const check = pauses && ref ? pauses.begin(ref) : null;
        try {
          const summary = await deps.acpCompaction!.compactSession({
            threadId,
            target: entry.target,
            compactPrompt,
            metadata: { ...baseMetadata, ...attemptMetadata },
            ...(preserveImages ? { requireImageSupport: true } : {})
          });
          if (pauses && ref) pauses.end(ref, check, "succeeded");
          if (fallbackOrigin.current) {
            const failed = fallbackOrigin.current;
            fallbackOrigin.current = null;
            if (pauses && ref && ref !== failed.ref) {
              pauses.noteFallback({
                fromRef: failed.ref,
                toRef: ref,
                reason: failed.reason,
                scopeType: "agent_thread",
                scopeId: threadId,
                scopeLabel: "Compaction"
              });
            }
          }
          return { ok: true as const, summary };
        } catch (err) {
          const canceled = err instanceof WakeCanceledError;
          const imageUnsupported = err instanceof AcpImageUnsupportedError;
          if (pauses && ref) {
            pauses.end(ref, check, canceled || imageUnsupported ? "aborted" : { error: err });
          }
          if (canceled) throw err;
          if (!fallbackOrigin.current && ref) {
            fallbackOrigin.current = { ref, reason: errorText(err) || "provider error" };
          }
          lastError = err;
          return { ok: false as const, imageUnsupported };
        }
      };

      const runNativeCandidates = async (
        subEntries: Array<Extract<IndexedCompactionEntry, { kind: "native" }>>,
        useStepPrompt: boolean,
        hasExternalFallback: boolean,
        hasExternalUnpaused: boolean,
        recordSkipped: boolean,
        minCandidateIndex = 0
      ): Promise<{ summaryText: string } | null> => {
        const subCandidates = subEntries.map((e) => e.candidate);
        const subIndices = subEntries.map((e) => Math.max(minCandidateIndex, e.candidateIndex) + fastInsertedCandidateCount);
        let skippedInSub = 0;
        const onSkip = (skipped: { model: string; until: string }, localIndex: number) => {
          skippedInSub += 1;
          pausedSkipped.push(skipped);
          if (recordSkipped && subEntries[localIndex]) {
            skippedPausedEntries.push({
              kind: "native",
              entry: subEntries[localIndex]!,
              useStepPrompt
            });
          }
        };
        const ctx = {
          candidateIndices: subIndices,
          initialSkipped: [...pausedSkipped],
          candidatesOverride: subCandidates,
          preserveToolResultImages: hasToolImages,
          hasExternalFallback,
          hasExternalUnpaused,
          fallbackOrigin,
          onSkip
        };
        try {
          if (useStepPrompt) {
            const prompt = await getStepPrompt();
            if (prompt) {
              const matchedStepCandidates = subCandidates
                .map((c) => {
                  const ref = c.recorder.modelRef();
                  return ref ? prompt.candidates.find((sc) => wakeCandidateRef(sc) === ref) : undefined;
                })
                .filter((sc): sc is NonNullable<typeof sc> => sc !== undefined);
              if (matchedStepCandidates.length === subCandidates.length) {
                return await summarizeOnStepPrompt(
                  { ...prompt, candidates: matchedStepCandidates },
                  threadId,
                  compactPrompt,
                  baseMetadata,
                  ctx
                );
              }
            }
          }
          return await summarizeAlone(messages, threadId, compactPrompt, baseMetadata, ctx);
        } catch (err) {
          if (err instanceof WakeCanceledError) throw err;
          if (skippedInSub < subCandidates.length) {
            lastError = err;
          }
          return null;
        }
      };

      // Walk eligible entries in exact route order, batching contiguous native
      // runs so `runLlmCandidates` handles retries, pause-skipping (informed by
      // any unpaused later ACP/native entries), and fallback recording cleanly.
      let cursor = 0;
      while (cursor < eligibleEntries.length) {
        const entry = eligibleEntries[cursor]!;
        if (entry.kind === "acp") {
          const candidateIndex = entry.candidateIndex + fastInsertedCandidateCount;
          const laterEntries = eligibleEntries.slice(cursor + 1).filter(isPendingEntry);
          const hasLater = laterEntries.length > 0;
          let hasUnpausedLater = laterEntries.some(isUnpausedEntry);
          const blockedUntil = pauses && entry.ref ? pauses.blockedUntil(entry.ref) : null;
          let skippedForFast = false;
          if (blockedUntil !== null && !hasUnpausedLater) {
            skippedForFast = await hasUnpausedFastColdCandidate();
            hasUnpausedLater = skippedForFast;
          }
          if (blockedUntil !== null && hasUnpausedLater) {
            if (entry.ref) pausedSkipped.push({ model: entry.ref, until: new Date(blockedUntil).toISOString() });
            skippedPausedEntries.push({ kind: "acp", entry, candidateIndex: entry.candidateIndex });
            if (skippedForFast) skippedPausedForFastOnly = true;
            cursor += 1;
            continue;
          }
          const outcome = await tryAcpEntry(entry, candidateIndex, hasLater);
          if (outcome.ok) {
            await refreshSystemPrompt(threadId);
            return outcome.summary;
          }
          if (outcome.imageUnsupported) sawRuntimeImageUnsupported = true;
          cursor += 1;
          continue;
        }

        // Collect contiguous native segment `[segStart, segEnd)`.
        const segStart = cursor;
        while (cursor < eligibleEntries.length && eligibleEntries[cursor]!.kind === "native") {
          cursor += 1;
        }
        const segEnd = cursor;
        const nativeSeg = eligibleEntries.slice(segStart, segEnd) as Array<
          Extract<IndexedCompactionEntry, { kind: "native" }>
        >;
        const laterEntriesAfterSeg = eligibleEntries.slice(segEnd).filter(isPendingEntry);
        const hasLaterAfterSeg = laterEntriesAfterSeg.length > 0;
        const hasUnpausedAfterSeg = laterEntriesAfterSeg.some(isUnpausedEntry);

        if (!acpPlan.preferColdNativeFallback && !hasEligibleFastRoute) {
          const summary = await runNativeCandidates(
            nativeSeg,
            true,
            hasLaterAfterSeg,
            hasUnpausedAfterSeg,
            true
          );
          if (summary) {
            await refreshSystemPrompt(threadId);
            return summary;
          }
          continue;
        }

        const pendingNativeSeg = nativeSeg.filter(isPendingEntry);
        if (pendingNativeSeg.length === 0) continue;

        const warmIdxInSeg = warmNativeRef ? pendingNativeSeg.findIndex((e) => e.ref === warmNativeRef) : -1;
        if (warmIdxInSeg >= 0) {
          const warmEntry = pendingNativeSeg[warmIdxInSeg]!;
          const restEntries = pendingNativeSeg.filter((_, idx) => idx !== warmIdxInSeg);
          const hasRestInSeg = restEntries.length > 0;
          const hasUnpausedRestInSeg = restEntries.some(isUnpausedEntry);
          const warmBlocked = Boolean(pauses && warmEntry.ref && pauses.blockedUntil(warmEntry.ref) !== null);
          let hasUnpausedAfterWarm = hasUnpausedRestInSeg || hasUnpausedAfterSeg;
          let warmSkippedForFast = false;
          if (warmBlocked && !hasUnpausedAfterWarm) {
            warmSkippedForFast = await hasUnpausedFastColdCandidate(
              warmEntry.ref ? new Set([warmEntry.ref]) : undefined
            );
            hasUnpausedAfterWarm = warmSkippedForFast;
          }
          const warmSummary = await runNativeCandidates(
            [warmEntry],
            true,
            hasRestInSeg || hasLaterAfterSeg || warmSkippedForFast,
            hasUnpausedAfterWarm,
            true
          );
          if (warmSummary) {
            await refreshSystemPrompt(threadId);
            return warmSummary;
          }
          const warmWasSkipped = skippedPausedEntries.some((s) => s.kind === "native" && s.entry === warmEntry);
          if (warmWasSkipped && warmSkippedForFast) {
            skippedPausedForFastOnly = true;
          }
          if (warmEntry.ref && !warmWasSkipped) {
            attemptedNativeRefs.add(warmEntry.ref);
          }
          const fastOffsetAfterWarm = Math.max(
            1,
            restEntries[0]?.candidateIndex ?? (warmEntry.candidateIndex + 1)
          );
          const fastSummary = await tryFastBeforeColdEntries(
            [...restEntries, ...laterEntriesAfterSeg],
            fastOffsetAfterWarm,
            skippedPausedForFastOnly && skippedPausedEntries.length > 0
          );
          if (fastSummary) {
            await refreshSystemPrompt(threadId);
            return fastSummary;
          }
          const remainingRest = restEntries.filter(isPendingEntry);
          const remainingLaterAfterSeg = laterEntriesAfterSeg.filter(isPendingEntry);
          if (remainingRest.length > 0) {
            const restSummary = await runNativeCandidates(
              remainingRest,
              false,
              remainingLaterAfterSeg.length > 0,
              remainingLaterAfterSeg.some(isUnpausedEntry),
              true,
              1
            );
            if (restSummary) {
              await refreshSystemPrompt(threadId);
              return restSummary;
            }
          }
          continue;
        }

        const fastSummary = await tryFastBeforeColdEntries(
          [...pendingNativeSeg, ...laterEntriesAfterSeg],
          pendingNativeSeg[0]!.candidateIndex
        );
        if (fastSummary) {
          await refreshSystemPrompt(threadId);
          return fastSummary;
        }
        const remainingNativeSeg = pendingNativeSeg.filter(isPendingEntry);
        const remainingLaterAfterSeg = laterEntriesAfterSeg.filter(isPendingEntry);
        if (remainingNativeSeg.length > 0) {
          const coldSummary = await runNativeCandidates(
            remainingNativeSeg,
            !acpPlan.preferColdNativeFallback && fastAttemptedRefs.size === 0,
            remainingLaterAfterSeg.length > 0,
            remainingLaterAfterSeg.some(isUnpausedEntry),
            true
          );
          if (coldSummary) {
            await refreshSystemPrompt(threadId);
            return coldSummary;
          }
        }
      }

      const retrySkippedPausedEntries = async (): Promise<{ summaryText: string } | null> => {
        const pending = skippedPausedEntries.filter(
          (item) =>
            item.kind === "acp" ||
            !item.entry.ref ||
            (!attemptedNativeRefs.has(item.entry.ref) && !fastAttemptedRefs.has(item.entry.ref))
        );
        for (let i = 0; i < pending.length; i++) {
          const item = pending[i]!;
          const hasMore = i < pending.length - 1;
          if (item.kind === "acp") {
            const outcome = await tryAcpEntry(
              item.entry,
              item.candidateIndex + fastInsertedCandidateCount,
              hasMore
            );
            if (outcome.ok) return outcome.summary;
          } else {
            const summary = await runNativeCandidates(
              [item.entry],
              item.useStepPrompt,
              hasMore,
              false,
              false
            );
            if (summary) return summary;
          }
        }
        return null;
      };

      // If an unpaused ACP candidate lacked runtime image support and no
      // unpaused fallback succeeded, reconsider skipped paused vision
      // candidates (native or ACP) in route order before giving up (mirrors
      // WakeScheduler's vision recovery).
      if (sawRuntimeImageUnsupported && skippedPausedEntries.length > 0) {
        const recovered = await retrySkippedPausedEntries();
        if (recovered) {
          await refreshSystemPrompt(threadId);
          return recovered;
        }
      }

      // If every route step failed or was pause-skipped before reaching a cold
      // native segment, try an eligible Fast tasks cold compaction before
      // falling back to any pause-skipped route entries.
      const lastResortFast = await tryFastBeforeColdEntries(
        [],
        eligibleEntries.length,
        !sawRuntimeImageUnsupported && skippedPausedForFastOnly && skippedPausedEntries.length > 0
      );
      if (lastResortFast) {
        await refreshSystemPrompt(threadId);
        return lastResortFast;
      }

      // If a paused ACP or warm native entry was skipped solely because an
      // unpaused Fast tasks model was available, and fast compaction failed,
      // retry the skipped route entry as a last resort before giving up.
      if (!sawRuntimeImageUnsupported && skippedPausedForFastOnly && skippedPausedEntries.length > 0) {
        const recovered = await retrySkippedPausedEntries();
        if (recovered) {
          await refreshSystemPrompt(threadId);
          return recovered;
        }
      }

      throw lastError ?? new Error("ACP compaction failed and no native fallback is configured");
    }
    const prompt = await stepPromptOf(threadId);
    // An idle compaction reads the warm cache or nothing: the step's prompt on
    // the candidate that kept it, never another one or the route's models.
    if (idle && !prompt) throw new Error("Idle compaction: the thread's step prompt could not be built.");
    const candidates = prompt && idle ? prompt.candidates.filter(idle.only) : prompt?.candidates;
    if (idle && candidates?.length === 0) throw new Error("Idle compaction: the model that kept the cache is not the thread's now.");
    if (!idle && rawFastCandidates.length > 0) {
      const eligibleFast = await resolveEligibleFastColdCandidates();
      if (eligibleFast.length > 0) {
        const fallbackOrigin: { current: FallbackOrigin | null } = { current: null };
        const pausedSkipped: Array<{ model: string; until: string }> = [];
        const defaultRecorder = compressionForThread(threadId).recorder;

        if (!prompt) {
          const rawRoute = normalizeCompressionCandidates(compressionForThread(threadId));
          const routeCandidates = selectImageEligibleCompressionCandidates(rawRoute, messagesHaveUserImages(messages));
          const fastRefSet = new Set(eligibleFast.map((c) => c.recorder.modelRef()).filter(Boolean));
          const externalRoute = routeCandidates.filter((c) => {
            const ref = c.recorder.modelRef();
            return !ref || !fastRefSet.has(ref);
          });
          const fastResult = await runFastColdCompaction({
            eligibleFast,
            candidateIndexOffset: 0,
            hasExternalFallback: externalRoute.length > 0,
            hasExternalUnpaused: externalRoute.some((c) => isUnpausedRef(c.recorder.modelRef())),
            fallbackOrigin,
            pausedSkipped
          });
          if (fastResult.summary) {
            await refreshSystemPrompt(threadId);
            return fastResult.summary;
          }
          const remainingRoute = routeCandidates.filter((c) => {
            const ref = c.recorder.modelRef();
            return !ref || !fastAttemptedRefs.has(ref);
          });
          if (remainingRoute.length > 0) {
            const summary = await summarizeAlone(messages, threadId, compactPrompt, baseMetadata, {
              candidateIndexOffset: eligibleFast.length,
              initialSkipped: pausedSkipped,
              candidatesOverride: remainingRoute,
              fallbackOrigin
            });
            await refreshSystemPrompt(threadId);
            return summary;
          }
          throw fastResult.error ?? new Error("Cold compaction failed");
        }

        const warmNativeRef = latestWarmNativeModelRefForThread(store, threadId, messages, []);
        const warmIdx = warmNativeRef ? prompt.candidates.findIndex((c) => wakeCandidateRef(c) === warmNativeRef) : -1;
        if (warmIdx >= 0) {
          const fastAfterWarm = eligibleFast.filter((c) => {
            const ref = c.recorder.modelRef();
            return !ref || ref !== warmNativeRef;
          });
          if (fastAfterWarm.length > 0) {
            const warmCandidate = prompt.candidates[warmIdx]!;
            const restStepCandidates = prompt.candidates.filter((_, idx) => idx !== warmIdx);
            const restCompression = restStepCandidates.map((c) => stepCandidateToCompression(c, defaultRecorder));
            let warmSkipped = false;
            let lastError: unknown = null;
            const hasUnpausedAfterWarm =
              fastAfterWarm.some((c) => isUnpausedRef(c.recorder.modelRef())) ||
              restCompression.some((c) => isUnpausedRef(c.recorder.modelRef()));
            try {
              const warmSummary = await summarizeOnStepPrompt(
                { ...prompt, candidates: [warmCandidate] },
                threadId,
                compactPrompt,
                baseMetadata,
                {
                  candidateIndices: [warmIdx],
                  hasExternalFallback: true,
                  hasExternalUnpaused: hasUnpausedAfterWarm,
                  fallbackOrigin,
                  onSkip: (skipped) => {
                    warmSkipped = true;
                    pausedSkipped.push(skipped);
                  }
                }
              );
              await refreshSystemPrompt(threadId);
              return warmSummary;
            } catch (err) {
              if (err instanceof WakeCanceledError) throw err;
              if (!warmSkipped) lastError = err;
            }

            const fastRefSet = new Set(fastAfterWarm.map((c) => c.recorder.modelRef()).filter(Boolean));
            const externalRest = restCompression.filter((c) => {
              const ref = c.recorder.modelRef();
              return !ref || !fastRefSet.has(ref);
            });
            const fastResult = await runFastColdCompaction({
              eligibleFast: fastAfterWarm,
              candidateIndexOffset: 1,
              hasExternalFallback: externalRest.length > 0 || warmSkipped,
              hasExternalUnpaused: externalRest.some((c) => isUnpausedRef(c.recorder.modelRef())),
              fallbackOrigin,
              pausedSkipped
            });
            if (fastResult.summary) {
              await refreshSystemPrompt(threadId);
              return fastResult.summary;
            }
            if (fastResult.error) lastError = fastResult.error;

            const remainingRest = restCompression.filter((c) => {
              const ref = c.recorder.modelRef();
              return !ref || !fastAttemptedRefs.has(ref);
            });
            if (remainingRest.length > 0) {
              try {
                const restSummary = await summarizeAlone(messages, threadId, compactPrompt, baseMetadata, {
                  candidateIndexOffset: 1 + fastAfterWarm.length,
                  initialSkipped: pausedSkipped,
                  candidatesOverride: remainingRest,
                  preserveToolResultImages: hasToolResultImages,
                  hasExternalFallback: warmSkipped,
                  hasExternalUnpaused: false,
                  fallbackOrigin
                });
                await refreshSystemPrompt(threadId);
                return restSummary;
              } catch (err) {
                if (err instanceof WakeCanceledError) throw err;
                lastError = err;
              }
            }

            if (warmSkipped) {
              const warmRetrySummary = await summarizeOnStepPrompt(
                { ...prompt, candidates: [warmCandidate] },
                threadId,
                compactPrompt,
                baseMetadata,
                {
                  candidateIndices: [warmIdx],
                  initialSkipped: pausedSkipped,
                  hasExternalFallback: false,
                  hasExternalUnpaused: false,
                  fallbackOrigin
                }
              );
              await refreshSystemPrompt(threadId);
              return warmRetrySummary;
            }

            throw lastError ?? new Error("Compaction failed");
          }
        } else {
          const promptCompression = prompt.candidates.map((c) => stepCandidateToCompression(c, defaultRecorder));
          const fastRefSet = new Set(eligibleFast.map((c) => c.recorder.modelRef()).filter(Boolean));
          const externalPrompt = promptCompression.filter((c) => {
            const ref = c.recorder.modelRef();
            return !ref || !fastRefSet.has(ref);
          });
          const fastResult = await runFastColdCompaction({
            eligibleFast,
            candidateIndexOffset: 0,
            hasExternalFallback: externalPrompt.length > 0,
            hasExternalUnpaused: externalPrompt.some((c) => isUnpausedRef(c.recorder.modelRef())),
            fallbackOrigin,
            pausedSkipped
          });
          if (fastResult.summary) {
            await refreshSystemPrompt(threadId);
            return fastResult.summary;
          }
          const remainingPrompt = promptCompression.filter((c) => {
            const ref = c.recorder.modelRef();
            return !ref || !fastAttemptedRefs.has(ref);
          });
          if (remainingPrompt.length > 0) {
            const summary = await summarizeAlone(messages, threadId, compactPrompt, baseMetadata, {
              candidateIndexOffset: eligibleFast.length,
              initialSkipped: pausedSkipped,
              candidatesOverride: remainingPrompt,
              preserveToolResultImages: hasToolResultImages,
              fallbackOrigin
            });
            await refreshSystemPrompt(threadId);
            return summary;
          }
          throw fastResult.error ?? new Error("Cold compaction failed");
        }
      }
    }
    const summary = prompt
      ? await summarizeOnStepPrompt({ ...prompt, candidates: candidates ?? prompt.candidates }, threadId, compactPrompt, baseMetadata)
      : await summarizeAlone(messages, threadId, compactPrompt, baseMetadata);
    await refreshSystemPrompt(threadId);
    return summary;
  };

  const currentConfig = () => getConfig?.() ?? config;

  const compressionConfig = (threadId?: string): { thresholdTokens: number; measuredTokens?: number } => {
    const cfg = currentConfig();
    const acpWindow = threadId ? (deps.acpCompaction?.contextWindowForThread?.(threadId) ?? null) : null;
    const nativeWindow = threadId && acpWindow === null
      ? (deps.nativeContextWindowForThread?.(threadId) ?? null)
      : null;
    return {
      thresholdTokens: effectiveCompressionThresholdTokens(
        cfg.agent.compressionThresholdTokens,
        acpWindow ?? nativeWindow
      )
    };
  };

  const runThreadCompressionNow = async (
    threadId: string,
    runConfig: ReturnType<typeof compressionConfig>,
    metadata: Record<string, unknown>,
    idle?: IdleRun
  ) => {
    const compressionId = newId("cmp");
    activeCompressions.add(threadId);
    sse.emit(SSE_EVENTS.agentCompressionStarted, { threadId, compressionId, startedAt: new Date().toISOString() });

    try {
      const compactionWakeId =
        typeof metadata.wakeId === "string" && metadata.wakeId.length > 0 ? metadata.wakeId : undefined;
      const result = await runCompression({
        agentStore,
        summarizer: (messages, threadId) => summarize(messages, threadId, metadata, idle),
        ...(idle ? { summaryTag: idle.summaryTag } : {}),
        ...(compactionWakeId ? { wakeId: compactionWakeId } : {}),
        cursors,
        // Retaining more user text than the threshold allows would leave the
        // window over threshold and compress again on the next wake step.
        thresholdTokens: runConfig.thresholdTokens,
        measuredTokens: runConfig.measuredTokens
      }, threadId);
      if (!result) {
        activeCompressions.delete(threadId);
        sse.emit(SSE_EVENTS.agentCompressionFinished, { threadId, compressionId });
        return null;
      }
      cacheSeal?.noteCompacted(threadId);
      activeCompressions.delete(threadId);
      sse.emit(SSE_EVENTS.agentMessageAppended, { threadId, message: result.summaryMessage });
      deps.onCompacted?.(threadId, { idle: Boolean(idle) });
      // Read the effective budget after `onCompacted` clears any sticky fallback
      // so the header meter immediately reflects the restored primary model.
      const postCompactionBudget = compressionConfig(threadId).thresholdTokens;
      sse.emit(SSE_EVENTS.agentCompressionFinished, {
        threadId,
        compressionId,
        // Not measured since: the meter gets no figure until the next call.
        contextUsage: {
          inputTokens: null,
          budgetTokens: postCompactionBudget,
          updatedAt: result.summaryMessage.createdAt
        }
      });
      extractWindow(threadId, "compression", result.hiddenMessages);
      return result;
    } catch (err) {
      activeCompressions.delete(threadId);
      const errorMessage = errorText(err);
      sse.emit(SSE_EVENTS.agentCompressionFailed, {
        threadId,
        compressionId,
        errorMessage,
        ...(typeof metadata.reason === "string" ? { reason: metadata.reason } : {})
      });
      throw err;
    } finally {
      activeCompressions.delete(threadId);
    }
  };

  const runThreadCompression = async (
    threadId: string,
    runConfig: ReturnType<typeof compressionConfig>,
    metadata: Record<string, unknown>,
    idle?: IdleRun
  ) => {
    const existing = inFlightCompressionByThread.get(threadId);
    if (existing) {
      await existing;
      return null;
    }

    const running = runThreadCompressionNow(threadId, runConfig, metadata, idle);
    inFlightCompressionByThread.set(threadId, running);
    try {
      return await running;
    } finally {
      if (inFlightCompressionByThread.get(threadId) === running) {
        inFlightCompressionByThread.delete(threadId);
      }
    }
  };

  /** The gate's reading of a window, the size its summary may record, and the
   *  figures every compaction run logs. */
  const readGate = (threadId: string, active: AgentMessage[]) => {
    const baseConfig = compressionConfig(threadId);
    const signal = latestWakeTokenSignalForThread(store, threadId);
    // Warm or `session/load`-resumable ACP sessions trust the CLI's own
    // post-compaction context size (`previousInputTokens + newMessageTokens`)
    // instead of forcing a redundant second Mandate compaction right after a
    // CLI-internal compaction. Check the full SQLite active estimate whenever
    // the next turn will replay history (fresh ACP session or handoff from ACP
    // back to a native/API model).
    const willReplay =
      deps.acpCompaction?.willReplayFullHistory?.(threadId) ??
      (signal.latestProvider === "acp");
    const forkBaseline =
      !willReplay && signal.previousInputTokens == null && signal.previousPromptMaxSeq == null
        ? (deps.acpCompaction?.forkTokenBaselineForThread?.(threadId) ?? null)
        : null;
    let alsoCheckActiveEstimate = false;
    if (willReplay) {
      if (estimateMessagesTokens(active) >= baseConfig.thresholdTokens) {
        alsoCheckActiveEstimate = true;
      }
    }
    const decision = getCompressionGateDecision(active, baseConfig, {
      previousInputTokens: signal.previousInputTokens ?? forkBaseline?.previousInputTokens,
      previousPromptMaxSeq: signal.previousPromptMaxSeq ?? forkBaseline?.previousPromptMaxSeq,
      ...(alsoCheckActiveEstimate ? { alsoCheckActiveEstimate: true } : {})
    });
    return {
      baseConfig,
      decision,
      // The size the summary records is the gate's figure only where that
      // came from the provider's count: its fallbacks are plain estimates.
      measuredTokens: decision.strategy === "previous_input_plus_new_messages" ? decision.triggerTokens : undefined,
      // Read when a compaction starts: it holds the whole window's estimate,
      // which the decision works out only when asked.
      get metadata() {
        return {
          tokenEstimateStrategy: decision.strategy,
          triggerTokens: decision.triggerTokens,
          thresholdTokens: decision.thresholdTokens,
          estimatedActiveTokens: decision.estimatedActiveTokens,
          previousInputTokens: decision.previousInputTokens,
          previousPromptMaxSeq: decision.previousPromptMaxSeq,
          newMessageTokens: decision.newMessageTokens,
          projectedTokens: decision.projectedTokens
        };
      }
    };
  };

  return {
    get contextBudgetTokens() {
      return currentConfig().agent.compressionThresholdTokens;
    },

    contextBudgetTokensForThread(threadId: string) {
      return compressionConfig(threadId).thresholdTokens;
    },

    async beforeModelCallHook(threadId, info) {
      const gate = readGate(threadId, agentStore.getActiveMessages(threadId));
      if (!gate.decision.shouldCompress) return { historyChanged: false };

      const result = await runThreadCompression(threadId, { ...gate.baseConfig, measuredTokens: gate.measuredTokens }, {
        reason: "before_model_call",
        wakeId: info.wakeId,
        // Activity names what woke a call's agent from the call alone.
        wakeReason: info.reason,
        triggerMessageId: info.triggerMessageId,
        ...gate.metadata
      });
      return { historyChanged: Boolean(result) };
    },

    async compactBeforeFullReplay(threadId, wakeId, opts) {
      const active = agentStore.getActiveMessages(threadId);
      const baseConfig =
        opts?.targetKind === "native"
          ? {
              thresholdTokens: effectiveCompressionThresholdTokens(
                currentConfig().agent.compressionThresholdTokens,
                deps.nativeContextWindowForThread?.(threadId, {
                  nativeOnly: true,
                  ...(opts.targetModelRef ? { modelRef: opts.targetModelRef } : {})
                }) ?? null
              )
            }
          : compressionConfig(threadId);
      const signal = latestWakeTokenSignalForThread(store, threadId);
      const decision = getCompressionGateDecision(active, baseConfig, {
        previousInputTokens: signal.previousInputTokens,
        previousPromptMaxSeq: signal.previousPromptMaxSeq,
        alsoCheckActiveEstimate: true
      });
      if (!decision.shouldCompress) return false;
      const measuredTokens =
        decision.strategy === "previous_input_plus_new_messages" ? decision.triggerTokens : undefined;
      const result = await runThreadCompression(threadId, { ...baseConfig, measuredTokens }, {
        reason: "before_model_call",
        wakeId,
        wakeReason: opts?.targetKind === "native" ? "fallback_replay" : "session_load_fallback",
        triggerMessageId: null,
        tokenEstimateStrategy: decision.strategy,
        triggerTokens: decision.triggerTokens,
        thresholdTokens: decision.thresholdTokens,
        estimatedActiveTokens: decision.estimatedActiveTokens,
        previousInputTokens: decision.previousInputTokens,
        previousPromptMaxSeq: decision.previousPromptMaxSeq,
        newMessageTokens: decision.newMessageTokens,
        projectedTokens: decision.projectedTokens
      });
      return Boolean(result);
    },

    compactNow(threadId) {
      if (compacting.has(threadId)) return "compacting";
      // Taking the lock is the "is a turn running" check, with no gap between
      // the check and the start.
      const release = holdThread?.(threadId) ?? null;
      if (!release) return "running";
      let gate: ReturnType<typeof readGate>;
      let metadata: ReturnType<typeof readGate>["metadata"];
      try {
        const active = agentStore.getActiveMessages(threadId);
        gate = readGate(threadId, active);
        if (!hasSomethingToCompact(active, gate.baseConfig.thresholdTokens)) {
          release();
          return "nothing";
        }
        // Read here, not as the run starts: it holds the whole window's
        // estimate, which can fail on a stored row, and a failure must let
        // the thread go as a failed read does.
        metadata = gate.metadata;
      } catch (err) {
        // A read that fails must not leave the thread held: with no wake
        // there would be nothing to stop, and it would stay busy until a
        // restart.
        release();
        throw err;
      }
      compacting.add(threadId);
      // Nothing awaits this: a failure has gone out as an event.
      void runThreadCompression(threadId, { ...gate.baseConfig, measuredTokens: gate.measuredTokens }, {
        reason: "manual",
        ...metadata
      }).catch(() => {}).finally(() => {
        compacting.delete(threadId);
        release();
      });
      return "started";
    },

    isCompacting(threadId) {
      return compacting.has(threadId) || activeCompressions.has(threadId);
    },

    compactIdle(threadId, opts) {
      // Taking the lock is the "is a turn running" check, as compactNow's.
      const release = holdThread?.(threadId) ?? null;
      if (!release) return "busy";
      let gate: ReturnType<typeof readGate>;
      let metadata: ReturnType<typeof readGate>["metadata"];
      try {
        const active = agentStore.getActiveMessages(threadId);
        gate = readGate(threadId, active);
        if (gate.decision.triggerTokens < opts.minTokens) {
          release();
          return "small";
        }
        if (!hasSomethingToCompact(active, gate.baseConfig.thresholdTokens)) {
          release();
          return "nothing";
        }
        // As compactNow's: inside the read that lets the thread go on failure.
        metadata = gate.metadata;
      } catch (err) {
        release();
        throw err;
      }
      // A compaction like one by hand for the page, /compact and /stop.
      compacting.add(threadId);
      void runThreadCompression(threadId, { ...gate.baseConfig, measuredTokens: gate.measuredTokens }, {
        reason: "idle",
        idleMinutes: opts.idleMinutes,
        ...metadata
      }, { only: opts.only, summaryTag: { trigger: "idle", idleMinutes: opts.idleMinutes } })
        .catch((err) => logError("idle compaction", err, `thread ${threadId}`))
        .finally(() => {
          compacting.delete(threadId);
          release();
        });
      return "started";
    }
  };
}
