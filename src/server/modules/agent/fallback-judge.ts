import type { ModelPauses, PauseKind } from "../llm/model-pauses.js";
import { MAX_EXPLICIT_PAUSE_MS } from "../llm/model-pauses.js";
import { isAnsweredLlmError, isQuotaLlmError, isTimeoutLlmError } from "../llm/retry-policy.js";
import { callTextModelForProvider } from "../llm/text-model.js";
import { reasoningForAiSdk } from "../llm/reasoning.js";
import { llmAttemptMetadata, runLlmCandidates, type LlmAttempt } from "../llm/run-candidates.js";
import { readJsonAnswer } from "../manager-checks/answer.js";
import { judgementModelRef, type JudgementCandidate } from "../manager-checks/judge.js";
import { renderPromptFile } from "../../platform/prompts/prompt-template.js";
import { logError } from "../../platform/logger.js";
import { WakeCanceledError } from "./wake-canceled-error.js";
import fallbackJudgePromptPath from "./prompts/fallback-judge.md" with { type: "file" };

/**
 * Synchronous lightweight LLM judge for ACP turn failures (L2).
 *
 * Classifies arbitrary CLI/upstream error text into a bounded verdict
 * (`retry_once` vs `fallback` vs `stop`) plus an optional explicitly-extracted
 * reset duration for `ModelPauses`. Uses the configured Judgement LLM chain,
 * respects the user's configured reasoning effort, enforces a 30s total budget,
 * and fails open (returns null) so L1 deterministic fallback always takes over
 * cleanly on timeouts, unreadable JSON, or unconfigured judge routes.
 */

export const FALLBACK_JUDGE_PURPOSE = "fallback_judge";
/** Bounded total budget matching `monitor_check` so reasoning Judgement LLMs
 *  do not time out prematurely on long tails while still capping wait time. */
export const FALLBACK_JUDGE_TOTAL_TIMEOUT_MS = 30_000;
/** Do not start a backup judge candidate with less than 5s left. */
export const FALLBACK_JUDGE_MIN_FALLBACK_MS = 5_000;
/** Default explicit pause when `quota_or_long` names no concrete reset time. */
export const DEFAULT_QUOTA_PAUSE_MS = 30 * 60_000;
/** Default explicit pause when `needs_human` requires user action (capped at 60m). */
export const DEFAULT_NEEDS_HUMAN_PAUSE_MS = MAX_EXPLICIT_PAUSE_MS;

const ERROR_TEXT_MAX_CHARS = 2_000;
const SHORT_REASON_MAX_CHARS = 64;

export type FallbackJudgeCategory = "transient" | "quota_or_long" | "needs_human" | "provider_refusal" | "request_error";
export type FallbackJudgeAction = "retry_once" | "fallback" | "stop";

export interface FallbackJudgeInput {
  threadId: string;
  modelRef: string;
  providerName: string;
  preset?: string;
  errorMessage: string;
  alreadyRetried: boolean;
  hasFallbackCandidate: boolean;
  persistedPartialProgress: boolean;
  signal?: AbortSignal;
}

export interface FallbackJudgeVerdict {
  category: FallbackJudgeCategory;
  action: FallbackJudgeAction;
  /** Explicit judge flag indicating a rate-limit, quota/usage-cap, or zero-balance failure
   *  eligible for lightweight quota recovery probing. */
  quotaRelated?: boolean;
  /** Explicitly mentioned reset/retry duration in seconds extracted from the
   *  error text, or null when no concrete duration was stated. */
  resetAfterSeconds: number | null;
  /** Short single-line English phrase shown in the inline model-switch notice. */
  shortReason: string;
}

export interface FallbackJudgeDeps {
  models: () => readonly JudgementCandidate[];
  modelPauses?: ModelPauses;
  totalTimeoutMs?: number;
  minFallbackMs?: number;
}

const VALID_CATEGORIES = new Set<FallbackJudgeCategory>([
  "transient",
  "quota_or_long",
  "needs_human",
  "provider_refusal",
  "request_error"
]);
const VALID_ACTIONS = new Set<FallbackJudgeAction>(["retry_once", "fallback", "stop"]);

const DEFAULT_REASON_BY_CATEGORY: Record<FallbackJudgeCategory, string> = {
  transient: "transient provider error",
  quota_or_long: "quota or rate limit",
  needs_human: "requires attention",
  provider_refusal: "provider content refusal",
  request_error: "request rejected"
};

class UnreadableAnswerError extends Error {
  constructor(readonly result: unknown) {
    super("fallback judge got no readable answer");
    this.name = "UnreadableAnswerError";
  }
}

class BudgetSpentError extends Error {
  constructor() {
    super("fallback judge budget spent before backup model");
    this.name = "BudgetSpentError";
  }
}

/** Explicit pause duration to pass to `ModelPauses.pause()` for a verdict, or
 *  null when ordinary failure tracking (`ModelPauses.end()`) should apply. */
export function pauseDurationForVerdict(verdict: FallbackJudgeVerdict): number | null {
  if (verdict.action === "retry_once") return null;
  if (verdict.category === "needs_human") return DEFAULT_NEEDS_HUMAN_PAUSE_MS;
  if (verdict.category === "quota_or_long") {
    return verdict.resetAfterSeconds !== null
      ? verdict.resetAfterSeconds * 1_000
      : DEFAULT_QUOTA_PAUSE_MS;
  }
  return null;
}

const QUOTA_REASON_RE =
  /\b(quota|rate[- ]?limit\w*|too many requests|usage (?:limit|cap)|(?:daily|weekly|hourly) (?:limit|cap)|credits?|balance|429|402)\b/i;
const OUTAGE_OR_AUTH_REASON_RE =
  /\b(outage|maintenance|unavailable|service down|auth\w*|login|credential|unauthorized|forbidden|permission|revoked|not a quota)\b/i;

/** Classifies whether a judge-driven pause is eligible for zero-token quota/balance
 *  early-unlock probing. Prolonged outages/maintenance and auth errors stay `"other"`
 *  even when `category` is `"quota_or_long"` or `"needs_human"`. */
export function pauseKindForVerdict(verdict: FallbackJudgeVerdict, error: unknown): PauseKind {
  if (verdict.category !== "quota_or_long" && verdict.category !== "needs_human") return "other";
  if (isAnsweredLlmError(error)) return "other";
  if (isQuotaLlmError(error)) return "quota";
  if (typeof verdict.quotaRelated === "boolean") {
    return verdict.quotaRelated ? "quota" : "other";
  }
  // Fallback heuristic when `quotaRelated` was omitted: do not treat the synthetic
  // default reason as quota evidence when the judge omitted `shortReason`.
  if (verdict.shortReason === DEFAULT_REASON_BY_CATEGORY[verdict.category]) return "other";
  if (OUTAGE_OR_AUTH_REASON_RE.test(verdict.shortReason)) return "other";
  return QUOTA_REASON_RE.test(verdict.shortReason) ? "quota" : "other";
}

/** Parses and normalizes a raw judge JSON reply while enforcing hard invariants
 *  (no second retry, no retry on timeouts, no fallback when none exists, request errors always stop). */
export function parseFallbackJudgeVerdict(
  text: string,
  opts: { alreadyRetried: boolean; hasFallbackCandidate: boolean; isTimeout?: boolean }
): FallbackJudgeVerdict | null {
  const answer = readJsonAnswer(text);
  if (!answer) return null;
  const rawCategory = answer.category;
  const rawAction = answer.action;
  if (
    typeof rawCategory !== "string" ||
    !VALID_CATEGORIES.has(rawCategory as FallbackJudgeCategory) ||
    typeof rawAction !== "string" ||
    !VALID_ACTIONS.has(rawAction as FallbackJudgeAction)
  ) {
    return null;
  }
  const category = rawCategory as FallbackJudgeCategory;
  let action = rawAction as FallbackJudgeAction;

  // Enforce hard invariants regardless of LLM output.
  if (category === "request_error") {
    action = "stop";
  } else if (action === "retry_once" && (opts.alreadyRetried || opts.isTimeout || category !== "transient")) {
    action = opts.hasFallbackCandidate ? "fallback" : "stop";
  } else if (action === "fallback" && !opts.hasFallbackCandidate) {
    action = "stop";
  }

  const quotaRelated = typeof answer.quotaRelated === "boolean" ? answer.quotaRelated : undefined;

  const rawReset = answer.resetAfterSeconds;
  const resetAfterSeconds =
    typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0
      ? Math.round(rawReset)
      : null;

  const rawReason = typeof answer.shortReason === "string"
    ? answer.shortReason.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().replace(/\.+$/, "")
    : "";
  const shortReason = (rawReason || DEFAULT_REASON_BY_CATEGORY[category]).slice(0, SHORT_REASON_MAX_CHARS).trim();

  return {
    category,
    action,
    ...(quotaRelated !== undefined ? { quotaRelated } : {}),
    resetAfterSeconds,
    shortReason
  };
}

/** Formats the structured user prompt for the fallback judge. */
export function buildFallbackJudgeState(input: FallbackJudgeInput): string {
  const clippedError = clip(input.errorMessage.trim() || "(empty error)", ERROR_TEXT_MAX_CHARS);
  return [
    "## Failed ACP turn",
    `- model: ${input.modelRef}`,
    `- provider: ${input.providerName}`,
    ...(input.preset ? [`- preset: ${input.preset}`] : []),
    `- alreadyRetried: ${input.alreadyRetried}`,
    `- hasFallbackCandidate: ${input.hasFallbackCandidate}`,
    `- persistedPartialProgress: ${input.persistedPartialProgress}`,
    "",
    "## Error text",
    clippedError
  ].join("\n");
}

/** Runs the configured chat Judgement LLM chain to classify an ACP turn failure.
 *  Returns null (fail-open to L1 rules) when unconfigured, timed out, or unreadable;
 *  rethrows `WakeCanceledError` if `input.signal` aborts. */
export async function judgeAcpFallback(
  input: FallbackJudgeInput,
  deps: FallbackJudgeDeps
): Promise<FallbackJudgeVerdict | null> {
  if (input.signal?.aborted) throw new WakeCanceledError();
  const chatCandidates = deps
    .models()
    .filter((c): c is Extract<JudgementCandidate, { kind: "chat" }> => c.kind === "chat");
  if (chatCandidates.length === 0) return null;

  const totalTimeoutMs = deps.totalTimeoutMs ?? FALLBACK_JUDGE_TOTAL_TIMEOUT_MS;
  const minFallbackMs = deps.minFallbackMs ?? FALLBACK_JUDGE_MIN_FALLBACK_MS;
  const deadline = Date.now() + totalTimeoutMs;
  const system = renderPromptFile(fallbackJudgePromptPath);
  const state = buildFallbackJudgeState(input);

  try {
    return await runLlmCandidates({
      candidates: chatCandidates,
      ...(deps.modelPauses ? { pauses: { record: deps.modelPauses, modelOf: judgementModelRef, readOnly: true } } : {}),
      onFailure: (failure) => {
        if (
          input.signal?.aborted ||
          failure.error instanceof WakeCanceledError ||
          failure.error instanceof BudgetSpentError
        ) {
          return "throw";
        }
        return "fallback";
      },
      attempt: (candidate, at) => {
        const isBackup = at.candidateIndex > 0 || at.attempt > 1;
        if (isBackup && deadline - Date.now() < minFallbackMs) {
          return Promise.reject(new BudgetSpentError());
        }
        return askChatJudge(candidate, at, input, state, system, deadline);
      }
    });
  } catch (err) {
    if (err instanceof WakeCanceledError || input.signal?.aborted) {
      throw new WakeCanceledError();
    }
    if (!(err instanceof BudgetSpentError)) {
      logError(`fallback judge for ${input.modelRef} (${input.threadId})`, err);
    }
    return null;
  }
}

async function askChatJudge(
  candidate: Extract<JudgementCandidate, { kind: "chat" }>,
  at: LlmAttempt,
  input: FallbackJudgeInput,
  state: string,
  system: string,
  deadline: number
): Promise<FallbackJudgeVerdict> {
  const metadata = {
    kind: candidate.kind,
    failedModel: input.modelRef,
    alreadyRetried: input.alreadyRetried,
    hasFallbackCandidate: input.hasFallbackCandidate,
    ...llmAttemptMetadata(at, { kind: candidate.kind })
  };
  const startedAt = Date.now();
  const callId = candidate.recorder.startCall({
    purpose: FALLBACK_JUDGE_PURPOSE,
    scopeType: "agent_thread",
    scopeId: input.threadId,
    metadata
  });
  try {
    const { verdict, result } = await beforeDeadline(
      (async () => {
        const result = await callTextModelForProvider(
          candidate.provider,
          {
            model: candidate.model,
            system,
            messages: [{ role: "user", content: state }],
            reasoning: reasoningForAiSdk(candidate.reasoningEffort, candidate.supportsReasoning),
            maxRetries: 0,
            timeout: { totalMs: remaining(deadline) },
            ...(input.signal ? { abortSignal: input.signal } : {})
          },
          candidate.supportsReasoning
        );
        const verdict = parseFallbackJudgeVerdict(result.text, {
          alreadyRetried: input.alreadyRetried,
          hasFallbackCandidate: input.hasFallbackCandidate,
          isTimeout: isTimeoutLlmError(new Error(input.errorMessage))
        });
        if (!verdict) {
          throw new UnreadableAnswerError(result);
        }
        return { verdict, result };
      })(),
      deadline,
      input.signal
    );
    candidate.recorder.finishCall(callId, {
      status: "succeeded",
      result,
      metadata: {
        ...metadata,
        category: verdict.category,
        action: verdict.action,
        resetAfterSeconds: verdict.resetAfterSeconds,
        shortReason: verdict.shortReason
      },
      latencyMs: Date.now() - startedAt
    });
    return verdict;
  } catch (err) {
    const canceled = err instanceof WakeCanceledError || Boolean(input.signal?.aborted);
    candidate.recorder.finishCall(callId, {
      status: "failed",
      error: canceled ? new WakeCanceledError() : err,
      ...(err instanceof UnreadableAnswerError ? { result: err.result } : {}),
      latencyMs: Date.now() - startedAt
    });
    throw canceled ? new WakeCanceledError() : err;
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Error("fallback judge timed out");
  return ms;
}

function beforeDeadline<T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  promise.catch(() => {});
  if (signal?.aborted) return Promise.reject(new WakeCanceledError());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const raceStop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("fallback judge timed out")), Math.max(0, deadline - Date.now()));
    if (signal) {
      onAbort = () => reject(new WakeCanceledError());
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  const cleanup = () => {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  };
  return Promise.race([promise, raceStop]).then(
    (value) => {
      cleanup();
      if (signal?.aborted) throw new WakeCanceledError();
      if (Date.now() > deadline) throw new Error("fallback judge timed out");
      return value;
    },
    (err: unknown) => {
      cleanup();
      throw err;
    }
  );
}
