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
});

afterEach(() => {
  runCleanups();
  window.sessionStorage.removeItem(SESSION_KEY);
  usePersonalAgentStore.setState({ agent: null, handoffs: new Map() });
  useProjectsStore.setState({ projects: [] });
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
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
        providerType: "anthropic",
        source: "live",
        listedCount: 2,
        models: [
          { id: "claude-sonnet-4-5", input: ["text", "image"] },
          { id: "claude-opus-4-5", input: ["text", "image"] }
        ]
      });
    }
    if (url === api.settingsProviders && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      createdProviderBodies.push(body);
      modelsSaved = true;
      const cfg = makeConfig(
        {
          prv_ant1: {
            name: body.name,
            type: "anthropic",
            baseURL: body.baseURL,
            models: body.models,
            apiKeyConfigured: true
          }
        },
        `prv_ant1/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_ant1", provider: cfg.models.providers.prv_ant1, config: cfg });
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
  await typeInto(keyInput, "sk-ant-test");
  expect(findButton(host, "Fetch models")!.disabled).toBe(false);
  await pressEnter(keyInput);
  await settleUntil(() => document.querySelector("[cmdk-input]") !== null, "model dropdown opened");

  expect(probeBodies).toEqual([
    { type: "anthropic", baseURL: "https://api.anthropic.com/v1", apiKey: "sk-ant-test" }
  ]);
  expect(host.querySelector('[data-slot="setup-notice"]')?.textContent).toContain("Connected — loaded 2 models from Anthropic.");

  // Pick claude-opus-4-5 from the live dropdown.
  const opusItem = [...document.querySelectorAll("[cmdk-item]")].find((el) =>
    el.textContent?.includes("claude-opus-4-5")
  ) as HTMLElement;
  expect(opusItem).toBeDefined();
  await act(async () => { opusItem.click(); });
  await settle();

  // Set a free Display name (with spaces and Unicode) inside Advanced.
  await act(async () => { findButton(host, "Advanced")!.click(); });
  await settle();
  await typeInto(host.querySelector<HTMLInputElement>("#setup-provider-alias")!, "Team Claude Café");

  // Save & continue creates the prv_* provider and moves to compact Step 2.
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => (host.textContent ?? "").includes("What should I be called?"), "advanced to step 2");
  expect(createdProviderBodies).toHaveLength(1);
  expect(createdProviderBodies[0]).toMatchObject({
    name: "Team Claude Café",
    type: "anthropic",
    apiKey: "sk-ant-test",
    models: [{ id: "claude-opus-4-5", input: ["text", "image"] }]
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
});

test("Local CLI (ACP) tab probes models, saves ACP provider as default, and falls back to manual model ID when CLI probe fails", async () => {
  let modelsSaved = false;
  let shouldFailProbe = false;
  const probeBodies: Array<Record<string, any>> = [];
  const createdProviderBodies: Array<Record<string, any>> = [];

  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(modelsSaved ? MODELS_READY_STATUS : FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      probeBodies.push(body);
      if (shouldFailProbe) {
        return jsonResponse({
          ok: true,
          providerType: "acp",
          source: "configured",
          models: [],
          failure: { message: "command not found: grok" }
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

  // Failure path first: switch to Grok CLI and verify manual fallback warning.
  shouldFailProbe = true;
  await act(async () => { findButton(host, "Grok CLI")!.click(); });
  await settle();
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="setup-probe-warning"]') !== null, "ACP probe warning shown");
  expect(host.querySelector('[data-slot="setup-probe-warning"]')?.textContent).toContain("Couldn't probe models from this CLI");
  expect(host.querySelector<HTMLInputElement>("#setup-default-model") !== null).toBe(true);

  // Success path: switch to Antigravity, probe live models, pre-select gemini-2.5-pro, and save directly into Step 2.
  shouldFailProbe = false;
  await act(async () => { findButton(host, "Antigravity")!.click(); });
  await settle();
  expect(host.querySelector<HTMLInputElement>("#setup-acp-command")?.value).toBe("agy");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('button[aria-label="Default model"]') !== null, "ACP picker opened");
  expect(host.querySelector('button[aria-label="Default model"]')?.textContent).toContain("gemini-2.5-pro");
  expect(probeBodies[1]).toMatchObject({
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
        providerType: "openai-compatible",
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
            type: "openai-compatible",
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
  await act(async () => { findButton(host, "OpenAI compatible")!.click(); });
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
        providerType: "anthropic",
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
      if (body.type === "anthropic") {
        return jsonResponse({
          ok: true,
          providerType: "anthropic",
          source: "live",
          listedCount: 2,
          models: [
            { id: "claude-haiku-4-5", input: ["text", "image"] },
            { id: "claude-sonnet-4-5", input: ["text", "image"] }
          ]
        });
      }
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
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-ant");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('button[aria-label="Default model"]') !== null, "anthropic picker opened");
  expect(host.querySelector('button[aria-label="Default model"]')?.textContent).toContain("claude-sonnet-4-5");

  await act(async () => { findButton(host, "OpenAI API")!.click(); });
  await settle();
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
  expect(document.querySelector("[cmdk-input]")).not.toBeNull();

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

test("switching away from ChatGPT plan cancels pending sign-in and ignores stale poll completion", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const pollTimers: Array<() => void> = [];
  const cancelBodies: Array<Record<string, unknown>> = [];
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 1500) {
      pollTimers.push(() => cb(...args));
      return pollTimers.length as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(cb, ms, ...args);
  }) as typeof setTimeout;

  try {
    const host = await renderOnboarding(({ url, init }) => {
      if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
      if (url === api.settingsConfig) return jsonResponse(makeConfig());
      if (url === api.settingsProviders && init?.method === "POST") {
        const cfg = makeConfig({
          prv_codex3: { name: "ChatGPT", type: "codex", baseURL: "", models: [], apiKeyConfigured: false }
        });
        return jsonResponse({ ok: true, id: "prv_codex3", provider: cfg.models.providers.prv_codex3, config: cfg });
      }
      if (url === api.codexAuthStart) {
        return jsonResponse({ ok: true, status: "pending", opened: false, url: "https://auth.openai.com/switch-race", requestId: "req_switch" });
      }
      if (url === api.codexAuthCancel) {
        cancelBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return jsonResponse({ ok: true, cancelled: false, status: { status: "pending", providerName: "prv_codex3", startedAt: "2026-12-08T00:00:00.000Z" } });
      }
      if (url.includes("req_switch")) {
        return jsonResponse({
          ok: true,
          status: "authenticated",
          providerName: "prv_codex3",
          email: "switch@example.test",
          accountId: "acct_switch",
          models: ["gpt-5.5"]
        });
      }
      return jsonResponse({});
    });

    await settleUntil(() => host.querySelector('[role="tablist"]') !== null, "step 1 form loaded");
    await act(async () => { findTab(host, "ChatGPT plan")!.click(); });
    await settle();

    await act(async () => { findButton(host, "Use link")!.click(); });
    await settle(10);

    // User switches back to API key tab while ChatGPT callback exchange is already in flight.
    await act(async () => { findTab(host, "API key")!.click(); });
    await settle(10);
    expect(cancelBodies).toEqual([{ requestId: "req_switch" }]);
    expect(host.querySelector('[data-slot="codex-pending-panel"]') === null).toBe(true);

    // Trigger the in-flight ChatGPT poll completion -> must NOT yank the form back to ChatGPT.
    expect(pollTimers.length).toBeGreaterThan(0);
    await act(async () => { pollTimers.shift()!(); });
    await settle(15);

    expect(findTab(host, "API key")?.getAttribute("aria-selected")).toBe("true");
    const anthropicRadio = findButton(host, "Anthropic")!;
    expect(anthropicRadio.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector("#setup-api-key") !== null).toBe(true);
    expect(host.querySelector('[data-slot="setup-notice"]') === null).toBe(true);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("missing tmux renders a non-blocking banner that clears on Re-check", async () => {
  let tmuxReady = false;
  const host = await renderOnboarding(({ url }) => {
    if (url === api.setupStatus) {
      return jsonResponse({
        ...MODELS_READY_STATUS,
        terminal: { error: "tmux not found", ready: tmuxReady }
      });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector('[data-slot="tmux-missing-banner"]') !== null, "tmux banner shown");
  expect(host.textContent).toContain("tmux isn't installed.");
  expect(host.textContent).toContain("brew install tmux");
  expect(host.textContent).toContain("sudo apt install tmux");
  expect(host.textContent).toContain("What should I be called?");
  expect(host.querySelector('[data-slot="onboarding-project-card"]')?.textContent).toContain(
    "Install tmux first to connect a project folder."
  );
  expect(findButton(host, "+ Add folder")).toBeUndefined();

  tmuxReady = true;
  await act(async () => { findButton(host, "Re-check")!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="tmux-missing-banner"]') === null, "tmux banner cleared");
  expect(findButton(host, "+ Add folder")).toBeDefined();
});

test("Step 2 optional project card creates the project, hints ~ expansion, and switches empty-chat starters to project-aware copy", async () => {
  const projectPosts: Array<Record<string, any>> = [];
  const namePosts: Array<Record<string, any>> = [];
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(MODELS_READY_STATUS);
    if (url === api.projects && init?.method === "POST") {
      projectPosts.push(JSON.parse(String(init.body)));
      return jsonResponse({
        id: "prj_1",
        name: "Demo",
        workingDir: "/Users/example/demo",
        isGit: true,
        gitRemote: null,
        tmuxSessionName: "md-demo",
        ownership: "app",
        sortOrder: 0,
        createdAt: "2026-11-30T00:00:00.000Z",
        updatedAt: "2026-11-30T00:00:00.000Z",
        archivedAt: null
      });
    }
    if (url === api.settingsConfig && init?.method === "POST") {
      namePosts.push(JSON.parse(String(init.body)));
      return jsonResponse({ ok: true, agent: { personalAgentName: "Mandate" } });
    }
    if (url.endsWith("/api/agents/personal")) {
      return jsonResponse({ agent: agentDto({ name: "Mandate", named: true }) });
    }
    if (url.includes("/api/agents/threads/thr_g/commands")) return jsonResponse({ commands: [] });
    if (url.includes("/api/agents/threads/thr_g/tasks")) return jsonResponse({ tasks: [] });
    if (url.includes("/api/agents/threads/thr_g")) {
      return jsonResponse({ thread: { id: "thr_g" }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null });
    }
    return jsonResponse({});
  });

  await settleUntil(() => (host.textContent ?? "").includes("What should I be called?"), "step 2 shown");
  await act(async () => { findButton(host, "+ Add folder")!.click(); });
  await settle();
  await typeInto(host.querySelector<HTMLInputElement>("#onboarding-project-name")!, "Demo");
  await typeInto(host.querySelector<HTMLInputElement>("#onboarding-project-dir")!, "~/demo");
  expect(host.textContent).toContain("~ expands to your home directory on the server.");

  const startBtn = host.querySelector<HTMLButtonElement>('[data-slot="personal-agent-start"]')!;
  expect(startBtn.textContent).toContain("Add project & start");
  await act(async () => { startBtn.click(); });
  await settleUntil(() => host.querySelector('[data-slot="chat-starters"]') !== null, "entered chat after adding project");

  expect(projectPosts[0]).toEqual({ name: "Demo", workingDir: "~/demo" });
  expect(namePosts[0]).toEqual({ agent: { personalAgentName: "Mandate" } });
  expect(host.querySelector('[data-slot="chat-starters"]')?.textContent).toContain("Inspect my project");
  expect(host.querySelector('[data-slot="chat-starters"]')?.textContent).not.toContain("Add a project");
});

test("changing connection details during or after a model probe invalidates stale results and catalog", async () => {
  let resolveProbe!: (res: Response) => void;
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.settingsProviderProbeModels && init?.method === "POST") {
      return new Promise<Response>((resolve) => { resolveProbe = resolve; });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector('[role="radiogroup"]') !== null, "step 1 loaded");
  await act(async () => { findButton(host, "OpenAI compatible")!.click(); });
  await settle();

  await typeInto(host.querySelector<HTMLInputElement>("#setup-base-url")!, "https://endpoint-a.example.com/v1");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-a");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settle();

  // User edits Base URL to endpoint B while endpoint A's probe is still in flight.
  await typeInto(host.querySelector<HTMLInputElement>("#setup-base-url")!, "https://endpoint-b.example.com/v1");

  // Endpoint A's late response lands: must be ignored.
  await act(async () => {
    resolveProbe(
      jsonResponse({
        ok: true,
        providerType: "openai-compatible",
        source: "live",
        listedCount: 1,
        models: [{ id: "endpoint-a-only", input: ["text"] }]
      })
    );
  });
  await settle(10);

  expect(host.querySelector('[data-slot="setup-notice"]') === null).toBe(true);
  expect(document.querySelector("[cmdk-input]") === null).toBe(true);
  expect(host.querySelector<HTMLInputElement>("#setup-default-model")?.value).toBe("");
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
          prv_ant2: {
            name: body.name,
            type: "anthropic",
            baseURL: body.baseURL,
            models: body.models,
            apiKeyConfigured: true
          }
        },
        `prv_ant2/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_ant2", provider: cfg.models.providers.prv_ant2, config: cfg });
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
          prv_ant3: {
            name: body.name,
            type: "anthropic",
            baseURL: body.baseURL,
            models: body.models,
            apiKeyConfigured: true
          }
        },
        `prv_ant3/${body.models[0].id}`
      );
      return jsonResponse({ ok: true, id: "prv_ant3", provider: cfg.models.providers.prv_ant3, config: cfg });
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

test("creating a provider in Settings during setup advances onboarding from Step 1 to Step 2 automatically", async () => {
  let modelsReady = false;
  const host = await renderOnboarding(({ url }) => {
    if (url === api.setupStatus) {
      return jsonResponse(modelsReady ? MODELS_READY_STATUS : FIRST_RUN_STATUS);
    }
    if (url === api.settingsConfig) {
      return jsonResponse(
        modelsReady
          ? makeConfig(
              {
                prv_1: {
                  name: "Work OpenAI",
                  type: "openai",
                  baseURL: "https://api.openai.com/v1",
                  models: [{ id: "gpt-4.1-mini", input: ["text", "image"] }],
                  apiKeyConfigured: true
                }
              },
              "prv_1/gpt-4.1-mini"
            )
          : makeConfig()
      );
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 loaded");
  expect(host.querySelector("#personal-agent-name") === null).toBe(true);

  modelsReady = true;
  await act(async () => {
    window.dispatchEvent(new CustomEvent("mandate:settings-changed", { detail: { reason: "provider-created" } }));
  });
  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "advanced to step 2");
  expect(host.textContent).toContain("What should I be called?");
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
            type: "openai-compatible",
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
      providerType: "openai-compatible",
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
        providerType: "anthropic",
        source: "live",
        listedCount: 1,
        models: [{ id: "claude-sonnet-4-5", input: ["text", "image"] }]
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
  expect(probeBodies[0]).toMatchObject({ type: "anthropic", proxy: "socks5://127.0.0.1:1080" });

  await settleUntil(() => (host.textContent ?? "").includes("Connected"), "models loaded");
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => createBodies.length === 2, "api provider created");
  expect(createBodies[1]).toMatchObject({ type: "anthropic", proxy: "socks5://127.0.0.1:1080" });
});
