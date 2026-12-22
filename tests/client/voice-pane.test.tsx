import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { SettingsConfigProvider } from "@/routes/settings/SettingsConfigProvider";
import type { SettingsConfigResponse } from "@shared/settings";
import { VoicePane } from "@/routes/settings/VoicePane";
import { useVoiceStore } from "@/store/voice";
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
      pageModel: { model: "work/gpt-4.1", reasoningEffort: "provider-default" },
      pageModelFallbacks: [],
      decisionModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModel: { model: "", reasoningEffort: "provider-default" },
      judgementLlmModelFallbacks: [],
      toolReviewEnabled: false,
      toolReviewRules: "",
      modelOverrides: {
        manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false,
        page: false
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
  handler?: (call: { url: string; method: string; init?: RequestInit }) => Response | Promise<Response>,
  initialEntry = "/settings?tab=voice"
) {
  mockFetch((call) => {
    if (handler) return handler(call);
    return jsonResponse(config(overVoice));
  });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[initialEntry]}>
      <SettingsConfigProvider>
        <VoicePane />
      </SettingsConfigProvider>
    </MemoryRouter>
  );
  await settle();
  return host;
}

test("VoicePane main page shows Voice providers list and shared Call preferences, with Add provider dialog", async () => {
  const host = await pane();
  const sections = Array.from(host.querySelectorAll('[data-slot="section-title"]')).map((el) => el.textContent?.trim());
  expect(sections).toEqual(["Voice providers", "Call preferences"]);

  // Only configured/active provider (OpenAI Live) is shown initially; unconfigured Qwen stays in Add provider.
  expect(host.querySelector('[data-voice-provider-row="openai"]') !== null).toBe(true);
  expect(host.querySelector('[data-voice-provider-row="qwen"]') === null).toBe(true);
  expect(host.textContent).toContain("OpenAI Live");
  expect(host.textContent).toContain("Active");
  expect(host.textContent).toContain("Ready");

  // Shared Call preferences live on the main page (Idle timeout and Context messages use built-in defaults/auto-budget).
  expect(host.querySelector('[data-setting-anchor="voice-language"]') !== null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-idle"]') === null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-max"]') !== null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-context"]') === null).toBe(true);

  // Clicking Add provider opens the dialog listing Qwen Live as addable and OpenAI Live as already added.
  const addBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Add provider"))!;
  await act(async () => { addBtn.click(); });
  await settle();
  const qwenOption = document.body.querySelector<HTMLButtonElement>('[data-add-voice-provider="qwen"]');
  const openAiOption = document.body.querySelector<HTMLButtonElement>('[data-add-voice-provider="openai"]');
  expect(qwenOption !== null).toBe(true);
  expect(qwenOption!.disabled).toBe(false);
  expect(openAiOption?.disabled).toBe(true);

  // Selecting Qwen Live opens its dedicated detail page with Qwen's own voice/model fields.
  await act(async () => { qwenOption!.click(); });
  await settle();
  expect(host.querySelector('[data-voice-provider-page="qwen"]') !== null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-workspace-id"]') !== null).toBe(true);
  expect(host.querySelector('[data-setting-anchor="voice-voice"]')?.textContent).toContain("Preset or custom cloned voice ID.");
});

test("saved custom voice opens custom voice input directly, and custom proxy shows credential preservation controls", async () => {
  const host = await pane(
    {
      voice: "custom-narrator",
      baseURL: "wss://voice-gateway.example.com/v1/live/sessions",
      proxy: "socks5://127.0.0.1:1080",
      proxyAuthConfigured: true
    },
    undefined,
    "/settings?tab=voice&voice=openai"
  );

  const customInput = host.querySelector<HTMLInputElement>('input[aria-label="Custom voice name"]');
  expect(customInput?.value).toBe("custom-narrator");

  // Typing a preset prefix ("marin" on the way to "marin-custom") keeps custom voice input mounted.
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
  expect(proxyUrlRow!.textContent).toContain("Saved credentials kept; include user:pass@ to replace.");
  const removeCreds = Array.from(proxyUrlRow!.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("Remove credentials")
  )!;
  await act(async () => { removeCreds.click(); });
  await settle();
  expect(proxyUrlRow!.textContent).toContain("Saved proxy credentials will be removed on save.");
});

test("Check connection sends target provider in POST /api/settings/voice/check and renders handshake latency or error", async () => {
  let checkCount = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const host = await pane(
    {},
    (call) => {
      if (call.url.endsWith("/api/settings/voice/check") && call.method === "POST") {
        checkCount++;
        bodies.push(JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>);
        return checkCount === 1
          ? jsonResponse({ ok: true, result: "works", ms: 218, model: "gpt-live-1" })
          : jsonResponse({ ok: true, result: "failed", kind: "auth", message: "Invalid API key" });
      }
      return jsonResponse(config());
    },
    "/settings?tab=voice&voice=openai"
  );

  const checkRow = host.querySelector('[data-setting-anchor="voice-check"]')!;
  const btn = checkRow.querySelector("button")!;
  expect(btn.disabled).toBe(false);

  await act(async () => { btn.click(); });
  await settle();
  expect(bodies[0]).toEqual({ provider: "openai" });
  expect(checkRow.querySelector('[data-slot="voice-check-result"]')?.textContent).toBe("Ready · handshake OK (218 ms)");

  await act(async () => { btn.click(); });
  await settle();
  expect(checkRow.querySelector('[data-slot="voice-check-result"]')?.textContent).toBe(
    "Connection failed: Invalid API key"
  );
});

test("OpenAI detail page switches to Server (Responses) delegation, prefills gpt-6-luna, and saves into profiles.openai", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const host = await pane(
    {},
    (call) => {
      if (call.url.endsWith("/api/settings/config") && call.method === "POST") {
        const body = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
        posted.push(body);
        return jsonResponse(
          config({
            delegationMode: "responses",
            delegationModel: "gpt-6-luna",
            delegationReasoningEffort: "low",
            delegationWebSearch: true
          })
        );
      }
      return jsonResponse(config());
    },
    "/settings?tab=voice&voice=openai"
  );

  expect(host.querySelector('[data-setting-anchor="voice-delegation-model"]') === null).toBe(true);

  const serverToggle = host.querySelector('button[aria-label="Server Responses delegation"]') as HTMLButtonElement | null;
  expect(serverToggle !== null).toBe(true);
  act(() => { serverToggle!.click(); });
  await settle();

  const modelInput = host.querySelector('input[aria-label="Delegation model"]') as HTMLInputElement | null;
  expect(modelInput?.value).toBe("gpt-6-luna");

  const webSearchSwitch = host.querySelector('button[aria-label="Built-in web search"]') as HTMLButtonElement | null;
  expect(webSearchSwitch !== null).toBe(true);
  act(() => { webSearchSwitch!.click(); });
  await settle();

  const saveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save") as HTMLButtonElement | undefined;
  expect(saveBtn !== undefined).toBe(true);
  await act(async () => { saveBtn!.click(); });
  await settle();

  expect(posted).toHaveLength(1);
  expect(posted[0]!.voice).toMatchObject({
    profiles: {
      openai: {
        delegationMode: "responses",
        delegationModel: "gpt-6-luna",
        delegationWebSearch: true
      }
    }
  });
});

test("Qwen Live detail page saves and checks independently while OpenAI stays active, and list Use switches active in one click", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const checkedBodies: Array<Record<string, unknown>> = [];
  let currentCfg = config({
    profiles: {
      openai: {
        endpoint: "openai",
        model: "gpt-live-1",
        voice: "marin",
        baseURL: "",
        deployment: "",
        delegationMode: "client",
        delegationModel: "",
        delegationReasoningEffort: "provider-default",
        delegationWebSearch: false,
        apiKeyConfigured: true
      },
      qwen: {
        region: "cn-beijing",
        workspaceId: "ws-example",
        baseURL: "",
        model: "qwen-audio-4.0-realtime-preview",
        voice: "yunshu",
        delegationMode: "client",
        delegationModel: "",
        delegationWebSearch: false,
        apiKeyConfigured: true
      }
    }
  });

  const host = await pane({}, (call) => {
    if (call.url.endsWith("/api/settings/voice/check") && call.method === "POST") {
      checkedBodies.push(JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>);
      return jsonResponse({ ok: true, result: "works", ms: 165, model: "qwen-audio-4.0-realtime-preview" });
    }
    if (call.url.endsWith("/api/settings/config") && call.method === "POST") {
      const body = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
      posted.push(body);
      const voicePatch = (body.voice ?? {}) as Record<string, unknown>;
      if (voicePatch.provider === "qwen") {
        currentCfg = config({
          ...currentCfg.voice,
          provider: "qwen",
          providerType: "qwen",
          region: "cn-beijing",
          workspaceId: "ws-example",
          model: "qwen-audio-4.0-realtime-preview",
          voice: "yunshu"
        });
      } else if (voicePatch.profiles && typeof voicePatch.profiles === "object" && "qwen" in voicePatch.profiles) {
        const qwenPatch = (voicePatch.profiles as Record<string, Record<string, unknown>>).qwen!;
        currentCfg = config({
          ...currentCfg.voice,
          profiles: {
            ...currentCfg.voice.profiles!,
            qwen: {
              ...currentCfg.voice.profiles!.qwen,
              delegationMode: (qwenPatch.delegationMode as "client" | "responses") ?? "client",
              delegationModel: String(qwenPatch.delegationModel ?? "")
            }
          }
        });
      }
      return jsonResponse(currentCfg);
    }
    return jsonResponse(currentCfg);
  });

  // Both providers appear on the list: OpenAI active first, Qwen second with a 1-click Use button.
  expect(host.querySelector('[data-voice-provider-row="openai"]') !== null).toBe(true);
  expect(host.querySelector('[data-voice-provider-row="qwen"]') !== null).toBe(true);
  expect(host.querySelector('button[aria-label="Use Qwen Live"]') !== null).toBe(true);

  // Open Qwen detail page.
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-voice-provider-row="qwen"]')!.click();
  });
  await settle();

  expect(host.querySelector('[data-voice-provider-page="qwen"]') !== null).toBe(true);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Qwen workspace ID"]')?.value).toBe("ws-example");
  expect(host.querySelector('[data-setting-anchor="voice-deployment"]') === null).toBe(true);
  // Client mode on 4.0 preview surfaces the Server (Responses) recommendation hint.
  expect(host.querySelector('[data-slot="qwen-delegation-hint"]')?.textContent).toContain("Server (Responses)");

  // Check connection on inactive Qwen sends { provider: "qwen" } without switching active provider.
  const checkBtn = host.querySelector('[data-setting-anchor="voice-check"] button') as HTMLButtonElement;
  await act(async () => { checkBtn.click(); });
  await settle();
  expect(checkedBodies[0]).toEqual({ provider: "qwen" });
  expect(host.querySelector('[data-slot="voice-check-result"]')?.textContent).toBe("Ready · handshake OK (165 ms)");

  // Switch Qwen to Server (Responses) delegation: hides Delegation reasoning and recommendation hint, saves to profiles.qwen.
  const serverToggle = host.querySelector<HTMLButtonElement>('button[aria-label="Server Responses delegation"]')!;
  await act(async () => { serverToggle.click(); });
  await settle();
  expect(host.querySelector('[data-slot="qwen-delegation-hint"]') === null).toBe(true);
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Delegation model"]')?.value).toBe("qwen3.8-flash");
  expect(host.querySelector('[data-setting-anchor="voice-delegation-reasoning"]') === null).toBe(true);

  const saveBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save") as HTMLButtonElement;
  await act(async () => { saveBtn.click(); });
  await settle();

  expect(posted[0]!.voice).toMatchObject({
    profiles: {
      qwen: {
        region: "cn-beijing",
        workspaceId: "ws-example",
        model: "qwen-audio-4.0-realtime-preview",
        voice: "yunshu",
        delegationMode: "responses",
        delegationModel: "qwen3.8-flash"
      }
    }
  });
  expect("provider" in ((posted[0]!.voice ?? {}) as Record<string, unknown>)).toBe(false);

  // Return to list and click Use on Qwen Live -> switches active provider in 1 click.
  const backBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Voice") as HTMLButtonElement;
  await act(async () => { backBtn.click(); });
  await settle();

  const useQwenBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Use Qwen Live"]')!;
  await act(async () => { useQwenBtn.click(); });
  await settle();

  expect(posted[1]).toEqual({ voice: { provider: "qwen" } });
  const qwenRow = host.querySelector('[data-voice-provider-item="qwen"]')!;
  expect(qwenRow.querySelector('[data-slot="voice-active-badge"]')?.textContent).toBe("Active");
});

test("Voice detail page supports inline Preview for unsaved draft voices and disables preview/test call when connection fields are dirty", async () => {
  const previewBodies: Array<Record<string, unknown>> = [];
  const origAudio = globalThis.Audio;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  let playedCount = 0;

  // Lightweight browser Audio + Blob URL stub for happy-dom test environment.
  class FakeAudio {
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    currentTime = 0;
    play() {
      playedCount += 1;
      return Promise.resolve();
    }
    pause() {}
  }
  globalThis.Audio = FakeAudio as unknown as typeof Audio;
  URL.createObjectURL = () => "blob:voice-preview-test";
  URL.revokeObjectURL = () => {};

  try {
    const host = await pane(
      { voice: "custom-initial", model: "gpt-live-1.1" },
      (call) => {
        if (call.url.endsWith("/api/settings/voice/preview") && call.method === "POST") {
          previewBodies.push(JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>);
          return jsonResponse({
            ok: true,
            result: "ok",
            audioBase64: Buffer.from("RIFF").toString("base64"),
            mimeType: "audio/wav",
            durationMs: 1200,
            model: "gpt-live-1.1",
            voice: "custom-draft",
            transcript: "Hi, ready to help."
          });
        }
        return jsonResponse(config({ voice: "custom-initial", model: "gpt-live-1.1" }));
      },
      "/settings?tab=voice&voice=openai"
    );

    // Editing only the draft voice keeps Preview and Start test call enabled without saving!
    const voiceInput = host.querySelector<HTMLInputElement>('input[aria-label="Custom voice name"]')!;
    const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      valueSetter.call(voiceInput, "custom-draft");
      voiceInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await settle();

    const previewBtn = host.querySelector<HTMLButtonElement>('[data-slot="voice-preview-button"]')!;
    const testCallBtn = host.querySelector<HTMLButtonElement>('[data-slot="voice-test-call-button"]')!;
    expect(previewBtn.disabled).toBe(false);
    expect(testCallBtn.disabled).toBe(false);

    await act(async () => { previewBtn.click(); });
    await settle();

    expect(previewBodies).toEqual([{ provider: "openai", voice: "custom-draft", model: "gpt-live-1.1" }]);
    expect(playedCount).toBe(1);
    expect(host.querySelector('[data-slot="voice-preview-transcript"]')?.textContent).toContain("Hi, ready to help.");

    // Switching voice A -> B -> A clears playing state rather than restoring stale playing/loading UI.
    await act(async () => {
      valueSetter.call(voiceInput, "other-voice");
      voiceInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await settle();
    await act(async () => {
      valueSetter.call(voiceInput, "custom-draft");
      voiceInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await settle();
    expect(host.querySelector<HTMLButtonElement>('[data-slot="voice-preview-button"]')?.textContent).toContain("Preview");

    // Editing a connection field (Endpoint) disables Preview and Test call with "Save first".
    const azureBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Azure endpoint"]')!;
    await act(async () => { azureBtn.click(); });
    await settle();
    expect(host.querySelector<HTMLButtonElement>('[data-slot="voice-preview-button"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-slot="voice-preview-button"]')?.textContent).toContain("Save first");
    expect(host.querySelector<HTMLButtonElement>('[data-slot="voice-test-call-button"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-slot="voice-test-call-button"]')?.textContent).toContain("Save first");

    // Mutual exclusion: active Personal Agent voice call disables Start test call.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="OpenAI endpoint"]')!.click();
    });
    await settle();
    expect(host.querySelector<HTMLButtonElement>('[data-slot="voice-test-call-button"]')?.disabled).toBe(false);
    await act(async () => {
      useVoiceStore.getState().startVoice();
    });
    await settle();
    expect(host.querySelector<HTMLButtonElement>('[data-slot="voice-test-call-button"]')?.disabled).toBe(true);
    expect(host.querySelector('[data-slot="voice-test-call-blocked"]')?.textContent).toContain("Personal Agent");
    await act(async () => {
      useVoiceStore.getState().stopVoice();
    });
  } finally {
    globalThis.Audio = origAudio;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});

test("Voice detail page omits duplicate Language selector; Call preferences on main Voice page owns Language", async () => {
  const detailHost = await pane(
    {
      provider: "qwen",
      providerType: "qwen",
      region: "cn-beijing",
      workspaceId: "ws-example",
      model: "qwen-audio-4.0-realtime-preview",
      voice: "yunshu",
      language: "auto",
      apiKeyConfigured: true,
      profiles: {
        openai: {
          endpoint: "openai",
          baseURL: "",
          deployment: "",
          model: "gpt-live-1",
          voice: "marin",
          delegationMode: "client",
          delegationModel: "",
          delegationReasoningEffort: "provider-default",
          delegationWebSearch: false,
          apiKeyConfigured: false
        },
        qwen: {
          region: "cn-beijing",
          workspaceId: "ws-example",
          baseURL: "",
          model: "qwen-audio-4.0-realtime-preview",
          voice: "yunshu",
          delegationMode: "responses",
          delegationModel: "qwen3.8-flash",
          delegationWebSearch: true,
          apiKeyConfigured: true
        }
      }
    },
    undefined,
    "/settings?tab=voice&voice=qwen"
  );
  expect(detailHost.querySelector('[data-setting-anchor="voice-detail-language"]') === null).toBe(true);
  expect(detailHost.querySelector('button[aria-label="Voice language"]') === null).toBe(true);

  const posted: Array<Record<string, unknown>> = [];
  let currentCfg = config({ language: "auto" });
  const mainHost = await pane({}, (call) => {
    if (call.url.endsWith("/api/settings/config") && call.method === "POST") {
      const body = JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;
      posted.push(body);
      const voicePatch = (body.voice ?? {}) as Record<string, unknown>;
      if (typeof voicePatch.language === "string") {
        currentCfg = config({ ...currentCfg.voice, language: voicePatch.language });
      }
      return jsonResponse(currentCfg);
    }
    return jsonResponse(currentCfg);
  }, "/settings?tab=voice");

  const langSelect = mainHost.querySelector<HTMLButtonElement>('button[aria-label="Voice language"]')!;
  expect(langSelect).not.toBeNull();
  expect(langSelect.textContent).toContain("Automatic");
  await act(async () => { langSelect.click(); });
  await settle();
  const englishOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((el) => el.textContent?.trim() === "English")!;
  expect(englishOption).toBeDefined();
  await act(async () => { englishOption.click(); });
  await settle();
  const saveBtn = [...langSelect.closest('[data-slot="settings-section"]')!.querySelectorAll("button")]
    .find((b) => b.textContent?.trim() === "Save")!;
  await act(async () => { saveBtn.click(); });
  await settle();
  expect(posted).toHaveLength(1);
  expect((posted[0]?.voice as { language?: string } | undefined)?.language).toBe("English");
});
