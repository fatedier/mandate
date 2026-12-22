import { expect, test } from "bun:test";
import { generateText, streamText, type LanguageModel } from "ai";
import { collectStream } from "../src/server/modules/agent/stream-collector.js";
import { callTextModelForProvider } from "../src/server/modules/llm/text-model.js";
import { errorMessage, isInputRejectedLlmError, isNonFallbackLlmError, isRetryableLlmError } from "../src/server/modules/llm/retry-policy.js";
import { createAiSdkLanguageModel } from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { OPEN_RESPONSES_NAME } from "../src/server/modules/llm/open-responses-model.js";

// A model that is not OpenAI's own, on a Responses endpoint, is built with
// the AI SDK's Open Responses package: it reads a model's raw reasoning
// (reasoning_text) and sends it back. Mandate adds the fields that package
// does not send (store, include, the cache key). OpenAI's own models, Chat
// models and the openai type stay on @ai-sdk/openai.

const ANSWERS: Record<string, unknown> = {
  responses: { id: "resp_1", object: "response", created_at: 0, status: "completed", model: "m", output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
  "chat/completions": { id: "c_1", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
};

function capture() {
  const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const url = String(input);
    seen.push({ url, headers, body: JSON.parse(String(init?.body ?? "{}")) });
    const kind = Object.keys(ANSWERS).find((k) => url.endsWith(`/${k}`))!;
    return new Response(JSON.stringify(ANSWERS[kind]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { seen, fetch };
}

// As on @ai-sdk/openai, which asks for it only for a model it takes for a
// reasoning one: a call that asks for no reasoning goes without it.
test("encrypted reasoning is asked for only on a call that asks for reasoning", async () => {
  const { seen, fetch } = capture();
  const model = createAiSdkLanguageModel({ provider: "openai-compatible", providerName: "gw", model: "deepseek/deepseek-flash", apiKey: "k-test", baseURL: "https://gw.example/v1", fetch })!;
  await generateText({ model, prompt: "hi" });
  expect("include" in seen[0]!.body).toBe(false);
  expect(seen[0]!.body.store).toBe(false);
  await generateText({ model, prompt: "hi", reasoning: "medium" });
  expect(seen[1]!.body.include).toEqual(["reasoning.encrypted_content"]);
  await generateText({ model, prompt: "hi", providerOptions: { [OPEN_RESPONSES_NAME]: { reasoningSummary: "auto" } } });
  expect(seen[2]!.body.include).toEqual(["reasoning.encrypted_content"]);
});

// A gateway's error inside the stream keeps the provider's words and a status,
// so the retry policy decides as it did on @ai-sdk/openai: OpenAI's flat
// `error` event (the package reads only a nested one) and a failed response.
function sse(events: Array<Record<string, unknown>>) {
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return (async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
}
const created = { type: "response.created", response: { id: "resp_x", object: "response", created_at: 0, status: "in_progress", model: "m", output: [] } };
const failedResponse = { type: "response.failed", response: { id: "resp_x", object: "response", created_at: 0, status: "failed", model: "m", output: [], error: { code: "server_error", message: "The server had an error while processing your request." } } };
const flatError = { type: "error", code: "server_error", message: "The server had an error while processing your request.", param: null, sequence_number: 1 };

for (const [label, events] of [["a flat error event", [created, flatError]], ["a failed response", [created, failedResponse]]] as const) {
  test(`${label} keeps the provider's message and is decided as on @ai-sdk/openai`, async () => {
    const build = (id: string) => createAiSdkLanguageModel({ provider: "openai-compatible", providerName: "gw", model: id, apiKey: "k-test", baseURL: "https://gw.example/v1", fetch: sse([...events]) })!;
    const failure = async (model: LanguageModel) => ({
      step: await collectStream(streamText({ model, prompt: "hi", includeRawChunks: true, maxRetries: 0 }).fullStream).then(() => null, (e: unknown) => e),
      // A background call (a compaction, a judgement) throws it too, not an empty answer.
      text: await callTextModelForProvider("openai-compatible", { model, prompt: "hi" } as never).then(() => null, (e: unknown) => e)
    });
    const viaNew = await failure(build("deepseek/deepseek-flash"));
    const viaOpenAi = await failure(build("openai/gpt-6.1-sol"));
    for (const error of [viaNew.step, viaNew.text]) expect(errorMessage(error)).toContain("The server had an error while processing your request.");
    // A step's failure is decided as on @ai-sdk/openai (by the provider's words: collectStream keeps them).
    expect(isRetryableLlmError(viaNew.step)).toBe(isRetryableLlmError(viaOpenAi.step));
    // A background call's failure keeps its status (a server error): retried on the same model.
    expect(isRetryableLlmError(viaNew.text)).toBe(true);
  });
}

// However a server writes it (spaces after its colons, letters escaped), a
// flat error is still found.
for (const [label, write] of [
  ["with spaces", (e: Record<string, unknown>) => JSON.stringify(e).replace(/":/g, '": ')],
  ["with its type's letters escaped", (e: Record<string, unknown>) => JSON.stringify(e).replace('"type":"error"', '"type":"err\\u006fr"')]
] as const) test(`a flat error event written ${label} keeps the provider's message`, async () => {
  const body = [created, flatError].map((e) => `event: ${String(e.type)}\ndata: ${write(e)}\n\n`).join("");
  const fetch = (async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof globalThis.fetch;
  const model = createAiSdkLanguageModel({ provider: "openai-compatible", providerName: "gw", model: "deepseek/deepseek-flash", apiKey: "k-test", baseURL: "https://gw.example/v1", fetch })!;
  const failure = await collectStream(streamText({ model, prompt: "hi", maxRetries: 0 }).fullStream).then(() => null, (e: unknown) => e);
  expect(errorMessage(failure)).toContain("The server had an error while processing your request.");
});

// A gateway's HTTP error body keeps its message whatever its code's type
// (OpenRouter-style gateways send a number): the retry policy reads the
// provider's words, and "Bad Request" alone would stop the fallback.
test("an HTTP error with a numeric code keeps the provider's message, as on @ai-sdk/openai", async () => {
  const body = { error: { message: "This model's maximum context length is 131072 tokens.", type: "invalid_request_error", param: 7, code: 400 } };
  const fetch = (async () => new Response(JSON.stringify(body), { status: 400, statusText: "Bad Request", headers: { "content-type": "application/json" } })) as unknown as typeof globalThis.fetch;
  const fail = (id: string) => generateText({ model: createAiSdkLanguageModel({ provider: "openai-compatible", providerName: "gw", model: id, apiKey: "k-test", baseURL: "https://gw.example/v1", fetch })!, prompt: "hi", maxRetries: 0 }).then(() => null, (e: unknown) => e);
  const viaNew = await fail("deepseek/deepseek-flash");
  const viaOpenAi = await fail("openai/gpt-6.1-sol");
  expect(errorMessage(viaNew)).toContain("maximum context length");
  expect([isInputRejectedLlmError(viaNew), isNonFallbackLlmError(viaNew)]).toEqual([isInputRejectedLlmError(viaOpenAi), isNonFallbackLlmError(viaOpenAi)]);
});
