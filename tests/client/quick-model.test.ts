import { expect, test } from "bun:test";
import {
  blankQuickModelForm,
  buildQuickModelPayload,
  quickModelFormFromConfig,
  validateQuickModelForm
} from "@/routes/projects/setup/quick-model";
import type { SettingsConfigResponse } from "@shared/settings";

function configWith(models: Array<Record<string, unknown>>): SettingsConfigResponse {
  return {
    models: {
      default: { model: "", reasoningEffort: "provider-default", modelFallbacks: [] },
      providers: {
        proxy: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", models, apiKeyConfigured: false }
      }
    },
    agent: {
      managerModel: { model: "", reasoningEffort: "provider-default" },
      managerModelFallbacks: [],
      workerModel: { model: "", reasoningEffort: "provider-default" },
      workerModelFallbacks: [], personalModel: { model: "", reasoningEffort: "provider-default" }, personalModelFallbacks: []
    }
  } as unknown as SettingsConfigResponse;
}

const form = {
  providerType: "openai-compatible" as const,
  providerName: "proxy",
  model: "model-a",
  apiKey: "sk-new",
  baseURL: "http://127.0.0.1:9/v1",
  organizationId: ""
};

test("finishing setup for a model that already speaks Messages keeps its protocol", () => {
  const patch = buildQuickModelPayload(configWith([{ id: "model-a", input: ["text"], protocol: "messages" }]), form);
  expect(patch.models!.providers!.proxy!.models).toEqual([{ id: "model-a", input: ["text", "image"], protocol: "messages" }]);
});

test("a model new to the provider starts with no protocol", () => {
  const patch = buildQuickModelPayload(configWith([{ id: "model-b", input: ["text"], protocol: "chat" }]), form);
  expect(patch.models!.providers!.proxy!.models).toEqual([{ id: "model-a", input: ["text", "image"] }]);
});

test("finishing setup with a decision model makes it a chat model: it becomes the agents' default", () => {
  const patch = buildQuickModelPayload(configWith([{ id: "model-a", input: ["text"], kind: "decision" }]), form);
  expect(patch.models!.providers!.proxy!.models![0]!.kind).toBeUndefined();
});

test("blank first-run config defaults to anthropic with its alias and base URL prefilled", () => {
  const emptyConfig = {
    models: { default: { model: "", reasoningEffort: "provider-default", modelFallbacks: [] }, providers: {} },
    agent: {
      managerModel: { model: "", reasoningEffort: "provider-default" }, managerModelFallbacks: [],
      workerModel: { model: "", reasoningEffort: "provider-default" }, workerModelFallbacks: [],
      personalModel: { model: "", reasoningEffort: "provider-default" }, personalModelFallbacks: []
    }
  } as unknown as SettingsConfigResponse;
  expect(quickModelFormFromConfig(emptyConfig)).toMatchObject({
    providerType: "anthropic",
    providerName: "anthropic",
    baseURL: "https://api.anthropic.com/v1"
  });
});

test("validateQuickModelForm requires API key on fresh API-key providers and base URL for custom endpoints", () => {
  const ant = { ...blankQuickModelForm("anthropic"), model: "claude-sonnet-4-5" };
  expect(validateQuickModelForm(ant, { apiKeyConfigured: false })).toBe("API key is required.");
  expect(validateQuickModelForm(ant, { apiKeyConfigured: true })).toBe("");

  const custom = { ...blankQuickModelForm("openai-compatible"), apiKey: "sk-x", model: "m1" };
  expect(validateQuickModelForm(custom, { apiKeyConfigured: false })).toBe("Base URL is required.");
});

test("buildQuickModelPayload preserves fetched catalog capabilities for the selected model", () => {
  const patch = buildQuickModelPayload(configWith([]), form, {
    id: "model-a",
    input: ["text"],
    supportsReasoning: false
  });
  expect(patch.models!.providers!.proxy!.models).toEqual([
    { id: "model-a", input: ["text"], supportsReasoning: false }
  ]);
});

