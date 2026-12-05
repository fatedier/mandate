import {
  PROVIDER_BASE_URL_DEFAULTS,
  type ModelCapabilitySettings,
  type ProviderSettingsUpdate,
  type ProviderType,
  type SettingsConfigResponse,
  type SettingsConfigUpdate
} from "@shared/settings";
import type { ProviderModelCatalogItem } from "@shared/api-contracts";
import type { QuickModelForm } from "./types";

export function quickModelFormFromConfig(
  config: SettingsConfigResponse,
  preferredProviderName?: string
): QuickModelForm {
  const providerNames = Object.keys(config.models.providers);
  if (!preferredProviderName && providerNames.length === 0) {
    return blankQuickModelForm("anthropic");
  }
  const defaultRef = splitModelRef(config.models.default.model);
  const providerName = preferredProviderName || defaultRef.providerName || providerNames[0] || "";
  const provider = config.models.providers[providerName];
  const providerType = provider?.type ?? "anthropic";
  return {
    providerName: providerName || defaultProviderName(providerType),
    providerType,
    model: defaultRef.providerName === providerName ? defaultRef.model : "",
    baseURL:
      providerType === "codex"
        ? ""
        : (provider?.baseURL || PROVIDER_BASE_URL_DEFAULTS[providerType].baseURL),
    organizationId: providerType === "kilo" ? (provider?.organizationId ?? "") : "",
    apiKey: ""
  };
}

export function blankQuickModelForm(providerType: ProviderType): QuickModelForm {
  return {
    providerName: defaultProviderName(providerType),
    providerType,
    model: "",
    baseURL: providerType === "codex" ? "" : PROVIDER_BASE_URL_DEFAULTS[providerType].baseURL,
    organizationId: "",
    apiKey: ""
  };
}

export function defaultProviderName(providerType: ProviderType): string {
  if (providerType === "openai-compatible") return "proxy";
  return providerType;
}

export function buildQuickModelPayload(
  config: SettingsConfigResponse,
  form: QuickModelForm,
  catalogModel?: ProviderModelCatalogItem
): SettingsConfigUpdate {
  const providerName = form.providerName.trim();
  const model = form.model.trim();
  const modelRef = `${providerName}/${model}`;
  const providers = preserveProviders(config);
  const currentProvider = config.models.providers[providerName];
  const providerPayload: ProviderSettingsUpdate = {
    type: form.providerType,
    models: form.providerType === "codex"
      ? planModelCapabilities(currentProvider, model, form.planModels ?? [])
      : buildModelCapabilities(model, existingProtocol(currentProvider, form.providerType, model), catalogModel),
    apiKey: form.providerType === "codex" ? "" : form.apiKey,
    clearApiKey: false
  };
  if (form.providerType !== "codex") {
    providerPayload.baseURL = form.baseURL;
    if (form.providerType === "kilo") {
      providerPayload.organizationId = form.organizationId;
    }
  } else {
    providerPayload.serviceTier =
      currentProvider?.type === "codex"
        ? codexServiceTierForUpdate(currentProvider.serviceTier)
        : "";
  }
  providers[providerName] = providerPayload;

  return {
    models: {
      default: {
        model: modelRef,
        reasoningEffort: config.models.default.reasoningEffort,
        modelFallbacks: config.models.default.modelFallbacks
      },
      providers
    },
    agent: {
      managerModel: {
        ...config.agent.managerModel,
        model: modelRef
      },
      managerModelFallbacks: config.agent.managerModelFallbacks,
      workerModel: {
        ...config.agent.workerModel,
        model: modelRef
      },
      workerModelFallbacks: config.agent.workerModelFallbacks
    }
  };
}

function preserveProviders(config: SettingsConfigResponse): Record<string, ProviderSettingsUpdate> {
  return Object.fromEntries(
    Object.entries(config.models.providers).map(([name, provider]) => [
      name,
      {
        type: provider.type,
        baseURL: provider.type === "codex" ? undefined : provider.baseURL,
        organizationId: provider.type === "kilo" ? provider.organizationId : undefined,
        serviceTier:
          provider.type === "codex" ? codexServiceTierForUpdate(provider.serviceTier) : undefined,
        models: provider.models,
        apiKey: "",
        clearApiKey: false
      } satisfies ProviderSettingsUpdate
    ])
  );
}

function buildModelCapabilities(
  model: string,
  protocol: ModelCapabilitySettings["protocol"],
  catalogModel?: ProviderModelCatalogItem
): ModelCapabilitySettings[] {
  return Array.from(new Set([model].map((item) => item.trim()).filter(Boolean))).map((id) => ({
    id,
    input: catalogModel?.id === id && catalogModel.input.length > 0 ? [...catalogModel.input] : ["text", "image"],
    ...(catalogModel?.id === id && typeof catalogModel.supportsReasoning === "boolean"
      ? { supportsReasoning: catalogModel.supportsReasoning }
      : {}),
    ...(protocol ? { protocol } : {})
  }));
}

/** A ChatGPT plan keeps the models it has and adds the default and the ones
 *  its sign-in listed: an account offers several, not one. */
function planModelCapabilities(
  current: SettingsConfigResponse["models"]["providers"][string] | undefined,
  model: string,
  listed: readonly string[]
): ModelCapabilitySettings[] {
  const kept = current?.type === "codex" ? current.models : [];
  const have = new Set(kept.map((entry) => entry.id));
  const added: ModelCapabilitySettings[] = [];
  for (const raw of [model, ...listed]) {
    const id = raw.trim();
    if (!id || have.has(id)) continue;
    have.add(id);
    added.push({ id, input: ["text", "image"] });
  }
  return [...kept, ...added];
}

/** The API the same model of the same provider already speaks: finishing
 *  setup must not switch it back to the default. */
function existingProtocol(
  current: SettingsConfigResponse["models"]["providers"][string] | undefined,
  providerType: ProviderType,
  model: string
): ModelCapabilitySettings["protocol"] {
  if (current?.type !== providerType) return undefined;
  return current.models.find((entry) => entry.id === model)?.protocol;
}

export function validateQuickModelForm(
  form: QuickModelForm,
  opts: { apiKeyConfigured?: boolean } = {}
): string {
  const providerNameError = validateProviderName(form.providerName);
  if (providerNameError) return providerNameError;
  if (form.providerType === "openai-compatible" && !form.baseURL.trim()) {
    return "Base URL is required.";
  }
  if (form.providerType !== "codex" && !opts.apiKeyConfigured && !form.apiKey.trim()) {
    return "API key is required.";
  }
  if (!form.model.trim()) return "Default model is required.";
  return "";
}

export function validateProviderName(providerName: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(providerName.trim())) {
    return "Provider names may use letters, numbers, dot, underscore, and hyphen.";
  }
  return "";
}

function splitModelRef(ref: string): { providerName: string; model: string } {
  const slash = ref.indexOf("/");
  if (slash <= 0) return { providerName: "", model: ref };
  return { providerName: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

function codexServiceTierForUpdate(
  value: string | undefined
): ProviderSettingsUpdate["serviceTier"] {
  if (value === "priority" || value === "flex") return value;
  return "";
}
