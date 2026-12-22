import { expect, test } from "bun:test";
import { litellmEntry, trimLitellm } from "../src/server/modules/pricing/litellm.js";

// LiteLLM's key shapes, with sample rates (per token, as LiteLLM writes them).
const TABLE = {
  sample_spec: { input_cost_per_token: 0, output_cost_per_token: 0, litellm_provider: "one of https://docs.litellm.ai/docs/providers", mode: "one of: chat, embedding" },
  "claude-test-1": {
    litellm_provider: "anthropic", mode: "chat",
    input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5,
    cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6, cache_creation_input_token_cost_above_1hr: 6e-6,
    input_cost_per_token_above_200k_tokens: 6e-6, output_cost_per_token_above_200k_tokens: 2.25e-5,
    cache_creation_input_token_cost_above_200k_tokens: 7.5e-6, cache_creation_input_token_cost_above_1hr_above_200k_tokens: 1.2e-5,
    input_cost_per_token_batches: 1.5e-6, search_context_cost_per_query: { search_context_size_low: 0.01 }
  },
  "gpt-test-5": {
    litellm_provider: "openai", mode: "chat",
    input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1e-7,
    input_cost_per_token_above_272k_tokens: 4e-6, output_cost_per_token_above_272k_tokens: 1.5e-5,
    input_cost_per_token_flex: 1e-6, output_cost_per_token_flex: 5e-6,
    input_cost_per_token_above_272k_tokens_flex: 2e-6,
    input_cost_per_token_priority: 4e-6, output_cost_per_token_priority: 2e-5,
    input_cost_per_token_ultrafast: 1.2e-5
  },
  "gpt-test-responses": { litellm_provider: "openai", mode: "responses", input_cost_per_token: 1e-6, output_cost_per_token: 4e-6 },
  "gemini/gemini-test-2": { litellm_provider: "gemini", mode: "chat", input_cost_per_token: 1.25e-6, output_cost_per_token: 1e-5 },
  "deepseek/deepseek-test": { litellm_provider: "deepseek", mode: "chat", input_cost_per_token: 2.8e-7, output_cost_per_token: 4.2e-7, cache_read_input_token_cost: 2.8e-8 },
  "us.anthropic.claude-test-1": { litellm_provider: "bedrock_converse", mode: "chat", input_cost_per_token: 3.3e-6, output_cost_per_token: 1.65e-5 },
  "dall-e-test": { litellm_provider: "openai", mode: "image_generation", output_cost_per_image: 0.04 },
  "text-embedding-test": { litellm_provider: "openai", mode: "embedding", input_cost_per_token: 1e-8, output_cost_per_token: 0 },
  "no-output-test": { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6 },
  "negative-test": { litellm_provider: "openai", mode: "chat", input_cost_per_token: -1, output_cost_per_token: 1e-6 },
  "fireworks-ai-default": { litellm_provider: "fireworks_ai", input_cost_per_token: 9e-7, output_cost_per_token: 9e-7 },
  // A gateway's own entry for a model another provider also lists bare.
  "acme/claude-test-1": { litellm_provider: "acme", mode: "chat", input_cost_per_token: 5e-6, output_cost_per_token: 2.5e-5 },
  // A bare entry beside the vendor-prefixed one.
  "gemini-test-2": { litellm_provider: "vertex_ai-language-models", mode: "chat", input_cost_per_token: 1.5e-6, output_cost_per_token: 1.2e-5 }
};

const trimmed = trimLitellm(TABLE, "2026-10-22");

test("chat and responses models with an input and an output price are kept; the rest are not", () => {
  expect(trimmed.date).toBe("2026-10-22");
  expect(Object.keys(trimmed.entries).sort()).toEqual([
    "acme/claude-test-1", "claude-test-1", "deepseek/deepseek-test", "gemini-test-2", "gemini/gemini-test-2", "gpt-test-5", "gpt-test-responses", "us.anthropic.claude-test-1"
  ]);
  expect(trimLitellm("not a table", "2026-10-22").entries).toEqual({});
});

test("an entry named like an object's built-ins is kept as an entry and changes nothing else", () => {
  const raw = JSON.parse('{"__proto__": {"litellm_provider": "openai", "mode": "chat", "input_cost_per_token": 1e-6, "output_cost_per_token": 2e-6}}');
  const t = trimLitellm(raw, "2026-10-22");
  expect(Object.keys(t.entries)).toEqual(["__proto__"]);
  expect(litellmEntry(t, "openai", "__proto__")?.rates.base).toEqual({ input: 1, output: 2 });
  expect(Object.getPrototypeOf(t.entries) === null || Object.getPrototypeOf(t.entries) === Object.prototype).toBe(true);
  expect(JSON.parse(JSON.stringify(t)).entries.__proto__.provider).toBe("openai");
});

test("trimLitellm preserves max_input_tokens as contextWindow and ignores max_tokens output limits", () => {
  const t = trimLitellm({
    "gpt-test": { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, max_input_tokens: 400_000, max_tokens: 16_384 },
    "output-only": { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, max_tokens: 32_768 },
    "too-small": { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, max_input_tokens: 4096 }
  }, "2026-10-22");
  expect(t.entries["gpt-test"]?.contextWindow).toBe(400_000);
  expect(t.entries["output-only"]?.contextWindow).toBeUndefined();
  expect(t.entries["too-small"]?.contextWindow).toBeUndefined();
});
