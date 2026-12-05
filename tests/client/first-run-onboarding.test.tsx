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
    defaultModel: "anthropic/claude-sonnet-4-5",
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

test("fresh install: Fetch models opens searchable dropdown, Save & continue advances to Step 2, Start enters chat without requiring a project", async () => {
  let modelsSaved = false;
  let savedName: string | null = null;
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
    if (url === api.settingsConfig && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      savedConfigBodies.push(body);
      if (body.models) {
        modelsSaved = true;
        return jsonResponse(
          makeConfig(
            {
              anthropic: {
                type: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                models: [{ id: "claude-opus-4-5", input: ["text", "image"] }],
                apiKeyConfigured: true
              }
            },
            "anthropic/claude-opus-4-5"
          )
        );
      }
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

  // Step 1 shows cleanly — no stacked "Set up Mandate" or "What should I be called?" below it.
  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "step 1 form loaded");
  expect(host.textContent).not.toContain("What should I be called?");

  // Paste API key and click Fetch models.
  const keyInput = host.querySelector<HTMLInputElement>("#setup-api-key")!;
  await typeInto(keyInput, "sk-ant-test");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => document.querySelector("[cmdk-input]") !== null, "model dropdown opened");

  expect(probeBodies).toEqual([
    { type: "anthropic", providerName: "anthropic", baseURL: "https://api.anthropic.com/v1", apiKey: "sk-ant-test" }
  ]);
  expect(host.querySelector('[data-slot="setup-notice"]')?.textContent).toContain("Connected — loaded 2 models from Anthropic.");

  // Pick claude-opus-4-5 from the live dropdown.
  const opusItem = [...document.querySelectorAll("[cmdk-item]")].find((el) =>
    el.textContent?.includes("claude-opus-4-5")
  ) as HTMLElement;
  expect(opusItem).toBeDefined();
  await act(async () => { opusItem.click(); });
  await settle();

  // Save & continue moves to Step 2.
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settleUntil(() => (host.textContent ?? "").includes("What should I be called?"), "advanced to step 2");
  expect(savedConfigBodies[0]!.models.default.model).toBe("anthropic/claude-opus-4-5");
  expect(host.textContent).toContain("Add a project");
  expect(host.textContent).toContain("Optional");

  // Skip project and enter chat directly.
  await typeInto(host.querySelector<HTMLInputElement>("#personal-agent-name")!, "Juno");
  expect(host.textContent).toContain("Hi, I'm Juno.");
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="personal-agent-start"]')!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="chat-starters"]') !== null, "entered chat with starters");
  expect(host.textContent).toContain("Add a project");
  expect(host.textContent).toContain("Track a task");
  expect(host.textContent).toContain("See what you can do");
});

test("when /models fails on a custom endpoint, falls back cleanly to manual model ID input", async () => {
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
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
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector('[role="radiogroup"]') !== null, "step 1 form loaded");
  await act(async () => { findButton(host, "OpenAI compatible")!.click(); });
  await settle();

  await typeInto(host.querySelector<HTMLInputElement>("#setup-base-url")!, "https://proxy.example.com/v1");
  await typeInto(host.querySelector<HTMLInputElement>("#setup-api-key")!, "sk-proxy");
  await act(async () => { findButton(host, "Fetch models")!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="setup-probe-warning"]') !== null, "fallback warning shown");

  expect(host.querySelector('[data-slot="setup-probe-warning"]')?.textContent).toContain(
    "Couldn't fetch models from this endpoint. Enter a model ID manually below."
  );
  expect(host.querySelector('[data-slot="setup-probe-warning"]')?.textContent).toContain("404 Not Found");
  // Manual model input is present and usable, without a duplicate inline Fetch link.
  expect(findButton(host, "Fetch available models")).toBeUndefined();
  const modelInput = host.querySelector<HTMLInputElement>("#setup-default-model")!;
  expect(modelInput).not.toBeNull();
  await typeInto(modelInput, "custom-model-v1");
  expect(findButton(host, "Save & continue")!.disabled).toBe(false);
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
  // API-key providers have a single Fetch models button next to the key input.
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

test("ChatGPT plan sign-in populates selectable plan models and saves all of them", async () => {
  const savedBodies: Array<Record<string, any>> = [];
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(FIRST_RUN_STATUS);
    if (url === api.settingsConfig && init?.method === "POST") {
      savedBodies.push(JSON.parse(String(init.body)));
      return jsonResponse(makeConfig({ codex: { type: "codex", models: [{ id: "gpt-5.5", input: ["text", "image"] }] } }, "codex/gpt-5.5"));
    }
    if (url === api.settingsConfig) return jsonResponse(makeConfig());
    if (url === api.codexAuthStart) {
      return jsonResponse({ ok: true, opened: true, url: "https://auth.openai.com/x", requestId: "req1" });
    }
    if (url.includes("req1")) {
      return jsonResponse({
        ok: true,
        status: "authenticated",
        providerName: "codex",
        email: "a@example.com",
        accountId: "acct",
        models: ["gpt-5.5", "gpt-5.4"]
      });
    }
    return jsonResponse({});
  });

  await settleUntil(() => host.querySelector('[role="radiogroup"]') !== null, "step 1 form loaded");
  await act(async () => { findButton(host, "ChatGPT plan")!.click(); });
  await settle();

  fakeClock();
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  await act(async () => { findButton(host, "Continue with ChatGPT")!.click(); await flush(); });
  await act(async () => { jest.advanceTimersByTime(1700); await flush(); });
  realClock();
  await settle(15);

  expect(host.querySelector('[data-slot="setup-notice"]')?.textContent).toContain("Signed in with ChatGPT");
  expect(document.querySelector("[cmdk-input]")).not.toBeNull();
  // Close or keep default selection (gpt-5.5) and save.
  await act(async () => { findButton(host, "Save & continue")!.click(); });
  await settle(15);

  expect(savedBodies).toHaveLength(1);
  expect(savedBodies[0]!.models.default.model).toBe("codex/gpt-5.5");
  expect(savedBodies[0]!.models.providers.codex.models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.5", "gpt-5.4"]);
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
  // User can still chat, and Step 2 explains tmux is required before adding a project folder.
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
    if (url === api.settingsConfig && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (body.models) {
        modelsSaved = true;
        return jsonResponse(
          makeConfig(
            {
              anthropic: {
                type: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                models: [{ id: "claude-sonnet-4-5", input: ["text", "image"] }],
                apiKeyConfigured: true
              }
            },
            "anthropic/claude-sonnet-4-5"
          )
        );
      }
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

  // Refresh error is surfaced with Retry even though an earlier status exists.
  const err = host.querySelector('[data-slot="inline-error"]');
  expect(err?.textContent).toContain("Couldn't refresh the setup check.");
  const retryBtn = findButton(err!, "Retry");
  expect(retryBtn).toBeDefined();

  // Clicking Retry clears the error and updates setup status so naming enters chat.
  await act(async () => { retryBtn!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="inline-error"]') === null, "refresh recovered");
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="personal-agent-start"]')!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="chat-starters"]') !== null, "entered chat");
});

test("navigating Back from Step 2 to Step 1 and returning preserves the Step 2 name and project draft", async () => {
  let modelsSaved = false;
  const host = await renderOnboarding(({ url, init }) => {
    if (url === api.setupStatus) return jsonResponse(modelsSaved ? MODELS_READY_STATUS : FIRST_RUN_STATUS);
    if (url === api.settingsConfig && init?.method === "POST") {
      modelsSaved = true;
      return jsonResponse(
        makeConfig(
          {
            anthropic: {
              type: "anthropic",
              baseURL: "https://api.anthropic.com/v1",
              models: [{ id: "claude-sonnet-4-5", input: ["text", "image"] }],
              apiKeyConfigured: true
            }
          },
          "anthropic/claude-sonnet-4-5"
        )
      );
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

  // Go back to Step 1 and return to Step 2.
  await act(async () => { findButton(host, "Back")!.click(); });
  await settleUntil(() => host.querySelector("#setup-api-key") !== null, "back on step 1");
  await act(async () => { findButton(host, "Personal agent")!.click(); });
  await settleUntil(() => host.querySelector("#personal-agent-name") !== null, "returned to step 2");

  expect(host.querySelector<HTMLInputElement>("#personal-agent-name")?.value).toBe("Friday");
  expect(host.querySelector<HTMLInputElement>("#onboarding-project-name")?.value).toBe("Alpha");
  expect(host.querySelector<HTMLInputElement>("#onboarding-project-dir")?.value).toBe("/tmp/alpha");
});
