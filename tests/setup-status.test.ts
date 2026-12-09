import { expect, test } from "bun:test";
import { DEFAULT_CONFIG, emptyResolvedProvider } from "../src/server/config/defaults.js";
import type { Config, ResolvedProviderConfig } from "../src/server/config.js";
import { buildSetupStatus } from "../src/server/modules/setup/setup-status.js";

test("setup status reports missing first-run prerequisites", () => {
  const status = buildSetupStatus({
    config: cloneConfig(),
    configFileExists: false,
    projectCount: 0,
    tmuxAvailable: false,
    tmuxError: "tmux not found"
  });

  expect(status.ready).toBe(false);
  expect(status.firstRun).toBe(true);
  expect(status.models.ready).toBe(false);
  expect(status.models.providerCount).toBe(0);
  expect(status.terminal.ready).toBe(false);
  expect(status.terminal.error).toBe("tmux not found");
  expect(status.projects.ready).toBe(false);
  expect(status.agent.preferencesReady).toBe(false);
});

test("setup status accepts configured API-key providers", () => {
  const config = cloneConfig();
  config.models.providers.openai = {
    type: "openai",
    baseURL: "https://api.openai.com/v1",
    apiKey: "sk-test",
    models: []
  };
  config.models.default.model = "openai/gpt-4.1-mini";
  config.agent.manager = resolved("openai", "openai", "gpt-4.1-mini", "sk-test");
  config.agent.worker = resolved("openai", "openai", "gpt-4.1-mini", "sk-test");

  const status = buildSetupStatus({
    config,
    configFileExists: true,
    projectCount: 1,
    tmuxAvailable: true
  });

  expect(status.ready).toBe(true);
  expect(status.firstRun).toBe(false);
  expect(status.models.ready).toBe(true);
  // No preference written: the set-up is ready all the same.
  expect(status.agent.preferencesReady).toBe(false);

  config.agent.preferences = "Plan before you build.";
  const withOne = buildSetupStatus({ config, configFileExists: true, projectCount: 1, tmuxAvailable: true });
  expect(withOne.agent.preferencesReady).toBe(true);
  expect(withOne.ready).toBe(true);
});

test("setup status requires Codex OAuth for codex providers", () => {
  const config = cloneConfig();
  config.models.providers.codex = {
    type: "codex",
    baseURL: "https://chatgpt.com/backend-api/codex",
    apiKey: "",
    serviceTier: "",
    models: []
  };
  config.models.default.model = "codex/gpt-5.5";
  config.agent.manager = resolved("codex", "codex", "gpt-5.5", "");
  config.agent.worker = resolved("codex", "codex", "gpt-5.5", "");

  expect(
    buildSetupStatus({
      config,
      projectCount: 1,
      tmuxAvailable: true,
      codexAuthenticated: () => false
    }).models.ready
  ).toBe(false);

  expect(
    buildSetupStatus({
      config,
      projectCount: 1,
      tmuxAvailable: true,
      codexAuthenticated: (providerName) => providerName === "codex"
    }).models.ready
  ).toBe(true);
});

test("setup status accepts ACP providers on personal or agent routes without an API key", () => {
  const acpOnly = cloneConfig();
  acpOnly.models.providers.prv_acp = {
    type: "acp",
    baseURL: "",
    apiKey: "",
    acp: { preset: "agy", command: "agy", args: ["acp"] },
    models: [{ id: "gemini-3-pro", input: ["text", "image"] }]
  };
  acpOnly.agent.personal = {
    ...resolved("prv_acp", "acp", "gemini-3-pro", ""),
    acp: { preset: "agy", command: "agy", args: ["acp"] }
  };

  expect(
    buildSetupStatus({
      config: acpOnly,
      configFileExists: true,
      projectCount: 0,
      tmuxAvailable: true
    }).models.ready
  ).toBe(true);

  // Blank ACP command is not ready.
  acpOnly.agent.personal.acp = { preset: "agy", command: "   ", args: ["acp"] };
  expect(
    buildSetupStatus({
      config: acpOnly,
      configFileExists: true,
      projectCount: 0,
      tmuxAvailable: true
    }).models.ready
  ).toBe(false);

  // Mixed setup: API-key default + ACP manager/worker routes.
  const mixed = cloneConfig();
  mixed.models.providers.prv_api = {
    type: "openai",
    baseURL: "https://api.openai.com/v1",
    apiKey: "sk-test",
    models: [{ id: "gpt-4.1-mini", input: ["text"] }]
  };
  mixed.models.providers.prv_acp = {
    type: "acp",
    baseURL: "",
    apiKey: "",
    acp: { preset: "codex", command: "codex", args: ["app-server"] },
    models: [{ id: "gpt-5.4", input: ["text"] }]
  };
  mixed.models.default.model = "prv_api/gpt-4.1-mini";
  mixed.agent.manager = {
    ...resolved("prv_acp", "acp", "gpt-5.4", ""),
    acp: { preset: "codex", command: "codex", args: ["app-server"] }
  };
  mixed.agent.worker = {
    ...resolved("prv_acp", "acp", "gpt-5.4", ""),
    acp: { preset: "codex", command: "codex", args: ["app-server"] }
  };

  expect(
    buildSetupStatus({
      config: mixed,
      configFileExists: true,
      projectCount: 1,
      tmuxAvailable: true
    }).models.ready
  ).toBe(true);
});

function cloneConfig(): Config {
  return structuredClone(DEFAULT_CONFIG);
}

function resolved(
  providerName: string,
  providerType: string,
  model: string,
  apiKey: string
): ResolvedProviderConfig {
  return {
    ...emptyResolvedProvider(),
    providerName,
    provider: providerType,
    providerType,
    model,
    modelRef: `${providerName}/${model}`,
    apiKey
  };
}
