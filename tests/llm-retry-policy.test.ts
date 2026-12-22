import { describe, expect, test } from "bun:test";
import {
  countsAgainstModel, decideLlmFailure, isRetryableLlmError, isUnreachableLlmError
} from "../src/server/modules/llm/retry-policy.js";
import { ModelWorkerLostError } from "../src/server/modules/agent/model-call-host.js";

/**
 * When a provider answers an error object down the streaming channel, the SDK
 * matches it against the delta schema, fails, and throws `AI_TypeValidationError`
 * — an object carrying only `{name, message}`. The provider's real status lives
 * as JSON *text* inside that message, so reading `error.status` finds nothing
 * and the decision falls through to prose matching.
 *
 * This shape, with an embedded `code: "500"`, is a common way for a transient
 * failure to arrive, and prose matching alone leaves it unretried.
 */
const wrap = (providerMessage: string, code = "500") =>
  `Type validation failed: Value: {"error":{"message":${JSON.stringify(providerMessage)},` +
  `"type":null,"param":null,"code":"${code}"}}.\nError message: [\n  {\n    "code": "invalid_union"`;

const TRANSIENT = wrap(
  "litellm.APIError: An error occurred while processing your request. You can retry " +
    "your request, or contact us through our help center at help.openai.com if the error " +
    "persists. Please include the request ID 5e6f7a8b-9c0d-4e1f-8a2b-4c5d6e7f8a9b in your message."
);

const REFUSAL = wrap(
  "litellm.APIError: This content was flagged for possible cybersecurity risk. If this " +
    "seems wrong, try rephrasing your request. To get authorized for security work, join " +
    "the Trusted Access for Cyber program: https://chatgpt.com/cyber"
);

describe("isRetryableLlmError — status embedded in the message", () => {
  test("still retries the wrapped 500 whose prose DOES match a keyword", () => {
    // The keyword list is kept as a second route, not replaced: providers that
    // send no code at all are still covered by it.
    const overloaded = wrap("litellm.APIError: Our servers are currently overloaded. Please try again later.");
    expect(isRetryableLlmError(new Error(overloaded))).toBe(true);
  });
});

describe("isRetryableLlmError — a gateway that stamps everything 500", () => {
  test("does NOT retry a content refusal, though it is wrapped as a 500", () => {
    // A gateway may stamp every upstream error 500, so the status alone
    // cannot separate "the server is unhappy" from "your content is rejected".
    // Retrying identical content fails identically.
    expect(isRetryableLlmError(new Error(REFUSAL))).toBe(false);
  });

});

describe("isRetryableLlmError — regressions the change must not cause", () => {
  test("a user cancellation is never retryable", () => {
    expect(isRetryableLlmError(new Error("WakeCanceledError: Stopped by user."))).toBe(false);
  });
});

describe("isChatGptPlanRefusal — a ChatGPT plan answer the same request gets again", () => {
  test("a usage limit is not retried on its model, though a 429 otherwise would be", () => {
    const error = Object.assign(new Error("ChatGPT plan API HTTP 429: subscription_sharing_usage_limit_exceeded: limit reached"), { status: 429 });
    expect(decideLlmFailure(error, { candidateIndex: 0, attempt: 1, hasNext: true }).decision).not.toBe("retry");
    expect(decideLlmFailure(error, { candidateIndex: 0, attempt: 1, hasNext: false }).decision).not.toBe("retry");
  });

});
describe("isUnreachableLlmError — the network, not the provider", () => {
  // Only Bun's own fetch error counts: its errno as the code, and that code at
  // the head of the sentence. An answer that merely quotes the sentence, as an
  // HTTP error or as an error sent inside the stream, is not it.
  test("an answer that only quotes Bun's sentence is not unreachable", () => {
    const quoted401 = Object.assign(new Error("Upstream said: Was there a typo in the url or port?"), { name: "AI_APICallError", statusCode: 401 });
    const collected401 = Object.assign(new Error(quoted401.message), { cause: quoted401 });
    expect(isUnreachableLlmError(collected401)).toBe(false);
    // Not retried at all: a 401 is not transient.
    expect(decideLlmFailure(collected401, { candidateIndex: 0, attempt: 1, hasNext: true }).decision).toBe("fallback");
    // Sent inside the stream: a code of its own, no status field.
    const inBand = Object.assign(new Error("EHOSTUNREACH: Was there a typo in the url or port?"), { code: "401" });
    expect(isUnreachableLlmError(inBand)).toBe(false);
    // The sentence with an errno in front, but no code to pair it with.
    expect(isUnreachableLlmError(new Error("EHOSTUNREACH: Was there a typo in the url or port?"))).toBe(false);
    // A code that is not the one at the head of the message.
    expect(isUnreachableLlmError(Object.assign(new Error("EHOSTUNREACH: Was there a typo in the url or port?"), { code: "ENETUNREACH" }))).toBe(false);
  });
});

test("provider-side failures count against a model; the request's own, Mandate's and an auth failure do not", () => {
  const status = (n: number) => Object.assign(new Error(`Request failed (${n})`), { status: n });
  const streamed = (words: string, code: number) => Object.assign(new Error(words), { cause: Object.assign(new Error(words), { statusCode: code }) });
  const unresolved = () => {
    const fetchError = Object.assign(new TypeError("getaddrinfo ENOTFOUND api.example.test"), { code: "ENOTFOUND" });
    return Object.assign(new Error(fetchError.message), { cause: fetchError });
  };
  const counted: Array<[string, unknown]> = [
    ["a timeout", new Error("The operation timed out.")],
    ["an idle stream", new Error("TimeoutError: LLM stream timed out waiting for activity after 120000ms")],
    ["an unresolved host", unresolved()],
    ["a refused connection", new Error("ECONNREFUSED: Unable to connect. Is the computer able to access the url?")],
    ["503", status(503)],
    ["Service Unavailable", new Error("Service Unavailable")],
    ["529", status(529)],
    ["429", status(429)],
    ["402", status(402)],
    ["no credits", new Error("You have no credits remaining. Add credits to continue using the API.")],
    ["insufficient_quota", new Error("insufficient_quota")],
    ["individual quota reached", new Error("Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26m26s.")],
    ["quota exceeded", new Error("Quota exceeded for this billing window.")],
    ["an unfinished response", new Error("The response ended before the provider finished it: no output and no usage.")],
    ["Flex unavailable", new Error("Flex processing is temporarily unavailable. Please try again later.")],
    ["a gateway 500 in the stream", new Error(TRANSIENT)],
    // As a streamed call throws them (collectStream): the words, with the
    // provider's error and its status as the cause.
    ["a streamed 429", streamed("Too Many Requests", 429)],
    ["a streamed 402", streamed("Payment Required", 402)],
    ["a streamed 502 with no telling words", streamed("upstream answered nothing", 502)],
    ["a Codex stream cut short", new Error("Codex Responses stream ended before a terminal response event.")],
    ["a Codex stream cut short mid tool call", new Error("Codex Responses stream ended with unresolved tool calls.")],
    // A connection reset or closed under a response the SDK took for a 200.
    ["a reset under a 200", Object.assign(new Error("Failed to process successful response"), { statusCode: 200, cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) })],
    ["a closed connection under a 200", Object.assign(new Error("Failed to process successful response"), { statusCode: 200, cause: Object.assign(new TypeError("The socket connection was closed unexpectedly."), { code: "ConnectionClosed" }) })],
    ["520 at a gateway", status(520)],
    ["521 at a gateway", status(521)]
  ];
  const notCounted: Array<[string, unknown]> = [
    ["a bad request", new Error("Bad Request")],
    ["an invalid request", new Error("Invalid request: tools[3] is malformed")],
    ["too long", new Error("This model's maximum context length is 200000 tokens.")],
    ["cyber_policy", Object.assign(new Error("This request has been flagged for potentially high-risk cyber activity."), { code: "cyber_policy" })],
    ["a content refusal", new Error("This content was flagged for possible cybersecurity risk.")],
    ["Mandate's worker", new ModelWorkerLostError()],
    ["401", status(401)],
    // The status decides, whatever else its message says.
    ["a 401 that names the service", Object.assign(new Error("Unauthorized: upstream service unavailable for this key"), { status: 401 })],
    ["a 403 that names a rate limit", Object.assign(new Error("Forbidden: rate limit tier not allowed"), { status: 403 })],
    ["a streamed 401 that names the service", streamed("Unauthorized: upstream service unavailable for this key", 401)],
    ["403", status(403)]
  ];
  expect(counted.filter(([, error]) => !countsAgainstModel(error)).map(([name]) => name)).toEqual([]);
  expect(notCounted.filter(([, error]) => countsAgainstModel(error)).map(([name]) => name)).toEqual([]);
});
