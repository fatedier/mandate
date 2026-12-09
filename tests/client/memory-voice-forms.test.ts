import { describe, expect, test } from "bun:test";
import type { SettingsConfigResponse } from "@shared/settings";
import { buildEmbeddingPatch } from "@/routes/settings/memory-settings-model";
import {
  buildVoiceConnectionPatch,
  buildVoiceIdentityPatch,
  buildVoiceSessionPatch,
  serializeVoiceConnectionForm,
  voiceConnectionFormFromConfig,
  voiceEndpointModeOf,
  type VoiceConnectionForm,
  type VoiceSessionForm
} from "@/routes/settings/voice-settings-model";

function voiceConfig(over: Partial<SettingsConfigResponse["voice"]> = {}): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired: false,
    voice: {
      provider: "openai",
      providerName: "",
      providerType: "openai",
      model: "gpt-live-1",
      voice: "marin",
      language: "auto",
      baseURL: "",
      deployment: "",
      idleTimeoutMs: 300_000,
      maxSessionMs: 1_500_000,
      contextMessageCount: 25,
      apiKeyConfigured: true,
      ...over
    }
  } as unknown as SettingsConfigResponse;
}

describe("buildEmbeddingPatch", () => {
  test("builds exactly the memory.embedding.model patch", () => {
    expect(buildEmbeddingPatch({ model: "openai/text-embedding-3-small" })).toEqual({
      memory: { embedding: { model: "openai/text-embedding-3-small" } }
    });
  });
});

describe("voice settings form builders", () => {
  test("voiceEndpointModeOf classifies OpenAI, Azure (including explicit custom hostname), and Custom URL endpoints", () => {
    expect(voiceEndpointModeOf({ baseURL: "", deployment: "" })).toBe("openai");
    expect(
      voiceEndpointModeOf({ baseURL: "wss://acme.openai.azure.com/openai/v1/live/sessions", deployment: "" })
    ).toBe("azure");
    expect(
      voiceEndpointModeOf({
        endpoint: "azure",
        baseURL: "wss://azure-frontdoor.example.com/openai/v1/live/sessions",
        deployment: ""
      })
    ).toBe("azure");
    expect(voiceEndpointModeOf({ baseURL: "", deployment: "gpt-live-prod" })).toBe("azure");
    expect(
      voiceEndpointModeOf({ baseURL: "wss://voice-gateway.example.com/v1/live/sessions", deployment: "" })
    ).toBe("custom");
  });

  test("buildVoiceIdentityPatch validates non-empty voice name", () => {
    expect(buildVoiceIdentityPatch({ voice: " cedar ", language: "Simplified Chinese" })).toEqual({
      voice: { voice: "cedar", language: "Simplified Chinese" }
    });
    expect(() => buildVoiceIdentityPatch({ voice: "   ", language: "auto" })).toThrow("Voice name is required.");
  });

  test("buildVoiceConnectionPatch clears URL/deployment in OpenAI mode and validates ws(s) URLs in Azure/Custom", () => {
    const cfg = voiceConfig({
      baseURL: "wss://voice-gateway.example.com/v1/live/sessions",
      proxy: "socks5://127.0.0.1:1080",
      proxyAuthConfigured: true
    });
    const form = voiceConnectionFormFromConfig(cfg);
    expect(form.endpointMode).toBe("custom");
    expect(form.proxyMode).toBe("custom");
    expect(form.proxyAuthConfigured).toBe(true);

    // Untouched custom proxy omits `proxy` so backend preserves stored credentials.
    const unchangedProxyPatch = buildVoiceConnectionPatch({ ...form, model: "openai/gpt-live-1" }, cfg);
    expect(unchangedProxyPatch.voice).toEqual({
      endpoint: "custom",
      model: "openai/gpt-live-1",
      baseURL: "wss://voice-gateway.example.com/v1/live/sessions",
      deployment: "",
      apiKey: "",
      clearApiKey: false
    });
    expect("proxy" in (unchangedProxyPatch.voice ?? {})).toBe(false);

    // Removing proxy credentials sends sanitized URL so server strips stored auth.
    const stripAuthPatch = buildVoiceConnectionPatch({ ...form, clearProxyAuth: true }, cfg);
    expect(stripAuthPatch.voice?.proxy).toBe("socks5://127.0.0.1:1080");

    // Switching to OpenAI mode clears baseURL and deployment.
    const openaiPatch = buildVoiceConnectionPatch({ ...form, endpointMode: "openai", deployment: "old" }, cfg);
    expect(openaiPatch.voice?.baseURL).toBe("");
    expect(openaiPatch.voice?.deployment).toBe("");

    // Switching to Azure mode requires a valid ws:// or wss:// URL and keeps deployment.
    const azureForm: VoiceConnectionForm = {
      ...form,
      endpointMode: "azure",
      baseURL: "wss://acme.openai.azure.com/openai/v1/live/sessions",
      deployment: "gpt-live-prod",
      proxyMode: "direct",
      proxy: ""
    };
    const azurePatch = buildVoiceConnectionPatch(azureForm, cfg);
    expect(azurePatch.voice?.endpoint).toBe("azure");
    expect(azurePatch.voice?.baseURL).toBe("wss://acme.openai.azure.com/openai/v1/live/sessions");
    expect(azurePatch.voice?.deployment).toBe("gpt-live-prod");
    expect(azurePatch.voice?.proxy).toBe("direct");

    // Azure with custom hostname and blank deployment still persists endpoint: "azure".
    const customHostAzurePatch = buildVoiceConnectionPatch(
      { ...azureForm, baseURL: "wss://azure-gw.example.com/openai/v1/live/sessions", deployment: "" },
      cfg
    );
    expect(customHostAzurePatch.voice?.endpoint).toBe("azure");
    expect(customHostAzurePatch.voice?.deployment).toBe("");

    expect(() =>
      buildVoiceConnectionPatch({ ...form, endpointMode: "custom", baseURL: "https://not-ws.example.com" }, cfg)
    ).toThrow("WebSocket URL must be a valid ws:// or wss:// URL.");
  });

  test("serializeVoiceConnectionForm ignores hidden fields from inactive modes", () => {
    const base = voiceConnectionFormFromConfig(voiceConfig());
    expect(serializeVoiceConnectionForm({ ...base, baseURL: "wss://hidden.example.com", deployment: "dep" })).toBe(
      serializeVoiceConnectionForm(base)
    );
  });

  test("buildVoiceSessionPatch converts valid minutes to milliseconds and rejects invalid numbers", () => {
    const form: VoiceSessionForm = {
      idleTimeoutMinutes: "5",
      maxSessionMinutes: "30",
      contextMessageCount: "12"
    };
    expect(buildVoiceSessionPatch(form)).toEqual({
      voice: {
        idleTimeoutMs: 5 * 60_000,
        maxSessionMs: 30 * 60_000,
        contextMessageCount: 12
      }
    });
    expect(() => buildVoiceSessionPatch({ ...form, idleTimeoutMinutes: "soon" })).toThrow(
      "Idle timeout must be a non-negative number."
    );
  });
});
