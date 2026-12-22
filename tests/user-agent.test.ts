import { expect, test } from "bun:test";
import { embed, generateText } from "ai";
import { createAiSdkEmbeddingModel, createAiSdkLanguageModel } from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { mockFetch } from "./helpers/fetch.js";

// Every request Mandate makes names it the same way, whatever library sends it.

const UA = "mandate/0.1.0";

function sentUserAgents() {
  const calls = mockFetch(() => new Response("stop here", { status: 400 }));
  return () => calls.map((call) => new Headers(call.init?.headers).get("user-agent"));
}

const BASE = "http://127.0.0.1:9/v1";
const models: Array<[string, Parameters<typeof createAiSdkLanguageModel>[0]]> = [
  ["OpenAI", { provider: "openai", apiKey: "k", baseURL: BASE, model: "gpt-5.5" }],
  ["OpenAI on Chat Completions", { provider: "openai", apiKey: "k", baseURL: BASE, model: "gpt-5.5", openaiModelApi: "chat" }],
  ["a custom provider on Responses", { provider: "openai-compatible", apiKey: "k", baseURL: BASE, model: "vendor/some-model" }],
  ["a custom provider with a tier", { provider: "openai-compatible", apiKey: "k", baseURL: BASE, model: "gpt-5.5", serviceTier: "flex" }],
  ["Anthropic", { provider: "anthropic", apiKey: "k", baseURL: BASE, model: "claude-opus-5-5" }],
  ["Anthropic under a dotted name", { provider: "anthropic", apiKey: "k", baseURL: BASE, model: "anthropic/claude-haiku-4.5" }],
  ["Kilo on Chat", { provider: "kilo", apiKey: "k", baseURL: BASE, model: "x-ai/grok-4.7" }],
  ["Kilo on Responses", { provider: "openai-compatible", providerType: "kilo", apiKey: "k", baseURL: BASE, model: "x-ai/grok-4.7" }],
  ["Kilo on Messages", { provider: "anthropic", providerType: "kilo", apiKey: "k", baseURL: BASE, model: "anthropic/claude-opus-5.5" }],
  ["Gemini", { provider: "google", apiKey: "k", baseURL: BASE, model: "gemini-3-flash" }]
];

test.each(models)("a model call to %s sends Mandate's user agent and nothing else in it", async (_name, cfg) => {
  const agents = sentUserAgents();
  await generateText({ model: createAiSdkLanguageModel(cfg)!, prompt: "hi", maxRetries: 0 }).catch(() => {});
  expect(agents()).toEqual([UA]);
});

test("an embedding call sends Mandate's user agent, on each provider that has embeddings", async () => {
  for (const providerType of ["openai", "custom", "google"]) {
    const agents = sentUserAgents();
    await embed({ model: createAiSdkEmbeddingModel({ providerType, providerName: "p", apiKey: "k", baseURL: BASE, model: "text-embedding-3-small" })!, value: "hi", maxRetries: 0 }).catch(() => {});
    expect([providerType, agents()]).toEqual([providerType, [UA]]);
  }
});
