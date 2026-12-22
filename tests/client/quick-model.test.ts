import { expect, test } from "bun:test";
import {
  blankQuickModelForm,
  buildCreateQuickProviderRequest,
  buildUpdateQuickProviderRequest,
  quickModelFormFromConfig,
  validateDisplayName,
  validateQuickModelForm
} from "@/routes/projects/setup/quick-model";
import type { SettingsConfigResponse } from "@shared/settings";

function configWith(models: Array<Record<string, unknown>>): SettingsConfigResponse {
  return {
    models: {
      default: { model: "", reasoningEffort: "provider-default", modelFallbacks: [] },
      providers: {
        prv_proxy: {
          name: "My Proxy",
          type: "custom",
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

test("updating a model that already speaks Messages keeps its protocol even when switching from another model unless protocol was explicitly changed", () => {
  const cfg = configWith([
    { id: "model-chat", input: ["text"], protocol: "chat" },
    { id: "model-a", input: ["text"], protocol: "messages" }
  ]);
  const loadedChat = { ...quickModelFormFromConfig(cfg, "prv_proxy"), apiKey: "sk-new" };
  expect(loadedChat.protocol).toBe("chat");

  // Switching only `model` to model-a preserves model-a's stored Messages protocol.
  const switched = buildUpdateQuickProviderRequest(cfg, "prv_proxy", { ...loadedChat, model: "model-a" });
  expect(switched.models?.[0]).toEqual({ id: "model-a", input: ["text", "image"], protocol: "messages" });

  // Explicitly changing protocol overrides model-a's stored protocol.
  const explicitOverride = buildUpdateQuickProviderRequest(cfg, "prv_proxy", {
    ...loadedChat,
    model: "model-a",
    protocol: "chat",
    protocolTouched: true
  });
  expect(explicitOverride.models?.[0]).toEqual({ id: "model-a", input: ["text", "image"], protocol: "chat" });
});

test("validateQuickModelForm validates API-key, custom URL, display name, and ACP rules", () => {
  const oai = { ...blankQuickModelForm("openai"), model: "gpt-4.1" };
  expect(validateQuickModelForm(oai, { apiKeyConfigured: false })).toBe("API key is required.");
  expect(validateQuickModelForm(oai, { apiKeyConfigured: true })).toBe("");

  const custom = { ...blankQuickModelForm("custom"), apiKey: "sk-x", model: "m1" };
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
      ...blankQuickModelForm("openai"),
      apiKey: "sk-1",
      model: "gpt-4.1",
      proxyMode: "custom",
      proxy: ""
    })
  ).toContain("required");
  expect(
    validateQuickModelForm({
      ...blankQuickModelForm("openai"),
      apiKey: "sk-1",
      model: "gpt-4.1",
      proxyMode: "custom",
      proxy: "ftp://127.0.0.1:21"
    })
  ).toContain("http://");

  // Create includes direct or custom proxy on API-key and ChatGPT plan, never ACP.
  expect(
    buildCreateQuickProviderRequest({
      ...blankQuickModelForm("openai"),
      apiKey: "sk-1",
      model: "gpt-4.1",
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
