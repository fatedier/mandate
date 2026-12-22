import { formatErrorMessage, requestFailedStatus } from "../../platform/errors.js";
import { embeddedProviderError } from "../../../shared/error-reason.js";

/**
 * Attempts per candidate model, the first included: a retryable failure gets
 * one more try on the same model before the next candidate, whether or not a
 * fallback exists.
 *
 * A configured fallback does not skip that retry: after a first-model
 * failure, the same model's next call within seconds usually succeeds for a
 * rate limit or an overload, and those failures return quickly — while a
 * fallback, even the same model through another provider, is slower and
 * starts with a colder prompt cache. Timeouts stay excluded below: the
 * failed attempt has already waited long. A provider the network
 * cannot reach gets more (UNREACHABLE_RETRY_DELAYS_MS).
 */
export const LLM_ATTEMPTS_PER_CANDIDATE = 2;

/**
 * The waits before each retry of a call that never reached its provider (see
 * isUnreachableLlmError). That is the network, not the provider: it is back
 * within seconds (a laptop waking, Wi-Fi switching) or not for a long time. So
 * three retries spread over about 22 s, then the call fails and its caller's
 * own schedule takes over — a dream run that fails waits its 6 hours. Without
 * this, a call made while the network is down fails on every
 * candidate at once.
 */
export const UNREACHABLE_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const;

/** Attempts on one candidate model, the first included, given its last error. */
export function llmAttemptsFor(error: unknown): number {
  return isUnreachableLlmError(error) ? 1 + UNREACHABLE_RETRY_DELAYS_MS.length : LLM_ATTEMPTS_PER_CANDIDATE;
}

export interface LlmAttempt {
  /** Index into the candidate list; 0 is the configured primary model. */
  candidateIndex: number;
  /** 1-based, counted per candidate. */
  attempt: number;
  /** Another candidate exists after this one. */
  hasNext: boolean;
  /** The paused models this run skipped before this candidate, each with the
   *  end of its pause (ISO); absent when none was. */
  skipped?: ReadonlyArray<{ model: string; until: string }>;
}

export type LlmFailureDecision = "retry" | "fallback" | "throw";

/** What to do after one attempt failed: retry the same model, move to the next
 *  candidate, or give up. `canFallback` is whether this error may move to the
 *  next candidate at all — false for a request the next model would reject too. */
export function decideLlmFailure(
  error: unknown,
  at: LlmAttempt
): { decision: LlmFailureDecision; canFallback: boolean } {
  const requestRejected = isNonFallbackLlmError(error);
  const canFallback = at.hasNext && !requestRejected;
  // A rejected request is checked here too, not only for fallback: a gateway
  // that stamps every failure 500 makes "context length exceeded" look
  // retryable by status, and the same bytes would be rejected again.
  const retryable = isRetryableLlmError(error) && !isTimeoutLlmError(error) && !requestRejected;
  if (retryable && at.attempt < llmAttemptsFor(error)) return { decision: "retry", canFallback };
  return { decision: canFallback ? "fallback" : "throw", canFallback };
}

/**
 * The provider rejected the content itself, not the request's shape or its own
 * capacity. Sending the same bytes again gets the same answer.
 *
 * This has to be a separate question from the status because a gateway
 * normalises: it may stamp every upstream failure `500`, so
 * a permanent content refusal and a transient server error arrive
 * wearing the same code. Only the provider's own sentence separates them.
 *
 * Deliberately not part of `isNonFallbackLlmError`: a refusal is a property of
 * this provider and this content, so another model is still worth trying.
 */
export function isContentRefusalLlmError(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as Record<string, unknown>).code : undefined;
  if (code === "bioPolicy" || code === "misalignmentPolicyViolation") return true;
  const provider = embeddedProviderError(errorMessage(error))?.message ?? errorMessage(error);
  const message = provider.toLowerCase();
  return [
    "flagged for possible",
    "cybersecurity risk",
    "content policy",
    "safety policy",
    "violates our",
    "refused to"
  ].some((needle) => message.includes(needle));
}

/** Bun's sentence for a socket it could not open, in every version probed. */
const NO_SOCKET_SENTENCE = "Was there a typo in the url or port?";

/** Bun's own fetch error for a socket it could not open. 1.4.2 gives every
 *  such error the code FailedToOpenSocket. 1.4.3 gives the connect's errno
 *  (EHOSTUNREACH, ENETUNREACH, EAFNOSUPPORT…) as the code and again at the
 *  head of the message. The code and the message must agree: an error that
 *  only quotes the sentence, as a provider's answer may, is not this. */
function isUnopenedSocketError(error: Record<string, unknown>): boolean {
  const { code, message } = error;
  if (typeof code !== "string") return false;
  return code === "FailedToOpenSocket" || message === `${code}: ${NO_SOCKET_SENTENCE}`;
}

/**
 * The call never reached its provider: the host's name did not resolve, or no
 * route led to it. As Bun's fetch reports them (probed on Bun 1.4.2 and 1.4.3):
 * a failed lookup says `getaddrinfo ENOTFOUND <host>`, and the wrappers on the
 * way here keep saying it; no route says only "Was there a typo in the url or
 * port?", so its fetch error is what tells (isUnopenedSocketError), and the AI
 * SDK and the stream collector can leave that error two causes down. A
 * refused connection is not this: the host was reached, and nothing listened.
 */
export function isUnreachableLlmError(error: unknown): boolean {
  if (errorMessage(error).includes("getaddrinfo")) return true;
  // A few levels, never a loop: a cause chain can point back at itself.
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if (isUnopenedSocketError(current as Record<string, unknown>)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * OpenAI's cybersecurity safety check flagged the request (`cyber_policy`).
 * A cyber_policy rejection is not always repeated for the same request, so it
 * gets the one retry a transient error gets, although gateways mark it 400
 * and not retryable.
 */
export function isCyberPolicyLlmError(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as Record<string, unknown>).code : undefined;
  if (code === "cyber_policy" || code === "cyberPolicy") return true;
  const message = errorMessage(error).toLowerCase();
  return message.includes("cyber_policy") || message.includes("high-risk cyber activity");
}

/**
 * A ChatGPT plan answer that the same request will get again: the plan's
 * usage limit is reached, the account or request is not eligible, or the
 * route does not take what was sent. OpenAI's recovery for each is not a
 * retry (https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery);
 * its `subscription_sharing_usage_unavailable` and `_user_unavailable` are
 * temporary and keep the ordinary retry.
 */
export function isChatGptPlanRefusal(error: unknown): boolean {
  const refused = (text: string) => PLAN_REFUSAL_CODES.some((code) => text.includes(code));
  if (refused(errorMessage(error).toLowerCase())) return true;
  // A response that fails before any output reaches here as the AI SDK's
  // call error, whose message is OpenAI's words without the code: the code
  // is in the parsed answer (`data`) or its body, a cause or two down.
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const at = current as Record<string, unknown>;
    const data = at.data as { error?: { code?: unknown }; response?: { error?: { code?: unknown } } } | undefined;
    const codes = [at.code, data?.error?.code, data?.response?.error?.code];
    if (codes.some((code) => typeof code === "string" && refused(code))) return true;
    if (typeof at.responseBody === "string" && refused(at.responseBody)) return true;
    current = at.cause;
  }
  return false;
}

const PLAN_REFUSAL_CODES = [
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported",
  "subscription_sharing_invalid_user"
] as const;

export function isRetryableLlmError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  if (isChatGptPlanRefusal(error)) return false;
  if (isCyberPolicyLlmError(error)) return true;
  if (isContentRefusalLlmError(error)) return false;
  if (isUnreachableLlmError(error)) return true;
  const status = errorStatus(error);
  if (status && [408, 409, 425, 429, 500, 502, 503, 504, 529].includes(status)) return true;
  return [
    "timeout",
    "timed out",
    "econnreset",
    "econnrefused",
    "socket hang up",
    "network",
    "overloaded",
    "rate limit",
    "temporarily unavailable",
    "internal server error",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    // collectStream's: a response the provider failed or never completed.
    "the provider ended the response with an error",
    "the response ended before the provider finished it",
    // model-call-host's: the worker streaming it went away, as a dropped connection.
    "the model worker was lost"
  ].some((needle) => message.includes(needle));
}

/**
 * The provider's side failed — it timed out, could not be reached, was down,
 * busy, rate limited or out of credits — so the next call to that model is
 * likely to fail the same way (model-pauses.ts). A failure that came from the
 * request (rejected, too long), from its content (a refusal, cyber_policy),
 * from Mandate's own model worker, or from the credentials says nothing of
 * whether the model is up.
 */
export function countsAgainstModel(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  const status = statusInChain(error);
  if (isNonFallbackLlmError(error) || isContentRefusalLlmError(error) || isCyberPolicyLlmError(error) || filteredForContent(error)) return false;
  if (message.includes("the model worker was lost") || status === 401 || status === 403) return false;
  if (isTimeoutLlmError(error) || isUnreachableLlmError(error)) return true;
  if (status !== null && (status === 402 || status === 429 || (status >= 500 && status <= 599))) return true;
  // A connection reset or closed under the response, however it was wrapped.
  if (connectionDropped(error)) return true;
  return [
    "econnrefused",
    "overloaded",
    "rate limit",
    "temporarily unavailable",
    "internal server error",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    "the provider ended the response with an error",
    "the response ended before the provider finished it",
    // The Codex connection closed early: before its last event, or in a tool call.
    "codex responses stream ended",
    // ACP CLI subprocess or transport failures.
    "acp initialize failed",
    "acp connection closed",
    "acp prompt timed out",
    "quota exhausted",
    "quota exceeded",
    "quota reached",
    "resource_exhausted",
    "no credits",
    "insufficient credits",
    "insufficient_quota",
    "credit balance"
  ].some((needle) => message.includes(needle));
}

/** True when a provider failure indicates quota exhaustion, rate limiting, or
 *  depleted credits/balance (eligible for read-only quota early-unlock probing). */
export function isQuotaLlmError(error: unknown): boolean {
  if (isNonFallbackLlmError(error)) return false;
  const status = statusInChain(error);
  if (status === 401 || status === 403) return false;
  if (status === 402 || status === 429) return true;
  const message = errorMessage(error).toLowerCase();
  return [
    "rate limit",
    "too many requests",
    "quota exhausted",
    "quota exceeded",
    "quota reached",
    "usage limit",
    "usage cap",
    "daily limit",
    "daily cap",
    "weekly limit",
    "weekly cap",
    "resource_exhausted",
    "no credits",
    "out of credits",
    "insufficient credits",
    "insufficient_quota",
    "credit balance",
    "zero balance"
  ].some((needle) => message.includes(needle));
}

/** The provider's side answered about the request itself: it was rejected,
 *  refused for its content, or not let in. A check answered so shows the
 *  provider is up (model-pauses.ts). */
export function isAnsweredLlmError(error: unknown): boolean {
  const status = statusInChain(error);
  return isNonFallbackLlmError(error) || isContentRefusalLlmError(error) || isCyberPolicyLlmError(error)
    || filteredForContent(error) || status === 401 || status === 403;
}

/** An empty reply the provider finished as filtered for its content (collectStream). */
function filteredForContent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { finishReason?: unknown }).finishReason === "content-filter");
}

/** A reset or closed connection, said by the error or one of its causes. */
function connectionDropped(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    const code = typeof record.code === "string" ? record.code.toLowerCase() : "";
    const message = typeof record.message === "string" ? record.message.toLowerCase() : "";
    if (code === "econnreset" || code === "connectionclosed") return true;
    if (["econnreset", "socket hang up", "socket connection was closed"].some((needle) => message.includes(needle))) return true;
    current = record.cause;
  }
  return false;
}

/** The status an error carries, or the first of its causes does: a streamed
 *  call's error is the words, with the provider's error (and its status) as
 *  the cause (collectStream). A few levels, never a loop. */
function statusInChain(error: unknown): number | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const status = errorStatus(current);
    if (status !== null) return status;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

export function isTimeoutLlmError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  const status = errorStatus(error);
  return status === 408 || status === 504 || message.includes("timeout") || message.includes("timed out");
}

export function isNonFallbackLlmError(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return isInputRejectedLlmError(error) || ["invalid request", "bad request"].some((needle) => message.includes(needle));
}

/** The provider rejected the input itself — too long, or a role or image the
 *  model does not take — rather than how the request was put. */
export function isInputRejectedLlmError(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as Record<string, unknown>).code : undefined;
  if (typeof code === "string" && code.toLowerCase() === "contextwindowexceeded") return true;
  const message = errorMessage(error).toLowerCase();
  return [
    "context length",
    "context window",
    "maximum context",
    "too many tokens",
    "unsupported role",
    "unsupported image"
  ].some((needle) => message.includes(needle)) ||
    /\bcan hold at most [\d,]+ tokens of conversation\b/.test(message);
}

/** The wait before retry number `attempt` (1-based) after `error`. */
export function retryDelayMs(attempt: number, error?: unknown): number {
  if (error !== undefined && isUnreachableLlmError(error)) {
    return UNREACHABLE_RETRY_DELAYS_MS[Math.min(attempt, UNREACHABLE_RETRY_DELAYS_MS.length) - 1]!;
  }
  const base = Math.min(250 * 2 ** Math.max(0, attempt - 1), 2000);
  return base + Math.floor(Math.random() * Math.min(base, 250));
}

export function errorMessage(error: unknown): string {
  return formatErrorMessage(error, "");
}

function errorStatus(error: unknown): number | null {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    for (const value of [record.status, record.statusCode, record.code]) {
      // `Number(null)` is 0 and `Number.isInteger(0)` is true, so a null field
      // would end the scan and report 0 — swallowing a usable value behind it.
      // `Number("")` is 0 for the same reason.
      if (value === null || value === undefined || value === "") continue;
      const n = Number(value);
      if (Number.isInteger(n)) return n;
    }
  }

  // The provider's status, when the SDK's type validation buried it as JSON text
  // inside the message. Last, so an error carrying its own status always wins:
  // that message may quote a payload from something else entirely.
  const embeddedCode = embeddedProviderError(errorMessage(error))?.code;
  if (embeddedCode) {
    const n = Number(embeddedCode);
    if (Number.isInteger(n)) return n;
  }
  // An error that came with no words, wrapped by a step: the status its
  // sentence names (errors.ts), the whole message and nothing quoted.
  return requestFailedStatus(errorMessage(error));
}
