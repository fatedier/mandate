import * as os from "node:os";
import { streamText, type LanguageModel, type ModelMessage } from "ai";
import type { ReasoningEffort } from "../../../shared/settings.js";
import type { AgentLlmCallRecorder } from "../activity/llm-call-recorder.js";
import { estimateTextTokens } from "../agent/compression.js";
import { collectStream } from "../agent/stream-collector.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import type { ModelPauses } from "../llm/model-pauses.js";
import {
  providerOptionsWithReasoningForAiSdk,
  reasoningForAiSdk
} from "../llm/reasoning.js";
import { llmAttemptMetadata, runLlmCandidates } from "../llm/run-candidates.js";
import { idleGuardedStreamOptions } from "../llm/stream-timeout.js";
import { isAcpBackgroundCandidate, type AcpBackgroundCandidate } from "./acp-task-runner.js";
import {
  ACP_REPLAY_DIGEST_MIN_BYTES,
  ACP_REPLAY_DIGEST_RESERVE_BYTES,
  AGY_SUMMARY_PROMPT_MAX_BYTES
} from "./acp-turn-helpers.js";

export { ACP_REPLAY_DIGEST_MIN_BYTES, ACP_REPLAY_DIGEST_RESERVE_BYTES };
export const ACP_REPLAY_DIGEST_PURPOSE = "acp_replay_digest";

const DEFAULT_DIGEST_TOTAL_TIMEOUT_MS = 25_000;
const DEFAULT_DIGEST_IDLE_TIMEOUT_MS = 15_000;
/** Default CJK-aware input-token cap when a candidate's context window is unknown. */
const DEFAULT_OMITTED_INPUT_MAX_TOKENS = 80_000;
/** Conservative overhead reserved for system prompt + wrapper when fitting an `agy` ACP prompt. */
const AGY_DIGEST_PROMPT_OVERHEAD_BYTES = 12_000;

export interface NativeAcpReplayDigestCandidate {
  kind?: "native";
  model: LanguageModel;
  provider: string;
  reasoningEffort?: ReasoningEffort;
  supportsReasoning: boolean | undefined;
  contextWindowTokens?: number;
  recorder?: AgentLlmCallRecorder;
}

export interface AcpBackgroundReplayDigestCandidate extends AcpBackgroundCandidate {
  contextWindowTokens?: number;
}

export type AcpReplayDigestCandidate =
  | NativeAcpReplayDigestCandidate
  | AcpBackgroundReplayDigestCandidate;

export interface SummarizeOmittedAcpReplayInput {
  threadId: string;
  wakeId: string;
  threadScope?: string | null;
  omittedCount: number;
  omittedText: string;
  maxOutputBytes: number;
  signal: AbortSignal;
  candidates: readonly AcpReplayDigestCandidate[];
  modelPauses?: ModelPauses;
  totalTimeoutMs?: number;
  idleTimeoutMs?: number;
}

const REPLAY_DIGEST_SYSTEM_PROMPT = [
  "You produce a compact handoff digest of an omitted middle segment of a conversation so the receiving assistant can seamlessly continue the thread.",
  "Capture concrete facts only: user goals, decisions, constraints/preferences, key file paths/commands/IDs/URLs, completed work and outcomes, and any open questions or unfinished items.",
  "Omit pleasantries, raw boilerplate, and repetitive tool logs. Do not speculate or invent details.",
  "Write concise bullet points in the conversation's primary language. Output plain text only (no preamble or meta-commentary)."
].join("\n");

function safeSlicePrefix(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  // Avoid splitting a UTF-16 surrogate pair at the cut boundary.
  const prev = text.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function safeSliceSuffix(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let start = text.length - maxUnits;
  // Avoid starting on a trailing low surrogate.
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return text.slice(start);
}

function fitOmittedTextToCharBudget(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const marker = "\n\n[... middle of omitted history truncated for digest budget ...]\n\n";
  const usable = maxChars - marker.length;
  if (usable <= 128) return safeSlicePrefix(text, maxChars);
  // Keep 35% head (initial goals/context) and 65% tail (most recent omitted turns
  // leading directly into the verbatim suffix).
  const headChars = Math.floor(usable * 0.35);
  const tailChars = usable - headChars;
  return `${safeSlicePrefix(text, headChars).trimEnd()}${marker}${safeSliceSuffix(text, tailChars).trimStart()}`;
}

function fitOmittedTextToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  const currentTokens = estimateTextTokens(text);
  if (currentTokens <= maxTokens) return text;
  const ratio = maxTokens / Math.max(1, currentTokens);
  let charBudget = Math.max(64, Math.floor(text.length * ratio * 0.92));
  let fitted = fitOmittedTextToCharBudget(text, charBudget);
  while (estimateTextTokens(fitted) > maxTokens && charBudget > 64) {
    charBudget = Math.max(64, Math.floor(charBudget * 0.85));
    fitted = fitOmittedTextToCharBudget(text, charBudget);
  }
  return fitted;
}

function fitOmittedTextToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const ratio = maxBytes / Math.max(1, Buffer.byteLength(text, "utf8"));
  let charBudget = Math.max(64, Math.floor(text.length * ratio * 0.92));
  let fitted = fitOmittedTextToCharBudget(text, charBudget);
  while (Buffer.byteLength(fitted, "utf8") > maxBytes && charBudget > 64) {
    charBudget = Math.max(64, Math.floor(charBudget * 0.85));
    fitted = fitOmittedTextToCharBudget(text, charBudget);
  }
  return fitted;
}

function buildDigestUserPrompt(
  omittedCount: number,
  omittedText: string,
  maxOutputBytes: number
): string {
  // Aim safely below maxOutputBytes so UTF-8 multi-byte text (e.g. CJK) fits without hard truncation.
  const targetChars = Math.max(300, Math.min(3_500, Math.floor(maxOutputBytes / 3)));
  return [
    `Summarize these ${omittedCount} omitted earlier conversation messages in at most ~${targetChars} characters (stay strictly concise).`,
    "",
    "<omitted_history>",
    omittedText,
    "</omitted_history>"
  ].join("\n");
}

function inputTokenBudgetForCandidate(
  candidate: AcpReplayDigestCandidate,
  maxOutputBytes: number
): number {
  const ctx = candidate.contextWindowTokens;
  if (typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0) {
    // Reserve headroom for system instructions, XML wrapper, and digest output.
    const instructionTokens = estimateTextTokens(REPLAY_DIGEST_SYSTEM_PROMPT) + 256;
    const outputTokens = Math.min(4_096, Math.max(512, Math.ceil(maxOutputBytes / 2)));
    const safeWindow = Math.floor(ctx * 0.8);
    return Math.max(1_024, safeWindow - instructionTokens - outputTokens);
  }
  return DEFAULT_OMITTED_INPUT_MAX_TOKENS;
}

export interface OmittedAcpReplayDigestResult {
  text: string;
  /** True when either the omitted input was truncated to fit the candidate's
   *  context window or the provider cut off the response (`length` / `max_tokens`),
   *  so the digest helps the immediate turn without marking history complete for compaction. */
  truncated: boolean;
}

/**
 * Summarizes budget-omitted ACP replay history using the configured fast-model
 * candidate chain. Never writes to SQLite and fails open (`null`) on provider
 * errors or timeouts so the user turn is never blocked; caller abort still
 * propagates as `WakeCanceledError`.
 */
export async function summarizeOmittedAcpReplay(
  input: SummarizeOmittedAcpReplayInput
): Promise<OmittedAcpReplayDigestResult | null> {
  if (input.signal.aborted) throw new WakeCanceledError();
  const trimmedOmitted = input.omittedText.trim();
  if (
    !trimmedOmitted ||
    input.candidates.length === 0 ||
    input.maxOutputBytes < ACP_REPLAY_DIGEST_MIN_BYTES
  ) {
    return null;
  }

  const totalTimeoutMs = input.totalTimeoutMs ?? DEFAULT_DIGEST_TOTAL_TIMEOUT_MS;
  const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_DIGEST_IDLE_TIMEOUT_MS;
  const omittedBytes = Buffer.byteLength(trimmedOmitted, "utf8");
  const hasNonAgyCandidate = input.candidates.some(
    (c) => !isAcpBackgroundCandidate(c) || c.target.acp?.preset !== "agy"
  );
  const effectiveCandidates =
    omittedBytes + AGY_DIGEST_PROMPT_OVERHEAD_BYTES > AGY_SUMMARY_PROMPT_MAX_BYTES &&
    hasNonAgyCandidate
      ? input.candidates.filter((c) => !isAcpBackgroundCandidate(c) || c.target.acp?.preset !== "agy")
      : input.candidates;
  if (effectiveCandidates.length === 0) return null;

  const deadlineAt = Date.now() + totalTimeoutMs;
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort(
      new DOMException(`ACP replay digest timed out after ${totalTimeoutMs}ms`, "TimeoutError")
    );
  }, totalTimeoutMs);
  const onCallerAbort = () => deadlineController.abort(input.signal.reason);
  input.signal.addEventListener("abort", onCallerAbort, { once: true });

  const baseMetadata = {
    wakeId: input.wakeId,
    threadScope: input.threadScope ?? null,
    omittedCount: input.omittedCount,
    omittedBytes,
    maxOutputBytes: input.maxOutputBytes
  };

  try {
    const digest = await runLlmCandidates({
      candidates: effectiveCandidates,
      signal: deadlineController.signal,
      // Bound retry backoffs to the remaining deadline and abort immediately on
      // caller cancellation so this optional helper never stalls a user turn.
      wait: (ms) =>
        new Promise<void>((resolve) => {
          if (deadlineController.signal.aborted) {
            resolve();
            return;
          }
          const remaining = Math.max(0, deadlineAt - Date.now());
          if (remaining === 0) {
            resolve();
            return;
          }
          const delay = Math.min(ms, remaining);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            deadlineController.signal.removeEventListener("abort", onAbort);
            resolve();
          }, delay);
          deadlineController.signal.addEventListener("abort", onAbort, { once: true });
        }),
      ...(input.modelPauses
        ? {
            pauses: {
              record: input.modelPauses,
              modelOf: (candidate: AcpReplayDigestCandidate) =>
                candidate.recorder?.modelRef() ?? null,
              // Short deadline + optional helper: skip paused models without
              // attributing digest timeouts as global fast-route outages.
              readOnly: true
            }
          }
        : {}),
      attempt: async (candidate, at) => {
        if (input.signal.aborted) throw new WakeCanceledError();
        if (deadlineController.signal.aborted) {
          throw deadlineController.signal.reason ?? new Error("ACP replay digest timed out");
        }
        const tokenBudget = inputTokenBudgetForCandidate(candidate, input.maxOutputBytes);
        let fittedOmitted = fitOmittedTextToTokenBudget(trimmedOmitted, tokenBudget);
        if (isAcpBackgroundCandidate(candidate) && candidate.target.acp?.preset === "agy") {
          const maxAgyOmittedBytes = Math.max(
            4_000,
            AGY_SUMMARY_PROMPT_MAX_BYTES - AGY_DIGEST_PROMPT_OVERHEAD_BYTES
          );
          fittedOmitted = fitOmittedTextToUtf8Bytes(fittedOmitted, maxAgyOmittedBytes);
        }
        const truncatedInput = fittedOmitted !== trimmedOmitted;
        const userPrompt = buildDigestUserPrompt(
          input.omittedCount,
          fittedOmitted,
          input.maxOutputBytes
        );

        const remainingMs = Math.max(1_000, deadlineAt - Date.now());
        const attemptIdleMs = Math.min(idleTimeoutMs, remainingMs);
        if (isAcpBackgroundCandidate(candidate)) {
          let outcome: Awaited<ReturnType<AcpBackgroundReplayDigestCandidate["runner"]["run"]>>;
          try {
            outcome = await candidate.runner.run({
              runId: `replay_digest_${input.wakeId}_${at.candidateIndex}_${at.attempt}`,
              target: candidate.target,
              cwd: candidate.cwd ?? os.tmpdir(),
              system: REPLAY_DIGEST_SYSTEM_PROMPT,
              prompt: userPrompt,
              signal: deadlineController.signal,
              purpose: ACP_REPLAY_DIGEST_PURPOSE,
              scopeType: "agent_thread",
              scopeId: input.threadId,
              metadata: {
                ...baseMetadata,
                truncatedInput,
                ...llmAttemptMetadata(at, {
                  provider: candidate.provider,
                  model: candidate.modelName
                })
              },
              idleTimeoutMs: attemptIdleMs,
              totalTimeoutMs: remainingMs,
              failOnCutOff: false,
              recorder: candidate.recorder
            });
          } catch (err) {
            if (input.signal.aborted) throw new WakeCanceledError();
            if (err instanceof WakeCanceledError) {
              // AcpTaskRunner maps our internal deadline abort into WakeCanceledError;
              // keep it as a normal timeout error so the user wake fails open instead of canceling.
              throw new Error(`ACP replay digest timed out after ${totalTimeoutMs}ms`);
            }
            throw err;
          }
          const text = outcome.text.trim();
          if (!text) throw new Error("ACP replay digest returned empty text");
          const truncatedOutput = outcome.cutOff || outcome.stopReason !== "end_turn";
          return { text, truncated: truncatedInput || truncatedOutput };
        }

        const startedAt = Date.now();
        const callId =
          candidate.recorder?.startCall({
            purpose: ACP_REPLAY_DIGEST_PURPOSE,
            scopeType: "agent_thread",
            scopeId: input.threadId,
            metadata: {
              ...baseMetadata,
              truncatedInput,
              ...llmAttemptMetadata(at, { provider: candidate.provider })
            }
          }) ?? null;
        const messages: ModelMessage[] = [{ role: "user", content: userPrompt }];
        const idle = idleGuardedStreamOptions({
          model: candidate.model,
          timeout: { totalMs: remainingMs, chunkMs: attemptIdleMs },
          idleMs: attemptIdleMs,
          parentSignal: deadlineController.signal
        });
        try {
          const stream = streamText({
            model: candidate.model,
            reasoning: reasoningForAiSdk(candidate.reasoningEffort, candidate.supportsReasoning),
            providerOptions: providerOptionsWithReasoningForAiSdk(
              undefined,
              candidate.provider,
              candidate.supportsReasoning
            ),
            system: REPLAY_DIGEST_SYSTEM_PROMPT,
            messages,
            maxRetries: 0,
            ...idle.options
          });
          const result = await collectStream(stream.fullStream);
          const finishReason =
            typeof result.finishReason === "string" ? result.finishReason.toLowerCase() : "";
          if (finishReason === "error") {
            throw new Error("ACP replay digest finished with error");
          }
          const text = result.text.trim();
          if (!text) {
            throw new Error("ACP replay digest returned empty text");
          }
          const truncatedOutput = finishReason !== "stop" || result.endTurn === false;
          candidate.recorder?.finishCall(callId, {
            status: "succeeded",
            result,
            latencyMs: Date.now() - startedAt
          });
          return { text, truncated: truncatedInput || truncatedOutput };
        } catch (err) {
          const callerCanceled = input.signal.aborted;
          candidate.recorder?.finishCall(callId, {
            status: "failed",
            error: callerCanceled ? new WakeCanceledError() : err,
            latencyMs: Date.now() - startedAt
          });
          if (callerCanceled) throw new WakeCanceledError();
          throw err;
        } finally {
          idle.cleanup();
        }
      }
    });
    const trimmed = digest.text.trim();
    return trimmed ? { text: trimmed, truncated: digest.truncated } : null;
  } catch (err) {
    if (input.signal.aborted) {
      throw new WakeCanceledError();
    }
    console.warn(
      `[mandate] acp replay digest failed for ${input.threadId}: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  } finally {
    clearTimeout(deadlineTimer);
    input.signal.removeEventListener("abort", onCallerAbort);
  }
}
