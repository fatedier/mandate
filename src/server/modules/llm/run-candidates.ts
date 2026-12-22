import {
  decideLlmFailure,
  errorMessage,
  llmAttemptsFor,
  retryDelayMs,
  type LlmAttempt,
  type LlmFailureDecision
} from "./retry-policy.js";
import type { ModelPauses } from "./model-pauses.js";

export type { LlmAttempt };

/** First failed candidate carried across multi-segment background routes. */
export interface FallbackOrigin {
  ref: string;
  reason: string;
}

interface LlmFailure extends LlmAttempt {
  error: unknown;
  /** What the shared policy decided for this error. */
  decision: LlmFailureDecision;
  /** Whether this error may move to the next candidate at all. */
  canFallback: boolean;
}

/**
 * The one loop every multi-model LLM call goes through: try each candidate in
 * order, give a retryable failure one more attempt on the same model (three,
 * spaced out, for a provider the network cannot reach), move on when the
 * policy says so, and throw the last error when nothing is left.
 *
 * Each caller keeps what is genuinely its own inside `attempt` — how the call is
 * made, streamed and recorded — and can overrule a decision in `onFailure`
 * (the wake loop never retries a stream that already showed the user text).
 * `onFailure` may throw to end the run with a different error. A "retry" it
 * returns is honoured only within the per-candidate limit for that error.
 *
 * With `pauses`, a model that keeps failing on its provider's side is skipped
 * while a later candidate's is not paused (model-pauses.ts), and every attempt
 * on a named model tells the record how it ended.
 */
export async function runLlmCandidates<C, T>(input: {
  candidates: readonly C[];
  attempt: (candidate: C, at: LlmAttempt) => Promise<T>;
  onFailure?: (failure: LlmFailure) => LlmFailureDecision | void;
  /** Once aborted, a failed attempt ends the run: no retry, no fallback. */
  signal?: AbortSignal;
  /** How to wait before a retry. Defaults to a plain timer. */
  wait?: (ms: number) => Promise<void>;
  /** True when another fallback candidate exists after this call's candidate
   *  list (e.g. a later ACP segment in a mixed route) so retry/fallback
   *  decisions know a fallback is available. */
  hasExternalFallback?: boolean;
  /** The models paused now, and each candidate's `provider/model` (null: it
   *  takes no part). Absent, nothing is skipped or recorded. */
  pauses?: {
    record: ModelPauses;
    modelOf: (candidate: C) => string | null;
    /** Skip paused models, but tell the record nothing: a caller whose own
     *  short deadline or batched asks say little of the model. */
    readOnly?: boolean;
    /** True when another unpaused candidate exists after this call's candidate
     *  list (e.g. a later ACP fallback segment in a mixed route). */
    hasExternalUnpaused?: boolean;
    /** Scope metadata attached to recorded fallback events, or `false` when the
     *  caller records its own higher-level switch event. */
    fallbackScope?: false | { scopeType?: string; scopeId?: string; scopeLabel?: string };
    /** Shared failure origin carried across multi-segment background routes
     *  (native + ACP segments in Memory Dream / Skill Review). Populated on the
     *  first failed candidate and cleared once a later attempt succeeds. */
    fallbackOrigin?: { current: FallbackOrigin | null };
  };
  /** Each candidate skipped because its model is paused, as it is skipped. */
  onSkip?: (candidate: C, candidateIndex: number, skipped: { model: string; until: string }) => void;
}): Promise<T> {
  const wait = input.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown = null;
  const record = input.pauses?.record;
  const feeds = record !== undefined && !input.pauses?.readOnly;
  const refs = input.candidates.map((candidate) => input.pauses?.modelOf(candidate) ?? null);
  const blockedUntil = (index: number) => (record && refs[index] ? record.blockedUntil(refs[index]) : null);
  /** Paused now, and a later model is not: the call should go on to it. */
  const passOver = (index: number) =>
    blockedUntil(index) !== null &&
    (input.pauses?.hasExternalUnpaused === true || refs.some((_, later) => later > index && blockedUntil(later) === null));
  const skipped: Array<{ model: string; until: string }> = [];
  const origin: { current: FallbackOrigin | null } = input.pauses?.fallbackOrigin ?? { current: null };
  for (let candidateIndex = 0; candidateIndex < input.candidates.length; candidateIndex++) {
    const candidate = input.candidates[candidateIndex]!;
    const hasNextInList = candidateIndex < input.candidates.length - 1;
    const hasNext = hasNextInList || input.hasExternalFallback === true || input.pauses?.hasExternalUnpaused === true;
    const ref = refs[candidateIndex] ?? null;
    // Skipped only while a later model is free: when every model left is
    // paused, they are tried in order, so a call always runs.
    if (passOver(candidateIndex)) {
      const skippedEntry = { model: ref!, until: new Date(blockedUntil(candidateIndex)!).toISOString() };
      skipped.push(skippedEntry);
      input.onSkip?.(candidate, candidateIndex, skippedEntry);
      continue;
    }
    // Ends by returning, retrying within llmAttemptsFor(error), or leaving.
    for (let attempt = 1; ; attempt++) {
      const at: LlmAttempt = { candidateIndex, attempt, hasNext, ...(skipped.length > 0 ? { skipped: [...skipped] } : {}) };
      const check = feeds && ref ? record!.begin(ref) : null;
      try {
        const value = await input.attempt(candidate, at);
        if (feeds && ref) record!.end(ref, check, "succeeded");
        if (origin.current) {
          const failed = origin.current;
          origin.current = null;
          if (
            record &&
            ref &&
            ref !== failed.ref &&
            input.pauses?.fallbackScope !== false
          ) {
            record.noteFallback({
              fromRef: failed.ref,
              toRef: ref,
              reason: failed.reason,
              ...(input.pauses?.fallbackScope ?? {})
            });
          }
        }
        return value;
      } catch (error) {
        lastError = error;
        if (feeds && ref) record!.end(ref, check, input.signal?.aborted ? "aborted" : { error });
        if (input.signal?.aborted) throw error;
        if (!origin.current && ref) {
          origin.current = { ref, reason: errorMessage(error) || "provider error" };
        }
        const policy = decideLlmFailure(error, at);
        const decision = input.onFailure?.({ ...at, error, ...policy }) ?? policy.decision;
        // A model this attempt has just paused is not retried while a later
        // one is free: the call goes on to it.
        if (decision === "retry" && attempt < llmAttemptsFor(error) && !(policy.canFallback && passOver(candidateIndex))) {
          await wait(retryDelayMs(attempt, error));
          // A wait that does not observe the signal (the default timer) can
          // outlive an abort; the retry must not.
          if (input.signal?.aborted) throw error;
          // Another call may have paused the model meanwhile.
          if (policy.canFallback && passOver(candidateIndex)) break;
          continue;
        }
        // A retry past the limit falls through to what the policy allows.
        const fallback = decision === "fallback" || (decision === "retry" && policy.canFallback);
        if (fallback && hasNextInList) break;
        throw error;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(errorMessage(lastError) || "LLM call failed");
}

/**
 * Metadata for a call that is not the first candidate's first attempt, so the
 * activity log can tell retries and fallbacks from ordinary calls.
 * `fallbackAttempt` is true only on a later candidate: a retry of the primary
 * model is still a primary call, and the Activity summary groups on exactly
 * this flag.
 */
export function llmAttemptMetadata(
  at: LlmAttempt,
  fields: Record<string, unknown>
): Record<string, unknown> {
  if (at.candidateIndex === 0 && at.attempt === 1) return {};
  return {
    fallbackAttempt: at.candidateIndex > 0,
    candidateIndex: at.candidateIndex,
    attempt: at.attempt,
    // The paused models this call went past, for Activity.
    ...(at.skipped && at.skipped.length > 0 ? { pausedSkipped: at.skipped } : {}),
    ...fields
  };
}
