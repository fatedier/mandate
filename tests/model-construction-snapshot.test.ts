import { expect, test } from "bun:test";
import { streamText } from "ai";
import { createAgentProvider, snapshotKey, type AgentProviderConfig } from "../src/server/modules/agent/llm-provider.js";
import { mockFetch } from "./helpers/fetch.js";
// A model candidate keeps the plain config it was built from, so another
// thread can build the same model: the same request, byte for byte. A model
// that needs this thread's own fetch (Codex's sign-in) keeps none.

const CONFIGS: Array<[string, AgentProviderConfig]> = [
  ["anthropic", { provider: "anthropic", model: "claude-test", apiKey: "k-a", baseURL: "https://a.example/v1", reasoningEffort: "high", supportsReasoning: true }],
  ["openai responses", { provider: "openai", model: "gpt-test", apiKey: "k-o", baseURL: "https://o.example/v1", reasoningEffort: "medium", supportsReasoning: true }],
  ["custom chat", { provider: "openai-compatible", providerType: "custom", providerName: "proxy", model: "model-chat", apiKey: "k-p", baseURL: "https://p.example/v1", openaiModelApi: "chat", reasoningEffort: "provider-default" }],
  ["custom open responses", { provider: "openai-compatible", providerType: "custom", providerName: "proxy", model: "vendor/model-r", apiKey: "k-p", baseURL: "https://p.example/v1", reasoningEffort: "high", supportsReasoning: true }],
  ["google", { provider: "google", model: "gemini-test", apiKey: "k-g", baseURL: "https://g.example/v1beta", reasoningEffort: "provider-default" }],
  ["kilo chat", { provider: "kilo", providerType: "kilo", model: "vendor/model-k", apiKey: "k-k", baseURL: "https://kilo.example/api", organizationId: "org-1", reasoningEffort: "low" }],
  ["kilo messages", { provider: "anthropic", providerType: "kilo", model: "claude-test", apiKey: "k-k", baseURL: "https://kilo.example/api", organizationId: "org-1", reasoningEffort: "high", supportsReasoning: true }]
];

/** The first request a model sends for a fixed prompt, as it leaves. */
async function firstRequest(model: ReturnType<typeof createAgentProvider>["model"]) {
  const calls = mockFetch(() => new Response("stop here", { status: 400 }));
  const stream = streamText({ model, system: "Be brief.", prompt: "Summarize the plan.", maxRetries: 0, providerOptions: { openai: { store: false } } });
  await Promise.resolve(stream.consumeStream()).catch(() => {});
  await Promise.resolve(stream.text).catch(() => {});
  const call = calls[0]!;
  return { url: call.url, headers: [...new Headers(call.init?.headers).entries()].sort(), body: String(call.init?.body) };
}

for (const [label, cfg] of CONFIGS) {
  test(`${label}: the model rebuilt from its snapshot sends the same request`, async () => {
    const original = createAgentProvider(cfg);
    expect(original.construction).toEqual(cfg);
    expect(Object.isFrozen(original.construction)).toBe(true);
    const rebuilt = createAgentProvider(original.construction!);
    expect(await firstRequest(rebuilt.model)).toEqual(await firstRequest(original.model));
    expect(snapshotKey(rebuilt.construction!)).toBe(snapshotKey(original.construction!));
  });
}

test("a model that needs this thread's fetch, or Codex's sign-in, keeps no snapshot", () => {
  expect(createAgentProvider({ ...CONFIGS[0]![1], fetch: globalThis.fetch }).construction).toBeUndefined();
  expect(createAgentProvider({ provider: "codex", model: "gpt-test", reasoningEffort: "provider-default" }).construction).toBeUndefined();
  expect(createAgentProvider({ provider: "anthropic", model: "", reasoningEffort: "provider-default" }).construction).toBeUndefined();
});
