import { describe, expect, test } from "bun:test";
import type { SettingsConfigResponse } from "@shared/settings";
import { buildEmbeddingRoutePatch } from "@/routes/settings/routing-form";
import {
  buildSwitchActiveVoiceProviderPatch,
  buildVoiceCallPreferencesPatch,
  buildVoiceProviderPatch,
  buildVoiceProviderResetPatch,
  voiceCallPreferencesFormFromConfig,
  voiceProviderFormFromConfig,
  voiceStatus,
  type VoiceCallPreferencesForm,
  type VoiceProviderForm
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

describe("buildEmbeddingRoutePatch", () => {
  test("builds exactly the memory.embedding.model patch", () => {
    expect(buildEmbeddingRoutePatch("openai/text-embedding-3-small")).toEqual({
      memory: { embedding: { model: "openai/text-embedding-3-small" } }
    });
  });
});

describe("voice settings form builders", () => {
  test("buildVoiceProviderPatch scopes edits strictly to profiles.openai, validates voice/URLs, and preserves proxy credentials", () => {
    const cfg = voiceConfig({
      baseURL: "wss://voice-gateway.example.com/v1/live/sessions",
      proxy: "socks5://127.0.0.1:1080",
      proxyAuthConfigured: true
    });
    const form = voiceProviderFormFromConfig(cfg, "openai");
    expect(form.endpointMode).toBe("custom");
    expect(form.proxyMode).toBe("custom");
    expect(form.proxyAuthConfigured).toBe(true);
    expect(form.voice).toBe("marin");

    expect(() => buildVoiceProviderPatch({ ...form, voice: "   " }, cfg)).toThrow("Voice name is required.");

    // Untouched custom proxy omits `proxy` so backend preserves stored credentials.
    const unchangedProxyPatch = buildVoiceProviderPatch({ ...form, model: "openai/gpt-live-1", voice: " cedar " }, cfg);
    expect(unchangedProxyPatch.voice).toEqual({
      profiles: {
        openai: {
          endpoint: "custom",
          model: "openai/gpt-live-1",
          voice: "cedar",
          baseURL: "wss://voice-gateway.example.com/v1/live/sessions",
          deployment: "",
          delegationMode: "client",
          apiKey: "",
          clearApiKey: false
        }
      }
    });
    expect("provider" in (unchangedProxyPatch.voice ?? {})).toBe(false);
    expect("proxy" in (unchangedProxyPatch.voice?.profiles?.openai ?? {})).toBe(false);

    // Removing proxy credentials sends sanitized URL so server strips stored auth.
    const stripAuthPatch = buildVoiceProviderPatch({ ...form, clearProxyAuth: true }, cfg);
    expect(stripAuthPatch.voice?.profiles?.openai?.proxy).toBe("socks5://127.0.0.1:1080");

    // Switching to OpenAI mode clears baseURL and deployment.
    const openaiPatch = buildVoiceProviderPatch({ ...form, endpointMode: "openai", deployment: "old" }, cfg);
    expect(openaiPatch.voice?.profiles?.openai?.baseURL).toBe("");
    expect(openaiPatch.voice?.profiles?.openai?.deployment).toBe("");

    // Switching to Azure mode requires a valid ws:// or wss:// URL and keeps deployment.
    const azureForm: VoiceProviderForm = {
      ...form,
      endpointMode: "azure",
      baseURL: "wss://acme.openai.azure.com/openai/v1/live/sessions",
      deployment: "gpt-live-prod",
      proxyMode: "direct",
      proxy: ""
    };
    const azurePatch = buildVoiceProviderPatch(azureForm, cfg);
    expect(azurePatch.voice?.profiles?.openai?.endpoint).toBe("azure");
    expect(azurePatch.voice?.profiles?.openai?.baseURL).toBe("wss://acme.openai.azure.com/openai/v1/live/sessions");
    expect(azurePatch.voice?.profiles?.openai?.deployment).toBe("gpt-live-prod");
    expect(azurePatch.voice?.profiles?.openai?.proxy).toBe("direct");

    // Azure with custom hostname and blank deployment still persists endpoint: "azure".
    const customHostAzurePatch = buildVoiceProviderPatch(
      { ...azureForm, baseURL: "wss://azure-gw.example.com/openai/v1/live/sessions", deployment: "" },
      cfg
    );
    expect(customHostAzurePatch.voice?.profiles?.openai?.endpoint).toBe("azure");
    expect(customHostAzurePatch.voice?.profiles?.openai?.deployment).toBe("");

    expect(() =>
      buildVoiceProviderPatch({ ...form, endpointMode: "custom", baseURL: "https://not-ws.example.com" }, cfg)
    ).toThrow("WebSocket URL must be a valid ws:// or wss:// URL.");
  });

  test("Qwen Live provider form validates workspace ID / custom URL and saves into profiles.qwen without switching active provider", () => {
    const cfg = voiceConfig();
    const qwenForm = voiceProviderFormFromConfig(cfg, "qwen");
    expect(qwenForm.provider).toBe("qwen");
    expect(qwenForm.region).toBe("cn-beijing");
    expect(qwenForm.model).toBe("qwen-audio-4.0-realtime-preview");
    expect(qwenForm.voice).toBe("yunshu");

    expect(() => buildVoiceProviderPatch(qwenForm, cfg)).toThrow("Workspace ID is required.");
    expect(() => buildVoiceProviderPatch({ ...qwenForm, workspaceId: "bad/id" }, cfg)).toThrow(
      "Workspace ID may contain only letters, numbers, and hyphens."
    );

    const qwenPatch = buildVoiceProviderPatch(
      {
        ...qwenForm,
        workspaceId: "ws-example",
        voice: "xiaoman",
        delegationMode: "responses",
        delegationModel: "qwen3.8-flash",
        delegationWebSearch: true,
        apiKey: "sk-dash"
      },
      cfg
    );
    expect(qwenPatch.voice).toEqual({
      profiles: {
        qwen: {
          region: "cn-beijing",
          workspaceId: "ws-example",
          baseURL: "",
          model: "qwen-audio-4.0-realtime-preview",
          voice: "xiaoman",
          delegationMode: "responses",
          delegationModel: "qwen3.8-flash",
          delegationWebSearch: true,
          apiKey: "sk-dash",
          clearApiKey: false
        }
      }
    });
    expect("provider" in (qwenPatch.voice ?? {})).toBe(false);

    expect(buildSwitchActiveVoiceProviderPatch("qwen")).toEqual({ voice: { provider: "qwen" } });
    expect(buildVoiceProviderResetPatch("qwen").voice?.profiles?.qwen?.clearApiKey).toBe(true);

    expect(
      voiceStatus(voiceConfig({ provider: "qwen", region: "cn-beijing", workspaceId: "", apiKeyConfigured: true }))
    ).toBe("unconfigured");
    expect(
      voiceStatus(voiceConfig({ provider: "qwen", region: "cn-beijing", workspaceId: "ws-example", apiKeyConfigured: true }))
    ).toBe("ready");
  });

  test("buildVoiceCallPreferencesPatch converts shared call preferences and rejects invalid numbers", () => {
    const cfg = voiceConfig({ language: "English" });
    const form: VoiceCallPreferencesForm = voiceCallPreferencesFormFromConfig(cfg);
    expect(form).toEqual({
      language: "English",
      maxSessionMinutes: "25"
    });
    expect(
      buildVoiceCallPreferencesPatch({
        language: "Simplified Chinese",
        maxSessionMinutes: "30"
      })
    ).toEqual({
      voice: {
        language: "Simplified Chinese",
        maxSessionMs: 30 * 60_000
      }
    });
    expect(() =>
      buildVoiceCallPreferencesPatch({ ...form, maxSessionMinutes: "soon" })
    ).toThrow("Max session length must be a non-negative number.");
  });
});
