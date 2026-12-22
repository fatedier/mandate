import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act } from "react";
import type { SetupStatusResponse } from "@shared/api-contracts";
import type { PersonalAgentDto } from "@shared/api/personal-agent";
import type { SettingsConfigResponse } from "@shared/settings";
import { api } from "@/lib/api-paths";
import { PersonalAgentPage } from "@/routes/personal/PersonalAgentPage";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useProjectsStore } from "@/store/projects";
import { useAgentChatStore } from "@/store/agent-chat";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchHandler } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";
import { fakeClock, realClock } from "../helpers/fake-clock.js";

const SESSION_KEY = "mandate.setup.active";

const FIRST_RUN_STATUS: SetupStatusResponse = {
  ok: true,
  firstRun: true,
  ready: false,
  models: {
    providerCount: 0,
    defaultModel: "",
    defaultModelReady: false,
    managerModelReady: false,
    workerModelReady: false,
    ready: false
  },
  terminal: { error: null, ready: true },
  projects: { count: 0, ready: false },
  agent: { preferencesReady: false }
};

const MODELS_READY_STATUS: SetupStatusResponse = {
  ...FIRST_RUN_STATUS,
  firstRun: false,
  models: {
    providerCount: 1,
    defaultModel: "prv_1/claude-sonnet-4-5",
    defaultModelReady: true,
    managerModelReady: true,
    workerModelReady: true,
    ready: true
  }
};

function makeConfig(
  providers: Record<string, unknown> = {},
  defaultModel = ""
): SettingsConfigResponse {
  return {
    ok: true,
    restartRequired: false,
    models: {
      default: { model: defaultModel, reasoningEffort: "medium", modelFallbacks: [] },
      providers
    },
    agent: {
      preferences: "",
      compressionThresholdTokens: 200000,
      modelOverrides: { manager: false, worker: false, personal: false },
      managerModel: { model: defaultModel, reasoningEffort: "medium" },
      managerModelFallbacks: [],
      workerModel: { model: defaultModel, reasoningEffort: "medium" },
      workerModelFallbacks: [],
      personalModel: { model: defaultModel, reasoningEffort: "medium" },
      personalModelFallbacks: []
    }
  } as unknown as SettingsConfigResponse;
}

const agentDto = (over: Partial<PersonalAgentDto> = {}): PersonalAgentDto => ({
  threadId: "thr_g",
  name: "",
  named: false,
  unread: false,
  voiceConfigured: false,
  lastVisibleSeq: 0,
  seenSeq: 0,
  questions: [],
  ...over
});

beforeEach(() => {
  window.sessionStorage.removeItem(SESSION_KEY);
  window.localStorage.removeItem("mandate.agent-page.v1");
  useAgentPageUi.setState({ open: true, maximized: false, ratio: 0.5, narrow: false, narrowView: "chat", tabs: [], active: "page", fileLines: {}, pagePath: "index.html" });
});

afterEach(() => {
  runCleanups();
  window.sessionStorage.removeItem(SESSION_KEY);
  window.localStorage.removeItem("mandate.agent-page.v1");
  usePersonalAgentStore.setState({ agent: null, handoffs: new Map() });
  useProjectsStore.setState({ projects: [] });
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
  useAgentPageUi.setState({ open: true, maximized: false, ratio: 0.5, narrow: false, narrowView: "chat", tabs: [], active: "page", fileLines: {}, pagePath: "index.html" });
});

async function renderOnboarding(handler: FetchHandler, agentOver: Partial<PersonalAgentDto> = {}) {
  mockFetch(handler);
  usePersonalAgentStore.getState().setAgent(agentDto(agentOver));
  const { host } = await mountAsync(<PersonalAgentPage />, { path: "/agent" });
  await settle(15);
  return host;
}

const findButton = (root: ParentNode, text: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent?.trim().includes(text));

const findTab = (root: ParentNode, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) => b.textContent?.trim() === text);

async function pressEnter(input: HTMLInputElement) {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
}

test("fresh install: Fetch models disables until key pasted, Enter probes live models, Save creates prv_ provider, compact Step 2 enters chat", async () => {
  let modelsSaved = false;
  let savedName: string | null = null;
  const createdProviderBodies: Array<Record<string, any>> = [];
  const savedConfigBodies: Array<Record<string, any>> = [];
  const probeBodies: Array<Record<string, any>> = [];

  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) {
      return jsonResponse(modelsSaved ? MODELS_READY_STATUS : FIRST_RUN_STATUS);
    }
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      probeBodies.push(JSON.parse(String(init.body)));
      return jsonResponse({
        ok: true,
        providerType: "openai",
        source: "live",
        listedCount: 2,
        models: [
          { id: "gpt-5.4", input: ["text", "image"] },
          { id: "gpt-4.1", input: ["text", "image"] }
        ]
      });
    }
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      createdProviderBodies.push(body);
      modelsSaved = true;
      const cfg = makeConfig(
        {
          prv_oai1: {
            name: body.name,
            type: "openai",
            baseURL: body.baseURL,
            models: body.models,
            apiKeyConfigured: true
          }
        },
        `prv_oai1/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_oai1", provider: cfg.models.providers.prv_oai1, config: cfg });
    }
    if (url === api.settingsConfig && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      savedConfigBodies.push(body);
      if (body.agent?.personalAgentName) {
        savedName = body.agent.personalAgentName;
        return jsonResponse({ ok: true, agent: { personalAgentName: savedName } });
      }
    }
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url.endsWith("/api/agents/personal")) {
      return jsonResponse({ agent: agentDto(savedName ? { name: savedName, named: true } : {}) });
    }
    if (url.includes("/api/agents/threads/thr_g/commands")) return jsonResponse({ commands: [] });
    if (url.includes("/api/agents/threads/thr_g/tasks")) return jsonResponse({ tasks: [] });
    if (url.includes("/api/agents/threads/thr_g")) {
      return jsonResponse({
        thread: { id: "thr_g" },
        messages: [],
        hasMore: false,
        contextUsage: null,
        activeWake: null,
        readAt: null
      });
    }
    return jsonResponse({});
  });

  // Step 1 shows 3 category tabs and keeps Fetch models disabled until an API key is pasted.
  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 form loaded");
  expect(host.textContent).not.toContain("What should I be called?");
  expect(findTab(host, "API key")?.getAttribute("aria-selected")).toBe("true");
  expect(findTab(host, "ChatGPT plan")).toBeDefined();
  expect(findTab(host, "Local CLI (ACP)")).toBeDefined();
  expect(findButton(host, "Fetch models")!.disabled).toBe(true);
  expect(host.querySelector('[data-slot="setup-footer-hint"]')?.textContent).toContain("Paste your API key");

  // Paste API key -> Fetch models enables; pressing Enter triggers Fetch models.
  const keyInput = host.querySelector<HTMLInputElement>("#setup-api-key")!;
  await typeInto(keyInput, "sk-openai-test");
  expect(findButton(host, "Fetch models")!.disabled).toBe(false);
  await pressEnter(keyInput);
  await settleUntil(() => host.querySelector('button[aria-label="Default model"]') !== null, "model picker rendered");

  expect(probeBodies).toEqual([
    { type: "openai", baseURL: "https://api.openai.com/v1", apiKey: "sk-openai-test" }
  ]);
  expect(host.querySelector('[data-slot="setup-notice"]')?.textContent).toContain("Connected — loaded 2 models from OpenAI API.");
  // Dropdown stays closed when a preferred default model was already selected.
  expect(document.querySelector("[cmdk-input]") === null).toBe(true);

  // Open the dropdown explicitly and pick gpt-4.1.
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Default model"]')!.click(); });
  await settleUntil(() => document.querySelector("[cmdk-input]") !== null, "model dropdown opened");
  const pickedItem = [...document.querySelectorAll("[cmdk-item]")].find((el) =>
    el.textContent?.includes("gpt-4.1")
  ) as HTMLElement;
  expect(pickedItem).toBeDefined();
  await act(async () => { pickedItem.click(); });
  await settle();

  // Set a free Display name (with spaces and Unicode) inside Advanced.
  await act(async () => { findButton(host, "Advanced")!.click(); });
  await settle();
  await typeInto(host.querySelector<HTMLInputElement>("#setup-provider-alias")!, "Team OpenAI Café");

  // Save & continue creates the prv_* provider and moves to compact Step 2.
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => (host.textContent ?? "").includes("What should I be called?"), "advanced to step 2");
  expect(createdProviderBodies).toHaveLength(1);
  expect(createdProviderBodies[0]).toMatchObject({
    name: "Team OpenAI Café",
    type: "openai",
    apiKey: "sk-openai-test",
    models: [{ id: "gpt-4.1", input: ["text", "image"] }]
  });
  // Server's maybePopulateInitialRoute already populated models.default.model, so no redundant config POST.
  expect(savedConfigBodies).toHaveLength(0);

  // Compact Step 2: no numbered abilities list, optional project card present, subtle inline Voice link.
  expect(host.querySelector("ol") === null).toBe(true);
  expect(host.textContent).toContain("Add a project");
  expect(host.textContent).toContain("Optional");
  expect(host.querySelector('[data-slot="onboarding-voice-hint"]')?.textContent).toContain("Settings › Voice");

  // Skip project and enter chat directly; IME composition Enter must not submit prematurely.
  const nameInput = host.querySelector<HTMLInputElement>("#personal-agent-name")!;
  await typeInto(nameInput, "Juno");
  expect(host.textContent).toContain("Hi, I'm Juno.");
  await act(async () => {
    nameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true, keyCode: 229 }));
  });
  await settle(5);
  expect(savedName).toBeNull();
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="personal-agent-start"]')!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="chat-starters"]') !== null, "entered chat with starters");
  expect(host.textContent).toContain("Add a project");
  expect(host.textContent).toContain("Track a task");
  expect(host.textContent).toContain("See what you can do");
  // Fresh onboarding collapses the empty right-hand Page panel.
  expect(useAgentPageUi.getState().open).toBe(false);
});

test("Local CLI (ACP) tab probes models, saves ACP provider as default, and falls back to manual model ID when CLI probe fails", async () => {
  let modelsSaved = false;
  let failMode: "none" | "enoent" | "empty" = "none";
  const probeBodies: Array<Record<string, any>> = [];
  const createdProviderBodies: Array<Record<string, any>> = [];

  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) {
      return jsonResponse(
        modelsSaved
          ? MODELS_READY_STATUS
          : { ...FIRST_RUN_STATUS, acpClis: { codex: true, agy: true, grok: false, droid: false } }
      );
    }
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      probeBodies.push(body);
      if (failMode === "enoent") {
        return jsonResponse({
          ok: true,
          providerType: "acp",
          source: "configured",
          models: [],
          failure: { message: 'CLI command "grok" was not found on PATH (ENOENT)' }
        });
      }
      if (failMode === "empty") {
        return jsonResponse({
          ok: true,
          providerType: "acp",
          source: "configured",
          models: [],
          failure: { message: "CLI returned an empty model list" }
        });
      }
      return jsonResponse({
        ok: true,
        providerType: "acp",
        source: "live",
        listedCount: 2,
        models: [
          { id: "gemini-2.5-flash", input: ["text", "image"] },
          { id: "gemini-2.5-pro", input: ["text", "image"] }
        ]
      });
    }
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      createdProviderBodies.push(body);
      modelsSaved = true;
      const cfg = makeConfig(
        {
          prv_acp1: {
            name: body.name,
            type: "acp",
            baseURL: "",
            models: body.models,
            acp: body.acp,
            apiKeyConfigured: false
          }
        },
        `prv_acp1/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_acp1", provider: cfg.models.providers.prv_acp1, config: cfg });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  await act(async () => { findTab(host, "Local CLI (ACP)")!.click(); });
  await settle();

  // Pre-detected CLI badges appear on preset cards.
  const badges = [...host.querySelectorAll('[data-slot="acp-cli-badge"]')].map((el) => el.textContent);
  expect(badges).toEqual(["Found", "Found", "Not found", "Not found"]);

  // Hard ENOENT failure surfaces an error on the CLI command (not a mild manual-model warning).
  failMode = "enoent";
  await act(async () => { findButton(host, "Grok CLI")!.click(); });
  await settle();
  expect(host.querySelector('[data-slot="acp-cli-missing-hint"]')?.textContent).toContain("grok");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(
    () => host.querySelector("#setup-acp-command")?.getAttribute("aria-invalid") === "true",
    "ACP ENOENT error shown"
  );
  expect(host.textContent).toContain('CLI command "grok" was not found on PATH.');
  expect(host.querySelector('[data-slot="setup-probe-warning"]') === null).toBe(true);

  // Empty catalog falls back cleanly to manual model entry warning.
  failMode = "empty";
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="setup-probe-warning"]') !== null, "ACP probe warning shown");
  expect(host.querySelector('[data-slot="setup-probe-warning"]')?.textContent).toContain("Couldn't list models from this CLI");
  expect(host.querySelector<HTMLInputElement>("#setup-default-model") !== null).toBe(true);

  // Success path: switch to Antigravity, probe live models, pre-select gemini-2.5-pro, and save directly into Step 2.
  failMode = "none";
  await act(async () => { findButton(host, "Antigravity")!.click(); });
  await settle();
  expect(host.querySelector<HTMLInputElement>("#setup-acp-command")?.value).toBe("agy");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('button[aria-label="Default model"]') !== null, "ACP picker opened");
  expect(host.querySelector('button[aria-label="Default model"]')?.textContent).toContain("gemini-2.5-pro");
  expect(host.querySelector('[data-slot="setup-footer-hint"]')?.textContent).toContain("Settings › Voice");
  expect(probeBodies[2]).toMatchObject({
    type: "acp",
    acp: { preset: "agy", command: "agy", appDataDir: "mandate-acp" }
  });

  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "ACP saved and advanced to step 2");
  expect(createdProviderBodies).toHaveLength(1);
  expect(createdProviderBodies[0]).toMatchObject({
    name: "Antigravity",
    type: "acp",
    acp: { preset: "agy", command: "agy", appDataDir: "mandate-acp" },
    models: [{ id: "gemini-2.5-pro", input: ["text", "image"] }]
  });
});

test("when /models fails on a custom endpoint, falls back cleanly to manual model ID input and Enter saves", async () => {
  let modelsSaved = false;
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(modelsSaved ? MODELS_READY_STATUS : FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      return jsonResponse({
        ok: true,
        providerType: "custom",
        source: "configured",
        models: [],
        failure: { httpStatus: 404, message: "404 Not Found" }
      });
    }
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      modelsSaved = true;
      const cfg = makeConfig(
        {
          prv_custom: {
            name: body.name,
            type: "custom",
            baseURL: body.baseURL,
            models: body.models,
            apiKeyConfigured: true
          }
        },
        `prv_custom/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_custom", provider: cfg.models.providers.prv_custom, config: cfg });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector('[role="radiogroup"]') !== null, "step 1 form loaded");
  await act(async () => { findButton(host, "Custom API")!.click(); });
  await settle();

  // Fetch stays disabled until both Base URL and API key are filled.
  expect(findButton(host, "Fetch models")!.disabled).toBe(true);
  await typeInto(host.querySelector<HTMLInputElement>("#setup-base-url")!, "https://proxy.example.com/v1");
  expect(findButton(host, "Fetch models")!.disabled).toBe(true);
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-proxy");
  expect(findButton(host, "Fetch models")!.disabled).toBe(false);

  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="setup-probe-warning"]') !== null, "fallback warning shown");

  expect(host.querySelector('[data-slot="setup-probe-warning"]')?.textContent).toContain(
    "Couldn't fetch models from this endpoint. Enter a model ID manually below."
  );
  expect(host.querySelector('[data-slot="setup-probe-warning"]')?.textContent).toContain("404 Not Found");
  expect(findButton(host, "Fetch available models")).toBeUndefined();
  const modelInput = host.querySelector<HTMLInputElement>("#setup-default-model")!;
  expect(modelInput).not.toBeNull();
  await typeInto(modelInput, "custom-model-v1");
  expect(findButton(host, "Save & continue")!.disabled).toBe(false);

  // Pressing Enter in the manual model input submits and advances to Step 2.
  await pressEnter(modelInput);
  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "Enter saved manual model");
});

test("when /models returns 401/403, surfaces an authentication error on the API key without falling back to manual mode", async () => {
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      return jsonResponse({
        ok: true,
        providerType: "openai",
        source: "configured",
        models: [],
        failure: { httpStatus: 401, message: "401 Unauthorized: invalid x-api-key" }
      });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  expect(findButton(host, "Fetch available models")).toBeUndefined();

  const keyInput = host.querySelector<HTMLInputElement>("#setup-api-key")!;
  await typeInto(keyInput, "sk-bad-key");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="inline-error"]') !== null, "auth error shown");

  expect(host.querySelector('[data-slot="setup-probe-warning"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="inline-error"]')?.textContent).toContain(
    "Authentication failed — check your API key."
  );
  expect(host.querySelector('[data-slot="inline-error"]')?.textContent).toContain(
    "401 Unauthorized: invalid x-api-key"
  );
  expect(keyInput.getAttribute("aria-invalid")).toBe("true");
  expect(findButton(host, "Fetch models")).toBeDefined();

  // Editing the key clears the auth error and invalid marker.
  await typeInto(keyInput, "sk-fixed-key");
  expect(host.querySelector('[data-slot="inline-error"]') === null).toBe(true);
  expect(keyInput.getAttribute("aria-invalid")).toBeNull();
});

test("Fetch models pre-selects a capable primary model rather than a small-tier fallback", async () => {
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (body.type === "openai") {
        return jsonResponse({
          ok: true,
          providerType: "openai",
          source: "live",
          listedCount: 2,
          models: [
            { id: "gpt-4.1-mini", input: ["text", "image"] },
            { id: "gpt-4.1", input: ["text", "image"] }
          ]
        });
      }
      return jsonResponse({
        ok: true,
        providerType: "google",
        source: "live",
        listedCount: 2,
        models: [
          { id: "gemini-2.5-flash", input: ["text", "image"] },
          { id: "gemini-2.5-pro", input: ["text", "image"] }
        ]
      });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-openai");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('button[aria-label="Default model"]') !== null, "openai picker opened");
  expect(host.querySelector('button[aria-label="Default model"]')?.textContent).toContain("gpt-4.1");
  expect(host.querySelector('button[aria-label="Default model"]')?.textContent).not.toContain("gpt-4.1-mini");

  await act(async () => { findButton(host, "Google")!.click(); });
  await settle();
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-google");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('button[aria-label="Default model"]') !== null, "google picker opened");
  expect(host.querySelector('button[aria-label="Default model"]')?.textContent).toContain("gemini-2.5-pro");
});

test("ChatGPT plan sign-in creates a prv_ provider first, populates plan models, and updates it on Save", async () => {
  const createdBodies: Array<Record<string, any>> = [];
  const updatedBodies: Array<{ url: string; body: Record<string, any> }> = [];
  let modelsSaved = false;

  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(modelsSaved ? MODELS_READY_STATUS : FIRST_RUN_STATUS);
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      createdBodies.push(body);
      const cfg = makeConfig({
        prv_codex1: { name: body.name, type: "codex", baseURL: "", models: [], apiKeyConfigured: false }
      });
      return jsonResponse({ ok: true, id: "prv_codex1", provider: cfg.models.providers.prv_codex1, config: cfg });
    }
    if (url === api.settingsProvider("prv_codex1") && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      updatedBodies.push({ url, body });
      modelsSaved = true;
      const cfg = makeConfig(
        {
          prv_codex1: {
            name: body.name,
            type: "codex",
            baseURL: "",
            models: body.models,
            auth: { status: "authenticated" },
            apiKeyConfigured: false
          }
        },
        `prv_codex1/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_codex1", provider: cfg.models.providers.prv_codex1, config: cfg });
    }
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.codexAuthStart) {
      return jsonResponse({ ok: true, opened: true, url: "https://auth.openai.com/x", requestId: "req1" });
    }
    if (url.includes("req1")) {
      return jsonResponse({
        ok: true,
        status: "authenticated",
        providerName: "prv_codex1",
        email: "a@example.com",
        accountId: "acct",
        models: ["gpt-5.5", "gpt-5.4"]
      });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector('[role="tablist"]') !== null, "step 1 form loaded");
  await act(async () => { findTab(host, "ChatGPT plan")!.click(); });
  await settle();

  fakeClock();
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  await act(async () => { findButton(host, "Continue with ChatGPT")!.click(); await flush(); });
  await act(async () => { jest.advanceTimersByTime(1700); await flush(); });
  realClock();
  await settle(15);

  expect(createdBodies).toEqual([{ name: "ChatGPT", type: "codex", models: [], serviceTier: "" }]);
  expect(host.querySelector('[data-slot="setup-notice"]')?.textContent).toContain("Signed in with ChatGPT");
  expect(document.querySelector("[cmdk-input]") === null).toBe(true);
  expect(host.querySelector('button[aria-label="Default model"]')?.textContent).toContain("gpt-5.5");

  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "advanced to step 2");

  expect(updatedBodies).toHaveLength(1);
  expect(updatedBodies[0]!.body.models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.5", "gpt-5.4"]);
});

test("ChatGPT Use link completes via pasted callback URL and editing Display name keeps the pending sign-in active", async () => {
  const startBodies: Array<Record<string, unknown>> = [];
  const completeBodies: Array<Record<string, unknown>> = [];
  const cancelBodies: Array<Record<string, unknown>> = [];

  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviders && init?.method === "POST") {
      const cfg = makeConfig({
        prv_codex2: { name: "ChatGPT", type: "codex", baseURL: "", models: [], apiKeyConfigured: false }
      });
      return jsonResponse({ ok: true, id: "prv_codex2", provider: cfg.models.providers.prv_codex2, config: cfg });
    }
    if (url === api.codexAuthStart) {
      startBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return jsonResponse({ ok: true, status: "pending", opened: false, url: "https://auth.openai.com/setup-link", requestId: "req_setup" });
    }
    if (url === api.codexAuthCancel) {
      cancelBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return jsonResponse({ ok: true, cancelled: true });
    }
    if (url === api.codexAuthComplete) {
      completeBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return jsonResponse({
        ok: true,
        status: "authenticated",
        providerName: "prv_codex2",
        email: "setup@example.test",
        accountId: "acct_setup",
        models: ["gpt-5.5"]
      });
    }
    if (url.includes("req_setup")) {
      return jsonResponse({ ok: true, status: "pending", providerName: "prv_codex2", startedAt: "2026-12-08T00:00:00.000Z" });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector('[role="tablist"]') !== null, "step 1 form loaded");
  await act(async () => { findTab(host, "ChatGPT plan")!.click(); });
  await settle();

  await act(async () => { findButton(host, "Use link")!.click(); });
  await settle(10);
  expect(startBodies).toEqual([{ providerName: "prv_codex2", openBrowser: false }]);
  expect(host.querySelector('[data-slot="codex-auth-url"]')?.textContent).toBe("https://auth.openai.com/setup-link");

  // Renaming the free display name does NOT cancel the pending OAuth session because providerId is immutable.
  await act(async () => { findButton(host, "Advanced")!.click(); });
  await settle();
  await typeInto(host.querySelector<HTMLInputElement>("#setup-provider-alias")!, "Work ChatGPT");
  await settle(5);
  expect(cancelBodies).toHaveLength(0);
  expect(host.querySelector('[data-slot="codex-pending-panel"]') !== null).toBe(true);

  const input = host.querySelector<HTMLInputElement>('[data-slot="codex-callback-input"]')!;
  await act(async () => { typeInto(input, "http://127.0.0.1:1455/auth/callback?code=setup-code&state=req_setup.s"); });
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="codex-callback-submit"]')!.click(); });
  await settle(15);

  expect(completeBodies).toEqual([{ requestId: "req_setup", callbackUrl: "http://127.0.0.1:1455/auth/callback?code=setup-code&state=req_setup.s" }]);
  expect(host.querySelector('[data-slot="codex-pending-panel"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="setup-notice"]')?.textContent).toContain("Signed in with ChatGPT");
});

test("when a setup status refresh fails after saving a model, Retry stays visible and recovers into chat", async () => {
  let statusCalls = 0;
  let savedName: string | null = null;
  let modelsSaved = false;
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) {
      statusCalls += 1;
      if (statusCalls === 1) return jsonResponse(FIRST_RUN_STATUS);
      if (statusCalls === 2) return jsonResponse({ error: "temporary 502" }, 502);
      return jsonResponse(MODELS_READY_STATUS);
    }
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      modelsSaved = true;
      const cfg = makeConfig(
        {
          prv_oai2: {
            name: body.name,
            type: "openai",
            baseURL: body.baseURL,
            models: body.models,
            apiKeyConfigured: true
          }
        },
        `prv_oai2/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_oai2", provider: cfg.models.providers.prv_oai2, config: cfg });
    }
    if (url === api.settingsConfig && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (body.agent?.personalAgentName) {
        savedName = body.agent.personalAgentName;
        return jsonResponse({ ok: true, agent: { personalAgentName: savedName } });
      }
    }
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url.endsWith("/api/agents/personal")) {
      return jsonResponse({ agent: agentDto(savedName ? { name: savedName, named: true } : {}) });
    }
    if (url.includes("/api/agents/threads/thr_g/commands")) return jsonResponse({ commands: [] });
    if (url.includes("/api/agents/threads/thr_g/tasks")) return jsonResponse({ tasks: [] });
    if (url.includes("/api/agents/threads/thr_g")) {
      return jsonResponse({ thread: { id: "thr_g" }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-ant");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-default-model")!, "claude-sonnet-4-5");
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => modelsSaved && (host.textContent ?? "").includes("What should I be called?"), "step 2 reached");

  const err = host.querySelector('[data-slot="inline-error"]');
  expect(err?.textContent).toContain("Couldn't refresh the setup check.");
  const retryBtn = findButton(err!, "Retry");
  expect(retryBtn).toBeDefined();

  await act(async () => { retryBtn!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="inline-error"]') === null, "refresh recovered");
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="personal-agent-start"]')!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="chat-starters"]') !== null, "entered chat");
});

test("navigating Back from Step 2 to Step 1 and returning preserves the Step 2 name and project draft", async () => {
  let modelsSaved = false;
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(modelsSaved ? MODELS_READY_STATUS : FIRST_RUN_STATUS);
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      modelsSaved = true;
      const cfg = makeConfig(
        {
          prv_oai3: {
            name: body.name,
            type: "openai",
            baseURL: body.baseURL,
            models: body.models,
            apiKeyConfigured: true
          }
        },
        `prv_oai3/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_oai3", provider: cfg.models.providers.prv_oai3, config: cfg });
    }
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-ant");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-default-model")!, "claude-sonnet-4-5");
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "step 2 reached");

  await typeInto(host.querySelector<HTMLInputElement>("#personal-agent-name")!, "Friday");
  await act(async () => { findButton(host, "+ Add folder")!.click(); });
  await settle();
  await typeInto(host.querySelector<HTMLInputElement>("#onboarding-project-name")!, "Alpha");
  await typeInto(host.querySelector<HTMLInputElement>("#onboarding-project-dir")!, "/tmp/alpha");

  await act(async () => { findButton(host, "Back")!.click(); });
  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "back on step 1");
  await act(async () => { findButton(host, "Personal agent")!.click(); });
  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "returned to step 2");

  expect(host.querySelector<HTMLInputElement>("#personal-agent-name")?.value).toBe("Friday");
  expect(host.querySelector<HTMLInputElement>("#onboarding-project-name")?.value).toBe("Alpha");
  expect(host.querySelector<HTMLInputElement>("#onboarding-project-dir")?.value).toBe("/tmp/alpha");
});

test("background settings refresh during an active Fetch models probe keeps the probed connection and model intact", async () => {
  let baseURL = "https://endpoint-a.example/v1";
  let resolveProbe!: (res: Response) => void;
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) {
      return jsonResponse(
        makeConfig({
          prv_test: {
            name: "Test provider",
            type: "custom",
            apiKeyConfigured: true,
            baseURL,
            models: []
          }
        })
      );
    }
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      return new Promise<Response>((resolve) => { resolveProbe = resolve; });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector<HTMLInputElement>("#setup-base-url")?.value === "https://endpoint-a.example/v1", "step 1 loaded");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settle();

  baseURL = "https://endpoint-b.example/v1";
  await act(async () => {
    window.dispatchEvent(new CustomEvent("mandate:settings-changed", { detail: { reason: "provider-updated" } }));
  });
  await settle(10);
  expect(host.querySelector<HTMLInputElement>("#setup-base-url")?.value).toBe("https://endpoint-a.example/v1");

  await act(async () => {
    resolveProbe(jsonResponse({
      ok: true,
      providerType: "custom",
      source: "live",
      listedCount: 1,
      models: [{ id: "endpoint-a-model", input: ["text"] }]
    }));
  });
  await settleUntil(() => (host.textContent ?? "").includes("Connected"), "probe applied to endpoint A");
  expect(host.querySelector<HTMLInputElement>("#setup-base-url")?.value).toBe("https://endpoint-a.example/v1");

  await act(async () => {
    window.dispatchEvent(new CustomEvent("mandate:settings-changed", { detail: { reason: "config" } }));
  });
  await settle(10);
  expect(host.textContent).toContain("endpoint-a-model");
});

test("Step 1 Advanced proxy wires into Fetch models, provider create, ChatGPT plan sign-in, and stays hidden on ACP", async () => {
  const probeBodies: Array<Record<string, unknown>> = [];
  const createBodies: Array<Record<string, unknown>> = [];
  let modelsSaved = false;

  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(modelsSaved ? MODELS_READY_STATUS : FIRST_RUN_STATUS);
    if (url === api.settingsConfig && (!init?.method || init.method === "GET")) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      probeBodies.push(JSON.parse(String(init.body)));
      return jsonResponse({
        ok: true,
        providerType: "openai",
        source: "live",
        listedCount: 1,
        models: [{ id: "gpt-4.1", input: ["text", "image"] }]
      });
    }
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      createBodies.push(body);
      const id = body.type === "codex" ? "prv_codex1" : "prv_ant1";
      if (body.type !== "codex") modelsSaved = true;
      const cfg = makeConfig({
        [id]: {
          name: body.name,
          type: body.type,
          baseURL: body.baseURL ?? "",
          proxy: body.proxy,
          proxyAuthConfigured: typeof body.proxy === "string" && body.proxy.includes("@"),
          models: body.models ?? [],
          apiKeyConfigured: body.type !== "codex"
        }
      });
      return jsonResponse({ ok: true, id, provider: cfg.models.providers[id], config: cfg });
    }
    if (url === api.settingsConfig && init?.method === "POST") {
      return jsonResponse(makeConfig({}, "prv_ant1/claude-sonnet-4-5"));
    }
    if (url === api.codexAuthStart && init?.method === "POST") {
      return jsonResponse({
        ok: true,
        status: "pending",
        opened: false,
        requestId: "req_setup_codex",
        url: "https://auth.openai.com/setup"
      });
    }
    if (url === api.codexAuthCancel && init?.method === "POST") {
      return jsonResponse({ ok: true, cancelled: true });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");

  // ACP tab hides proxy controls even when Advanced is opened.
  await act(async () => { findTab(host, "Local CLI (ACP)")!.click(); });
  await settle();
  await act(async () => { findButton(host, "Advanced")!.click(); });
  await settle();
  expect(host.querySelector('[aria-label="Proxy mode"]') === null).toBe(true);
  expect(host.querySelector("#setup-acp-env") !== null).toBe(true);

  const chooseProxyMode = async (optionLabel: string) => {
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Proxy mode"]')!;
    expect(trigger !== null).toBe(true);
    await act(async () => {
      trigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      trigger.click();
    });
    await settle();
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => el.textContent?.trim() === optionLabel
    );
    if (!option) throw new Error(`Proxy option not found: ${optionLabel}`);
    await act(async () => { option.click(); });
    await settle();
  };

  // ChatGPT plan tab: set Direct proxy in Advanced and click Use link -> createProvider receives proxy: "direct".
  await act(async () => { findTab(host, "ChatGPT plan")!.click(); });
  await settle();
  await chooseProxyMode("Direct (no proxy)");
  await act(async () => { findButton(host, "Use link")!.click(); });
  await settleUntil(() => createBodies.length === 1, "codex provider created");
  expect(createBodies[0]).toMatchObject({ type: "codex", proxy: "direct" });

  // API key tab: set Custom SOCKS5 proxy -> Fetch models and Save both send proxy.
  await act(async () => { findTab(host, "API key")!.click(); });
  await settle();
  typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-ant-proxy");
  await chooseProxyMode("Custom proxy");
  typeInto(host.querySelector<HTMLInputElement>("#setup-proxy-url")!, "socks5://127.0.0.1:1080");
  await settle();

  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => probeBodies.length === 1, "probe sent");
  expect(probeBodies[0]).toMatchObject({ type: "openai", proxy: "socks5://127.0.0.1:1080" });

  await settleUntil(() => (host.textContent ?? "").includes("Connected"), "models loaded");
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => createBodies.length === 2, "api provider created");
  expect(createBodies[1]).toMatchObject({ type: "openai", proxy: "socks5://127.0.0.1:1080" });
});

test("Custom API defaults to Chat Completions protocol and lets users switch without clearing fetched models", async () => {
  const createdBodies: Array<Record<string, any>> = [];
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      return jsonResponse({
        ok: true,
        providerType: "custom",
        source: "live",
        listedCount: 2,
        models: [
          { id: "deepseek-chat", input: ["text"] },
          { id: "deepseek-reasoner", input: ["text"], supportsReasoning: true }
        ]
      });
    }
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      createdBodies.push(body);
      const cfg = makeConfig(
        { prv_gw1: { name: body.name, type: "custom", baseURL: body.baseURL, models: body.models, apiKeyConfigured: true } },
        `prv_gw1/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_gw1", provider: cfg.models.providers.prv_gw1, config: cfg });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  await act(async () => { findButton(host, "Custom API")!.click(); });
  await settle();

  const chatRadio = host.querySelector<HTMLButtonElement>('[role="radiogroup"][aria-label="API protocol"] [role="radio"]');
  expect(chatRadio?.getAttribute("aria-checked")).toBe("true");
  expect(chatRadio?.textContent).toContain("Chat Completions");

  await typeInto(host.querySelector<HTMLInputElement>("#setup-base-url")!, "https://api.example.com/v1");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-custom-key");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('button[aria-label="Default model"]') !== null, "custom models loaded");

  // Switching protocol keeps fetched models intact.
  const messagesRadio = [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="API protocol"] [role="radio"]')].find((b) =>
    b.textContent?.includes("Messages")
  )!;
  await act(async () => { messagesRadio.click(); });
  await settle();
  expect(host.querySelector('button[aria-label="Default model"]') !== null).toBe(true);

  // Switch back to default Chat Completions and save -> model persists protocol: "chat".
  await act(async () => { chatRadio!.click(); });
  await settle();
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => createdBodies.length === 1, "provider created");
  expect(createdBodies[0]?.models).toEqual([{ id: "deepseek-chat", input: ["text"], protocol: "chat" }]);
});

test("network probe failure offers Configure proxy which expands Advanced and switches to Custom proxy", async () => {
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      return jsonResponse({
        ok: true,
        providerType: "openai",
        source: "configured",
        models: [],
        failure: { message: "fetch failed: ETIMEDOUT" }
      });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-ant-timeout");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="setup-probe-warning"]') !== null, "timeout warning shown");

  const cfgBtn = findButton(host, "Configure proxy");
  expect(cfgBtn).toBeDefined();
  expect(host.querySelector("#setup-proxy-url") === null).toBe(true);

  await act(async () => { cfgBtn!.click(); });
  await settle();
  expect(host.querySelector("#setup-proxy-url") !== null).toBe(true);

  // Entering an invalid proxy, collapsing Advanced, and clicking Fetch models auto-reopens Advanced with aria-invalid.
  await typeInto(host.querySelector<HTMLInputElement>("#setup-proxy-url")!, "ftp://bad-proxy");
  await act(async () => { findButton(host, "Advanced")!.click(); });
  await settle();
  expect(host.querySelector("#setup-proxy-url") === null).toBe(true);

  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settle();
  expect(host.querySelector("#setup-proxy-url") !== null).toBe(true);
  expect(host.querySelector("#setup-proxy-url")?.getAttribute("aria-invalid")).toBe("true");
});

test("ChatGPT onboarding awaits pending delete before retry and preserves provider on OAuth failure", async () => {
  let createSeq = 0;
  const startedProviders: string[] = [];
  const deletedIds: string[] = [];
  let releaseDelete: (() => void) | null = null;
  let savedConfig = makeConfig();

  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(savedConfig);
    if (url === api.settingsProviders && init?.method === "POST") {
      const id = `prv_codex_r${++createSeq}`;
      savedConfig = makeConfig({
        [id]: { name: "ChatGPT", type: "codex", baseURL: "", models: [], apiKeyConfigured: false }
      });
      return jsonResponse({ ok: true, id, provider: savedConfig.models.providers[id], config: savedConfig });
    }
    if (url.startsWith(`${api.settingsProviders}/`) && init?.method === "DELETE") {
      const id = url.slice(`${api.settingsProviders}/`.length);
      deletedIds.push(id);
      return new Promise((resolve) => {
        releaseDelete = () => {
          savedConfig = makeConfig();
          resolve(jsonResponse({ ok: true, id, config: savedConfig }));
        };
      });
    }
    if (url === api.codexAuthStart && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      startedProviders.push(body.providerName);
      return jsonResponse({
        ok: true,
        opened: false,
        url: `https://auth.openai.com/${body.providerName}`,
        requestId: `req_${startedProviders.length}`
      });
    }
    if (url === api.codexAuthCancel && init?.method === "POST") {
      return jsonResponse({ ok: true, cancelled: true });
    }
    if (url === api.codexAuthComplete && init?.method === "POST") {
      return jsonResponse({ ok: true, status: "failed", error: "Plan access was declined." });
    }
    if (url.includes("/api/settings/codex-auth/status")) {
      return jsonResponse({ ok: true, status: "pending" });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector('[role="tablist"]') !== null, "step 1 loaded");
  await act(async () => { findTab(host, "ChatGPT plan")!.click(); });
  await settle();

  // Start attempt #1 -> Cancel starts a delayed DELETE; immediately clicking retry must await DELETE and create a fresh provider #2.
  await act(async () => { findButton(host, "Continue with ChatGPT")!.click(); });
  await settleUntil(() => startedProviders.length === 1, "first sign-in started");
  await act(async () => { findButton(host, "Cancel")!.click(); });
  await settleUntil(() => releaseDelete !== null, "delete started");

  await act(async () => { findButton(host, "Continue with ChatGPT")!.click(); });
  await settle();
  // Retry has not started against the provider currently being deleted.
  expect(startedProviders).toEqual(["prv_codex_r1"]);

  await act(async () => { releaseDelete!(); });
  await settleUntil(() => startedProviders.length === 2, "second sign-in started after delete finished");
  expect(startedProviders).toEqual(["prv_codex_r1", "prv_codex_r2"]);
  expect(host.querySelector('[data-slot="codex-pending-panel"]') !== null).toBe(true);

  // If OAuth fails (e.g. declined plan), keep prv_codex_r2 so registration/planDeclined state is preserved for retry.
  await typeInto(host.querySelector<HTMLInputElement>('[data-slot="codex-callback-input"]')!, "http://127.0.0.1:1455/auth/callback?code=x&state=y");
  await act(async () => { findButton(host, "Complete")!.click(); });
  await settleUntil(() => (host.textContent ?? "").includes("ChatGPT sign-in didn't finish."), "failure shown");

  expect(deletedIds).toEqual(["prv_codex_r1"]);
});

test("fresh onboarding preserves an existing Page panel preference, and missing tmux moves TmuxBanner into agent-chat with non-project starters", async () => {
  window.localStorage.setItem("mandate.agent-page.v1", JSON.stringify({ open: true, maximized: false, ratio: 0.5 }));
  let savedName: string | null = null;
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) {
      return jsonResponse({
        ...MODELS_READY_STATUS,
        terminal: { error: "tmux not found", ready: false }
      });
    }
    if (url === api.settingsConfig && init?.method === "POST") {
      savedName = JSON.parse(String(init.body)).agent.personalAgentName;
      return jsonResponse({ ok: true, agent: { personalAgentName: savedName } });
    }
    if (url.endsWith("/api/agents/personal")) {
      return jsonResponse({ agent: agentDto(savedName ? { name: savedName, named: true } : {}) });
    }
    if (url.includes("/api/agents/threads/thr_g")) {
      return jsonResponse({ thread: { id: "thr_g" }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "step 2 ready");
  await typeInto(host.querySelector<HTMLInputElement>("#personal-agent-name")!, "Nova");
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="personal-agent-start"]')!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="chat-starters"]') !== null, "entered chat");

  // Stored user preference for the Page panel is respected.
  expect(useAgentPageUi.getState().open).toBe(true);
  // TmuxBanner lives inside the chat column (below the chat header, not above PageSplit).
  const chatPane = host.querySelector('[data-slot="agent-chat"]');
  expect(chatPane?.querySelector('[data-slot="tmux-missing-banner"]') !== null).toBe(true);
  // Without tmux, starters omit "Add a project" and offer "Take a note" instead.
  const startersText = host.querySelector('[data-slot="chat-starters"]')?.textContent ?? "";
  expect(startersText).not.toContain("Add a project");
  expect(startersText).toContain("Track a task");
  expect(startersText).toContain("Take a note");
  expect(startersText).toContain("See what you can do");
});

test("Step 1 API key reveal toggle resets on provider switch, and Enter in Org ID or Base URL fetches models", async () => {
  const probeBodies: Array<Record<string, unknown>> = [];
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      probeBodies.push(JSON.parse(String(init.body)));
      return jsonResponse({
        ok: true,
        providerType: "openai",
        source: "live",
        listedCount: 1,
        models: [{ id: "gpt-5.4", input: ["text", "image"] }]
      });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  const keyInput = host.querySelector<HTMLInputElement>("#setup-api-key")!;
  expect(keyInput.type).toBe("password");
  const toggleBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Show API key"]')!;
  expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
  await act(async () => { toggleBtn.click(); });
  await settle();
  expect(host.querySelector<HTMLInputElement>("#setup-api-key")!.type).toBe("text");
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="Hide API key"]')!.getAttribute("aria-pressed")).toBe("true");

  // Switching provider resets the API key input back to hidden, and switching back stays hidden.
  await act(async () => { findButton(host, "Kilo Gateway")!.click(); });
  await settle();
  expect(host.querySelector<HTMLInputElement>("#setup-api-key")!.type).toBe("password");
  await act(async () => { findButton(host, "OpenAI API")!.click(); });
  await settle();
  expect(host.querySelector<HTMLInputElement>("#setup-api-key")!.type).toBe("password");
  await act(async () => { findButton(host, "Kilo Gateway")!.click(); });
  await settle();
  expect(host.querySelector<HTMLInputElement>("#setup-api-key")!.type).toBe("password");

  // Paste key, press Enter in Org ID, then open Advanced and press Enter in Base URL to trigger Fetch models.
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-kilo-test");
  const orgInput = host.querySelector<HTMLInputElement>("#setup-org-id")!;
  await typeInto(orgInput, "org_123");
  await pressEnter(orgInput);
  await settleUntil(() => probeBodies.length === 1, "org id Enter triggered fetch");
  expect(probeBodies[0]).toMatchObject({ type: "kilo", apiKey: "sk-kilo-test", organizationId: "org_123" });

  await act(async () => { findButton(host, "Advanced")!.click(); });
  await settle();
  const baseUrlInput = host.querySelector<HTMLInputElement>("#setup-base-url")!;
  await typeInto(baseUrlInput, "https://proxy.example.com/v1");
  await pressEnter(baseUrlInput);
  await settleUntil(() => probeBodies.length === 2, "base URL Enter triggered fetch");
  expect(probeBodies[1]).toMatchObject({ type: "kilo", baseURL: "https://proxy.example.com/v1" });
});

test("Step 2 submits on Enter in project fields, surfaces partial-project errors on Enter, and keeps 2-step stepper across reload", async () => {
  window.sessionStorage.setItem(SESSION_KEY, "true");
  const projectPosts: Array<Record<string, unknown>> = [];
  const savedNames: string[] = [];
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(MODELS_READY_STATUS);
    if (url === api.settingsConfig && init?.method === "POST") {
      const nextName = String(JSON.parse(String(init.body)).agent.personalAgentName);
      savedNames.push(nextName);
      return jsonResponse({ ok: true, agent: { personalAgentName: nextName } });
    }
    if (url === api.projects && init?.method === "POST") {
      projectPosts.push(JSON.parse(String(init.body)));
      return jsonResponse({ id: "prj_1", name: "App", workingDir: "/tmp/app", isGit: false, gitRemote: null });
    }
    if (url.endsWith("/api/agents/personal")) {
      const currentName = savedNames.at(-1);
      return jsonResponse({ agent: agentDto(currentName ? { name: currentName, named: true } : {}) });
    }
    if (url.includes("/api/agents/threads/thr_g")) {
      return jsonResponse({ thread: { id: "thr_g" }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "step 2 loaded");
  // Active first-run session preserves the 2-step stepper and Back button across reload.
  expect(host.querySelector('nav[aria-label="Setup steps"]') !== null).toBe(true);
  expect(findButton(host, "Back")).toBeDefined();

  // Open optional project card, leave Folder empty, and press Enter in agent name: validation error surfaces.
  await act(async () => { findButton(host, "+ Add folder")!.click(); });
  await settle();
  await typeInto(host.querySelector<HTMLInputElement>("#onboarding-project-name")!, "App");
  await pressEnter(host.querySelector<HTMLInputElement>("#personal-agent-name")!);
  await settle();
  expect(host.textContent).toContain("Enter both a project name and working directory, or hide the optional project section.");
  expect(savedNames).toEqual([]);

  // Fill folder and press Enter directly in the folder field: submits project + agent name.
  const dirInput = host.querySelector<HTMLInputElement>("#onboarding-project-dir")!;
  await typeInto(dirInput, "/tmp/app");
  await pressEnter(dirInput);
  await settleUntil(() => savedNames.length > 0, "submitted via Enter in project dir");
  expect(projectPosts).toEqual([{ name: "App", workingDir: "/tmp/app" }]);
  expect(savedNames).toEqual(["Mandate"]);
});
