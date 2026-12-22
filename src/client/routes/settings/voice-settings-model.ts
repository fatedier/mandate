import {
  DEFAULT_OPENAI_VOICE_MODEL,
  DEFAULT_OPENAI_VOICE_PRESET,
  DEFAULT_QWEN_VOICE_DELEGATION_MODEL,
  DEFAULT_QWEN_VOICE_MODEL,
  DEFAULT_QWEN_VOICE_PRESET,
  DEFAULT_VOICE_DELEGATION_MODEL,
  PROVIDER_PROXY_DIRECT,
  QWEN_VOICE_MODEL_OPTIONS,
  QWEN_VOICE_PRESET_OPTIONS,
  QWEN_VOICE_REGION_OPTIONS,
  VOICE_LANGUAGE_OPTIONS,
  VOICE_PRESET_OPTIONS,
  VOICE_PROVIDER_TYPE_VALUES,
  inferQwenVoiceRegion,
  inferVoiceEndpointMode,
  isValidProviderProxy,
  isValidQwenWorkspaceId,
  normalizeProviderProxy,
  providerProxyModeOf,
  resolveQwenLiveWsUrl,
  type OpenAiVoiceProfileSettings,
  type ProviderProxyMode,
  type QwenVoiceProfileSettings,
  type ReasoningEffort,
  type SettingsConfigResponse,
  type SettingsConfigUpdate,
  type VoiceDelegationMode,
  type VoiceEndpointMode,
  type VoiceProviderType,
  type VoiceQwenRegion
} from "@shared/settings";
import { validateProviderProxyInput } from "./provider-form";

export const VOICE_CUSTOM_OPTION_VALUE = "__custom__";

export {
  DEFAULT_OPENAI_VOICE_MODEL,
  DEFAULT_OPENAI_VOICE_PRESET,
  DEFAULT_QWEN_VOICE_DELEGATION_MODEL,
  DEFAULT_QWEN_VOICE_MODEL,
  DEFAULT_QWEN_VOICE_PRESET,
  DEFAULT_VOICE_DELEGATION_MODEL,
  QWEN_VOICE_MODEL_OPTIONS,
  QWEN_VOICE_REGION_OPTIONS
};
export type { VoiceDelegationMode, VoiceEndpointMode, VoiceProviderType, VoiceQwenRegion };

export type VoiceProviderMeta = {
  id: VoiceProviderType;
  name: string;
  mark: string;
  vendor: string;
  badge: string;
  description: string;
};

/** Built-in real-time voice provider catalog. Adding a new voice provider
 *  extends this list and its profile section without changing the page layout. */
export const VOICE_PROVIDER_CATALOG: readonly VoiceProviderMeta[] = [
  {
    id: "openai",
    name: "OpenAI Live",
    mark: "O",
    vendor: "OpenAI & Azure Foundry",
    badge: "Full-duplex",
    description: "OpenAI, Azure Foundry, or custom Live WebSocket."
  },
  {
    id: "qwen",
    name: "Qwen Live",
    mark: "Q",
    vendor: "Alibaba Cloud Model Studio",
    badge: "Full-duplex",
    description: "DashScope Qwen Live 4.0 and 3.1 Flash."
  }
];

const VOICE_PROVIDER_SET: ReadonlySet<string> = new Set(VOICE_PROVIDER_TYPE_VALUES);

export function isVoiceProviderId(value: string | null | undefined): value is VoiceProviderType {
  return typeof value === "string" && VOICE_PROVIDER_SET.has(value);
}

export function voiceProviderMeta(provider: VoiceProviderType): VoiceProviderMeta {
  return VOICE_PROVIDER_CATALOG.find((item) => item.id === provider) ?? VOICE_PROVIDER_CATALOG[0]!;
}

export type VoiceProviderForm = {
  provider: VoiceProviderType;
  voice: string;
  endpointMode: VoiceEndpointMode;
  region: VoiceQwenRegion;
  workspaceId: string;
  baseURL: string;
  deployment: string;
  model: string;
  delegationMode: VoiceDelegationMode;
  delegationModel: string;
  delegationReasoningEffort: ReasoningEffort;
  delegationWebSearch: boolean;
  apiKey: string;
  clearApiKey: boolean;
  proxyMode: ProviderProxyMode;
  proxy: string;
  proxyAuthConfigured: boolean;
  clearProxyAuth: boolean;
};

export type VoiceCallPreferencesForm = {
  language: string;
  maxSessionMinutes: string;
};

const OPENAI_PRESET_VOICE_SET: ReadonlySet<string> = new Set(VOICE_PRESET_OPTIONS.map((option) => option.value));
const QWEN_PRESET_VOICE_SET: ReadonlySet<string> = new Set(QWEN_VOICE_PRESET_OPTIONS.map((option) => option.value));
const QWEN_PRESET_MODEL_SET: ReadonlySet<string> = new Set(QWEN_VOICE_MODEL_OPTIONS.map((option) => option.value));

export function voiceProviderOf(voice: Pick<SettingsConfigResponse["voice"], "provider">): VoiceProviderType {
  return voice.provider === "qwen" ? "qwen" : "openai";
}

export function isPresetVoice(voice: string, provider: VoiceProviderType = "openai"): boolean {
  const set = provider === "qwen" ? QWEN_PRESET_VOICE_SET : OPENAI_PRESET_VOICE_SET;
  return set.has(voice.trim());
}

export function isPresetQwenModel(model: string): boolean {
  return QWEN_PRESET_MODEL_SET.has(model.trim());
}

export function voicePresetOptions(provider: VoiceProviderType = "openai"): Array<{ value: string; label: string }> {
  const base = provider === "qwen" ? QWEN_VOICE_PRESET_OPTIONS : VOICE_PRESET_OPTIONS;
  return [...base, { value: VOICE_CUSTOM_OPTION_VALUE, label: "Custom voice…" }];
}

export function qwenModelOptions(): Array<{ value: string; label: string }> {
  return [...QWEN_VOICE_MODEL_OPTIONS, { value: VOICE_CUSTOM_OPTION_VALUE, label: "Custom model…" }];
}

export function voiceLanguageOptions(current: string): Array<{ value: string; label: string }> {
  const inList = VOICE_LANGUAGE_OPTIONS.some((option) => option.value === current);
  if (inList || !current) return [...VOICE_LANGUAGE_OPTIONS];
  return [{ value: current, label: `${current} (custom)` }, ...VOICE_LANGUAGE_OPTIONS];
}

export function voiceEndpointModeOf(
  voice: Pick<SettingsConfigResponse["voice"], "endpoint" | "baseURL" | "deployment">
): VoiceEndpointMode {
  return inferVoiceEndpointMode(voice);
}

export function openAiVoiceProfileOf(config: SettingsConfigResponse): OpenAiVoiceProfileSettings {
  const profile = config.voice.profiles?.openai;
  if (profile) return profile;
  const active = config.voice;
  const isOpenAi = voiceProviderOf(active) === "openai";
  return {
    endpoint: isOpenAi ? voiceEndpointModeOf(active) : "openai",
    model: isOpenAi ? active.model : DEFAULT_OPENAI_VOICE_MODEL,
    voice: isOpenAi ? active.voice : DEFAULT_OPENAI_VOICE_PRESET,
    baseURL: isOpenAi ? active.baseURL : "",
    deployment: isOpenAi ? active.deployment : "",
    ...(isOpenAi && active.proxy ? { proxy: active.proxy } : {}),
    ...(isOpenAi && active.proxyAuthConfigured ? { proxyAuthConfigured: true } : {}),
    delegationMode: isOpenAi && active.delegationMode === "responses" ? "responses" : "client",
    delegationModel: isOpenAi ? (active.delegationModel ?? "") : "",
    delegationReasoningEffort: isOpenAi ? (active.delegationReasoningEffort ?? "provider-default") : "provider-default",
    delegationWebSearch: isOpenAi ? Boolean(active.delegationWebSearch) : false,
    apiKeyConfigured: isOpenAi ? active.apiKeyConfigured : false
  };
}

export function qwenVoiceProfileOf(config: SettingsConfigResponse): QwenVoiceProfileSettings {
  const profile = config.voice.profiles?.qwen;
  if (profile) return profile;
  const active = config.voice;
  const isQwen = voiceProviderOf(active) === "qwen";
  return {
    region: isQwen
      ? inferQwenVoiceRegion({ region: active.region, workspaceId: active.workspaceId, baseURL: active.baseURL })
      : "cn-beijing",
    workspaceId: isQwen ? (active.workspaceId ?? "") : "",
    baseURL: isQwen ? active.baseURL : "",
    model: isQwen ? active.model : DEFAULT_QWEN_VOICE_MODEL,
    voice: isQwen ? active.voice : DEFAULT_QWEN_VOICE_PRESET,
    ...(isQwen && active.proxy ? { proxy: active.proxy } : {}),
    ...(isQwen && active.proxyAuthConfigured ? { proxyAuthConfigured: true } : {}),
    delegationMode: isQwen && active.delegationMode === "responses" ? "responses" : "client",
    delegationModel: isQwen ? (active.delegationModel ?? "") : "",
    delegationWebSearch: isQwen ? Boolean(active.delegationWebSearch) : false,
    apiKeyConfigured: isQwen ? active.apiKeyConfigured : false
  };
}

/** Whether a voice provider has saved configuration or is the currently active
 *  provider and should therefore appear in the main Voice providers list. */
export function isVoiceProviderConfigured(config: SettingsConfigResponse, provider: VoiceProviderType): boolean {
  if (voiceProviderOf(config.voice) === provider) return true;
  if (provider === "qwen") {
    const qwen = qwenVoiceProfileOf(config);
    return (
      qwen.apiKeyConfigured ||
      qwen.workspaceId.trim() !== "" ||
      qwen.baseURL.trim() !== "" ||
      qwen.region !== "cn-beijing" ||
      Boolean(qwen.proxy?.trim()) ||
      qwen.delegationMode === "responses" ||
      (qwen.model.trim() !== "" && qwen.model.trim() !== DEFAULT_QWEN_VOICE_MODEL) ||
      (qwen.voice.trim() !== "" && qwen.voice.trim() !== DEFAULT_QWEN_VOICE_PRESET)
    );
  }
  const openai = openAiVoiceProfileOf(config);
  return (
    openai.apiKeyConfigured ||
    openai.endpoint !== "openai" ||
    openai.baseURL.trim() !== "" ||
    openai.deployment.trim() !== "" ||
    Boolean(openai.proxy?.trim()) ||
    openai.delegationMode === "responses" ||
    (openai.model.trim() !== "" && openai.model.trim() !== DEFAULT_OPENAI_VOICE_MODEL) ||
    (openai.voice.trim() !== "" && openai.voice.trim() !== DEFAULT_OPENAI_VOICE_PRESET)
  );
}

/** Configured voice providers shown in the main list, active provider first. */
export function configuredVoiceProviders(config: SettingsConfigResponse): VoiceProviderMeta[] {
  const active = voiceProviderOf(config.voice);
  return VOICE_PROVIDER_CATALOG.filter((item) => isVoiceProviderConfigured(config, item.id)).sort((a, b) =>
    a.id === active ? -1 : b.id === active ? 1 : 0
  );
}

/** Catalog voice providers not yet configured, shown in the Add provider dialog. */
export function addableVoiceProviders(config: SettingsConfigResponse): VoiceProviderMeta[] {
  return VOICE_PROVIDER_CATALOG.filter((item) => !isVoiceProviderConfigured(config, item.id));
}

function isValidWebSocketUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "wss:" || parsed.protocol === "ws:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/** Whether a specific saved voice provider has the credentials and endpoint
 *  details required to open a live call or pass a connection check. */
export function isVoiceProviderReady(config: SettingsConfigResponse, provider: VoiceProviderType): boolean {
  if (provider === "qwen") {
    const qwen = qwenVoiceProfileOf(config);
    if (!qwen.apiKeyConfigured || !qwen.model.trim()) return false;
    if (qwen.delegationMode === "responses" && !qwen.delegationModel.trim()) return false;
    return Boolean(
      resolveQwenLiveWsUrl({
        region: qwen.region,
        workspaceId: qwen.workspaceId,
        baseURL: qwen.baseURL
      })
    );
  }
  const openai = openAiVoiceProfileOf(config);
  if (!openai.apiKeyConfigured || !openai.model.trim()) return false;
  if (openai.delegationMode === "responses" && !openai.delegationModel.trim()) return false;
  if (openai.endpoint !== "openai" && !isValidWebSocketUrl(openai.baseURL.trim())) return false;
  return true;
}

type VoiceStatus = "ready" | "unconfigured";

/** What the saved active voice provider's readiness status is. */
export function voiceStatus(config: SettingsConfigResponse): VoiceStatus {
  return isVoiceProviderReady(config, voiceProviderOf(config.voice)) ? "ready" : "unconfigured";
}

function voiceLabelFor(voice: string, provider: VoiceProviderType): string {
  const trimmed = voice.trim();
  if (!trimmed) return provider === "qwen" ? DEFAULT_QWEN_VOICE_PRESET : DEFAULT_OPENAI_VOICE_PRESET;
  const options = provider === "qwen" ? QWEN_VOICE_PRESET_OPTIONS : VOICE_PRESET_OPTIONS;
  const found = options.find((opt) => opt.value === trimmed);
  return found ? found.label : trimmed;
}

/** Concise one-line summary rendered under a provider's title in the list. */
export function voiceProviderSummary(config: SettingsConfigResponse, provider: VoiceProviderType): string {
  if (provider === "qwen") {
    const qwen = qwenVoiceProfileOf(config);
    const parts = [
      qwen.model.trim() || DEFAULT_QWEN_VOICE_MODEL,
      voiceLabelFor(qwen.voice, "qwen"),
      qwen.delegationMode === "responses" ? "Server delegation" : "Client delegation"
    ];
    if (qwen.region === "ap-southeast-1") parts.push("Singapore");
    else if (qwen.region === "custom") parts.push("Custom URL");
    return parts.join(" · ");
  }
  const openai = openAiVoiceProfileOf(config);
  const parts = [
    openai.model.trim() || DEFAULT_OPENAI_VOICE_MODEL,
    voiceLabelFor(openai.voice, "openai"),
    openai.delegationMode === "responses" ? "Server delegation" : "Client delegation"
  ];
  if (openai.endpoint === "azure") parts.push("Azure");
  else if (openai.endpoint === "custom") parts.push("Custom URL");
  return parts.join(" · ");
}

export function voiceProviderFormFromConfig(
  config: SettingsConfigResponse,
  provider: VoiceProviderType
): VoiceProviderForm {
  if (provider === "qwen") {
    const qwen = qwenVoiceProfileOf(config);
    const proxyMode = providerProxyModeOf(qwen.proxy);
    return {
      provider: "qwen",
      voice: qwen.voice,
      endpointMode: "custom",
      region: qwen.region,
      workspaceId: qwen.workspaceId,
      baseURL: qwen.baseURL,
      deployment: "",
      model: qwen.model,
      delegationMode: qwen.delegationMode === "responses" ? "responses" : "client",
      delegationModel: qwen.delegationModel,
      delegationReasoningEffort: "provider-default",
      delegationWebSearch: Boolean(qwen.delegationWebSearch),
      apiKey: "",
      clearApiKey: false,
      proxyMode,
      proxy: proxyMode === "custom" ? (qwen.proxy ?? "") : "",
      proxyAuthConfigured: proxyMode === "custom" && Boolean(qwen.proxyAuthConfigured),
      clearProxyAuth: false
    };
  }
  const openai = openAiVoiceProfileOf(config);
  const proxyMode = providerProxyModeOf(openai.proxy);
  return {
    provider: "openai",
    voice: openai.voice,
    endpointMode: openai.endpoint,
    region: "cn-beijing",
    workspaceId: "",
    baseURL: openai.baseURL,
    deployment: openai.deployment,
    model: openai.model,
    delegationMode: openai.delegationMode === "responses" ? "responses" : "client",
    delegationModel: openai.delegationModel,
    delegationReasoningEffort: openai.delegationReasoningEffort,
    delegationWebSearch: Boolean(openai.delegationWebSearch),
    apiKey: "",
    clearApiKey: false,
    proxyMode,
    proxy: proxyMode === "custom" ? (openai.proxy ?? "") : "",
    proxyAuthConfigured: proxyMode === "custom" && Boolean(openai.proxyAuthConfigured),
    clearProxyAuth: false
  };
}

/** Normalizes provider detail form state for dirty tracking so hidden fields
 *  from inactive endpoint/proxy/delegation modes do not trigger spurious saves. */
export function serializeVoiceProviderForm(form: VoiceProviderForm): string {
  if (form.provider === "qwen") {
    return JSON.stringify({
      provider: "qwen",
      voice: form.voice,
      region: form.region,
      workspaceId: form.region === "custom" ? "" : form.workspaceId,
      baseURL: form.region === "custom" ? form.baseURL : "",
      model: form.model,
      delegationMode: form.delegationMode,
      delegationModel: form.delegationMode === "responses" ? form.delegationModel : "",
      delegationWebSearch: form.delegationMode === "responses" ? form.delegationWebSearch : false,
      apiKey: form.apiKey,
      clearApiKey: form.clearApiKey,
      proxyMode: form.proxyMode,
      proxy: form.proxyMode === "custom" ? form.proxy : "",
      clearProxyAuth: form.proxyMode === "custom" ? form.clearProxyAuth : false
    });
  }
  return JSON.stringify({
    provider: "openai",
    voice: form.voice,
    endpointMode: form.endpointMode,
    baseURL: form.endpointMode === "openai" ? "" : form.baseURL,
    deployment: form.endpointMode === "azure" ? form.deployment : "",
    model: form.model,
    delegationMode: form.delegationMode,
    delegationModel: form.delegationMode === "responses" ? form.delegationModel : "",
    delegationReasoningEffort: form.delegationMode === "responses" ? form.delegationReasoningEffort : "provider-default",
    delegationWebSearch: form.delegationMode === "responses" ? form.delegationWebSearch : false,
    apiKey: form.apiKey,
    clearApiKey: form.clearApiKey,
    proxyMode: form.proxyMode,
    proxy: form.proxyMode === "custom" ? form.proxy : "",
    clearProxyAuth: form.proxyMode === "custom" ? form.clearProxyAuth : false
  });
}

function resolveVoiceProxyUpdate(
  form: Pick<VoiceProviderForm, "provider" | "proxyMode" | "proxy" | "clearProxyAuth">,
  config: SettingsConfigResponse
): string | undefined {
  const proxyError = validateProviderProxyInput(form.proxyMode, form.proxy);
  if (proxyError) throw new Error(proxyError);

  const baselineProxyRaw = form.provider === "qwen"
    ? qwenVoiceProfileOf(config).proxy
    : openAiVoiceProfileOf(config).proxy;
  const baselineMode = providerProxyModeOf(baselineProxyRaw);
  const baselineProxy = baselineMode === "custom" ? (baselineProxyRaw ?? "").trim() : "";

  if (form.proxyMode === "system") {
    return baselineMode === "system" ? undefined : "";
  }
  if (form.proxyMode === "direct") {
    return baselineMode === "direct" ? undefined : PROVIDER_PROXY_DIRECT;
  }
  const trimmed = form.proxy.trim();
  if (!isValidProviderProxy(trimmed) || normalizeProviderProxy(trimmed) === PROVIDER_PROXY_DIRECT) {
    throw new Error("Proxy must be a valid http://, https://, socks5://, or socks5h:// URL.");
  }
  if (baselineMode === "custom" && trimmed === baselineProxy && !form.clearProxyAuth) {
    return undefined;
  }
  return trimmed;
}

/** Builds a scoped profile patch for one voice provider. Never switches the
 *  active `voice.provider` unless `options.activate` is explicitly true. */
export function buildVoiceProviderPatch(
  form: VoiceProviderForm,
  config: SettingsConfigResponse,
  options: { activate?: boolean } = {}
): SettingsConfigUpdate {
  const voice = form.voice.trim();
  if (!voice) {
    throw new Error("Voice name is required.");
  }

  const proxy = resolveVoiceProxyUpdate(form, config);
  const delegationModel = form.delegationModel.trim();
  if (form.delegationMode === "responses" && !delegationModel) {
    throw new Error("Delegation model is required for server delegation.");
  }

  if (form.provider === "qwen") {
    const model = form.model.trim();
    if (!model) {
      throw new Error("Voice model is required.");
    }
    let workspaceId = "";
    let baseURL = "";
    if (form.region === "custom") {
      baseURL = form.baseURL.trim();
      if (!baseURL) {
        throw new Error("WebSocket URL is required.");
      }
      if (!isValidWebSocketUrl(baseURL)) {
        throw new Error("WebSocket URL must be a valid ws:// or wss:// URL.");
      }
    } else {
      workspaceId = form.workspaceId.trim();
      if (!workspaceId) {
        throw new Error("Workspace ID is required.");
      }
      if (!isValidQwenWorkspaceId(workspaceId)) {
        throw new Error("Workspace ID may contain only letters, numbers, and hyphens.");
      }
    }

    return {
      voice: {
        ...(options.activate ? { provider: "qwen" as const } : {}),
        profiles: {
          qwen: {
            region: form.region,
            workspaceId,
            baseURL,
            model,
            voice,
            delegationMode: form.delegationMode,
            ...(form.delegationMode === "responses"
              ? {
                  delegationModel,
                  delegationWebSearch: form.delegationWebSearch
                }
              : {}),
            apiKey: form.apiKey,
            clearApiKey: form.clearApiKey,
            ...(proxy !== undefined ? { proxy } : {})
          }
        }
      }
    };
  }

  let baseURL = "";
  let deployment = "";
  if (form.endpointMode === "azure") {
    baseURL = form.baseURL.trim();
    if (!baseURL) {
      throw new Error("Azure WebSocket URL is required.");
    }
    if (!isValidWebSocketUrl(baseURL)) {
      throw new Error("WebSocket URL must be a valid ws:// or wss:// URL.");
    }
    deployment = form.deployment.trim();
  } else if (form.endpointMode === "custom") {
    baseURL = form.baseURL.trim();
    if (!baseURL) {
      throw new Error("WebSocket URL is required.");
    }
    if (!isValidWebSocketUrl(baseURL)) {
      throw new Error("WebSocket URL must be a valid ws:// or wss:// URL.");
    }
  }

  return {
    voice: {
      ...(options.activate ? { provider: "openai" as const } : {}),
      profiles: {
        openai: {
          endpoint: form.endpointMode,
          model: form.model.trim(),
          voice,
          baseURL,
          deployment,
          delegationMode: form.delegationMode,
          ...(form.delegationMode === "responses"
            ? {
                delegationModel,
                delegationReasoningEffort: form.delegationReasoningEffort,
                delegationWebSearch: form.delegationWebSearch
              }
            : {}),
          apiKey: form.apiKey,
          clearApiKey: form.clearApiKey,
          ...(proxy !== undefined ? { proxy } : {})
        }
      }
    }
  };
}

/** Switches the active live voice provider without modifying either profile. */
export function buildSwitchActiveVoiceProviderPatch(provider: VoiceProviderType): SettingsConfigUpdate {
  return {
    voice: { provider }
  };
}

/** Clears credentials and resets a non-active voice provider profile back to
 *  defaults so it is removed from the configured list. */
export function buildVoiceProviderResetPatch(provider: VoiceProviderType): SettingsConfigUpdate {
  if (provider === "qwen") {
    return {
      voice: {
        profiles: {
          qwen: {
            region: "cn-beijing",
            workspaceId: "",
            baseURL: "",
            model: DEFAULT_QWEN_VOICE_MODEL,
            voice: DEFAULT_QWEN_VOICE_PRESET,
            proxy: "",
            delegationMode: "client",
            delegationModel: "",
            delegationWebSearch: false,
            clearApiKey: true
          }
        }
      }
    };
  }
  return {
    voice: {
      profiles: {
        openai: {
          endpoint: "openai",
          model: DEFAULT_OPENAI_VOICE_MODEL,
          voice: DEFAULT_OPENAI_VOICE_PRESET,
          baseURL: "",
          deployment: "",
          proxy: "",
          delegationMode: "client",
          delegationModel: "",
          delegationReasoningEffort: "provider-default",
          delegationWebSearch: false,
          clearApiKey: true
        }
      }
    }
  };
}

export function voiceCallPreferencesFormFromConfig(config: SettingsConfigResponse): VoiceCallPreferencesForm {
  return {
    language: config.voice.language,
    maxSessionMinutes: msToMinutes(config.voice.maxSessionMs)
  };
}

export function buildVoiceCallPreferencesPatch(form: VoiceCallPreferencesForm): SettingsConfigUpdate {
  return {
    voice: {
      language: form.language,
      maxSessionMs: minutesToMs(form.maxSessionMinutes, "Max session length")
    }
  };
}

function msToMinutes(ms: number) {
  if (!Number.isFinite(ms)) return "0";
  return String(Math.round(ms / 60000));
}

function minutesToMs(value: string, label: string) {
  return Math.round(nonNegativeNumber(value, label) * 60000);
}

function nonNegativeNumber(value: string, label: string) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${label} must be a non-negative number.`);
  }
  return number;
}
