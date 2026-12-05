import { expect, test } from "bun:test";
import { act } from "react";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse } from "@shared/settings";
import { VoicePane } from "@/routes/settings/VoicePane";
import { RoutingPane } from "@/routes/settings/RoutingPane";
import { voiceProviderOptions } from "@/routes/settings/voice-settings-model";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";

// Voice runs on OpenAI's Live API only: a ChatGPT plan provider beside
// it is no voice provider and brings no sign-in into the pane.

const SIGNED_IN = { status: "authenticated", configured: true, accountId: "acc", email: "dev@example.com" };

function config(overVoice: Partial<SettingsConfigResponse["voice"]> = {}): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired: false,
    voice: {
      provider: "openai",
      providerName: "",
      providerType: "openai",
      model: "gpt-live-1",
      voice: "marin",
      language: "",
      baseURL: "",
      deployment: "",
      idleTimeoutMs: 300_000,
      maxSessionMs: 1_500_000,
      contextMessageCount: 25,
      apiKeyConfigured: true,
      ...overVoice
    },
    models: {
      default: { model: "work/gpt-4.1", reasoningEffort: "provider-default", modelFallbacks: [] },
      providers: {
        codex: { type: "codex", baseURL: "", models: [], apiKeyConfigured: true, auth: SIGNED_IN },
        work: { type: "openai", baseURL: "", models: [{ id: "gpt-4.1", input: ["text"] }], apiKeyConfigured: true }
      },
      prices: { autoUpdate: true }
    },
    agent: {
      preferences: "",
      managerModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      managerModelFallbacks: [],
      workerModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      workerModelFallbacks: [],
      personalModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      personalModelFallbacks: [],
      voiceAssistantModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      voiceAssistantModelFallbacks: [],
      dreamModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      dreamModelFallbacks: [],
      extractionModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      extractionModelFallbacks: [],
      subagentModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      subagentModelFallbacks: [],
      pageModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      pageModelFallbacks: [],
      skillReviewModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      skillReviewModelFallbacks: [],
      decisionsEnabled: false,
      decisionsModel: { model: "", reasoningEffort: "provider-default" },
      decisionsModelFallbacks: [],
      managerRequestCheckModel: { model: "", reasoningEffort: "provider-default" },
      managerRequestCheckModelFallbacks: [],
      managerRequestCheckEnabled: true,
      managerStopCheckModel: { model: "", reasoningEffort: "provider-default" },
      managerStopCheckModelFallbacks: [],
      managerStopCheckEnabled: false,
      memoryRepeatCheckModel: { model: "", reasoningEffort: "provider-default" },
      memoryRepeatCheckModelFallbacks: [],
      memoryRepeatCheckEnabled: false,
      toolReviewEnabled: false,
      toolReviewRules: "",
      toolReviewScreenModel: { model: "", reasoningEffort: "provider-default" },
      toolReviewScreenModelFallbacks: [],
      toolReviewSecondLookModel: { model: "", reasoningEffort: "provider-default" },
      toolReviewSecondLookModelFallbacks: [],
      modelOverrides: {
        manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false,
        subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false,
        memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false
      },
      compressionThresholdTokens: 200_000,
      idleCompactionEnabled: true,
      idleCompactionLeadMinutes: 5,
      idleCompactionMinTokens: 50_000,
      personalAgentName: "Juno"
    }
  } as unknown as SettingsConfigResponse;
}

async function pane(overVoice: Partial<SettingsConfigResponse["voice"]> = {}) {
  mockFetch(() => jsonResponse(config(overVoice)));
  const { host } = await mountAsync(
    <SettingsConfigProvider>
      <VoicePane />
    </SettingsConfigProvider>
  );
  await settle();
  return host;
}

test("a signed-in ChatGPT plan brings no account or sign-in into the pane; the OpenAI key does", async () => {
  const host = await pane();
  const buttons = Array.from(host.querySelectorAll("button")).map((b) => b.textContent?.trim());
  expect(buttons.filter((label) => /sign|ChatGPT/i.test(label ?? ""))).toStrictEqual([]);
  expect(host.textContent).not.toContain("Account");
  expect(host.querySelector('[data-setting-anchor="voice-api-key"]')).not.toBeNull();
  expect(host.textContent).toContain("Ready");
});

test("the voice providers are OpenAI's own and the OpenAI-type providers, never a ChatGPT plan", () => {
  expect(voiceProviderOptions(config(), "openai")).toEqual([
    { value: "openai", label: "OpenAI" },
    { value: "work", label: "work (OpenAI)" }
  ]);
});

test("VoicePane renders Live placeholders and omits Protocol and Fallback model fields", async () => {
  const liveHost = await pane({ model: "gpt-live-1" });
  const row = (host: HTMLElement, anchor: string) => host.querySelector(`[data-setting-anchor="${anchor}"]`);
  expect(row(liveHost, "voice-protocol")).toBeNull();
  expect(row(liveHost, "voice-fallback-model")).toBeNull();
  expect(row(liveHost, "voice-model")!.querySelector("input")!.getAttribute("placeholder")).toBe("gpt-live-1");
  expect(row(liveHost, "voice-base-url")!.querySelector("input")!.getAttribute("placeholder")).toBe("wss://api.openai.com/v1/live/sessions");
  expect(row(liveHost, "voice-base-url")!.textContent).toContain("Blank uses OpenAI. An Azure address switches to Azure's key and deployment.");
  expect(row(liveHost, "voice-deployment")!.textContent).toContain("Azure only. Blank uses the model name.");
  expect(liveHost.querySelector("#setting-voice-context")!.textContent).toContain("Recent messages voice hears when it starts. 0 starts fresh.");
});

test("RoutingPane renders the Voice assistant lane with its expected description", async () => {
  mockFetch(() => jsonResponse(config()));
  const { host } = await mountAsync(
    <SettingsConfigProvider>
      <RoutingPane />
    </SettingsConfigProvider>
  );
  await settle();
  expect(host.textContent).toContain("Voice assistant");
  const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Voice assistant"))!;
  act(() => { btn.click(); });
  await settle();
  expect(host.textContent).toContain("Reads Mandate during a voice call and hands changes to the personal agent.");
});
