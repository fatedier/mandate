import {
  streamText,
  type LanguageModel,
  type ModelMessage,
  type SystemModelMessage,
  type TimeoutConfiguration,
  type ToolSet
} from "ai";
import type { AssistantContent } from "../../../shared/agent-message-types.js";
import type { ReasoningEffort } from "../../../shared/settings.js";
import type { AgentLlmCallRecorder } from "../activity/llm-call-recorder.js";
import { ANTHROPIC_CACHE_CONTROL } from "../llm/anthropic-cache.js";
import type { ModelPauses } from "../llm/model-pauses.js";
import { throwIfCutOff } from "../llm/output-limit-failure.js";
import { reasoningForAiSdk } from "../llm/reasoning.js";
import { llmAttemptMetadata, runLlmCandidates, type FallbackOrigin } from "../llm/run-candidates.js";
import { idleGuardedStreamOptions } from "../llm/stream-timeout.js";
import { LLM_STREAM_IDLE_TIMEOUT_MS, MEMORY_DREAM_STEP_LLM_TIMEOUT } from "../llm/timeouts.js";
import { toolImageMessage, type ImageCapableCandidate, type ToolImageTurn } from "./loop-images.js";
import { assistantMessagesOnly } from "./model-stream.js";
import { forReplay } from "./reasoning-replay.js";
import { replayTargetFor, withCacheMarksFor, type ReplayCandidate } from "./replay-target.js";
import { collectStream } from "./stream-collector.js";
import { providerOptionsForCandidate } from "./wake-llm-attempts.js";
import { assistantMessagesForModel } from "./wake-message-adapter.js";

export interface RecordedLlmCandidate extends ImageCapableCandidate {
  model: LanguageModel;
  provider?: string;
  modelName?: string;
  reasoningEffort?: ReasoningEffort;
  supportsReasoning?: boolean;
  recorder?: AgentLlmCallRecorder;
}

export interface RecordedCallScope {
  purpose: string;
  scopeType: string;
  scopeId: string;
}

/** Scope metadata attached to failover switch events for recorded background calls. */
export function fallbackScopeForRecordedCall(record: RecordedCallScope): {
  scopeType: string;
  scopeId: string;
  scopeLabel: string;
} {
  return {
    scopeType: record.scopeType,
    scopeId: record.scopeId,
    scopeLabel:
      record.purpose === "memory_dream"
        ? "Memory dream"
        : record.purpose === "skill_review"
          ? "Skill review"
          : record.purpose.replaceAll("_", " ")
  };
}

export type CollectedStream = Awaited<ReturnType<typeof collectStream>>;

/** A step as the model returned it, with what goes back to it next step. */
export type RecordedStepResult = CollectedStream & Pick<AssistantContent, "sdkAssistantMessages" | "writtenBy">;

/** A multi-step background run's conversation: opening/tool results as sent,
 *  tool-returned images adapted per candidate, and each assistant step with its
 *  SDK replay state. */
export type RecordedTurn =
  | { message: ModelMessage }
  | ToolImageTurn
  | { step: Pick<AssistantContent, "text" | "toolCalls" | "sdkAssistantMessages" | "writtenBy"> };

/** Adapts a recorded candidate to the agent's replay/provider-option metadata shape. */
export function toReplayCandidate(candidate: RecordedLlmCandidate): ReplayCandidate {
  return {
    model: candidate.model,
    meta: {
      provider: candidate.provider,
      model: candidate.modelName,
      reasoningEffort: candidate.reasoningEffort,
      supportsReasoning: candidate.supportsReasoning
    }
  };
}

/** Wraps static system instructions with Anthropic's 1-hour cache breakpoint.
 *  Providers with automatic prefix caching ignore it. */
export function cachedSystemMessage(content: string): SystemModelMessage {
  return {
    role: "system",
    content,
    providerOptions: { anthropic: { cacheControl: ANTHROPIC_CACHE_CONTROL } }
  };
}

/** Renders a run's turn history for a specific candidate model, preserving
 *  provider-specific reasoning replay for the model that wrote it and adapting
 *  tool images to the candidate's vision support. */
export function renderRecordedMessages(
  history: readonly RecordedTurn[],
  candidate: RecordedLlmCandidate
): ModelMessage[] {
  const replay = toReplayCandidate(candidate);
  const { target } = replayTargetFor(replay);
  const messages = history.flatMap((turn) => (
    "step" in turn ? assistantMessagesForModel(turn.step, target)
      : "toolImage" in turn ? [toolImageMessage(turn, candidate)]
        : [turn.message]
  ));
  return withCacheMarksFor(replay, messages);
}

/** Converts a completed step into a turn entry for subsequent replay. */
export function recordedStepTurn(collected: RecordedStepResult): RecordedTurn {
  return {
    step: {
      ...(collected.text ? { text: collected.text } : {}),
      toolCalls: collected.toolCalls.map(({ toolCallId, toolName, args }) => ({ toolCallId, toolName, args })),
      ...(collected.sdkAssistantMessages ? { sdkAssistantMessages: collected.sdkAssistantMessages } : {}),
      ...(collected.writtenBy ? { writtenBy: collected.writtenBy } : {})
    }
  };
}

/**
 * Executes one LLM step across a candidate chain with model-pause awareness,
 * idle/total stream timeouts, prompt caching, reasoning replay extraction, and
 * `llm_calls` recording. Shared by multi-step background agents (Memory Dream,
 * Skill Review).
 */
export async function runRecordedLlmStep<TCandidate extends RecordedLlmCandidate>(input: {
  candidates: readonly TCandidate[];
  modelPauses?: ModelPauses;
  /** True when another fallback segment exists after this native segment. */
  hasExternalFallback?: boolean;
  /** True when another unpaused candidate exists in a later segment. */
  hasExternalUnpaused?: boolean;
  /** Global index offset of this segment in the full route chain (for Activity metadata). */
  candidateIndexOffset?: number;
  /** Paused candidates skipped in earlier segments (for Activity metadata). */
  priorSkipped?: ReadonlyArray<{ model: string; until: string }>;
  /** Shared failure origin carried across native/ACP segments of one background run. */
  fallbackOrigin?: { current: FallbackOrigin | null };
  record: RecordedCallScope;
  metadata: Record<string, unknown>;
  system: SystemModelMessage;
  messagesFor: (candidate: TCandidate) => ModelMessage[];
  /** Prompt-cache key shared across a run's steps. */
  cacheKey: string;
  tools: ToolSet;
  llmTimeout?: TimeoutConfiguration<ToolSet>;
  streamIdleTimeoutMs?: number;
  onFailure?: Parameters<typeof runLlmCandidates<TCandidate, RecordedStepResult>>[0]["onFailure"];
  /** Optional custom stream collector / post-collect validator (defaults to
   *  `collectStream` + `throwIfCutOff`). */
  collect?: (fullStream: Parameters<typeof collectStream>[0]) => Promise<CollectedStream>;
}): Promise<RecordedStepResult> {
  const pauses = input.modelPauses;
  const indexOffset = input.candidateIndexOffset ?? 0;
  const priorSkipped = input.priorSkipped ?? [];
  return runLlmCandidates({
    candidates: input.candidates,
    ...(input.hasExternalFallback ? { hasExternalFallback: true } : {}),
    ...(pauses
      ? {
          pauses: {
            record: pauses,
            modelOf: (candidate: TCandidate) => candidate.recorder?.modelRef() ?? null,
            ...(input.hasExternalUnpaused ? { hasExternalUnpaused: true } : {}),
            fallbackScope: fallbackScopeForRecordedCall(input.record),
            ...(input.fallbackOrigin ? { fallbackOrigin: input.fallbackOrigin } : {})
          }
        }
      : {}),
    ...(input.onFailure ? { onFailure: input.onFailure } : {}),
    attempt: async (candidate, at) => {
      const started = Date.now();
      const messages = input.messagesFor(candidate);
      const combinedSkipped = [...priorSkipped, ...(at.skipped ?? [])];
      const routeAt = {
        ...at,
        candidateIndex: indexOffset + at.candidateIndex,
        ...(combinedSkipped.length > 0 ? { skipped: combinedSkipped } : {})
      };
      const metadata = {
        ...input.metadata,
        ...llmAttemptMetadata(routeAt, {
          provider: candidate.provider,
          model: candidate.modelName,
          reasoningEffort: candidate.reasoningEffort,
          supportsReasoning: candidate.supportsReasoning
        })
      };
      const recorder = candidate.recorder;
      const callId = recorder?.startCall({
        purpose: input.record.purpose,
        scopeType: input.record.scopeType,
        scopeId: input.record.scopeId,
        metadata
      }) ?? null;
      const idle = idleGuardedStreamOptions({
        model: candidate.model,
        timeout: input.llmTimeout ?? MEMORY_DREAM_STEP_LLM_TIMEOUT,
        idleMs: input.streamIdleTimeoutMs ?? LLM_STREAM_IDLE_TIMEOUT_MS
      });
      try {
        const stream = streamText({
          model: candidate.model,
          reasoning: reasoningForAiSdk(candidate.reasoningEffort, candidate.supportsReasoning),
          // Background runs show no reasoning heading, so they ask for no summary.
          providerOptions: providerOptionsForCandidate(undefined, toReplayCandidate(candidate), input.cacheKey, false),
          system: input.system,
          messages,
          tools: input.tools,
          maxRetries: 0,
          ...idle.options
        });
        let collected: CollectedStream;
        if (input.collect) {
          collected = await input.collect(stream.fullStream);
        } else {
          collected = await collectStream(stream.fullStream);
          throwIfCutOff(collected);
        }
        const sdkAssistantMessages = assistantMessagesOnly(await stream.responseMessages).map(forReplay);
        const writtenBy = candidate.modelName ? { provider: candidate.provider ?? "", model: candidate.modelName } : undefined;
        recorder?.finishCall(callId, {
          status: "succeeded",
          result: collected,
          usage: collected.usage,
          metadata,
          latencyMs: Date.now() - started
        });
        return {
          ...collected,
          ...(sdkAssistantMessages.length ? { sdkAssistantMessages } : {}),
          ...(writtenBy ? { writtenBy } : {})
        };
      } catch (error) {
        recorder?.finishCall(callId, {
          status: "failed",
          error,
          metadata,
          latencyMs: Date.now() - started
        });
        throw error;
      } finally {
        idle.cleanup();
      }
    }
  });
}
