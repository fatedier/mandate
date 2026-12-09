import { randomId } from "@/lib/random-id";
import type { CodexAuthStatus } from "./codex-login-flow";
import type { ProviderCheckState } from "./useProviderChecks";
import type { CreateProviderRequest, UpdateProviderRequest } from "@shared/api-contracts";
import type { ModelPriceSetting, ProviderBilling } from "@shared/api/pricing";
import { normalizeProviderDisplayName, providerBilling, providerDisplayNameKey } from "@shared/settings";
import { cacheFamilyOf, type CacheFamily } from "@shared/llm-api";
import {
  ACP_CODEX_DEFAULT_MODEL_PROVIDER,
  DEFAULT_MODEL_INPUTS,
  defaultAcpConfigForPreset,
  formatAcpArgs,
  formatAcpEnv,
  isValidProviderProxy,
  normalizeProviderProxy,
  parseAcpArgs,
  parseAcpEnv,
  PROVIDER_PROXY_DIRECT,
  providerProxyModeOf,
  type AcpPreset,
  type ServiceTier,
  type ModelCapabilitySettings,
  type ModelInputType,
  type ModelProtocol,
  PROVIDER_BASE_URL_DEFAULTS,
  PROVIDER_DEFAULT_MODEL_IDS,
  type ProviderProxyMode,
  type ProviderSettingsUpdate,
  type ProviderType,
  type SettingsConfigResponse,
  type SettingsConfigUpdate
} from "@shared/settings";

export const PROVIDER_PROXY_MODE_OPTIONS: ReadonlyArray<{ value: ProviderProxyMode; label: string }> = [
  { value: "system", label: "System default" },
  { value: "direct", label: "Direct (no proxy)" },
  { value: "custom", label: "Custom proxy" }
];

export type ProviderForm = {
  id: string;
  originalName: string;
  name: string;
  type: ProviderType;
  baseURL: string;
  organizationId: string;
  proxyMode: ProviderProxyMode;
  proxy: string;
  proxyAuthConfigured: boolean;
  clearProxyAuth: boolean;
  serviceTier: ServiceTier;
  /** How the connection charges; saved with the connection. */
  billing: ProviderBilling;
  models: ModelForm[];
  apiKey: string;
  clearApiKey: boolean;
  configured: boolean;
  auth?: CodexAuthStatus;
  acpPreset: AcpPreset;
  acpCommand: string;
  acpArgs: string;
  acpAppDataDir: string;
  acpModelProvider: string;
  acpEnv: string;
};

export type ModelForm = {
  id: string;
  modelId: string;
  input: ModelInputType[];
  supportsReasoning: boolean;
  /** The API a custom provider's model is spoken to over; sent only for one. */
  protocol: ModelProtocol;
  /** A chat model or a decision model; "decision" is sent only for a custom provider's. */
  kind: "chat" | "decision";
  /** The model's price setting; absent, Automatic. Carried through every save:
   *  the server rebuilds a provider's models from what is sent. */
  price?: ModelPriceSetting;
  /** The model's cache lifetime in minutes, as typed; empty or absent, the
   *  family's default. Sent only when typed. */
  cacheLifetimeMinutes?: string;
};

/** Which default cache lifetime a model has: Claude's hour, GPT's 30 minutes,
 *  or none — the server's rule, on the family the model runs as. */
export type ModelCacheFamily = CacheFamily;

export function modelCacheFamily(providerType: ProviderType, protocol: ModelProtocol, modelId: string): ModelCacheFamily {
  return cacheFamilyOf(runsAs(providerType, protocol, modelId), modelId);
}

/** The family model resolution gives a model (its familyOf): a Messages model
 *  the Anthropic family; a Kilo model by the API Kilo tags it with, which only
 *  the server knows — told here by the vendor Kilo tags by (`anthropic/…`
 *  Messages, `openai/…` Responses, any other Chat); otherwise its type. */
function runsAs(providerType: ProviderType, protocol: ModelProtocol, modelId: string): string {
  if (protocol === "messages") return "anthropic";
  if (providerType !== "kilo") return providerType;
  const id = modelId.trim().toLowerCase().replace(/^~/, "");
  if (id.startsWith("anthropic/")) return "anthropic";
  return id.startsWith("openai/") ? "openai-compatible" : "kilo";
}

/** A typed cache lifetime: empty, or whole minutes; Claude's at most 60, the
 *  hour Mandate asks it for. */
export function cacheLifetimeError(raw: string, family: ModelCacheFamily): string {
  const text = raw.trim();
  if (!text) return "";
  if (!/^\d+$/.test(text)) return "Enter whole minutes, 0 or more.";
  if (family === "claude" && Number(text) > 60) return "At most 60 for a Claude model.";
  return "";
}

export type ProviderSetupTemplateId =
  | "codex"
  | "acp-codex"
  | "acp-grok"
  | "acp-agy"
  | "acp-droid"
  | "acp"
  | "openai"
  | "kilo"
  | "anthropic"
  | "google"
  | "openai-compatible";

type ProviderSetupTemplate = {
  id: ProviderSetupTemplateId;
  title: string;
  detail: string;
  defaultName: string;
  type: ProviderType;
  acpPreset?: AcpPreset;
  defaultModelIds: readonly string[];
};

export const PROVIDER_SETUP_TEMPLATES: readonly ProviderSetupTemplate[] = [
  {
    id: "codex",
    title: "ChatGPT plan",
    detail: "Use your ChatGPT plan. No API key needed.",
    defaultName: "codex",
    type: "codex",
    // Its models come from the account once it signs in.
    defaultModelIds: []
  },
  {
    id: "acp-codex",
    title: "Codex CLI (app-server)",
    detail: "Run agents via local codex app-server (ChatGPT or custom Codex providers).",
    defaultName: "codex-cli",
    type: "acp",
    acpPreset: "codex",
    defaultModelIds: []
  },
  {
    id: "acp-agy",
    title: "Antigravity (ACP)",
    detail: "Run agents via local agy CLI subscription over ACP.",
    defaultName: "agy",
    type: "acp",
    acpPreset: "agy",
    defaultModelIds: []
  },
  {
    id: "acp-grok",
    title: "Grok CLI (ACP)",
    detail: "Run agents via local grok CLI subscription over ACP.",
    defaultName: "grok",
    type: "acp",
    acpPreset: "grok",
    defaultModelIds: []
  },
  {
    id: "acp-droid",
    title: "Factory Droid (ACP)",
    detail: "Run agents via local Factory Droid CLI over ACP.",
    defaultName: "droid",
    type: "acp",
    acpPreset: "droid",
    defaultModelIds: []
  },
  {
    id: "acp",
    title: "ACP CLI",
    detail: "Run agents via any local ACP-compatible CLI.",
    defaultName: "acp",
    type: "acp",
    acpPreset: "custom",
    defaultModelIds: []
  },
  {
    id: "openai",
    title: "OpenAI API",
    detail: "Use an OpenAI API key.",
    defaultName: "openai",
    type: "openai",
    defaultModelIds: [PROVIDER_DEFAULT_MODEL_IDS.openai]
  },
  {
    id: "kilo",
    title: "Kilo Gateway",
    detail: "Use a Kilo Gateway API key.",
    defaultName: "kilo",
    type: "kilo",
    defaultModelIds: [PROVIDER_DEFAULT_MODEL_IDS.kilo]
  },
  {
    id: "anthropic",
    title: "Anthropic",
    detail: "Use an Anthropic API key.",
    defaultName: "anthropic",
    type: "anthropic",
    defaultModelIds: [PROVIDER_DEFAULT_MODEL_IDS.anthropic]
  },
  {
    id: "google",
    title: "Google",
    detail: "Use a Google AI API key.",
    defaultName: "google",
    type: "google",
    defaultModelIds: [PROVIDER_DEFAULT_MODEL_IDS.google]
  },
  {
    id: "openai-compatible",
    title: "OpenAI compatible",
    detail: "Use a custom endpoint that speaks the OpenAI API.",
    defaultName: "provider",
    type: "openai-compatible",
    defaultModelIds: []
  }
];

/** A provider card pairs the editable form with its last-saved baseline (null = new, never saved). */
export type ProviderCard = {
  form: ProviderForm;
  baseline: ProviderForm | null;
};

export const PROVIDER_DISPLAY_NAME_ERROR = "Provider name must be a single line of 1-60 characters.";

export function providerFormsFromConfig(config: SettingsConfigResponse): ProviderForm[] {
  return Object.entries(config.models.providers).map(([providerId, provider]) => ({
    id: randomId(),
    originalName: providerId,
    name: provider.name?.trim() || providerId,
    type: provider.type,
    baseURL: provider.baseURL,
    organizationId: provider.organizationId ?? "",
    proxyMode: provider.type === "acp" ? "system" : providerProxyModeOf(provider.proxy),
    proxy: provider.type === "acp" || provider.proxy === PROVIDER_PROXY_DIRECT ? "" : (provider.proxy ?? ""),
    proxyAuthConfigured: provider.type === "acp" ? false : Boolean(provider.proxyAuthConfigured),
    clearProxyAuth: false,
    serviceTier: serviceTierForForm(provider.serviceTier),
    billing: provider.billing ?? providerBilling({ type: provider.type }),
    models: provider.models.map((model) => ({
      id: randomId(),
      modelId: model.id,
      input: model.input,
      supportsReasoning: reasoningForForm(model.supportsReasoning),
      protocol: model.protocol ?? "responses",
      kind: model.kind ?? "chat",
      ...(model.price ? { price: model.price } : {}),
      ...(model.cacheLifetimeMinutes !== undefined ? { cacheLifetimeMinutes: String(model.cacheLifetimeMinutes) } : {})
    })),
    apiKey: "",
    clearApiKey: false,
    configured: provider.apiKeyConfigured,
    auth: provider.auth,
    acpPreset: provider.acp?.preset ?? "custom",
    acpCommand: provider.acp?.command ?? "",
    acpArgs: formatAcpArgs(provider.acp?.args ?? []),
    acpAppDataDir: provider.acp?.appDataDir ?? "",
    acpModelProvider: provider.acp?.modelProvider ?? (provider.acp?.preset === "codex" ? ACP_CODEX_DEFAULT_MODEL_PROVIDER : ""),
    acpEnv: formatAcpEnv(provider.acp?.env)
  }));
}

/**
 * Serialize a form for dirty comparison, ignoring the volatile client-side ids.
 */
export function serializeProviderForm({ id: _id, models, ...rest }: ProviderForm): string {
  const normalized = {
    ...rest,
    proxy: rest.proxyMode === "custom" ? rest.proxy : "",
    clearProxyAuth: rest.proxyMode === "custom" ? rest.clearProxyAuth : false
  };
  const ordered = Object.fromEntries(
    Object.entries(normalized).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  return JSON.stringify({
    ...ordered,
    models: models.map(modelContent)
  });
}

/** A model row's content without its client id: did the dialog change it. */
export function serializeModelForm(model: ModelForm): string {
  return JSON.stringify(modelContent(model));
}

/** A model's settings in one order, whatever order they were set in (a
 *  setting the dialog removes and puts back lands last). */
function modelContent({ id: _id, ...model }: ModelForm) {
  return Object.fromEntries(Object.entries(model).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * What a provider's row says. A saved key is not a working one: only a
 * check says Ready or Check failed, and until one answers it is "Key
 * saved". A ChatGPT plan's status is its sign-in; one that ended, or did
 * not allow plan usage, needs signing in again.
 */
export type ProviderStatus =
  | "not-saved"
  | "signed-in"
  | "reauth"
  | "signed-out"
  | "no-key"
  | "no-command"
  | "checking"
  | "ready"
  | "failed"
  | "key-saved"
  | "configured";

export function providerStatus(card: ProviderCard, check: ProviderCheckState | undefined): ProviderStatus {
  const form = card.form;
  if (card.baseline === null) return "not-saved";
  if (form.type === "codex") {
    if (form.auth?.configured) return "signed-in";
    return form.auth?.status === "reauth" || form.auth?.status === "noPlan" ? "reauth" : "signed-out";
  }
  if (form.type === "acp") {
    if (!form.acpCommand.trim()) return "no-command";
    if (check?.phase === "checking") return "checking";
    if (check?.phase === "done" && check.check.result === "ready") return "ready";
    if (check?.phase === "done" && check.check.result === "failed") return "failed";
    return "configured";
  }
  if (!form.configured) return "no-key";
  if (check?.phase === "checking") return "checking";
  if (check?.phase === "done" && check.check.result === "ready") return "ready";
  if (check?.phase === "done" && check.check.result === "failed") return "failed";
  return "key-saved";
}

export const PROVIDER_STATUS_CHIP: Record<ProviderStatus, { tone: "ready" | "attention" | "idle" | "failed"; label: string }> = {
  "not-saved": { tone: "idle", label: "Not saved" },
  "signed-in": { tone: "ready", label: "Signed in" },
  reauth: { tone: "attention", label: "Sign in again" },
  "signed-out": { tone: "idle", label: "Not signed in" },
  "no-key": { tone: "idle", label: "No key" },
  "no-command": { tone: "idle", label: "No command" },
  checking: { tone: "idle", label: "Checking…" },
  ready: { tone: "ready", label: "Ready" },
  failed: { tone: "failed", label: "Check failed" },
  "key-saved": { tone: "idle", label: "Key saved" },
  configured: { tone: "idle", label: "Configured" }
};

/** The saved settings a check depends on (the key itself the client never
 *  sees; a replaced key is caught by the check that follows its save). */
export function connectionOf(
  form: Pick<
    ProviderForm,
    | "type"
    | "baseURL"
    | "organizationId"
    | "proxyMode"
    | "proxy"
    | "proxyAuthConfigured"
    | "clearProxyAuth"
    | "acpPreset"
    | "acpCommand"
    | "acpArgs"
    | "acpAppDataDir"
    | "acpModelProvider"
    | "acpEnv"
  >
): string {
  return [
    form.type,
    form.baseURL,
    form.organizationId,
    form.proxyMode,
    form.proxyMode === "custom" ? form.proxy : "",
    form.proxyMode === "custom" && form.proxyAuthConfigured ? "1" : "0",
    form.proxyMode === "custom" && form.clearProxyAuth ? "1" : "0",
    form.acpPreset,
    form.acpCommand,
    form.acpArgs,
    form.acpAppDataDir,
    form.acpModelProvider,
    form.acpEnv
  ].join("\n");
}

/** The immutable server id a saved card is keyed by (`prv_...` or legacy key),
 *  or a new card's trimmed name before its first save. */
export function providerKey(form: Pick<ProviderForm, "originalName" | "name">): string {
  return (form.originalName || form.name).trim();
}

/** User-facing display name for a provider form, falling back to its id. */
export function providerDisplayName(form: Pick<ProviderForm, "originalName" | "name">): string {
  return form.name.trim() || form.originalName || "New provider";
}

export function validateProviderProxyInput(proxyMode: ProviderProxyMode, proxy: string): string {
  if (proxyMode !== "custom") return "";
  const trimmed = proxy.trim();
  if (!trimmed) return "Proxy URL is required when Custom proxy is selected.";
  if (normalizeProviderProxy(trimmed) === PROVIDER_PROXY_DIRECT || !isValidProviderProxy(trimmed)) {
    return "Proxy must be a valid http://, https://, socks5://, or socks5h:// URL.";
  }
  return "";
}

/** Resolves the `proxy` value to send to the server, or `undefined` when the
 *  existing server value (including any stored proxy credentials) should be
 *  preserved untouched. Throws if a custom proxy URL is missing or invalid. */
export function resolveProviderProxyUpdate(
  form: { type: ProviderType; proxyMode: ProviderProxyMode; proxy: string; clearProxyAuth?: boolean },
  baseline?: { proxyMode: ProviderProxyMode; proxy: string; proxyAuthConfigured?: boolean } | null
): string | undefined {
  if (form.type === "acp") return undefined;
  const error = validateProviderProxyInput(form.proxyMode, form.proxy);
  if (error) throw new Error(error);
  if (form.proxyMode === "system") {
    return !baseline || baseline.proxyMode === "system" ? undefined : "";
  }
  if (form.proxyMode === "direct") {
    return baseline?.proxyMode === "direct" ? undefined : PROVIDER_PROXY_DIRECT;
  }
  const trimmed = form.proxy.trim();
  if (baseline && baseline.proxyMode === "custom" && trimmed === baseline.proxy.trim() && !form.clearProxyAuth) {
    return undefined;
  }
  return trimmed;
}

function buildProviderPayload(provider: ProviderForm, baseline?: ProviderForm | null): ProviderSettingsUpdate {
  const proxy = resolveProviderProxyUpdate(provider, baseline);
  const providerPayload: ProviderSettingsUpdate = {
    type: provider.type,
    baseURL: provider.baseURL,
    organizationId: provider.type === "kilo" ? provider.organizationId : undefined,
    ...(proxy !== undefined ? { proxy } : {}),
    billing: provider.billing,
    models: provider.models.map((model) => modelCapabilityForPayload(model, provider.type)),
    apiKey: provider.apiKey,
    clearApiKey: provider.clearApiKey
  };
  if (provider.type === "codex" || (provider.type === "acp" && provider.acpPreset === "codex")) {
    providerPayload.serviceTier = provider.serviceTier;
  }
  if (provider.type === "acp") {
    const parsedEnv = parseAcpEnv(provider.acpEnv);
    if (parsedEnv.error) throw new Error(parsedEnv.error);
    providerPayload.acp = {
      preset: provider.acpPreset,
      command: provider.acpCommand.trim(),
      args: parseAcpArgs(provider.acpArgs),
      ...(provider.acpPreset === "agy" && provider.acpAppDataDir.trim()
        ? { appDataDir: provider.acpAppDataDir.trim() }
        : {}),
      ...(provider.acpPreset === "codex"
        ? { modelProvider: provider.acpModelProvider.trim() }
        : {}),
      env: parsedEnv.env
    };
  }
  return providerPayload;
}

/** Builds a `POST /api/settings/providers` body for a brand-new provider. */
export function buildCreateProviderRequest(form: ProviderForm): CreateProviderRequest {
  const name = normalizeProviderDisplayName(form.name);
  if (!name) throw new Error(PROVIDER_DISPLAY_NAME_ERROR);
  return {
    name,
    ...buildProviderPayload(form),
    type: form.type
  };
}

/** Builds a `PATCH /api/settings/providers/:providerId` body for an existing
 *  provider. When only the display name changed, returns `{ body: { name }, renameOnly: true }`
 *  so the server takes its rename-only fast path. */
export function buildUpdateProviderRequest(
  form: ProviderForm,
  baseline: ProviderForm
): { body: UpdateProviderRequest; renameOnly: boolean } {
  const name = normalizeProviderDisplayName(form.name);
  if (!name) throw new Error(PROVIDER_DISPLAY_NAME_ERROR);
  const onlyNameChanged =
    serializeProviderForm({ ...form, name: baseline.name }) === serializeProviderForm(baseline);
  if (onlyNameChanged) {
    return { body: { name }, renameOnly: true };
  }
  return {
    body: {
      name,
      ...buildProviderPayload(form, baseline)
    },
    renameOnly: false
  };
}

/** Builds a `PATCH /api/settings/providers/:providerId` body that replaces only
 *  the provider's model list while preserving its saved connection fields. */
export function buildModelsUpdateRequest(
  baseline: Pick<ProviderForm, "type">,
  models: ModelForm[]
): UpdateProviderRequest {
  return {
    models: models.map((model) => modelCapabilityForPayload(model, baseline.type))
  };
}

/**
 * Build the providers patch for a per-card save or delete.
 *
 * The server's applyModelsPatch REPLACES the entire providers record with the
 * patch contents, so every card must contribute: the saved card its current
 * form, every other card its baseline, and unsaved-new cards (baseline null)
 * are skipped unless they are the save target. The deleted card is skipped
 * entirely.
 */
export function buildProvidersPatch(
  cards: ProviderCard[],
  target: { savedId?: string; deletedId?: string }
): SettingsConfigUpdate {
  const providers: Record<string, ProviderSettingsUpdate> = {};
  const seen = new Set<string>();
  for (const card of cards) {
    if (card.form.id === target.deletedId) continue;
    const provider = card.form.id === target.savedId ? card.form : card.baseline;
    if (!provider) continue;
    const name = providerKey(provider);
    if (!isValidProviderName(name))
      throw new Error("Provider names may use letters, numbers, dot, underscore, and hyphen.");
    if (seen.has(name)) throw new Error(`Duplicate provider name: ${name}`);
    seen.add(name);
    providers[name] = buildProviderPayload(provider, card.baseline);
  }
  return { models: { providers } };
}

/** A model row as a provider starts with it: text and images, reasoning on. */
export function newModelForm(modelId: string): ModelForm {
  return {
    id: randomId(),
    modelId,
    input: [...DEFAULT_MODEL_INPUTS],
    supportsReasoning: true,
    protocol: "responses",
    kind: "chat"
  };
}

export function makeNewProvider(
  existing: ProviderForm[],
  templateId: ProviderSetupTemplateId = "openai-compatible"
): ProviderForm {
  const template =
    PROVIDER_SETUP_TEMPLATES.find((item) => item.id === templateId) ??
    PROVIDER_SETUP_TEMPLATES.at(-1)!;
  const name = uniqueProviderName(existing, template.defaultName);
  const models = template.defaultModelIds.filter(Boolean).map((modelId) => newModelForm(modelId));
  const acpDefaults = template.type === "acp" ? defaultAcpConfigForPreset(template.acpPreset ?? "custom") : null;
  return {
    id: randomId(),
    originalName: "",
    name,
    type: template.type,
    baseURL: template.type === "codex" || template.type === "acp" ? "" : PROVIDER_BASE_URL_DEFAULTS[template.type].baseURL,
    organizationId: "",
    proxyMode: "system",
    proxy: "",
    proxyAuthConfigured: false,
    clearProxyAuth: false,
    serviceTier: "",
    billing: providerBilling({ type: template.type }),
    models,
    apiKey: "",
    clearApiKey: false,
    configured: false,
    auth: undefined,
    acpPreset: acpDefaults?.preset ?? "custom",
    acpCommand: acpDefaults?.command ?? "",
    acpArgs: formatAcpArgs(acpDefaults?.args ?? []),
    acpAppDataDir: acpDefaults?.appDataDir ?? "",
    acpModelProvider: acpDefaults?.modelProvider ?? "",
    acpEnv: formatAcpEnv(acpDefaults?.env)
  };
}

/** Suffix sequence starts at 2: `openai`, `openai-2`, `openai-3`, … using the
 *  same Unicode case-folded key as the server's display-name uniqueness check. */
function uniqueProviderName(existing: ProviderForm[], baseName: string): string {
  const keys = new Set(existing.map((provider) => providerDisplayNameKey(provider.name)));
  if (!keys.has(providerDisplayNameKey(baseName))) return baseName;
  let index = 2;
  while (keys.has(providerDisplayNameKey(`${baseName}-${index}`))) index += 1;
  return `${baseName}-${index}`;
}

export function isValidProviderName(name: string) {
  return /^[A-Za-z0-9._-]+$/.test(name.trim());
}

export function setModelInput(
  input: ModelInputType[],
  value: ModelInputType,
  enabled: boolean
): ModelInputType[] {
  const values = new Set<ModelInputType>(normalizeModelInputs(input));
  if (enabled) {
    values.add(value);
  } else if (value !== "text") {
    values.delete(value);
  }
  return [...values];
}

function normalizeModelInputs(input: ModelInputType[]): ModelInputType[] {
  const values = new Set<ModelInputType>(["text"]);
  if (input.includes("image")) values.add("image");
  return [...values];
}

/** Reasoning is on unless the stored model says off. */
function reasoningForForm(value: boolean | undefined): boolean {
  return value !== false;
}

function modelCapabilityForPayload(model: ModelForm, providerType: ProviderType): ModelCapabilitySettings {
  return {
    id: model.modelId.trim(),
    input: normalizeModelInputs(model.input),
    supportsReasoning: model.supportsReasoning,
    // Only a custom provider chooses its models' API; "responses" is the default.
    ...(providerType === "openai-compatible" && model.protocol !== "responses" ? { protocol: model.protocol } : {}),
    // Only a custom provider serves decision models.
    ...(providerType === "openai-compatible" && model.kind === "decision" ? { kind: "decision" as const } : {}),
    ...(model.price ? { price: model.price } : {}),
    // A decision model has no cache lifetime; one typed before it became one is hidden.
    ...(model.kind !== "decision" && model.cacheLifetimeMinutes?.trim() ? { cacheLifetimeMinutes: Number(model.cacheLifetimeMinutes.trim()) } : {})
  };
}

function serviceTierForForm(value: string | undefined): ServiceTier {
  if (value === "priority" || value === "flex") return value;
  return "";
}
