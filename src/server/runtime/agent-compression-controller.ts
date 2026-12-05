import type { ModelPauses } from "../modules/llm/model-pauses.js";
import { wakeCandidateRef } from "../modules/agent/wake-llm-attempts.js";
import type { LanguageModel, ModelMessage } from "ai";
import type { IdleCompactOptions, IdleCompactOutcome } from "../modules/agent/idle-compaction/types.js";
import { logError } from "../platform/logger.js";
import type { MandateStore } from "../app/store.js";
import type { AgentMessage, AgentStore } from "../modules/agent/agent-store.js";
import type { BeforeModelCallInfo, StepPrompt, WakeTurnCandidate } from "../modules/agent/wake-loop.js";
import { acpBackendKey } from "../modules/acp/acp-session-store.js";
import { AcpImageUnsupportedError, type AcpLiveSessionInfo } from "../modules/acp/acp-turn-runner.js";
import type { AgentSseEmitter } from "../modules/sse/sse-events.js";
import type { AgentLlmCallRecorder } from "../modules/activity/llm-call-recorder.js";
import {
  EmptyCompressionSummaryError,
  getCompressionGateDecision,
  hasSomethingToCompact,
  type ManualCompactionOutcome,
  normalizeCompressionSummaryText,
  runCompression
} from "../modules/agent/compression.js";
import { needsReasoningPlaceholder } from "../modules/llm/open-responses-model.js";
import { isToolImageResultContent, prepareAiSdkMessages } from "../modules/agent/wake-message-adapter.js";
import type { Config } from "../config.js";
import type { ResolvedProviderConfig } from "../config/types.js";
import { WakeCanceledError } from "../modules/agent/wake-canceled-error.js";
import { SSE_EVENTS } from "../../shared/api-contracts.js";
import type { ModelInputType } from "../../shared/agent-message-types.js";
import type { ReasoningEffort } from "../../shared/settings.js";
import { newId } from "../platform/ids.js";
import { renderPromptFile } from "../platform/prompts/prompt-template.js";
import { runAgentCompressionLlm, runAgentCompressionOnStepPrompt } from "./agent-compression-llm.js";
import type { TextModelCallResult } from "../modules/llm/text-model.js";
import { llmAttemptMetadata, runLlmCandidates, type LlmAttempt } from "../modules/llm/run-candidates.js";
import { parseJsonRecord } from "../platform/json.js";
import compressionPromptPath from "../modules/agent/prompts/agent-compression-system.md" with { type: "file" };
import { errorText } from "../../shared/error-text.js";
import { positiveNumberOrNull } from "../../shared/positive-number.js";
import { localTimeZone } from "../platform/time/agent-time.js";
import { modelImages } from "../modules/agent/model-images.js";

interface CompressionHandle {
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

interface CompressionCandidate {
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
  onCompacted?: (threadId: string) => void;
  /** Optional ACP warm-session compaction hook. When a thread is running on ACP,
   *  compacting on its warm ACP session avoids cold-cache writes on a native
   *  fallback; if ACP fails or is paused, native fallback skips step-prompt
   *  cache-write marks via `summarizeAlone`. */
  acpCompaction?: {
    planForThread(threadId: string): {
      targets: ResolvedProviderConfig[];
      /** Optional per-target image-input capability aligned with `targets`. */
      targetSupportsImages?: Array<boolean | undefined>;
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
  };
  /** The zone a compaction sent on its own writes the history's times in,
   *  as the thread's steps do. Unset: the machine's. */
  timeZone?: string;
}

interface AgentCompressionController {
  readonly contextBudgetTokens: number;
  beforeModelCallHook(
    threadId: string,
    info: BeforeModelCallInfo
  ): Promise<{ historyChanged: boolean }>;
  /** Starts the compaction the gate would run, by hand. Returns at once; the
   *  run reports through the compaction events. The thread is held for its
   *  duration (see holdThread). */
  compactNow(threadId: string): ManualCompactionOutcome;
  /** Whether a compaction by hand or an idle one has the thread now. */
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
  /** Threads a compaction started by hand has now. */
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
      initialSkipped?: ReadonlyArray<{ model: string; until: string }>;
    }
  ) => {
    const ask: ModelMessage = { role: "user", content: compactPrompt };
    const indexOffset = fallbackContext?.candidateIndexOffset ?? 0;
    const initialSkipped = fallbackContext?.initialSkipped ?? [];
    return runLlmCandidates({
      candidates: prompt.candidates,
      ...(deps.modelPauses ? { pauses: { record: deps.modelPauses, modelOf: wakeCandidateRef } } : {}),
      onFailure: retryEmptySummary,
      attempt: (candidate, at) => {
        // Each attempt's record is the history it sends.
        const messages = [...prompt.messagesFor(candidate), ask];
        const mergedSkipped = [...initialSkipped, ...(at.skipped ?? [])];
        const effectiveAt: LlmAttempt = {
          ...at,
          candidateIndex: indexOffset + at.candidateIndex,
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
      initialSkipped?: ReadonlyArray<{ model: string; until: string }>;
      candidatesOverride?: CompressionCandidate[];
      preserveToolResultImages?: boolean;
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
    const initialSkipped = fallbackContext?.initialSkipped ?? [];
    return runLlmCandidates({
      candidates: eligibleCandidates,
      ...(deps.modelPauses ? { pauses: { record: deps.modelPauses, modelOf: (candidate: CompressionCandidate) => candidate.recorder.modelRef() } } : {}),
      onFailure: retryEmptySummary,
      attempt: (candidate, at) => {
        // Each attempt's record is the history it sends.
        const llmMessages = historyFor(candidate);
        const mergedSkipped = [...initialSkipped, ...(at.skipped ?? [])];
        const effectiveAt: LlmAttempt = {
          ...at,
          candidateIndex: indexOffset + at.candidateIndex,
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
    const acpPlan = !idle && deps.acpCompaction ? deps.acpCompaction.planForThread(threadId) : null;
    if (acpPlan && (acpPlan.targets.length > 0 || acpPlan.preferColdNativeFallback)) {
      const rawCompression = compressionForThread(threadId);
      const usableNativeCandidates = (
        rawCompression.candidates !== undefined ? rawCompression.candidates : [rawCompression]
      ).filter(isUsableNativeCompressionCandidate);
      const hasUserImages = messagesHaveUserImages(messages);
      const hasToolImages = messagesHaveToolResultImages(messages);
      const hasAnyImages = hasUserImages || hasToolImages;
      const acpEntries = acpPlan.targets.map((target, idx) => ({
        target,
        supportsImageInput: acpPlan.targetSupportsImages?.[idx],
        originalIndex: idx
      }));
      const allowNativeFallback = acpPlan.hasNativeFallback !== false;
      const visionNativeCandidates = allowNativeFallback
        ? usableNativeCandidates.filter(
            (candidate) =>
              candidate.supportsImageInput !== false &&
              (!hasToolImages || candidate.supportsToolResultImages !== false)
          )
        : [];
      const hasImageCapableNative = visionNativeCandidates.length > 0;
      const hasAnyImageCapableAcp = acpEntries.some((entry) => entry.supportsImageInput !== false);
      // Apply image eligibility across the COMBINED ACP + native pool before pause
      // selection and fallback: when any vision candidate exists (ACP or native),
      // exclude config-time text-only ACP AND text-only native candidates so a
      // paused vision ACP target is never skipped for a text-only fallback.
      const preserveImages = hasAnyImages && (hasAnyImageCapableAcp || hasImageCapableNative);
      const eligibleAcpEntries = preserveImages
        ? acpEntries.filter((entry) => entry.supportsImageInput !== false)
        : acpEntries;
      const eligibleNativeCandidates = !allowNativeFallback
        ? []
        : preserveImages
          ? visionNativeCandidates
          : usableNativeCandidates;
      const hasNativeFallback = eligibleNativeCandidates.length > 0;
      const pausedSkipped: Array<{ model: string; until: string }> = [];
      const skippedPausedEntries: typeof eligibleAcpEntries = [];
      let lastAcpError: unknown = null;
      if (eligibleAcpEntries.length > 0 && deps.acpCompaction) {
        const pauses = deps.modelPauses;
        const refOfTarget = (target: ResolvedProviderConfig): string | null =>
          target.modelRef || (target.providerName && target.model ? `${target.providerName}/${target.model}` : null);
        const hasUnpausedNative =
          hasNativeFallback &&
          eligibleNativeCandidates.some((candidate) => {
            const candidateRef = candidate.recorder.modelRef();
            return !pauses || !candidateRef || pauses.blockedUntil(candidateRef) === null;
          });
        const tryAcpEntry = async (entry: (typeof eligibleAcpEntries)[number], hasLater: boolean) => {
          const { target, originalIndex } = entry;
          const ref = refOfTarget(target);
          const attemptMetadata = llmAttemptMetadata(
            {
              candidateIndex: originalIndex,
              attempt: 1,
              hasNext: hasLater || hasNativeFallback,
              ...(pausedSkipped.length > 0 ? { skipped: [...pausedSkipped] } : {})
            },
            { provider: "acp", model: target.model }
          );
          const check = pauses && ref ? pauses.begin(ref) : null;
          try {
            const summary = await deps.acpCompaction!.compactSession({
              threadId,
              target,
              compactPrompt,
              metadata: { ...baseMetadata, ...attemptMetadata },
              ...(preserveImages ? { requireImageSupport: true } : {})
            });
            if (pauses && ref) pauses.end(ref, check, "succeeded");
            return { ok: true as const, summary };
          } catch (err) {
            const canceled = err instanceof WakeCanceledError;
            const imageUnsupported = err instanceof AcpImageUnsupportedError;
            if (pauses && ref) {
              pauses.end(ref, check, canceled || imageUnsupported ? "aborted" : { error: err });
            }
            if (canceled) throw err;
            lastAcpError = err;
            return { ok: false as const, imageUnsupported };
          }
        };

        let sawRuntimeImageUnsupported = false;
        for (let i = 0; i < eligibleAcpEntries.length; i++) {
          const entry = eligibleAcpEntries[i]!;
          const ref = refOfTarget(entry.target);
          const blockedUntil = pauses && ref ? pauses.blockedUntil(ref) : null;
          if (blockedUntil !== null) {
            const hasUnpausedLaterAcp = eligibleAcpEntries.slice(i + 1).some((later) => {
              const laterRef = refOfTarget(later.target);
              return !laterRef || pauses!.blockedUntil(laterRef) === null;
            });
            if (hasUnpausedLaterAcp || hasUnpausedNative) {
              if (ref) pausedSkipped.push({ model: ref, until: new Date(blockedUntil).toISOString() });
              skippedPausedEntries.push(entry);
              continue;
            }
          }
          const outcome = await tryAcpEntry(entry, i < eligibleAcpEntries.length - 1);
          if (outcome.ok) {
            await refreshSystemPrompt(threadId);
            return outcome.summary;
          }
          if (outcome.imageUnsupported) sawRuntimeImageUnsupported = true;
        }
        // If every unpaused ACP candidate lacked runtime image support and no
        // vision-capable native fallback exists, reconsider skipped paused ACP
        // candidates before giving up (mirrors WakeScheduler's vision recovery).
        if (sawRuntimeImageUnsupported && !hasImageCapableNative && skippedPausedEntries.length > 0) {
          for (let i = 0; i < skippedPausedEntries.length; i++) {
            const entry = skippedPausedEntries[i]!;
            const outcome = await tryAcpEntry(entry, i < skippedPausedEntries.length - 1);
            if (outcome.ok) {
              await refreshSystemPrompt(threadId);
              return outcome.summary;
            }
          }
        }
        if (!hasNativeFallback) {
          throw lastAcpError ?? new Error("ACP compaction failed and no native fallback is configured");
        }
      }
      const fallbackContext = {
        candidateIndexOffset: acpPlan.targets.length,
        initialSkipped: pausedSkipped,
        candidatesOverride: eligibleNativeCandidates,
        preserveToolResultImages: hasToolImages
      };
      // If the thread's latest successful wake step actually ran on a native
      // model (e.g., ACP primary was paused during prior turns so native
      // fallback already holds a warm prompt cache), reuse stepPromptForThread
      // for that warm model instead of resending the full conversation cold.
      const warmNativeRef = latestWarmNativeModelRefForThread(store, threadId, messages, acpPlan.targets);
      if (warmNativeRef) {
        const prompt = await stepPromptOf(threadId);
        const warmIndex = prompt ? prompt.candidates.findIndex((c) => wakeCandidateRef(c) === warmNativeRef) : -1;
        if (prompt && warmIndex >= 0) {
          const orderedCandidates =
            warmIndex > 0
              ? [prompt.candidates[warmIndex]!, ...prompt.candidates.filter((_, idx) => idx !== warmIndex)]
              : prompt.candidates;
          const summary = await summarizeOnStepPrompt(
            { ...prompt, candidates: orderedCandidates },
            threadId,
            compactPrompt,
            baseMetadata,
            fallbackContext
          );
          await refreshSystemPrompt(threadId);
          return summary;
        }
      }
      // Otherwise fall back to standalone native compaction (no Anthropic
      // cache-write breakpoints or tool schemas) because no warm native cache exists.
      const summary = await summarizeAlone(messages, threadId, compactPrompt, baseMetadata, fallbackContext);
      await refreshSystemPrompt(threadId);
      return summary;
    }
    const prompt = await stepPromptOf(threadId);
    // An idle compaction reads the warm cache or nothing: the step's prompt on
    // the candidate that kept it, never another one or the route's models.
    if (idle && !prompt) throw new Error("Idle compaction: the thread's step prompt could not be built.");
    const candidates = prompt && idle ? prompt.candidates.filter(idle.only) : prompt?.candidates;
    if (idle && candidates?.length === 0) throw new Error("Idle compaction: the model that kept the cache is not the thread's now.");
    const summary = prompt
      ? await summarizeOnStepPrompt({ ...prompt, candidates: candidates ?? prompt.candidates }, threadId, compactPrompt, baseMetadata)
      : await summarizeAlone(messages, threadId, compactPrompt, baseMetadata);
    await refreshSystemPrompt(threadId);
    return summary;
  };

  const currentConfig = () => getConfig?.() ?? config;

  const compressionConfig = (): { thresholdTokens: number; measuredTokens?: number } => {
    const cfg = currentConfig();
    return {
      thresholdTokens: cfg.agent.compressionThresholdTokens
    };
  };

  const runThreadCompressionNow = async (
    threadId: string,
    runConfig: ReturnType<typeof compressionConfig>,
    metadata: Record<string, unknown>,
    idle?: IdleRun
  ) => {
    const compressionId = newId("cmp");
    sse.emit(SSE_EVENTS.agentCompressionStarted, { threadId, compressionId, startedAt: new Date().toISOString() });

    try {
      const result = await runCompression({
        agentStore,
        summarizer: (messages, threadId) => summarize(messages, threadId, metadata, idle),
        ...(idle ? { summaryTag: idle.summaryTag } : {}),
        cursors,
        // Retaining more user text than the threshold allows would leave the
        // window over threshold and compress again on the next wake step.
        thresholdTokens: runConfig.thresholdTokens,
        measuredTokens: runConfig.measuredTokens
      }, threadId);
      if (!result) {
        sse.emit(SSE_EVENTS.agentCompressionFinished, { threadId, compressionId });
        return null;
      }
      cacheSeal?.noteCompacted(threadId);
      deps.onCompacted?.(threadId);
      sse.emit(SSE_EVENTS.agentMessageAppended, { threadId, message: result.summaryMessage });
      sse.emit(SSE_EVENTS.agentCompressionFinished, {
        threadId,
        compressionId,
        // Not measured since: the meter gets no figure until the next call.
        contextUsage: {
          inputTokens: null,
          budgetTokens: runConfig.thresholdTokens,
          updatedAt: result.summaryMessage.createdAt
        }
      });
      extractWindow(threadId, "compression", result.hiddenMessages);
      return result;
    } catch (err) {
      const errorMessage = errorText(err);
      sse.emit(SSE_EVENTS.agentCompressionFailed, {
        threadId,
        compressionId,
        errorMessage,
        ...(typeof metadata.reason === "string" ? { reason: metadata.reason } : {})
      });
      throw err;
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
    const baseConfig = compressionConfig();
    const decision = getCompressionGateDecision(active, baseConfig, latestWakeTokenSignalForThread(store, threadId));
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
      return compacting.has(threadId);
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

function messagesHaveUserImages(messages: readonly AgentMessage[]): boolean {
  return messages.some(
    (msg) =>
      msg.role !== "system" &&
      msg.content.type === "text" &&
      Array.isArray(msg.content.attachments) &&
      msg.content.attachments.some((att) => att.type === "image")
  );
}

function messagesHaveToolResultImages(messages: readonly AgentMessage[]): boolean {
  return messages.some(
    (msg) =>
      msg.role === "tool" &&
      msg.content.type === "tool_result" &&
      !msg.content.isError &&
      isToolImageResultContent(msg.content.result)
  );
}

function selectImageEligibleCompressionCandidates(
  candidates: CompressionCandidate[],
  hasImages: boolean
): CompressionCandidate[] {
  if (!hasImages) return candidates;
  const vision = candidates.filter((candidate) => candidate.supportsImageInput !== false);
  return vision.length > 0 ? vision : candidates;
}

function isUsableNativeCompressionCandidate(candidate: CompressionCandidate): boolean {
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

function normalizeCompressionCandidates(compression: CompressionHandle): CompressionCandidate[] {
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
function latestWarmNativeModelRefForThread(
  store: MandateStore,
  threadId: string,
  messages: readonly AgentMessage[],
  acpTargets: readonly ResolvedProviderConfig[]
): string | null {
  const row = store.db.prepare(`
    select provider, provider_name as providerName, model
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
function latestWakeTokenSignalForThread(store: MandateStore, threadId: string) {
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
  // The context the model read, where the call billed more (a continued Google reply).
  const context = metadata ? positiveNumberOrNull(metadata.contextInputTokens) : null;
  return {
    previousInputTokens: context ?? row.inputTokens,
    previousPromptMaxSeq: metadata ? positiveNumberOrNull(metadata.promptMaxSeq) : null
  };
}
