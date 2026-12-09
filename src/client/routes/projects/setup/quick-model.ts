import {
  ACP_CODEX_DEFAULT_MODEL_PROVIDER,
  PROVIDER_BASE_URL_DEFAULTS,
  PROVIDER_PROXY_DIRECT,
  defaultAcpConfigForPreset,
  formatAcpArgs,
  formatAcpEnv,
  isAllowedAcpModelId,
  isValidAcpAppDataDir,
  isValidCodexIdentifier,
  normalizeProviderDisplayName,
  parseAcpArgs,
  parseAcpEnv,
  providerProxyModeOf,
  reconcileAgyAppDataDirArgs,
  type AcpPreset,
  type AcpProviderConfig,
  type ModelCapabilitySettings,
  type ProviderSettings,
  type ProviderSettingsUpdate,
  type ProviderType,
  type SettingsConfigPayload,
  type SettingsConfigUpdate
} from "@shared/settings";
import { resolveProviderProxyUpdate, validateProviderProxyInput } from "@/routes/settings/provider-form";
import type {
  CreateProviderRequest,
  ProviderModelCatalogItem,
  UpdateProviderRequest
} from "@shared/api-contracts";
import type { QuickModelForm, SetupProviderCategory } from "./types";

export function categoryForProviderType(providerType: ProviderType): SetupProviderCategory {
  if (providerType === "codex") return "plan";
  if (providerType === "acp") return "acp";
  return "api";
}

export function defaultDisplayName(providerType: ProviderType, acpPreset: AcpPreset = "codex"): string {
  switch (providerType) {
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "google":
      return "Gemini";
    case "kilo":
      return "Kilo";
    case "openai-compatible":
      return "OpenAI compatible";
    case "codex":
      return "ChatGPT";
    case "acp":
      switch (acpPreset) {
        case "codex":
          return "Codex CLI";
        case "agy":
          return "Antigravity";
        case "grok":
          return "Grok CLI";
        case "droid":
          return "Factory Droid";
        default:
          return "Custom ACP";
      }
  }
}

export function blankQuickModelForm(
  providerType: ProviderType,
  acpPreset: AcpPreset = "codex"
): QuickModelForm {
  const acpDefaults = providerType === "acp" ? defaultAcpConfigForPreset(acpPreset) : null;
  return {
    providerId: null,
    displayName: defaultDisplayName(providerType, acpPreset),
    providerType,
    model: "",
    baseURL:
      providerType === "codex" || providerType === "acp"
        ? ""
        : PROVIDER_BASE_URL_DEFAULTS[providerType].baseURL,
    organizationId: "",
    apiKey: "",
    proxyMode: "system",
    proxy: "",
    proxyAuthConfigured: false,
    clearProxyAuth: false,
    acpPreset,
    acpCommand: acpDefaults?.command ?? "",
    acpArgs: acpDefaults ? formatAcpArgs(acpDefaults.args) : "",
    acpAppDataDir: acpDefaults?.appDataDir ?? "",
    acpModelProvider:
      acpDefaults?.modelProvider ?? (acpPreset === "codex" ? ACP_CODEX_DEFAULT_MODEL_PROVIDER : ""),
    acpEnv: ""
  };
}

export function quickModelFormFromConfig(
  config: SettingsConfigPayload,
  preferredProviderId?: string
): QuickModelForm {
  const providerIds = Object.keys(config.models.providers);
  if (!preferredProviderId && providerIds.length === 0) {
    return blankQuickModelForm("anthropic");
  }
  const defaultRef = splitModelRef(config.models.default.model);
  const defaultProviderId =
    defaultRef.providerId && Object.hasOwn(config.models.providers, defaultRef.providerId)
      ? defaultRef.providerId
      : "";
  const chosenId =
    (preferredProviderId && Object.hasOwn(config.models.providers, preferredProviderId) ? preferredProviderId : "") ||
    defaultProviderId ||
    providerIds[0] ||
    "";
  const provider = chosenId ? config.models.providers[chosenId] : undefined;
  if (!provider) {
    return blankQuickModelForm("anthropic");
  }
  const providerType = provider.type;
  const acpPreset: AcpPreset = provider.acp?.preset ?? "custom";
  const acpDefaults = providerType === "acp" ? defaultAcpConfigForPreset(acpPreset) : null;
  return {
    providerId: chosenId,
    displayName: provider.name?.trim() || chosenId,
    providerType,
    model: defaultRef.providerId === chosenId ? defaultRef.model : (provider.models[0]?.id ?? ""),
    baseURL:
      providerType === "codex" || providerType === "acp"
        ? ""
        : (provider.baseURL || PROVIDER_BASE_URL_DEFAULTS[providerType].baseURL),
    organizationId: providerType === "kilo" ? (provider.organizationId ?? "") : "",
    apiKey: "",
    proxyMode: providerType === "acp" ? "system" : providerProxyModeOf(provider.proxy),
    proxy: providerType === "acp" || provider.proxy === PROVIDER_PROXY_DIRECT ? "" : (provider.proxy ?? ""),
    proxyAuthConfigured: providerType === "acp" ? false : Boolean(provider.proxyAuthConfigured),
    clearProxyAuth: false,
    acpPreset,
    acpCommand: provider.acp?.command ?? acpDefaults?.command ?? "",
    acpArgs: formatAcpArgs(provider.acp?.args ?? acpDefaults?.args ?? []),
    acpAppDataDir: provider.acp?.appDataDir ?? acpDefaults?.appDataDir ?? "",
    acpModelProvider:
      provider.acp?.modelProvider
      ?? (acpPreset === "codex" ? ACP_CODEX_DEFAULT_MODEL_PROVIDER : ""),
    acpEnv: formatAcpEnv(provider.acp?.env)
  };
}

export function buildQuickAcpConfig(form: QuickModelForm): { acp: Partial<AcpProviderConfig> } | { error: string } {
  const parsedEnv = parseAcpEnv(form.acpEnv);
  if (parsedEnv.error) return { error: parsedEnv.error };
  const appDataDir = form.acpAppDataDir.trim();
  const modelProvider = form.acpModelProvider.trim();
  const parsedArgs = parseAcpArgs(form.acpArgs);
  const args = form.acpPreset === "agy" && appDataDir
    ? reconcileAgyAppDataDirArgs(parsedArgs, appDataDir)
    : parsedArgs;
  return {
    acp: {
      preset: form.acpPreset,
      command: form.acpCommand.trim(),
      args,
      ...(form.acpPreset === "agy" && appDataDir ? { appDataDir } : {}),
      ...(form.acpPreset === "codex" ? { modelProvider } : {}),
      env: parsedEnv.env
    }
  };
}

export function resolveQuickProviderProxy(
  form: Pick<QuickModelForm, "providerType" | "proxyMode" | "proxy" | "clearProxyAuth">,
  savedProvider?: ProviderSettings
): string | undefined {
  const baseline = savedProvider && savedProvider.type === form.providerType
    ? {
        proxyMode: savedProvider.type === "acp" ? ("system" as const) : providerProxyModeOf(savedProvider.proxy),
        proxy: savedProvider.type === "acp" || savedProvider.proxy === PROVIDER_PROXY_DIRECT ? "" : (savedProvider.proxy ?? ""),
        proxyAuthConfigured: savedProvider.type === "acp" ? false : Boolean(savedProvider.proxyAuthConfigured)
      }
    : null;
  return resolveProviderProxyUpdate(
    {
      type: form.providerType,
      proxyMode: form.proxyMode,
      proxy: form.proxy,
      clearProxyAuth: form.clearProxyAuth
    },
    baseline
  );
}

export function buildCreateQuickProviderRequest(
  form: QuickModelForm,
  catalogModel?: ProviderModelCatalogItem
): CreateProviderRequest {
  const model = form.model.trim();
  const displayName = form.displayName.trim() || defaultDisplayName(form.providerType, form.acpPreset);
  const models = form.providerType === "codex"
    ? planModelCapabilities(undefined, model, form.planModels ?? [])
    : buildModelCapabilities(model, undefined, catalogModel);

  const base: CreateProviderRequest = {
    name: displayName,
    type: form.providerType,
    models
  };

  if (form.providerType === "codex") {
    base.serviceTier = "";
    const proxy = resolveQuickProviderProxy(form);
    if (proxy !== undefined) base.proxy = proxy;
    return base;
  }

  if (form.providerType === "acp") {
    const built = buildQuickAcpConfig(form);
    if ("error" in built) throw new Error(built.error);
    base.acp = built.acp;
    if (form.acpPreset === "codex") base.serviceTier = "";
    return base;
  }

  base.apiKey = form.apiKey;
  base.clearApiKey = false;
  base.baseURL = form.baseURL.trim();
  if (form.providerType === "kilo") {
    base.organizationId = form.organizationId.trim();
  }
  const proxy = resolveQuickProviderProxy(form);
  if (proxy !== undefined) base.proxy = proxy;
  return base;
}

export function buildUpdateQuickProviderRequest(
  config: SettingsConfigPayload,
  providerId: string,
  form: QuickModelForm,
  catalogModel?: ProviderModelCatalogItem
): UpdateProviderRequest {
  const currentProvider = Object.hasOwn(config.models.providers, providerId)
    ? config.models.providers[providerId]
    : undefined;
  const model = form.model.trim();
  const displayName = form.displayName.trim() || defaultDisplayName(form.providerType, form.acpPreset);
  const models = form.providerType === "codex"
    ? planModelCapabilities(currentProvider, model, form.planModels ?? [])
    : mergeModelCapabilities(currentProvider, form.providerType, model, catalogModel);

  const patch: UpdateProviderRequest = {
    name: displayName,
    type: form.providerType,
    models
  };

  if (form.providerType === "codex") {
    patch.serviceTier =
      currentProvider?.type === "codex" ? codexServiceTierForUpdate(currentProvider.serviceTier) : "";
    const proxy = resolveQuickProviderProxy(form, currentProvider);
    if (proxy !== undefined) patch.proxy = proxy;
    return patch;
  }

  if (form.providerType === "acp") {
    const built = buildQuickAcpConfig(form);
    if ("error" in built) throw new Error(built.error);
    patch.acp = built.acp;
    if (form.acpPreset === "codex") {
      patch.serviceTier =
        currentProvider?.type === "acp" ? codexServiceTierForUpdate(currentProvider.serviceTier) : "";
    }
    return patch;
  }

  patch.apiKey = form.apiKey;
  patch.clearApiKey = false;
  patch.baseURL = form.baseURL.trim();
  if (form.providerType === "kilo") {
    patch.organizationId = form.organizationId.trim();
  }
  const proxy = resolveQuickProviderProxy(form, currentProvider);
  if (proxy !== undefined) patch.proxy = proxy;
  return patch;
}

/** Sets `models.default.model` without adding per-role agent overrides so
 *  personal, manager, worker, dream, skillReview, and extraction inherit it. */
export function buildDefaultModelPatch(
  config: SettingsConfigPayload,
  providerId: string,
  model: string
): SettingsConfigUpdate {
  return {
    models: {
      default: {
        model: `${providerId}/${model.trim()}`,
        reasoningEffort: config.models.default.reasoningEffort,
        ...(config.models.default.serviceTier ? { serviceTier: config.models.default.serviceTier } : {}),
        modelFallbacks: config.models.default.modelFallbacks
      }
    }
  };
}

export function validateQuickModelForm(
  form: QuickModelForm,
  opts: { apiKeyConfigured?: boolean } = {}
): string {
  const displayError = validateDisplayName(form.displayName);
  if (displayError) return displayError;

  if (form.providerType === "acp") {
    if (!form.acpCommand.trim()) return "ACP command is required.";
    if (form.acpPreset === "agy" && form.acpAppDataDir.trim() && !isValidAcpAppDataDir(form.acpAppDataDir.trim())) {
      return "Isolated data directory must be a simple folder name without slashes (cannot be antigravity-cli).";
    }
    if (form.acpPreset === "codex" && form.acpModelProvider.trim() && !isValidCodexIdentifier(form.acpModelProvider.trim())) {
      return "Model provider must contain only letters, digits, '.', '_', or '-'.";
    }
    const parsedEnv = parseAcpEnv(form.acpEnv);
    if (parsedEnv.error) return parsedEnv.error;
    const model = form.model.trim();
    if (!model) return "Default model is required.";
    if (!isAllowedAcpModelId(form.acpPreset, model)) {
      return `Antigravity ACP only allows first-party Gemini models (got "${model}").`;
    }
    return "";
  }

  if (form.providerType === "openai-compatible" && !form.baseURL.trim()) {
    return "Base URL is required.";
  }
  if (form.providerType !== "codex" && !opts.apiKeyConfigured && !form.apiKey.trim()) {
    return "API key is required.";
  }
  const proxyError = validateProviderProxyInput(form.proxyMode, form.proxy);
  if (proxyError) return proxyError;
  if (!form.model.trim()) return "Default model is required.";
  return "";
}

export function validateDisplayName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  if (normalizeProviderDisplayName(trimmed) === null) {
    return "Display name must be 60 characters or fewer.";
  }
  return "";
}

function buildModelCapabilities(
  model: string,
  protocol: ModelCapabilitySettings["protocol"],
  catalogModel?: ProviderModelCatalogItem
): ModelCapabilitySettings[] {
  const id = model.trim();
  if (!id) return [];
  return [
    {
      id,
      input: catalogModel?.id === id && catalogModel.input.length > 0 ? [...catalogModel.input] : ["text", "image"],
      ...(catalogModel?.id === id && typeof catalogModel.supportsReasoning === "boolean"
        ? { supportsReasoning: catalogModel.supportsReasoning }
        : {}),
      ...(protocol ? { protocol } : {})
    }
  ];
}

function mergeModelCapabilities(
  current: ProviderSettings | undefined,
  providerType: ProviderType,
  model: string,
  catalogModel?: ProviderModelCatalogItem
): ModelCapabilitySettings[] {
  const id = model.trim();
  const kept = current?.type === providerType ? current.models.filter((entry) => entry.id !== id) : [];
  const next = buildModelCapabilities(id, existingProtocol(current, providerType, id), catalogModel);
  // Put the selected default model first so any auto-selection stays consistent.
  return [...next, ...kept];
}

/** A ChatGPT plan keeps the models it has and adds the default and the ones
 *  its sign-in listed: an account offers several, not one. */
function planModelCapabilities(
  current: ProviderSettings | undefined,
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
  // Ensure the selected model sits at the head when freshly created.
  const all = [...kept, ...added];
  const target = model.trim();
  if (!target) return all;
  const idx = all.findIndex((entry) => entry.id === target);
  if (idx <= 0) return all;
  return [all[idx]!, ...all.slice(0, idx), ...all.slice(idx + 1)];
}

/** The API the same model of the same provider already speaks: finishing
 *  setup must not switch it back to the default. */
function existingProtocol(
  current: ProviderSettings | undefined,
  providerType: ProviderType,
  model: string
): ModelCapabilitySettings["protocol"] {
  if (current?.type !== providerType) return undefined;
  return current.models.find((entry) => entry.id === model)?.protocol;
}

function splitModelRef(ref: string): { providerId: string; model: string } {
  const slash = ref.indexOf("/");
  if (slash <= 0) return { providerId: "", model: ref };
  return { providerId: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

function codexServiceTierForUpdate(
  value: string | undefined
): ProviderSettingsUpdate["serviceTier"] {
  if (value === "priority" || value === "flex") return value;
  return "";
}
