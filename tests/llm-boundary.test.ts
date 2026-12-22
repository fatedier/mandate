import { expect, test } from "bun:test";
import { type LanguageModel } from "ai";
import {
  createDisabledLanguageModel
} from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { providerSupportsToolResultImages } from "../src/server/runtime/agent-scopes.js";

/** The factory's return type admits a bare model-id string (the AI SDK's
 *  global-provider shorthand); Mandate always builds a provider-backed model
 *  object, so narrow to that for inspection. */
type ProviderModel = Exclude<LanguageModel, string>;

test("providerSupportsToolResultImages gates chat-completions-backed providers", () => {
  expect(providerSupportsToolResultImages({ provider: "codex" })).toBe(true);
  expect(providerSupportsToolResultImages({ provider: "openai" })).toBe(true);
  expect(providerSupportsToolResultImages({ provider: "openai" }, "openai.responses")).toBe(true);
  expect(providerSupportsToolResultImages({ provider: "openai" }, "openai.chat")).toBe(false);
  expect(providerSupportsToolResultImages({ provider: "anthropic" })).toBe(true);
  expect(providerSupportsToolResultImages({ provider: "google" })).toBe(true);
  expect(providerSupportsToolResultImages({ provider: "kilo" })).toBe(false);
  expect(providerSupportsToolResultImages({ provider: "openai-compatible" })).toBe(false);
});

test("createDisabledLanguageModel fails predictably", async () => {
  const model = createDisabledLanguageModel("missing config") as ProviderModel;
  await expect(model.doGenerate({ prompt: [] })).rejects.toThrow("missing config");
  await expect(model.doStream({ prompt: [] })).rejects.toThrow("missing config");
});
