import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/server/config/load-config.js";
import { buildSettingsConfigPayload } from "../src/server/modules/settings/settings-payload.js";
import { findProviderReferences } from "../src/server/modules/settings/provider-references.js";
import { createAgentModelRouter, threadRouteSources } from "../src/server/runtime/agent-model-router.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import type { JsonObject } from "../src/server/config/types.js";
import type { JsonStore } from "../src/server/platform/storage/json-store.js";

function memoryStore(initial: JsonObject = {}): JsonStore<JsonObject> {
  let value: JsonObject = structuredClone(initial);
  return {
    read: () => structuredClone(value),
    write: (next: JsonObject) => {
      value = structuredClone(next);
    }
  };
}

describe("Live voice config & voiceAssistant routing lane", () => {
  test("voiceAssistant filters out ACP steps from models.default without setting a false override", () => {
    // 1. ACP-only default: voiceAssistant resolves empty, modelOverrides.voiceAssistant is false, router yields [].
    const acpOnlyStore = memoryStore({
      models: {
        providers: {
          agy: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"] }, models: [{ id: "gemini-2.5-pro" }] }
        },
        default: { model: "agy/gemini-2.5-pro" }
      }
    });
    const acpOnly = loadConfig("/tmp/unused", acpOnlyStore);
    expect(acpOnly.agent.voiceAssistant.model).toBe("");
    expect(acpOnly.agent.voiceAssistantModel.model).toBe("");
    expect(acpOnly.agent.voiceAssistantRouteSet).toBe(false);
    const acpOnlyPayload = buildSettingsConfigPayload(false, { config: acpOnly, configStore: acpOnlyStore });
    expect(acpOnlyPayload.agent.modelOverrides.voiceAssistant).toBe(false);

    const env = freshStoresEnv("voice-acp-only-");
    const router = createAgentModelRouter({
      config: () => acpOnly,
      providers: () => createAgentRuntimeProviders(acpOnly),
      recorders: () => createAgentRuntimeLlmRecorders({ config: acpOnly, store: env.store }),
      store: env.store,
      ...threadRouteSources({ agentStore: env.agentStore, backgroundTasks: new BackgroundTaskStore(env.store.db) })
    });
    expect(router.llmForVoiceAssistant()).toEqual([]);

    // 2. Mixed ACP primary + native fallback default: voiceAssistant inherits the native fallback,
    // keeps modelOverrides.voiceAssistant = false, and does not falsely flag Voice assistant on delete.
    const mixedStore = memoryStore({
      models: {
        providers: {
          agy: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"] }, models: [{ id: "gemini-2.5-pro" }] },
          work: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-4.1" }] }
        },
        default: {
          model: "agy/gemini-2.5-pro",
          fallbacks: [{ model: "work/gpt-4.1" }]
        }
      }
    });
    const mixed = loadConfig("/tmp/unused", mixedStore);
    expect(mixed.agent.voiceAssistantModel.model).toBe("work/gpt-4.1");
    expect(mixed.agent.voiceAssistant.provider).toBe("openai");
    expect(mixed.agent.voiceAssistantRouteSet).toBe(false);
    const mixedPayload = buildSettingsConfigPayload(false, { config: mixed, configStore: mixedStore });
    expect(mixedPayload.agent.modelOverrides.voiceAssistant).toBe(false);
    expect(mixedPayload.agent.modelOverrides.manager).toBe(false);
    expect(mixedPayload.agent.modelOverrides.dream).toBe(false);
    expect(findProviderReferences(mixed, "work", {})).toEqual(["Default model fallbacks"]);

    // 3. Explicit native override on voiceAssistant over ACP-only default sets modelOverrides.voiceAssistant = true.
    const overrideStore = memoryStore({
      models: {
        providers: {
          agy: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"] }, models: [{ id: "gemini-2.5-pro" }] },
          work: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-4.1" }] }
        },
        default: { model: "agy/gemini-2.5-pro" }
      },
      agent: {
        routes: {
          voiceAssistant: { model: "work/gpt-4.1" }
        }
      }
    });
    const overridden = loadConfig("/tmp/unused", overrideStore);
    expect(overridden.agent.voiceAssistantModel.model).toBe("work/gpt-4.1");
    expect(overridden.agent.voiceAssistantRouteSet).toBe(true);
    const overriddenPayload = buildSettingsConfigPayload(false, { config: overridden, configStore: overrideStore });
    expect(overriddenPayload.agent.modelOverrides.voiceAssistant).toBe(true);
    expect(findProviderReferences(overridden, "work", {})).toEqual(["Voice assistant"]);

    // 4. Partial (effort-only) voiceAssistant override still inherits a native models.default,
    // while ignoring an ACP models.default.
    const partialNativeStore = memoryStore({
      models: {
        providers: {
          work: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-4.1" }] }
        },
        default: { model: "work/gpt-4.1", reasoningEffort: "high" }
      },
      agent: {
        routes: {
          voiceAssistant: { reasoningEffort: "low" }
        }
      }
    });
    const partialNative = loadConfig("/tmp/unused", partialNativeStore);
    expect(partialNative.agent.voiceAssistantModel).toEqual({ model: "work/gpt-4.1", reasoningEffort: "low" });
    expect(partialNative.agent.voiceAssistant.model).toBe("gpt-4.1");
    expect(partialNative.agent.voiceAssistantRouteSet).toBe(true);

    const partialAcpStore = memoryStore({
      models: {
        providers: {
          agy: { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"] }, models: [{ id: "gemini-2.5-pro" }] }
        },
        default: { model: "agy/gemini-2.5-pro" }
      },
      agent: {
        routes: {
          voiceAssistant: { reasoningEffort: "low" }
        }
      }
    });
    const partialAcp = loadConfig("/tmp/unused", partialAcpStore);
    expect(partialAcp.agent.voiceAssistantModel.model).toBe("");
    expect(partialAcp.agent.voiceAssistant.model).toBe("");
  });
});
