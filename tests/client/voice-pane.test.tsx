import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse } from "@shared/settings";
import { VoicePane } from "@/routes/settings/VoicePane";
import { RoutingPane } from "@/routes/settings/RoutingPane";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";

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
      language: "auto",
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

async function pane(
  overVoice: Partial<SettingsConfigResponse["voice"]> = {},
  handler?: (call: { url: string; method: string; init?: RequestInit }) => Response | Promise<Response>
) {
  mockFetch((call) => {
    if (handler) return handler(call);
    return jsonResponse(config(overVoice));
  });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/settings?tab=voice"]}>
      <SettingsConfigProvider>
        <VoicePane />
      </SettingsConfigProvider>
    </MemoryRouter>
  );
  await settle();
  return host;
}

test("VoicePane renders 3 focused cards with standalone credentials and no Provider row or ChatGPT sign-in", async () => {
  const host = await pane();
  const sections = Array.from(host.querySelectorAll('[data-slot="section-title"]')).map((el) => el.textContent?.trim());
  expect(sections).toEqual(["Voice", "Connection", "Session"]);

  const buttons = Array.from(host.querySelectorAll("button")).map((b) => b.textContent?.trim());
  expect(buttons.filter((label) => /sign|ChatGPT/i.test(label ?? ""))).toStrictEqual([]);
  expect(host.querySelector('[data-setting-anchor="voice-provider"]') === null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-endpoint"]') !== null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-api-key"]') !== null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-proxy"]') !== null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-check"]') !== null).toBe(true);
  expect(host.textContent).toContain("Ready");
  // OpenAI default mode hides WebSocket URL and Deployment rows.
  expect(host.querySelector('[data-setting-anchor="voice-base-url"]') === null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-deployment"]') === null).toBe(true);
});

test("Endpoint selector reveals WebSocket URL in Custom URL mode and Deployment in Azure mode", async () => {
  const host = await pane();
  const row = (anchor: string) => host.querySelector(`[data-setting-anchor="${anchor}"]`);

  const customBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Custom URL endpoint"]')!;
  await act(async () => { customBtn.click(); });
  await settle();
  expect(row("voice-base-url") !== null).toBe(true);
  expect(row("voice-base-url")!.textContent).toContain("WebSocket URL");
  expect(row("voice-deployment") === null).toBe(true);

  const azureBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Azure endpoint"]')!;
  await act(async () => { azureBtn.click(); });
  await settle();
  expect(row("voice-base-url")!.textContent).toContain("Azure WebSocket URL");
  expect(row("voice-deployment") !== null).toBe(true);
  expect(row("voice-api-key")!.textContent).toContain("api-key");

  // Dirty connection card disables Check connection until saved.
  const checkBtn = row("voice-check")!.querySelector("button")!;
  expect(checkBtn.disabled).toBe(true);
  expect(checkBtn.textContent).toBe("Save to check");
});

test("saved custom voice opens the custom voice input directly, and custom proxy shows credential preservation controls", async () => {
  const host = await pane({
    voice: "custom-narrator",
    baseURL: "wss://voice-gateway.example.com/v1/live/sessions",
    proxy: "socks5://127.0.0.1:1080",
    proxyAuthConfigured: true
  });

  const customInput = host.querySelector<HTMLInputElement>('input[aria-label="Custom voice name"]');
  expect(customInput?.value).toBe("custom-narrator");

  // Typing a preset prefix ("marin" on the way to "marin-custom") must keep the
  // custom voice input mounted so focus is never dropped mid-edit.
  const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    valueSetter.call(customInput!, "marin");
    customInput!.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await settle();
  const stillMounted = host.querySelector<HTMLInputElement>('input[aria-label="Custom voice name"]');
  expect(stillMounted?.value).toBe("marin");

  const proxyUrlRow = host.querySelector('[data-setting-anchor="voice-proxy-url"]');
  expect(proxyUrlRow !== null).toBe(true);
  expect(proxyUrlRow!.querySelector<HTMLInputElement>('input[aria-label="Voice proxy URL"]')?.value).toBe(
    "socks5://127.0.0.1:1080"
  );
  expect(proxyUrlRow!.textContent).toContain("Saved proxy credentials are kept");
  const removeCreds = Array.from(proxyUrlRow!.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("Remove credentials")
  )!;
  await act(async () => { removeCreds.click(); });
  await settle();
  expect(proxyUrlRow!.textContent).toContain("Saved proxy credentials will be removed when you save.");
});

test("Check connection calls POST /api/settings/voice/check and renders handshake latency or error", async () => {
  let checkCount = 0;
  const host = await pane({}, (call) => {
    if (call.url.endsWith("/api/settings/voice/check") && call.method === "POST") {
      checkCount++;
      return checkCount === 1
        ? jsonResponse({ ok: true, result: "works", ms: 218, model: "gpt-live-1" })
        : jsonResponse({ ok: true, result: "failed", kind: "auth", message: "Invalid API key" });
    }
    return jsonResponse(config());
  });

  const checkRow = host.querySelector('[data-setting-anchor="voice-check"]')!;
  const btn = checkRow.querySelector("button")!;
  expect(btn.disabled).toBe(false);

  await act(async () => { btn.click(); });
  await settle();
  expect(checkRow.querySelector('[data-slot="voice-check-result"]')?.textContent).toBe("Ready · handshake OK (218 ms)");

  await act(async () => { btn.click(); });
  await settle();
  expect(checkRow.querySelector('[data-slot="voice-check-result"]')?.textContent).toBe(
    "Connection failed: Invalid API key"
  );
});

test("RoutingPane renders the Voice assistant lane with its expected description", async () => {
  mockFetch(() => jsonResponse(config()));
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/settings?tab=routing"]}>
      <SettingsConfigProvider>
        <RoutingPane />
      </SettingsConfigProvider>
    </MemoryRouter>
  );
  await settle();
  expect(host.textContent).toContain("Voice assistant");
  const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Voice assistant"))!;
  act(() => { btn.click(); });
  await settle();
  expect(host.textContent).toContain("Reads Mandate during a voice call and hands changes to the personal agent.");
});
