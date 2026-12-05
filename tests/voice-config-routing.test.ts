import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/server/config/load-config.js";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";
import { applySettingsConfigPatch } from "../src/server/modules/settings/config-schema.js";
import { buildSettingsConfigPayload } from "../src/server/modules/settings/settings-payload.js";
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
  test("fresh config defaults to gpt-live-1 and marin voice, and ignores legacy protocol/fallbackModel keys", () => {
    const config = loadConfig("/tmp/unused", memoryStore({}));
    expect(config.voice.model).toBe("gpt-live-1");
    expect(config.voice.voice).toBe("marin");

    // Existing config.json with legacy protocol/fallbackModel/Realtime targets migrates cleanly to Live
    const legacyCustom = loadConfig("/tmp/unused", memoryStore({
      voice: { protocol: "realtime", fallbackModel: "gpt-realtime-2", model: "my-custom-live-deploy" }
    }));
    expect(legacyCustom.voice.model).toBe("my-custom-live-deploy");

    const legacyBuiltin = loadConfig("/tmp/unused", memoryStore({
      voice: {
        protocol: "realtime",
        model: "gpt-realtime-2",
        baseURL: "wss://demo.openai.azure.com/openai/v1/realtime"
      }
    }));
    expect(legacyBuiltin.voice.model).toBe("gpt-live-1");
    expect(legacyBuiltin.voice.baseURL).toBe("wss://demo.openai.azure.com/openai/v1/live/sessions");
  });

  test("voiceAssistant routing lane defaults to models.default and supports its own override via settings patch", () => {
    const store = memoryStore({
      models: {
        providers: {
          openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-4.1" }, { id: "gpt-4.1-mini" }] }
        },
        default: { model: "openai/gpt-4.1" }
      }
    });

    const initial = loadConfig("/tmp/unused", store);
    expect(initial.agent.voiceAssistantModel.model).toBe("openai/gpt-4.1");
    expect(initial.agent.voiceAssistant.model).toBe("gpt-4.1");

    const initialPayload = buildSettingsConfigPayload(false, { config: initial, configStore: store });
    expect(initialPayload.agent.modelOverrides.voiceAssistant).toBe(false);
    expect(initialPayload.voice.model).toBe("gpt-live-1");

    const patched = fileFromFlat(applySettingsConfigPatch(flatFromFile(store.read()), {
      agent: {
        voiceAssistantModel: { model: "openai/gpt-4.1-mini", reasoningEffort: "low" },
        voiceAssistantModelFallbacks: [{ model: "openai/gpt-4.1", reasoningEffort: "provider-default" }]
      },
      voice: {
        model: "gpt-live-1"
      }
    }));
    store.write(patched);

    const updated = loadConfig("/tmp/unused", store);
    expect(updated.agent.voiceAssistantModel.model).toBe("openai/gpt-4.1-mini");
    expect(updated.agent.voiceAssistantModelFallbacks.map((f) => f.model)).toEqual(["openai/gpt-4.1"]);
    const updatedPayload = buildSettingsConfigPayload(false, { config: updated, configStore: store });
    expect(updatedPayload.agent.modelOverrides.voiceAssistant).toBe(true);
    expect(updatedPayload.agent.voiceAssistantModel.model).toBe("openai/gpt-4.1-mini");
    expect(updatedPayload.voice.model).toBe("gpt-live-1");
  });
});
