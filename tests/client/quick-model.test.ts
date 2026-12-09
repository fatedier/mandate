import { expect, test } from "bun:test";
import {
  blankQuickModelForm,
  buildCreateQuickProviderRequest,
  buildDefaultModelPatch,
  buildQuickAcpConfig,
  buildUpdateQuickProviderRequest,
  categoryForProviderType,
  quickModelFormFromConfig,
  validateDisplayName,
  validateQuickModelForm
} from "@/routes/projects/setup/quick-model";
import type { QuickModelForm } from "@/routes/projects/setup/types";
import type { SettingsConfigResponse } from "@shared/settings";

function configWith(models: Array<Record<string, unknown>>): SettingsConfigResponse {
  return {
    models: {
      default: { model: "", reasoningEffort: "provider-default", modelFallbacks: [] },
      providers: {
        prv_proxy: {
          name: "My Proxy",
          type: "openai-compatible",
          baseURL: "http://127.0.0.1:9/v1",
          models,
          apiKeyConfigured: false
        }
      }
    },
    agent: {
      managerModel: { model: "", reasoningEffort: "provider-default" },
      managerModelFallbacks: [],
      workerModel: { model: "", reasoningEffort: "provider-default" },
      workerModelFallbacks: [],
      personalModel: { model: "", reasoningEffort: "provider-default" },
      personalModelFallbacks: []
    }
  } as unknown as SettingsConfigResponse;
}

const proxyForm: QuickModelForm = {
  ...blankQuickModelForm("openai-compatible"),
  providerId: "prv_proxy",
  displayName: "My Proxy",
  model: "model-a",
  apiKey: "sk-new",
  baseURL: "http://127.0.0.1:9/v1"
};

test("categoryForProviderType maps API-key, ChatGPT plan, and ACP providers to their tabs", () => {
  expect(categoryForProviderType("anthropic")).toBe("api");
  expect(categoryForProviderType("openai")).toBe("api");
  expect(categoryForProviderType("google")).toBe("api");
  expect(categoryForProviderType("kilo")).toBe("api");
  expect(categoryForProviderType("openai-compatible")).toBe("api");
  expect(categoryForProviderType("codex")).toBe("plan");
  expect(categoryForProviderType("acp")).toBe("acp");
});

test("updating a model that already speaks Messages keeps its protocol", () => {
  const patch = buildUpdateQuickProviderRequest(
    configWith([{ id: "model-a", input: ["text"], protocol: "messages" }]),
    "prv_proxy",
    proxyForm
  );
  expect(patch.models).toEqual([{ id: "model-a", input: ["text", "image"], protocol: "messages" }]);
});

test("adding a new model to an existing provider puts it first without inheriting another model's protocol", () => {
  const patch = buildUpdateQuickProviderRequest(
    configWith([{ id: "model-b", input: ["text"], protocol: "chat" }]),
    "prv_proxy",
    proxyForm
  );
  expect(patch.models).toEqual([
    { id: "model-a", input: ["text", "image"] },
    { id: "model-b", input: ["text"], protocol: "chat" }
  ]);
});

test("selecting a decision model as default promotes it to a chat model", () => {
  const patch = buildUpdateQuickProviderRequest(
    configWith([{ id: "model-a", input: ["text"], kind: "decision" }]),
    "prv_proxy",
    proxyForm
  );
  expect(patch.models![0]!.kind).toBeUndefined();
});

test("blank first-run config defaults to anthropic with display name and base URL prefilled", () => {
  const emptyConfig = {
    models: { default: { model: "", reasoningEffort: "provider-default", modelFallbacks: [] }, providers: {} },
    agent: {
      managerModel: { model: "", reasoningEffort: "provider-default" },
      managerModelFallbacks: [],
      workerModel: { model: "", reasoningEffort: "provider-default" },
      workerModelFallbacks: [],
      personalModel: { model: "", reasoningEffort: "provider-default" },
      personalModelFallbacks: []
    }
  } as unknown as SettingsConfigResponse;
  expect(quickModelFormFromConfig(emptyConfig)).toMatchObject({
    providerId: null,
    providerType: "anthropic",
    displayName: "Anthropic",
    baseURL: "https://api.anthropic.com/v1"
  });
});

test("quickModelFormFromConfig loads saved ACP providers with preset, command, args, and env", () => {
  const cfg = {
    models: {
      default: { model: "prv_acp/gemini-2.5-pro", reasoningEffort: "medium", modelFallbacks: [] },
      providers: {
        prv_acp: {
          name: "Local Antigravity",
          type: "acp",
          baseURL: "",
          models: [{ id: "gemini-2.5-pro", input: ["text", "image"] }],
          apiKeyConfigured: false,
          acp: {
            preset: "agy",
            command: "agy",
            args: ["acp", "--app-data-dir", "mandate-acp"],
            appDataDir: "mandate-acp",
            env: { HTTPS_PROXY: "http://127.0.0.1:7890" }
          }
        }
      }
    }
  } as unknown as SettingsConfigResponse;

  expect(quickModelFormFromConfig(cfg)).toMatchObject({
    providerId: "prv_acp",
    displayName: "Local Antigravity",
    providerType: "acp",
    model: "gemini-2.5-pro",
    acpPreset: "agy",
    acpCommand: "agy",
    acpAppDataDir: "mandate-acp",
    acpEnv: "HTTPS_PROXY=http://127.0.0.1:7890"
  });
});

test("validateQuickModelForm validates API-key, custom URL, display name, and ACP rules", () => {
  const ant = { ...blankQuickModelForm("anthropic"), model: "claude-sonnet-4-5" };
  expect(validateQuickModelForm(ant, { apiKeyConfigured: false })).toBe("API key is required.");
  expect(validateQuickModelForm(ant, { apiKeyConfigured: true })).toBe("");

  const custom = { ...blankQuickModelForm("openai-compatible"), apiKey: "sk-x", model: "m1" };
  expect(validateQuickModelForm(custom, { apiKeyConfigured: false })).toBe("Base URL is required.");

  // Free display names (spaces, Unicode) are allowed up to 60 chars.
  expect(validateDisplayName("Team Claude Café")).toBe("");
  expect(validateDisplayName("x".repeat(61))).toContain("60 characters");

  // ACP command, agy appDataDir, codex modelProvider, env syntax, and agy Gemini-only check.
  const customAcp = { ...blankQuickModelForm("acp", "custom"), model: "m1" };
  expect(validateQuickModelForm(customAcp)).toBe("ACP command is required.");

  const agyBadDir = {
    ...blankQuickModelForm("acp", "agy"),
    acpAppDataDir: "antigravity-cli",
    model: "gemini-2.5-pro"
  };
  expect(validateQuickModelForm(agyBadDir)).toContain("antigravity-cli");

  const agyBadModel = {
    ...blankQuickModelForm("acp", "agy"),
    model: "claude-sonnet-4-5"
  };
  expect(validateQuickModelForm(agyBadModel)).toContain("first-party Gemini");

  const agyValid = {
    ...blankQuickModelForm("acp", "agy"),
    model: "gemini-2.5-pro"
  };
  expect(validateQuickModelForm(agyValid)).toBe("");

  const codexBadEnv = {
    ...blankQuickModelForm("acp", "codex"),
    acpEnv: "HOME=/tmp/bad",
    model: "gpt-5.4"
  };
  expect(validateQuickModelForm(codexBadEnv)).toContain("HOME cannot be overridden");
});

test("buildCreateQuickProviderRequest preserves fetched catalog capabilities and supports free display names", () => {
  const created = buildCreateQuickProviderRequest(
    { ...blankQuickModelForm("anthropic"), displayName: "Team Claude Café", apiKey: "sk-ant", model: "model-a" },
    { id: "model-a", input: ["text"], supportsReasoning: false }
  );
  expect(created).toEqual({
    name: "Team Claude Café",
    type: "anthropic",
    apiKey: "sk-ant",
    clearApiKey: false,
    baseURL: "https://api.anthropic.com/v1",
    models: [{ id: "model-a", input: ["text"], supportsReasoning: false }]
  });
});

test("buildQuickAcpConfig reconciles agy --app-data-dir args and parses env", () => {
  const form: QuickModelForm = {
    ...blankQuickModelForm("acp", "agy"),
    acpAppDataDir: "custom-dir",
    acpEnv: "HTTPS_PROXY=http://127.0.0.1:7890",
    model: "gemini-2.5-pro"
  };
  const built = buildQuickAcpConfig(form);
  expect("acp" in built).toBe(true);
  if ("acp" in built) {
    expect(built.acp.preset).toBe("agy");
    expect(built.acp.appDataDir).toBe("custom-dir");
    expect(built.acp.args).toContain("custom-dir");
    expect(built.acp.env).toEqual({ HTTPS_PROXY: "http://127.0.0.1:7890" });
  }
});

test("buildDefaultModelPatch sets models.default.model without adding agent overrides", () => {
  const patch = buildDefaultModelPatch(configWith([]), "prv_proxy", "model-a");
  expect(patch.models?.default?.model).toBe("prv_proxy/model-a");
  expect(patch.agent).toBeUndefined();
});

test("quick-model proxy helpers load, validate, preserve credentials, and ignore ACP", () => {
  const cfg = {
    models: {
      default: { model: "prv_auth/gpt-5", reasoningEffort: "medium", modelFallbacks: [] },
      providers: {
        prv_auth: {
          name: "Authed Proxy",
          type: "openai",
          baseURL: "https://api.openai.com/v1",
          proxy: "socks5://127.0.0.1:1080",
          proxyAuthConfigured: true,
          models: [{ id: "gpt-5", input: ["text"] }],
          apiKeyConfigured: true
        },
        prv_dir: {
          name: "Direct Plan",
          type: "codex",
          baseURL: "",
          proxy: "direct",
          models: [{ id: "gpt-5.4", input: ["text"] }],
          apiKeyConfigured: false
        }
      }
    }
  } as unknown as SettingsConfigResponse;

  const loadedAuth = quickModelFormFromConfig(cfg, "prv_auth");
  expect(loadedAuth).toMatchObject({
    proxyMode: "custom",
    proxy: "socks5://127.0.0.1:1080",
    proxyAuthConfigured: true,
    clearProxyAuth: false
  });
  expect(quickModelFormFromConfig(cfg, "prv_dir")).toMatchObject({
    proxyMode: "direct",
    proxy: "",
    proxyAuthConfigured: false
  });

  // Validation rejects empty/invalid custom proxy URLs on non-ACP providers.
  expect(
    validateQuickModelForm({
      ...blankQuickModelForm("anthropic"),
      apiKey: "sk-1",
      model: "claude-sonnet-4-5",
      proxyMode: "custom",
      proxy: ""
    })
  ).toContain("required");
  expect(
    validateQuickModelForm({
      ...blankQuickModelForm("anthropic"),
      apiKey: "sk-1",
      model: "claude-sonnet-4-5",
      proxyMode: "custom",
      proxy: "ftp://127.0.0.1:21"
    })
  ).toContain("http://");

  // Create includes direct or custom proxy on API-key and ChatGPT plan, never ACP.
  expect(
    buildCreateQuickProviderRequest({
      ...blankQuickModelForm("anthropic"),
      apiKey: "sk-1",
      model: "claude-sonnet-4-5",
      proxyMode: "custom",
      proxy: "socks5://u:p@127.0.0.1:1080"
    }).proxy
  ).toBe("socks5://u:p@127.0.0.1:1080");
  expect(
    buildCreateQuickProviderRequest({
      ...blankQuickModelForm("codex"),
      model: "gpt-5.4",
      proxyMode: "direct"
    }).proxy
  ).toBe("direct");
  expect(
    buildCreateQuickProviderRequest({
      ...blankQuickModelForm("acp", "codex"),
      model: "gpt-5.4",
      proxyMode: "custom",
      proxy: "socks5://127.0.0.1:1080"
    }).proxy
  ).toBeUndefined();

  // Update omits unchanged custom proxy to preserve stored credentials, and clears on clearProxyAuth or system.
  expect(
    buildUpdateQuickProviderRequest(cfg, "prv_auth", { ...loadedAuth, displayName: "Renamed" }).proxy
  ).toBeUndefined();
  expect(
    buildUpdateQuickProviderRequest(cfg, "prv_auth", { ...loadedAuth, clearProxyAuth: true }).proxy
  ).toBe("socks5://127.0.0.1:1080");
  expect(
    buildUpdateQuickProviderRequest(cfg, "prv_auth", { ...loadedAuth, proxyMode: "system" }).proxy
  ).toBe("");
});
