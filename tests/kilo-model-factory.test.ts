import { expect, test } from "bun:test";
import { generateText } from "ai";
import { createAiSdkLanguageModel } from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { candidateCallOptions } from "../src/server/modules/agent/wake-llm-attempts.js";

// A Kilo model is built with the SDK of the API Kilo tags it with, the way
// Kilo's own client builds it: Messages, Responses, or Chat through
// OpenRouter's SDK; all at `${base}/v1` with the Bearer key and the
// organisation. The Chat model sends no Anthropic cache marks and takes the
// effort in OpenRouter's own parameter.

const BASE = "https://gateway.example/api/gateway";
const ANSWERS: Record<string, unknown> = {
  messages: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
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

function kiloModel(api: "messages" | "responses" | "chat", fetch: typeof globalThis.fetch, baseURL = BASE) {
  return createAiSdkLanguageModel({
    provider: api === "messages" ? "anthropic" : api === "responses" ? "openai-compatible" : "kilo",
    providerType: "kilo",
    providerName: "kilo",
    model: "vendor/model",
    apiKey: "k-test",
    baseURL,
    organizationId: "org-test",
    fetch
  })!;
}

for (const [api, tail] of [["messages", "/api/gateway/v1/messages"], ["responses", "/api/gateway/v1/responses"], ["chat", "/api/gateway/v1/chat/completions"]] as const) {
  test(`${api} path: Kilo's /v1 address, Bearer key, organisation`, async () => {
    const { seen, fetch } = capture();
    await generateText({ model: kiloModel(api, fetch), prompt: "hi" });
    expect(seen[0]!.url.endsWith(tail)).toBe(true);
    expect(seen[0]!.headers.authorization).toBe("Bearer k-test");
    expect(seen[0]!.headers["x-api-key"]).toBeUndefined();
    expect(seen[0]!.headers["x-kilocode-organizationid"]).toBe("org-test");
  });
}

test("a Kilo candidate's wake steps carry the session headers", () => {
  const options = candidateCallOptions(
    { model: "vendor/model" as never, meta: { provider: "anthropic", providerType: "kilo", model: "vendor/model" } } as never,
    "thr_test",
    { askSummary: false }
  );
  expect(options.headers).toEqual({ "x-session-id": "thr_test", "x-session-affinity": "thr_test" });
});
