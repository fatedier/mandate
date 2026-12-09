import {
  PROVIDER_PROXY_DIRECT,
  SETTINGS_NUMBER_LIMITS,
  VOICE_LANGUAGE_OPTIONS,
  VOICE_PRESET_OPTIONS,
  inferVoiceEndpointMode,
  isValidProviderProxy,
  normalizeProviderProxy,
  providerProxyModeOf,
  type ProviderProxyMode,
  type SettingsConfigResponse,
  type SettingsConfigUpdate,
  type VoiceEndpointMode
} from "@shared/settings";
import { validateProviderProxyInput } from "./provider-form";

export const VOICE_CUSTOM_OPTION_VALUE = "__custom__";

export type { VoiceEndpointMode };

export type VoiceIdentityForm = {
  voice: string;
  language: string;
};

export type VoiceConnectionForm = {
  endpointMode: VoiceEndpointMode;
  baseURL: string;
  deployment: string;
  model: string;
  apiKey: string;
  clearApiKey: boolean;
  proxyMode: ProviderProxyMode;
  proxy: string;
  proxyAuthConfigured: boolean;
  clearProxyAuth: boolean;
};

export type VoiceSessionForm = {
  idleTimeoutMinutes: string;
  maxSessionMinutes: string;
  contextMessageCount: string;
};

const PRESET_VOICE_SET: ReadonlySet<string> = new Set(VOICE_PRESET_OPTIONS.map((option) => option.value));

export function isPresetVoice(voice: string): boolean {
  return PRESET_VOICE_SET.has(voice.trim());
}

export function voicePresetOptions(): Array<{ value: string; label: string }> {
  return [...VOICE_PRESET_OPTIONS, { value: VOICE_CUSTOM_OPTION_VALUE, label: "Custom voice…" }];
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

export function voiceIdentityFormFromConfig(config: SettingsConfigResponse): VoiceIdentityForm {
  return {
    voice: config.voice.voice,
    language: config.voice.language
  };
}

export function buildVoiceIdentityPatch(form: VoiceIdentityForm): SettingsConfigUpdate {
  const voice = form.voice.trim();
  if (!voice) {
    throw new Error("Voice name is required.");
  }
  return {
    voice: {
      voice,
      language: form.language
    }
  };
}

export function voiceConnectionFormFromConfig(config: SettingsConfigResponse): VoiceConnectionForm {
  const proxyMode = providerProxyModeOf(config.voice.proxy);
  return {
    endpointMode: voiceEndpointModeOf(config.voice),
    baseURL: config.voice.baseURL,
    deployment: config.voice.deployment,
    model: config.voice.model,
    apiKey: "",
    clearApiKey: false,
    proxyMode,
    proxy: proxyMode === "custom" ? (config.voice.proxy ?? "") : "",
    proxyAuthConfigured: proxyMode === "custom" && Boolean(config.voice.proxyAuthConfigured),
    clearProxyAuth: false
  };
}

/** Normalizes connection form state for dirty tracking so hidden fields from
 *  other endpoint/proxy modes do not create spurious unsaved changes. */
export function serializeVoiceConnectionForm(form: VoiceConnectionForm): string {
  return JSON.stringify({
    endpointMode: form.endpointMode,
    baseURL: form.endpointMode === "openai" ? "" : form.baseURL,
    deployment: form.endpointMode === "azure" ? form.deployment : "",
    model: form.model,
    apiKey: form.apiKey,
    clearApiKey: form.clearApiKey,
    proxyMode: form.proxyMode,
    proxy: form.proxyMode === "custom" ? form.proxy : "",
    clearProxyAuth: form.proxyMode === "custom" ? form.clearProxyAuth : false
  });
}

function isValidWebSocketUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "wss:" || parsed.protocol === "ws:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function resolveVoiceProxyUpdate(
  form: Pick<VoiceConnectionForm, "proxyMode" | "proxy" | "clearProxyAuth">,
  config: SettingsConfigResponse
): string | undefined {
  const proxyError = validateProviderProxyInput(form.proxyMode, form.proxy);
  if (proxyError) throw new Error(proxyError);

  const baselineMode = providerProxyModeOf(config.voice.proxy);
  const baselineProxy = baselineMode === "custom" ? (config.voice.proxy ?? "").trim() : "";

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

export function buildVoiceConnectionPatch(
  form: VoiceConnectionForm,
  config: SettingsConfigResponse
): SettingsConfigUpdate {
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

  const proxy = resolveVoiceProxyUpdate(form, config);

  return {
    voice: {
      endpoint: form.endpointMode,
      model: form.model.trim(),
      baseURL,
      deployment,
      apiKey: form.apiKey,
      clearApiKey: form.clearApiKey,
      ...(proxy !== undefined ? { proxy } : {})
    }
  };
}

export function voiceSessionFormFromConfig(config: SettingsConfigResponse): VoiceSessionForm {
  return {
    idleTimeoutMinutes: msToMinutes(config.voice.idleTimeoutMs),
    maxSessionMinutes: msToMinutes(config.voice.maxSessionMs),
    contextMessageCount: String(config.voice.contextMessageCount)
  };
}

export function buildVoiceSessionPatch(form: VoiceSessionForm): SettingsConfigUpdate {
  return {
    voice: {
      idleTimeoutMs: minutesToMs(form.idleTimeoutMinutes, "Idle timeout"),
      maxSessionMs: minutesToMs(form.maxSessionMinutes, "Max session length"),
      contextMessageCount: contextMessageCountFromForm(form.contextMessageCount)
    }
  };
}

type VoiceStatus = "ready" | "unconfigured";

/** What the header chip reports from the saved voice configuration. */
export function voiceStatus(config: SettingsConfigResponse): VoiceStatus {
  return config.voice.apiKeyConfigured && Boolean(config.voice.model.trim()) ? "ready" : "unconfigured";
}

function msToMinutes(ms: number) {
  if (!Number.isFinite(ms)) return "0";
  return String(Math.round(ms / 60000));
}

function minutesToMs(value: string, label: string) {
  return Math.round(nonNegativeNumber(value, label) * 60000);
}

function nonNegativeInteger(value: string, label: string) {
  return Math.floor(nonNegativeNumber(value, label));
}

function contextMessageCountFromForm(value: string) {
  const count = nonNegativeInteger(value, "Context messages");
  const limit = SETTINGS_NUMBER_LIMITS.voice.contextMessageCount.max;
  if (count > limit) {
    throw new Error(`Context messages must be at most ${limit}.`);
  }
  return count;
}

function nonNegativeNumber(value: string, label: string) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${label} must be a non-negative number.`);
  }
  return number;
}
