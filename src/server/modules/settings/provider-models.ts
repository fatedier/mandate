import type {
  CodexModelProviderOptionDto,
  ProviderModelCatalogItem
} from "../../../shared/api-contracts.js";
import {
  DEFAULT_MODEL_INPUTS,
  SETTINGS_NUMBER_LIMITS,
  cindyProtocolForWireApi,
  fallbackCindyModelProtocol,
  isLikelyEmbeddingModelId,
  isOpenCodeProviderType,
  providerSupportsEmbedding,
  type ModelInputType,
  type ModelKind
} from "../../../shared/settings.js";
import { cindyModelApi } from "../../config/cindy-model-apis.js";
import {
  CHATGPT_PLAN_RESOURCE,
  CODEX_AUTH_MESSAGES,
  getCodexAuthStatus,
  resolveCodexAccess,
  type CodexAuthStoreSource
} from "../codex/codex-auth-store.js";
import { listChatGptPlanModels } from "../codex/chatgpt-plan-models.js";
import { getCindyAuthStatus, type CindyAuthStoreSource } from "../cindy/cindy-auth-store.js";
import { fetchCindyModels } from "../cindy/cindy-api.js";
import type { ProviderConfig } from "../../config.js";
import type { HttpClient } from "../../platform/http/http-client.js";
import { logError } from "../../platform/logger.js";
import { redactSecrets } from "../../platform/text/text.js";
import { errorText } from "../../../shared/error-text.js";
import { kiloApisOfListing, type KiloApi } from "../../config/kilo-model-apis.js";
import { opencodeStoredModelApi, type OpenCodeWireApi } from "../../config/opencode-model-apis.js";
import { opencodeHeaders, opencodeModelsUrl, parseOpenCodeModelsCatalog } from "../opencode/opencode-api.js";
import { isAllowedAcpModelId } from "../../../shared/settings.js";
import { probeAcpProvider, type AcpProbeResult } from "../acp/acp-client-manager.js";
import type { AcpProviderConfig } from "../../../shared/settings.js";

export interface ProviderModelsResult {
  providerType: string;
  /** `plan`: the models a signed-in ChatGPT plan offers. */
  source: "plan" | "configured" | "live";
  models: ProviderModelCatalogItem[];
  /** How many models the provider itself listed (live only). */
  listedCount?: number;
  /** Configured Codex `model_providers` discovered via `modelProvider/list`. */
  codexProviders?: CodexModelProviderOptionDto[];
  /** Why a live listing that was attempted failed; the result then falls
   *  back to the configured models. */
  failure?: ListingFailure;
  /** A Kilo listing's per-model API tags (models not on Chat), for the
   *  registry; never sent to the client. */
  kiloApis?: ReadonlyMap<string, KiloApi>;
  /** An OpenCode listing's per-model wire API tags, for the registry;
   *  never sent to the client. */
  opencodeApis?: ReadonlyMap<string, OpenCodeWireApi>;
  /** True when a Cindy listing changed effective per-model wire APIs, so the
   *  runtime must rebuild providers; never sent to the client. */
  cindyApisChanged?: boolean;
}

interface ListingFailure {
  message: string;
  httpStatus?: number;
}

interface FetchProviderModelsDeps {
  httpClient?: HttpClient;
  /** The provider's name: a ChatGPT or Cindy sign-in is kept by it. */
  providerName?: string;
  authStore?: CodexAuthStoreSource;
  cindyAuthStore?: CindyAuthStoreSource;
  /** Custom ACP model prober (tests); defaults to `probeAcpProvider` when `httpClient` is set. */
  probeAcp?: (config: AcpProviderConfig) => Promise<AcpProbeResult>;
}

const FETCH_TIMEOUT_MS = 10_000;

/**
 * The provider's model catalog. Three sources, in order of preference:
 * a ChatGPT plan lists its signed-in account's models; anything with a key
 * is asked live over its models API; when that can't happen (no key, no client, fetch/parse
 * failure) the catalog degrades to the models already configured — the
 * add-model UI then leans on its custom-id entry.
 */
export async function fetchProviderModels(
  provider: ProviderConfig,
  deps: FetchProviderModelsDeps = {}
): Promise<ProviderModelsResult> {
  if (provider.type === "codex") return fetchChatGptPlanModels(provider, deps);
  if (provider.type === "cindy") return fetchCindyPlanModels(provider, deps);
  if (provider.type === "acp") return fetchAcpProviderModels(provider, deps);
  if (isOpenCodeProviderType(provider.type)) return fetchOpenCodeModels(provider, deps.httpClient, deps.providerName);

  const listing = await fetchLiveModels(provider, deps.httpClient);
  if (!listing.ok) {
    return {
      providerType: provider.type,
      source: "configured",
      models: provider.models.map(toCatalogItem),
      ...(listing.failure ? { failure: listing.failure } : {})
    };
  }
  const live = listing.entries;

  // Configured entries win on capability values (the user's toggles) and stay
  // present when the API no longer lists them; they keep the listing's
  // declaration so the editor can say what the list says.
  const byId = new Map<string, ProviderModelCatalogItem>();
  for (const entry of live) byId.set(entry.id, liveCatalogItem(entry));
  for (const model of provider.models) {
    const liveItem = byId.get(model.id);
    const declared = liveItem?.declared;
    const contextWindowTokens = liveItem?.contextWindowTokens;
    byId.set(model.id, {
      ...toCatalogItem(model),
      ...(declared ? { declared } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
    });
  }
  return {
    providerType: provider.type,
    source: "live",
    models: Array.from(byId.values()),
    listedCount: live.length,
    ...(listing.kiloApis ? { kiloApis: listing.kiloApis } : {})
  };
}

/** Lists models from an OpenCode Go or OpenCode Console `/v1/models` endpoint,
 *  capturing MIME modalities, context windows, reasoning flags, embeddings,
 *  and per-model wire APIs while filtering unsupported media/decision models. */
async function fetchOpenCodeModels(
  provider: ProviderConfig,
  httpClient: HttpClient | undefined,
  providerName?: string
): Promise<ProviderModelsResult> {
  const configured = (failure?: ListingFailure): ProviderModelsResult => ({
    providerType: provider.type,
    source: "configured",
    models: provider.models.map(toCatalogItem),
    ...(failure ? { failure } : {})
  });
  if (!isOpenCodeProviderType(provider.type)) return configured();
  const url = opencodeModelsUrl(provider.baseURL, provider.type);
  if (!httpClient || !provider.apiKey || !url) return configured();
  try {
    const res = await httpClient.fetch(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${provider.apiKey}`,
        ...(opencodeHeaders(provider.organizationId) ?? {})
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!res.ok) return configured(await refusal(res, provider));
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      return configured(UNREADABLE);
    }
    const parsed = parseOpenCodeModelsCatalog(payload, providerSupportsEmbedding(provider.type));
    if (!parsed) return configured(UNREADABLE);

    const byId = new Map<string, ProviderModelCatalogItem>();
    for (const item of parsed.items) byId.set(item.id, item);
    for (const model of provider.models) {
      const liveItem = byId.get(model.id);
      const declared = liveItem?.declared;
      const contextWindowTokens = liveItem?.contextWindowTokens;
      byId.set(model.id, {
        ...toCatalogItem(model),
        ...(declared ? { declared } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
      });
    }
    let opencodeApis = parsed.apis;
    if (opencodeApis && providerName && parsed.degradedIds.size > 0) {
      opencodeApis = new Map(opencodeApis);
      for (const id of parsed.degradedIds) {
        if (!opencodeApis.has(id)) {
          const existing = opencodeStoredModelApi(providerName, id);
          if (existing) opencodeApis.set(id, existing);
        }
      }
    }
    return {
      providerType: provider.type,
      source: "live",
      models: Array.from(byId.values()),
      listedCount: parsed.items.length,
      ...(opencodeApis ? { opencodeApis } : {})
    };
  } catch (err) {
    logError("provider-models", err, `live model listing failed for ${provider.type}`);
    return configured({ message: oneLine(redactProviderMessage(errorText(err), provider)) });
  }
}

interface LiveModelEntry {
  id: string;
  inputModalities?: string[];
  supportedParameters?: string[];
  kind?: ModelKind;
  contextWindowTokens?: number;
}

function parseCatalogContextWindow(value: unknown): number | undefined {
  const limits = SETTINGS_NUMBER_LIMITS.models.contextWindowTokens;
  return typeof value === "number" && Number.isInteger(value) && value >= limits.min && value <= limits.max
    ? value
    : undefined;
}

/** The request parameters that mean "this model reasons" in an
 *  OpenRouter-shaped `supported_parameters`. */
const REASONING_PARAMETERS = ["reasoning", "include_reasoning", "reasoning_effort"];

function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

/** The listed models; or no attempt (no key, no client, no URL); or why
 *  the attempt failed. */
type LiveListing =
  | { ok: true; entries: LiveModelEntry[]; kiloApis?: ReadonlyMap<string, KiloApi> }
  | { ok: false; failure?: ListingFailure };

const UNREADABLE: ListingFailure = { message: "The provider's model list could not be read." };

async function fetchLiveModels(
  provider: ProviderConfig,
  httpClient: HttpClient | undefined
): Promise<LiveListing> {
  const url = modelsUrl(provider);
  if (!httpClient || !provider.apiKey || !url) return { ok: false };
  try {
    const res = await httpClient.fetch(url, {
      method: "GET",
      headers: modelsHeaders(provider),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!res.ok) return { ok: false, failure: await refusal(res, provider) };
    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      return { ok: false, failure: UNREADABLE };
    }
    const entries = provider.type === "google"
      ? googleEntries(payload)
      : openAiShapedEntries(payload, providerSupportsEmbedding(provider.type));
    if (!entries) return { ok: false, failure: UNREADABLE };
    const kiloApis = provider.type === "kilo" ? kiloApisOfListing(payload) : null;
    return { ok: true, entries, ...(kiloApis ? { kiloApis } : {}) };
  } catch (err) {
    logError("provider-models", err, `live model listing failed for ${provider.type}`);
    return { ok: false, failure: { message: oneLine(redactProviderMessage(errorText(err), provider)) } };
  }
}

const SENSITIVE_ACP_ARG_FLAG_RE = /^--?(?:[a-z0-9._-]*(?:key|token|secret|pass|pwd|auth|cred|cookie|header|proxy|bearer)[a-z0-9._-]*|h|u|user|c|config)$/i;

/** Scrubs the provider's own configured API key, proxy credentials, and ACP
 *  env/arg credentials in addition to pattern-based redaction so custom-format
 *  keys echoed by an upstream refusal or CLI stderr never leak into responses
 *  or chat history. */
function redactProviderMessage(text: string, provider?: ProviderConfig): string {
  // Pattern-based redaction first preserves proxy scheme/host/port (`socks5://[REDACTED]@host:port`)
  // before scrubbing any standalone custom-format keys or extracted credentials.
  let out = redactSecrets(text);
  const secrets = new Set<string>();
  const addUrlCredentials = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.password && parsed.password.length >= 4) {
        secrets.add(parsed.password);
        try {
          const decoded = decodeURIComponent(parsed.password);
          if (decoded.length >= 4) secrets.add(decoded);
        } catch {
          // leave encoded password
        }
      }
      if (parsed.username && parsed.username.length >= 4) {
        secrets.add(parsed.username);
      }
    } catch {
      // not a URL
    }
  };
  const addSecret = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    if (trimmed.length >= 4) secrets.add(trimmed);
    addUrlCredentials(trimmed);
  };
  addSecret(provider?.apiKey);
  if (provider?.proxy && provider.proxy.trim().toLowerCase() !== "direct") {
    addUrlCredentials(provider.proxy);
  }
  if (provider?.acp?.env) {
    for (const value of Object.values(provider.acp.env)) addSecret(value);
  }
  if (Array.isArray(provider?.acp?.args)) {
    let nextIsSecret = false;
    for (const arg of provider.acp.args) {
      if (nextIsSecret) {
        addSecret(arg);
        nextIsSecret = false;
        continue;
      }
      const eq = arg.indexOf("=");
      if (eq > 0 && arg.startsWith("-") && SENSITIVE_ACP_ARG_FLAG_RE.test(arg.slice(0, eq))) {
        addSecret(arg.slice(eq + 1));
        continue;
      }
      if (SENSITIVE_ACP_ARG_FLAG_RE.test(arg)) {
        nextIsSecret = true;
      }
    }
  }
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

/** A refused listing, in the provider's own words where it gave some. Markup
 *  (a gateway's HTML page for a wrong path, whatever its content type) is not
 *  words: the status alone. */
async function refusal(res: Response, provider?: ProviderConfig): Promise<ListingFailure> {
  return refusalOf(res.status, res.statusText, await res.text().catch(() => ""), provider);
}

function refusalOf(httpStatus: number, statusText: string, body: string, provider?: ProviderConfig): ListingFailure {
  let detail = body.trimStart().startsWith("<") ? "" : body;
  try {
    const json = JSON.parse(body) as Record<string, unknown>;
    const error = json?.error;
    const nested = error && typeof error === "object" ? (error as Record<string, unknown>).message : undefined;
    const said = [nested, error, json?.message].find((value): value is string => typeof value === "string");
    if (said) detail = said;
  } catch {
    // not JSON: the body text as it came
  }
  const status = `${httpStatus}${statusText ? ` ${statusText}` : ""}`;
  return { message: oneLine(redactProviderMessage(detail.trim() ? `${status}: ${detail}` : status, provider)), httpStatus };
}

/** One line of at most 200 characters. */
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** An OpenAI-shaped list (`data[]`): OpenAI and gateways. */
function openAiShapedEntries(payload: unknown, allowEmbedding: boolean): LiveModelEntry[] | null {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  return data.flatMap((raw): LiveModelEntry[] => {
    const entry = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) return [];
    const architecture = entry.architecture && typeof entry.architecture === "object"
      ? entry.architecture as Record<string, unknown>
      : {};
    const mode = typeof entry.mode === "string" ? entry.mode.trim().toLowerCase() : "";
    const outputModalities = stringArray(architecture.output_modalities)?.map((m) => m.trim().toLowerCase());
    const explicitEmbedding = mode === "embedding" || mode === "embeddings"
      || (outputModalities !== undefined
        && outputModalities.length > 0
        && outputModalities.every((m) => m === "embedding" || m === "embeddings"));
    const explicitNonEmbedding = mode === "chat" || mode === "responses"
      || (outputModalities !== undefined && outputModalities.length > 0 && !explicitEmbedding);
    const isEmbedding = allowEmbedding && (explicitEmbedding || (!explicitNonEmbedding && !mode && isLikelyEmbeddingModelId(id)));
    if (isEmbedding) {
      return [{ id, kind: "embedding" }];
    }
    const inputModalities = stringArray(architecture.input_modalities);
    const supportedParameters = stringArray(entry.supported_parameters);
    const topProvider = entry.top_provider && typeof entry.top_provider === "object"
      ? entry.top_provider as Record<string, unknown>
      : null;
    const contextWindowTokens =
      parseCatalogContextWindow(entry.context_length)
      ?? parseCatalogContextWindow(topProvider?.context_length)
      ?? parseCatalogContextWindow(entry.context_window)
      ?? parseCatalogContextWindow(entry.max_input_tokens)
      ?? parseCatalogContextWindow(entry.max_context_length);
    return [{
      id,
      ...(inputModalities ? { inputModalities } : {}),
      ...(supportedParameters ? { supportedParameters } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
    }];
  });
}

/** Google's list (`models[]`, names as `models/<id>`): chat models that
 *  generate content plus embedding models that support `embedContent`. */
function googleEntries(payload: unknown): LiveModelEntry[] | null {
  const models = (payload as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return null;
  return models.flatMap((raw): LiveModelEntry[] => {
    const entry = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const id = name.replace(/^models\//, "");
    const methods = stringArray(entry.supportedGenerationMethods);
    if (!id || !methods) return [];
    if (methods.includes("generateContent")) {
      const contextWindowTokens = parseCatalogContextWindow(entry.inputTokenLimit);
      return [{
        id,
        ...(typeof entry.thinking === "boolean" ? { supportedParameters: entry.thinking ? ["reasoning"] : [] } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
      }];
    }
    if (methods.includes("embedContent")) {
      return [{ id, kind: "embedding" }];
    }
    return [];
  });
}

/** A listed model: on unless its list declares otherwise. */
function liveCatalogItem(entry: LiveModelEntry): ProviderModelCatalogItem {
  if (entry.kind === "embedding") {
    return {
      id: entry.id,
      input: ["text"],
      supportsReasoning: false,
      kind: "embedding",
      declared: { image: false, reasoning: false }
    };
  }
  const declared: { image?: boolean; reasoning?: boolean } = {};
  if (entry.inputModalities) declared.image = entry.inputModalities.includes("image");
  if (entry.supportedParameters) {
    declared.reasoning = REASONING_PARAMETERS.some((p) => entry.supportedParameters!.includes(p));
  }
  return {
    id: entry.id,
    input: declared.image === false ? ["text"] : [...DEFAULT_MODEL_INPUTS],
    ...(declared.reasoning === false ? { supportsReasoning: false } : {}),
    ...(Object.keys(declared).length > 0 ? { declared } : {}),
    ...(entry.contextWindowTokens !== undefined ? { contextWindowTokens: entry.contextWindowTokens } : {})
  };
}

function modelsUrl(provider: ProviderConfig): string | null {
  // Google pages at most 1000 models; one page holds them all.
  if (provider.type === "google") {
    const base = trimSlash(provider.baseURL);
    return base ? `${base}/models?pageSize=1000` : null;
  }
  // OpenAI-compatible (openai, kilo, gateways): the configured base already
  // carries its version segment by convention.
  const base = trimSlash(provider.baseURL);
  if (!base) return null;
  return `${base}/models`;
}

function modelsHeaders(provider: ProviderConfig): Record<string, string> {
  if (provider.type === "google") return { "x-goog-api-key": provider.apiKey };
  // Kilo lists by organisation, as Kilo's own client asks for it.
  const organization = provider.type === "kilo" ? provider.organizationId?.trim() : "";
  return { authorization: `Bearer ${provider.apiKey}`, ...(organization ? { "X-KiloCode-OrganizationId": organization } : {}) };
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function toCatalogItem(model: ProviderConfig["models"][number]): ProviderModelCatalogItem {
  return {
    id: model.id,
    input: normalizeModelInputs(model.input),
    ...(typeof model.supportsReasoning === "boolean"
      ? { supportsReasoning: model.supportsReasoning }
      : {}),
    ...(model.kind ? { kind: model.kind } : {})
  };
}

/** The signed-in account's models, ahead of any the user added by hand. */
async function fetchChatGptPlanModels(
  provider: ProviderConfig,
  deps: FetchProviderModelsDeps
): Promise<ProviderModelsResult> {
  const configured = (failure?: ListingFailure): ProviderModelsResult => ({
    providerType: provider.type,
    source: "configured",
    models: provider.models.map(toCatalogItem),
    ...(failure ? { failure } : {})
  });
  if (!deps.httpClient || !deps.providerName) return configured();
  // Not signed in is a state the page shows, not a failure to log.
  if (getCodexAuthStatus(deps.providerName, deps.authStore).status !== "authenticated") {
    return configured({ message: CODEX_AUTH_MESSAGES.notSignedIn(deps.providerName) });
  }
  try {
    const access = await resolveCodexAccess(deps.providerName, deps.authStore, { httpClient: deps.httpClient });
    const listing = await listChatGptPlanModels(access.access, deps.httpClient, provider.baseURL || CHATGPT_PLAN_RESOURCE);
    if (!listing.ok) {
      return configured(listing.httpStatus
        ? refusalOf(listing.httpStatus, "", listing.body ?? "", provider)
        : { message: oneLine(redactProviderMessage(listing.message, provider)) });
    }
    const byId = new Map<string, ProviderModelCatalogItem>();
    for (const id of listing.slugs) byId.set(id, { id, input: [...DEFAULT_MODEL_INPUTS], supportsReasoning: true });
    // The user's own entries win, and stay when the account no longer lists them.
    for (const model of provider.models) byId.set(model.id, toCatalogItem(model));
    return { providerType: provider.type, source: "plan", models: Array.from(byId.values()), listedCount: listing.slugs.length };
  } catch (err) {
    logError("provider-models", err, "ChatGPT plan model listing failed");
    return configured({ message: oneLine(redactSecrets(errorText(err))) });
  }
}

/** Lists the signed-in Cindy account's available chat models, falling back to configured models on failure. */
async function fetchCindyPlanModels(
  provider: ProviderConfig,
  deps: FetchProviderModelsDeps
): Promise<ProviderModelsResult> {
  const cindyConfiguredItem = (model: ProviderConfig["models"][number]): ProviderModelCatalogItem => {
    const base = toCatalogItem(model);
    if (base.kind) return base;
    const detected = deps.providerName
      ? cindyProtocolForWireApi(cindyModelApi(deps.providerName, model.id))
      : undefined;
    return {
      ...base,
      protocol: model.protocol ?? detected ?? fallbackCindyModelProtocol(model.id)
    };
  };
  const configured = (failure?: ListingFailure): ProviderModelsResult => ({
    providerType: provider.type,
    source: "configured",
    models: provider.models.map(cindyConfiguredItem),
    ...(failure ? { failure } : {})
  });
  if (!deps.providerName) return configured();
  if (getCindyAuthStatus(deps.providerName, deps.cindyAuthStore).status !== "authenticated") {
    return configured({ message: `Cindy "${deps.providerName}" is not signed in.` });
  }
  try {
    const listing = await fetchCindyModels(deps.providerName, {
      httpClient: deps.httpClient,
      authStore: deps.cindyAuthStore
    });
    const byId = new Map<string, ProviderModelCatalogItem>();
    for (const item of listing.models) byId.set(item.id, item);
    for (const model of provider.models) {
      const liveItem = byId.get(model.id);
      const declared = liveItem?.declared;
      const contextWindowTokens = liveItem?.contextWindowTokens;
      const base = toCatalogItem(model);
      const protocol = !base.kind
        ? (liveItem?.protocol ?? model.protocol ?? cindyProtocolForWireApi(cindyModelApi(deps.providerName, model.id)) ?? fallbackCindyModelProtocol(model.id))
        : undefined;
      byId.set(model.id, {
        ...base,
        ...(protocol ? { protocol } : {}),
        ...(declared ? { declared } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
      });
    }
    return {
      providerType: provider.type,
      source: "plan",
      models: Array.from(byId.values()),
      listedCount: listing.models.length,
      ...(listing.modelApisChanged ? { cindyApisChanged: true } : {})
    };
  } catch (err) {
    logError("provider-models", err, "Cindy model listing failed");
    return configured({ message: oneLine(redactSecrets(errorText(err))) });
  }
}

/** Probes an ACP CLI for its live model list, falling back to configured models on failure. */
async function fetchAcpProviderModels(
  provider: ProviderConfig,
  deps: FetchProviderModelsDeps
): Promise<ProviderModelsResult> {
  const configured = (failure?: ListingFailure): ProviderModelsResult => ({
    providerType: provider.type,
    source: "configured",
    models: provider.models
      .filter((m) => isAllowedAcpModelId(provider.acp?.preset, m.id))
      .map(toCatalogItem),
    ...(failure ? { failure } : {})
  });
  const acpCfg = provider.acp;
  if (!acpCfg?.command.trim()) {
    return configured({ message: "ACP command is not configured." });
  }
  const prober = deps.probeAcp ?? (deps.httpClient ? probeAcpProvider : null);
  if (!prober) return configured();
  try {
    const probed = await prober(acpCfg);
    const allowedProbed = probed.models.filter((item) => isAllowedAcpModelId(acpCfg.preset, item.id));
    const byId = new Map<string, ProviderModelCatalogItem>();
    for (const item of allowedProbed) byId.set(item.id, item);
    for (const model of provider.models) {
      if (isAllowedAcpModelId(acpCfg.preset, model.id)) byId.set(model.id, toCatalogItem(model));
    }
    return {
      providerType: provider.type,
      source: "live",
      models: Array.from(byId.values()),
      listedCount: allowedProbed.length,
      ...(probed.codexProviders ? { codexProviders: probed.codexProviders } : {})
    };
  } catch (err) {
    logError("provider-models", err, "ACP model probe failed");
    return configured({ message: oneLine(redactProviderMessage(errorText(err), provider)) });
  }
}

function normalizeModelInputs(input: readonly ModelInputType[] = []): ModelInputType[] {
  return Array.from(new Set<ModelInputType>(["text", ...input]));
}
