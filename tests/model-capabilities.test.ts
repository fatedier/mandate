import { expect, test } from "bun:test";
import { providerOptionsWithReasoningForAiSdk } from "../src/server/modules/llm/reasoning.js";

// Capabilities default on: reasoning is on unless a model is
// marked off, and "on" makes an OpenAI-style model a reasoning one for the AI
// SDK whatever the effort.

test("an OpenAI-style model with reasoning on is forced a reasoning one, whatever the effort", () => {
  for (const provider of ["openai", "openai-compatible", "codex"]) {
    expect([provider, providerOptionsWithReasoningForAiSdk(undefined, provider, undefined)?.openai?.forceReasoning]).toEqual([provider, true]);
    expect([provider, providerOptionsWithReasoningForAiSdk(undefined, provider, true)?.openai?.forceReasoning]).toEqual([provider, true]);
  }
});
