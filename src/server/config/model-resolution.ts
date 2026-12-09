import type { LlmApi } from "../../shared/llm-api.js";
import { kiloModelApi } from "./kilo-model-apis.js";
import { isObject } from "./json.js";
import {
  MODEL_INPUT_TYPES,
  PROVIDER_DEFAULTS,
  isValidProviderName,
  normalizeAcpProviderConfig,
  normalizeOptionalString,
  normalizeProviderName,
  normalizeProviderType,
  normalizeProviderServiceTier,
  normalizeReasoningEffort,
  normalizeServiceTier
} from "./normalizers.js";
import { DEFAULT_CONFIG, emptyResolvedProvider } from "./defaults.js";
import type {
  AgentRoute,
  Config,
  JsonObject,
  ModelCapabilityConfig,
  ModelInputType,
  ProviderConfig,
  ResolvedProviderConfig
} from "./types.js";
import {
  DEFAULT_MODEL_INPUTS,
  PROVIDER_BILLING_VALUES,
  inferVoiceEndpointMode,
  isValidProviderProxy,
  normalizeProviderDisplayName,
  normalizeProviderProxy,
  parseModelPriceSetting,
  serviceTierTaken,
  stepTakesServiceTier,
  type AgentModelSelection,
  type ModelProtocol,
  type ServiceTier
} from "../../shared/settings.js";
import type { ProviderBilling } from "../../shared/api/pricing.js";

/** User-facing display name for a configured provider id, falling back to the
 *  id itself when no separate display name is set or the provider is absent. */
export function providerDisplayName(config: Pick<Config, "models">, providerId: string): string {
  if (!Object.hasOwn(config.models.providers, providerId)) return providerId;
  const name = config.models.providers[providerId]?.name;
  return name ? name : providerId;
}

/** A ChatGPT plan's requests go to the one API its sign-in is for; an address
 *  saved before (the older Codex sign-in's backend) is not used. */
export function normalizeModelsConfig(config: Config) {
  const providers: Record<string, ProviderConfig> = {};
  for (const [id, rawConfig] of Object.entries(config.models.providers ?? {})) {
    if (!isValidProviderName(id)) continue;
    const type = normalizeProviderType(rawConfig.type);
    if (!type) continue;
    const defaults = PROVIDER_DEFAULTS[type] ?? { baseURL: "" };
    const acp = type === "acp" ? normalizeAcpProviderConfig(rawConfig.acp) : undefined;
    const proxy = type !== "acp" ? validProxyOf(rawConfig.proxy) : "";
    const displayName = normalizeProviderDisplayName(rawConfig.name) ?? id;
    providers[id] = {
      name: displayName,
      type,
      baseURL: type === "codex" || type === "acp" ? defaults.baseURL : normalizeOptionalString(rawConfig.baseURL) || defaults.baseURL,
      ...(proxy ? { proxy } : {}),
      apiKey: providerApiKey(type, rawConfig.apiKey),
      models: normalizeModelCapabilities(rawConfig.models, type),
      ...(type === "kilo"
        ? { organizationId: normalizeOptionalString(rawConfig.organizationId) }
        : {}),
      ...(type === "codex" || (type === "acp" && acp?.preset === "codex")
        ? { serviceTier: normalizeProviderServiceTier(rawConfig.serviceTier) }
        : {}),
      ...(acp ? { acp } : {}),
      ...billingOf(rawConfig.billing)
    };
  }
  config.models.providers = providers;
  const rawPrices = (config.models as { prices?: unknown }).prices;
  config.models.prices = { autoUpdate: !(rawPrices && typeof rawPrices === "object" && (rawPrices as { autoUpdate?: unknown }).autoUpdate === false) };
  config.models.default.model = normalizeModelRef(config.models.default.model, "");
  config.models.default.reasoningEffort = normalizeReasoningEffort(
    config.models.default.reasoningEffort
  );
  const defaultTier = normalizeServiceTier(config.models.default.serviceTier);
  if (defaultTier) config.models.default.serviceTier = defaultTier;
  else delete config.models.default.serviceTier;
  config.models.default.modelFallbacks = normalizeAgentModelSelectionList(
    config.models.default.modelFallbacks,
    config.models.default.model
  ).filter((selection) => selection.model !== config.models.default.model);
}

export const AGENT_ROUTES: readonly AgentRoute[] = ["worker", "manager", "personal", "voiceAssistant", "dream", "extraction", "subagent", "page", "skillReview"];

export function normalizeAgentModelConfig(config: Config, fileAgent: JsonObject = {}) {
  const defaultSelection: AgentModelSelection = {
    model: config.models.default.model,
    reasoningEffort: config.models.default.reasoningEffort,
    ...tierField(config.models.default.serviceTier)
  };
  for (const route of AGENT_ROUTES) resolveAgentRoute(config, fileAgent, route, defaultSelection);
  // Voice assistant is native-only: when models.default uses ACP, its resolved
  // chain filters out ACP steps, so its override flag is read from the file.
  config.agent.voiceAssistantRouteSet =
    hasExplicitAgentSelection(fileAgent, "voiceAssistantModel") ||
    hasExplicitAgentSelection(fileAgent, "voiceAssistantModelFallbacks");
  // Unset, the subagent route is not the default's: a subagent runs on the
  // route of the agent that started it. Whether the file sets it is kept,
  // from the file alone; a flag a hand edit wrote there decides nothing.
  config.agent.subagentRouteSet =
    hasExplicitAgentSelection(fileAgent, "subagentModel") ||
    hasExplicitAgentSelection(fileAgent, "subagentModelFallbacks");
  // The page updates' route, likewise: unset, a page subagent runs as subagents do.
  config.agent.pageRouteSet =
    hasExplicitAgentSelection(fileAgent, "pageModel") ||
    hasExplicitAgentSelection(fileAgent, "pageModelFallbacks");
  // The skill review's route: unset, whatever the Dream runs on (its own
  // route, or the default's), as Routing says.
  config.agent.skillReviewRouteSet =
    hasExplicitAgentSelection(fileAgent, "skillReviewModel") ||
    hasExplicitAgentSelection(fileAgent, "skillReviewModelFallbacks");
  if (!config.agent.skillReviewRouteSet) {
    config.agent.skillReview = config.agent.dream;
    config.agent.skillReviewModel = config.agent.dreamModel;
    config.agent.skillReviewModelFallbacks = config.agent.dreamModelFallbacks;
    config.agent.skillReviewFallbacks = config.agent.dreamFallbacks;
  }
  for (const route of JUDGEMENT_ROUTES) resolveJudgementRoute(config, fileAgent, route);
  config.agent.managerRequestCheckRouteSet =
    hasExplicitAgentSelection(fileAgent, "managerRequestCheckModel") ||
    hasExplicitAgentSelection(fileAgent, "managerRequestCheckModelFallbacks");
  config.agent.managerStopCheckRouteSet =
    hasExplicitAgentSelection(fileAgent, "managerStopCheckModel") ||
    hasExplicitAgentSelection(fileAgent, "managerStopCheckModelFallbacks");
  config.agent.memoryRepeatCheckRouteSet =
    hasExplicitAgentSelection(fileAgent, "memoryRepeatCheckModel") ||
    hasExplicitAgentSelection(fileAgent, "memoryRepeatCheckModelFallbacks");
  config.agent.toolReviewScreenRouteSet =
    hasExplicitAgentSelection(fileAgent, "toolReviewScreenModel") ||
    hasExplicitAgentSelection(fileAgent, "toolReviewScreenModelFallbacks");
  config.agent.toolReviewSecondLookRouteSet =
    hasExplicitAgentSelection(fileAgent, "toolReviewSecondLookModel") ||
    hasExplicitAgentSelection(fileAgent, "toolReviewSecondLookModelFallbacks");
  // The uses' On switches and idle compaction's numbers are the file's, or
  // the defaults (defaults.ts), as the check let them through.
}

export const JUDGEMENT_ROUTES = ["decisions", "managerRequestCheck", "managerStopCheck", "memoryRepeatCheck", "toolReviewScreen", "toolReviewSecondLook"] as const;

/** A judgement route: its own model and fallbacks where the file sets them,
 *  else nothing at all — unlike an agent route, never the default's. */
function resolveJudgementRoute(
  config: Config,
  fileAgent: JsonObject,
  route: (typeof JUDGEMENT_ROUTES)[number]
) {
  const modelKey = `${route}Model` as const;
  const fallbacksKey = `${route}ModelFallbacks` as const;
  const selection = hasExplicitAgentSelection(fileAgent, modelKey)
    ? normalizeAgentModelSelection(config.agent[modelKey], "")
    : { model: "", reasoningEffort: "provider-default" as const };
  const resolved = resolveModelSelection(config, selection);
  config.agent[route] = resolved;
  config.agent[modelKey] = { model: resolved.modelRef, reasoningEffort: resolved.reasoningEffort, ...tierField(selection.serviceTier) };
  const fallbacks = hasExplicitAgentSelection(fileAgent, fallbacksKey)
    ? normalizeAgentModelSelectionList(config.agent[fallbacksKey], resolved.modelRef)
      .filter((fallback) => fallback.model !== resolved.modelRef)
    : [];
  config.agent[fallbacksKey] = fallbacks;
  config.agent[`${route}Fallbacks` as const] = resolvedFallbackProviders(config, fallbacks);
}

/** The models a use of Decisions asks, in order, while it is on: its own
 *  route while that is set, else Decisions' while Decisions is on; none, it
 *  is off. */
function judgementUseChain(config: Config, use: "managerRequestCheck" | "managerStopCheck" | "memoryRepeatCheck"): ResolvedProviderConfig[] {
  const agent = config.agent;
  if (!agent[`${use}Enabled`]) return [];
  const chain = agent[`${use}RouteSet`]
    ? [agent[use], ...agent[`${use}Fallbacks`]]
    : agent.decisionsEnabled ? [agent.decisions, ...agent.decisionsFallbacks] : [];
  return chain.filter((step) => step.provider && step.model);
}

/** The models manager request check asks: on unless switched off. */
export function managerRequestCheckChain(config: Config): ResolvedProviderConfig[] {
  return judgementUseChain(config, "managerRequestCheck");
}

/** The models manager stop check asks: off until switched on. */
export function managerStopCheckChain(config: Config): ResolvedProviderConfig[] {
  return judgementUseChain(config, "managerStopCheck");
}

/** The models memory repeat check asks: off until switched on. */
export function memoryRepeatCheckChain(config: Config): ResolvedProviderConfig[] {
  return judgementUseChain(config, "memoryRepeatCheck");
}

/** A tool-call review stage's models: its own route while set, else
 *  Decisions' while Decisions is on; none otherwise. Whether the review is on
 *  is the caller's to ask: the chains also tell whether it can be. */
function toolReviewChain(config: Config, stage: "toolReviewScreen" | "toolReviewSecondLook"): ResolvedProviderConfig[] {
  const agent = config.agent;
  const chain = agent[`${stage}RouteSet`]
    ? [agent[stage], ...agent[`${stage}Fallbacks`]]
    : agent.decisionsEnabled ? [agent.decisions, ...agent.decisionsFallbacks] : [];
  return chain.filter((step) => step.provider && step.model);
}

/** The models the review's screen asks: decision and chat models alike. */
export function toolReviewScreenChain(config: Config): ResolvedProviderConfig[] {
  return toolReviewChain(config, "toolReviewScreen");
}

/** The models the review's second look asks: the chat models only, since it
 *  writes the reason a held call carries. */
export function toolReviewSecondLookChain(config: Config): ResolvedProviderConfig[] {
  return toolReviewChain(config, "toolReviewSecondLook").filter((step) => step.kind !== "decision");
}

/** Whether the review can run: it holds a call back only on a second look. */
export function toolReviewAvailable(config: Config): boolean {
  return toolReviewSecondLookChain(config).length > 0;
}

/** A route's model and fallbacks: its own where the file sets them, else the
 *  default's — the same rule for every route. */
function resolveAgentRoute(
  config: Config,
  fileAgent: JsonObject,
  route: AgentRoute,
  defaultSelection: AgentModelSelection
) {
  const defaultModel = defaultSelection.model;
  const modelKey = `${route}Model` as const;
  const fallbacksKey = `${route}ModelFallbacks` as const;
  const explicitModel = hasExplicitAgentSelection(fileAgent, modelKey);
  const explicitFallbacks = hasExplicitAgentSelection(fileAgent, fallbacksKey);

  if (route === "voiceAssistant") {
    const isNativeStep = (sel: AgentModelSelection): boolean =>
      Boolean(sel.model) && resolveModelSelection(config, sel).providerType !== "acp";
    const nativeDefaultModel = isNativeStep(defaultSelection) ? defaultModel : "";

    if (explicitModel || explicitFallbacks) {
      const explicitSelection = explicitModel
        ? normalizeAgentModelSelection(config.agent[modelKey], nativeDefaultModel)
        : isNativeStep(defaultSelection)
          ? defaultSelection
          : { model: "", reasoningEffort: "provider-default" as const };
      const effectivePrimary = isNativeStep(explicitSelection)
        ? explicitSelection
        : { model: "", reasoningEffort: "provider-default" as const };
      const rawFallbacks = explicitFallbacks
        ? normalizeAgentModelSelectionList(config.agent[fallbacksKey], effectivePrimary.model || nativeDefaultModel)
        : config.models.default.modelFallbacks;
      const nativeFallbacks = rawFallbacks.filter(
        (fb) => fb.model !== effectivePrimary.model && isNativeStep(fb)
      );
      const resolved = effectivePrimary.model
        ? resolveModelSelection(config, effectivePrimary)
        : emptyResolvedProvider();
      config.agent.voiceAssistant = resolved;
      config.agent.voiceAssistantModel = effectivePrimary.model
        ? {
            model: resolved.modelRef,
            reasoningEffort: resolved.reasoningEffort,
            ...tierField(effectivePrimary.serviceTier)
          }
        : { model: "", reasoningEffort: "provider-default" };
      config.agent.voiceAssistantModelFallbacks = nativeFallbacks;
      config.agent.voiceAssistantFallbacks = resolvedFallbackProviders(config, nativeFallbacks);
      return;
    }

    const nativeChain = [defaultSelection, ...config.models.default.modelFallbacks].filter(isNativeStep);
    const [first, ...rest] = nativeChain;
    if (!first) {
      config.agent.voiceAssistant = emptyResolvedProvider();
      config.agent.voiceAssistantModel = { model: "", reasoningEffort: "provider-default" };
      config.agent.voiceAssistantModelFallbacks = [];
      config.agent.voiceAssistantFallbacks = [];
      return;
    }
    const resolved = resolveModelSelection(config, first);
    config.agent.voiceAssistant = resolved;
    config.agent.voiceAssistantModel = {
      model: resolved.modelRef,
      reasoningEffort: resolved.reasoningEffort,
      ...tierField(first.serviceTier)
    };
    const dedupedRest = rest.filter((fb) => fb.model !== resolved.modelRef);
    config.agent.voiceAssistantModelFallbacks = dedupedRest;
    config.agent.voiceAssistantFallbacks = resolvedFallbackProviders(config, dedupedRest);
    return;
  }

  const selection = explicitModel
    ? normalizeAgentModelSelection(config.agent[modelKey], defaultModel)
    : defaultSelection;
  const resolved = resolveModelSelection(config, selection);
  config.agent[route] = resolved;
  config.agent[modelKey] = {
    model: resolved.modelRef,
    reasoningEffort: resolved.reasoningEffort,
    ...tierField(selection.serviceTier)
  };
  // Explicit standalone ACP overrides without explicit fallbacks never inherit
  // default API fallbacks; routes inheriting models.default keep default's chain.
  const fallbackInput = explicitFallbacks
    ? config.agent[fallbacksKey]
    : explicitModel && resolved.providerType === "acp"
      ? []
      : config.models.default.modelFallbacks;
  const fallbacks = normalizeAgentModelSelectionList(fallbackInput, resolved.modelRef)
    .filter((fallback) => fallback.model !== resolved.modelRef);
  config.agent[fallbacksKey] = fallbacks;
  config.agent[`${route}Fallbacks` as const] = resolvedFallbackProviders(config, fallbacks);
}

const LEGACY_REALTIME_MODELS = new Set(["gpt-realtime", "gpt-realtime-mini", "gpt-realtime-2"]);

/** Voice connects directly to OpenAI Live / Azure Foundry / a custom Live
 *  WebSocket gateway using its own API key and proxy, independent of
 *  `models.providers`. Legacy `voice.provider` values are accepted on read
 *  and normalized to standalone `"openai"`. */
export function normalizeVoiceConfig(config: Config) {
  config.voice.provider = DEFAULT_CONFIG.voice.provider;
  config.voice.providerName = "";
  config.voice.providerType = DEFAULT_CONFIG.voice.provider;

  const rawModel = normalizeOptionalString(config.voice.model);
  config.voice.model = !rawModel || LEGACY_REALTIME_MODELS.has(rawModel.toLowerCase())
    ? DEFAULT_CONFIG.voice.model
    : rawModel;
  config.voice.voice = normalizeOptionalString(config.voice.voice) || DEFAULT_CONFIG.voice.voice;
  config.voice.language =
    normalizeOptionalString(config.voice.language) || DEFAULT_CONFIG.voice.language;
  const rawBaseURL = normalizeOptionalString(config.voice.baseURL);
  const strippedBaseURL = rawBaseURL.replace(/\/+$/, "");
  config.voice.baseURL = /\/realtime$/i.test(strippedBaseURL)
    ? strippedBaseURL.replace(/\/realtime$/i, "/live/sessions")
    : rawBaseURL;
  config.voice.deployment = normalizeOptionalString(config.voice.deployment);
  config.voice.endpoint = inferVoiceEndpointMode({
    endpoint: config.voice.endpoint,
    baseURL: config.voice.baseURL,
    deployment: config.voice.deployment
  });
  config.voice.apiKey = normalizeOptionalString(config.voice.apiKey);
  config.voice.proxy = validProxyOf(config.voice.proxy);
}

/** A model's typed cache lifetime as the file holds it (the check keeps it
 *  whole minutes within the limits), or nothing (the family's default). */
function cacheLifetimeOf(value: unknown): { cacheLifetimeMinutes?: number } {
  return typeof value === "number" ? { cacheLifetimeMinutes: value } : {};
}

/** The cache lifetime typed for a model (idle compaction), in minutes;
 *  undefined when none is typed or the model is not listed. */
export function modelCacheLifetimeMinutes(config: Config, modelRef: string): number | undefined {
  return findModelCapability(config, modelRef)?.cacheLifetimeMinutes;
}

function findModelCapability(
  config: Config,
  modelRef: string
): ModelCapabilityConfig | null {
  const resolved = parseModelRef(modelRef);
  if (!resolved) return null;
  // A name the providers' object inherits ("constructor", "__proto__") is no provider.
  if (!Object.hasOwn(config.models.providers, resolved.providerName)) return null;
  return config.models.providers[resolved.providerName]?.models.find((model) => model.id === resolved.model) ?? null;
}

export function modelSupportsInput(
  config: Config,
  modelRef: string,
  input: ModelInputType
): boolean {
  if (input === "text") return true;
  const capability = findModelCapability(config, modelRef);
  // A model missing from its provider's list takes images like any other;
  // its entry, when there is one, decides.
  if (!capability) return DEFAULT_MODEL_INPUTS.includes(input);
  return capability.input.includes(input);
}

/** Any model ref with its effort, resolved as a route's model is: its
 *  provider, the API it is served on, its key and address. `api`: the API a
 *  custom provider's model is reached on this time, whatever the model is set
 *  to (a gateway may serve both); other providers have one. */
export function resolveModelSelection(
  config: Config,
  selection: AgentModelSelection,
  opts: { api?: "responses" | "messages" } = {}
): ResolvedProviderConfig {
  const resolved = parseModelRef(selection.model);
  if (!resolved) {
    return {
      providerName: "",
      provider: "",
      providerType: "",
      model: "",
      modelRef: "",
      reasoningEffort: selection.reasoningEffort,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: ""
    };
  }
  const providerCfg = providerConfig(config, resolved.providerName);
  const capability = findModelCapability(config, selection.model);
  // A custom provider's model may speak another API. Messages runs as the
  // Anthropic family (its SDK, its options, its cache marks) at the
  // provider's own address; the configured type stays for Settings.
  // Responses is the one with no protocol of its own.
  const protocol = providerCfg.type !== "openai-compatible"
    ? undefined
    : opts.api === "messages" ? "messages" : opts.api === "responses" ? undefined : capability?.protocol;
  // With no address of its own, a Messages model would go to Anthropic's
  // host with whatever key the custom provider has: such a model is not
  // configured.
  const keyless = protocol === "messages" && !providerCfg.baseURL;
  const api = apiOf(providerCfg.type, protocol, resolved.providerName, resolved.model);
  return {
    providerName: resolved.providerName,
    provider: familyOf(providerCfg.type, protocol, api),
    providerType: providerCfg.type,
    ...(protocol ? { protocol } : {}),
    ...(api ? { api } : {}),
    model: resolved.model,
    modelRef: selection.model,
    reasoningEffort: selection.reasoningEffort,
    supportsReasoning: capability?.supportsReasoning !== false,
    ...(capability?.kind === "decision" ? { kind: "decision" as const } : {}),
    baseURL: providerCfg.baseURL,
    ...(providerCfg.type !== "acp" && providerCfg.proxy ? { proxy: providerCfg.proxy } : {}),
    organizationId: providerCfg.organizationId ?? "",
    apiKey: keyless ? "" : providerCfg.apiKey,
    // The step's, on the APIs that have the field (a decision model's
    // Decisions API has none) and the tier; a ChatGPT plan's step without
    // one takes its provider's.
    serviceTier: stepServiceTier(providerCfg, protocol, capability?.kind, selection.serviceTier),
    ...(providerCfg.type === "acp" && providerCfg.acp ? { acp: providerCfg.acp } : {})
  };
}

/** Each provider's models by id (the first of an id, as a search finds),
 *  kept per list: a thread's model state asks about every listed model. A
 *  list whose length changed since is indexed again. */
const capabilityIndex = new WeakMap<readonly ModelCapabilityConfig[], { length: number; byId: Map<string, ModelCapabilityConfig> }>();
function indexedModelCapability(config: Config, providerName: string, model: string): ModelCapabilityConfig | null {
  if (!Object.hasOwn(config.models.providers, providerName)) return null;
  const models = config.models.providers[providerName]?.models;
  if (!models) return null;
  let index = capabilityIndex.get(models);
  if (!index || index.length !== models.length) {
    const byId = new Map<string, ModelCapabilityConfig>();
    for (const entry of models) if (!byId.has(entry.id)) byId.set(entry.id, entry);
    capabilityIndex.set(models, index = { length: models.length, byId });
  }
  return index.byId.get(model) ?? null;
}

/** The tiers a model's API takes, and the one a step without its own gets
 *  (a ChatGPT plan's provider's): what resolveModelSelection would give it,
 *  without reading the provider's whole model list. */
export function modelServiceTiers(config: Config, modelRef: string): { serviceTiers: ServiceTier[]; providerServiceTier: string } {
  const resolved = parseModelRef(modelRef);
  if (!resolved) return { serviceTiers: [], providerServiceTier: "" };
  const current = config.models.providers[resolved.providerName];
  const type = normalizeProviderType(current?.type);
  const acp = type === "acp" ? normalizeAcpProviderConfig(current?.acp) : undefined;
  const providerCfg = {
    type,
    ...(acp ? { acp } : {}),
    ...(type === "codex" || (type === "acp" && acp?.preset === "codex")
      ? { serviceTier: normalizeProviderServiceTier(current?.serviceTier) }
      : {})
  };
  const capability = indexedModelCapability(config, resolved.providerName, resolved.model);
  const protocol = type === "openai-compatible" ? capability?.protocol : undefined;
  const tierOf = (tier?: string) => stepServiceTier(providerCfg, protocol, capability?.kind, tier);
  return {
    serviceTiers: (["priority", "flex", "ultrafast"] as const).filter((tier) => tierOf(tier) === tier),
    providerServiceTier: tierOf()
  };
}

function stepServiceTier(
  providerCfg: Pick<ProviderConfig, "type" | "serviceTier" | "acp">,
  protocol: ModelProtocol | undefined,
  kind: string | undefined,
  stepTier: string | undefined
): string {
  const acpPreset = providerCfg.type === "acp" ? providerCfg.acp?.preset : undefined;
  if (kind === "decision" || !stepTakesServiceTier(providerCfg.type, protocol, acpPreset)) return "";
  const isCodexLike = providerCfg.type === "codex" || (providerCfg.type === "acp" && acpPreset === "codex");
  const tier = stepTier || (isCodexLike ? providerCfg.serviceTier ?? "" : "");
  return serviceTierTaken(providerCfg.type, tier, acpPreset) ? tier : "";
}

/** The family a model runs as: a custom provider's Messages model and a Kilo
 *  model tagged for Messages as Anthropic (its SDK, options and cache marks),
 *  a Kilo model tagged for Responses as OpenAI-compatible; otherwise its type. */
function familyOf(type: string, protocol: "chat" | "messages" | undefined, api: LlmApi | undefined): string {
  if (protocol === "messages") return "anthropic";
  if (type === "kilo" && api === "messages") return "anthropic";
  if (type === "kilo" && api === "responses") return "openai-compatible";
  return type;
}

/** The API a model speaks: a Kilo model the one Kilo tags it with, a custom
 *  provider's its protocol (Responses by default), the others their one. */
function apiOf(type: string, protocol: "chat" | "messages" | undefined, providerName: string, model: string): LlmApi | undefined {
  switch (type) {
    case "kilo": return kiloModelApi(providerName, model);
    case "openai-compatible": return protocol ?? "responses";
    case "anthropic": return "messages";
    case "openai":
    case "codex": return "responses";
    case "google": return "gemini";
    default: return undefined;
  }
}

function resolvedFallbackProviders(
  config: Config,
  selections: AgentModelSelection[]
): ResolvedProviderConfig[] {
  const fallbacks: ResolvedProviderConfig[] = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.model)) continue;
    const resolved = resolveModelSelection(config, selection);
    if (!resolved.provider || !resolved.model || !resolved.modelRef) continue;
    fallbacks.push(resolved);
    seen.add(selection.model);
  }
  return fallbacks;
}

function providerConfig(config: Config, providerName: string): ProviderConfig {
  const current = config.models.providers[providerName];
  const type = normalizeProviderType(current?.type);
  const defaults = PROVIDER_DEFAULTS[type] ?? { baseURL: "" };
  const acp = type === "acp" ? normalizeAcpProviderConfig(current?.acp) : undefined;
  const proxy = type !== "acp" ? validProxyOf(current?.proxy) : "";
  return {
    type,
    baseURL: type === "codex" || type === "acp" ? defaults.baseURL : normalizeOptionalString(current?.baseURL || defaults.baseURL),
    ...(proxy ? { proxy } : {}),
    apiKey: providerApiKey(type, current?.apiKey),
    models: normalizeModelCapabilities(current?.models, type),
    ...(type === "kilo"
      ? { organizationId: normalizeOptionalString(current?.organizationId) }
      : {}),
    ...(type === "codex" || (type === "acp" && acp?.preset === "codex")
      ? { serviceTier: normalizeProviderServiceTier(current?.serviceTier) }
      : {}),
    ...(acp ? { acp } : {}),
    ...billingOf(current?.billing)
  };
}

/** A stored billing choice; anything else is no choice (the type's default). */
function billingOf(value: unknown): { billing?: ProviderBilling } {
  return typeof value === "string" && (PROVIDER_BILLING_VALUES as readonly string[]).includes(value)
    ? { billing: value as ProviderBilling }
    : {};
}

function validProxyOf(value: unknown): string {
  const normalized = normalizeProviderProxy(value);
  return normalized && isValidProviderProxy(normalized) ? normalized : "";
}

/** `provider/model`, or `fallbackRef` (the route's default) when the value is
 *  not one: a ref without its provider names no model. */
function normalizeModelRef(value: unknown, fallbackRef: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  const resolved = raw ? parseModelRef(raw) : null;
  if (resolved) return `${resolved.providerName}/${resolved.model}`;
  const fallback = parseModelRef(fallbackRef);
  if (fallback) return `${fallback.providerName}/${fallback.model}`;
  return "";
}

function normalizeAgentModelSelection(value: unknown, fallbackRef: string): AgentModelSelection {
  const rawModel = isObject(value) ? value.model : value;
  const model = normalizeModelRef(rawModel, fallbackRef);
  return {
    model,
    reasoningEffort: normalizeReasoningEffort(isObject(value) ? value.reasoningEffort : undefined),
    ...tierField(isObject(value) ? value.serviceTier : undefined)
  };
}

/** A step's tier as it is kept: only one that is set. */
function tierField(value: unknown): { serviceTier?: ServiceTier } {
  const tier = normalizeServiceTier(value);
  return tier ? { serviceTier: tier } : {};
}

function normalizeAgentModelSelectionList(value: unknown, fallbackRef: string): AgentModelSelection[] {
  if (!Array.isArray(value)) return [];
  const selections: AgentModelSelection[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const selection = normalizeAgentModelSelection(item, fallbackRef);
    if (!selection.model || seen.has(selection.model)) continue;
    selections.push(selection);
    seen.add(selection.model);
  }
  return selections;
}

/** `provider/model` as Settings names it, when Settings lists it as a chat
 *  model (not a decision model): what a thread may be switched to. Null for
 *  anything else. ACP providers are allowed only when `allowAcp` is set. */
export function listedChatModelRef(
  config: Config,
  modelRef: string,
  opts: { allowAcp?: boolean } = {}
): string | null {
  const capability = findModelCapability(config, modelRef);
  const parsed = parseModelRef(modelRef);
  if (!capability || capability.kind === "decision" || !parsed) return null;
  if (!opts.allowAcp && config.models.providers[parsed.providerName]?.type === "acp") return null;
  return `${parsed.providerName}/${parsed.model}`;
}

/** The chat models Settings lists, by provider, both in Settings' order. */
export function chatModelChoices(
  config: Config,
  opts: { allowAcp?: boolean } = {}
): Array<{ providerName: string; models: string[] }> {
  return Object.entries(config.models.providers)
    .filter(([, provider]) => opts.allowAcp || provider.type !== "acp")
    .map(([providerName, provider]) => ({
      providerName,
      models: provider.models.filter((model) => model.kind !== "decision").map((model) => model.id)
    }))
    .filter((group) => group.models.length > 0);
}

export function hasExplicitAgentSelection(fileAgent: JsonObject, key: string): boolean {
  if (!Object.hasOwn(fileAgent, key)) return false;
  const value = fileAgent[key];
  if (value === null) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  return true;
}

function parseModelRef(value: string): { providerName: string; model: string } | null {
  const raw = value.trim();
  const slash = raw.indexOf("/");
  if (slash <= 0) return null;
  const providerName = normalizeProviderName(raw.slice(0, slash));
  const model = raw.slice(slash + 1).trim();
  return providerName && model ? { providerName, model } : null;
}


function providerApiKey(providerType: string, configured: unknown) {
  if (providerType === "codex" || providerType === "acp") {
    return "";
  }
  return normalizeOptionalString(configured);
}

function normalizeModelCapabilities(value: unknown, providerType: string): ModelCapabilityConfig[] {
  if (!Array.isArray(value)) return [];
  const models: ModelCapabilityConfig[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const id = normalizeOptionalString(entry.id);
    if (!id || seen.has(id)) continue;
    // An entry without `input` takes the default (text + image).
    const input = Array.isArray(entry.input) ? normalizeModelInputs(entry.input) : [...DEFAULT_MODEL_INPUTS];
    // Only a custom provider chooses its models' API; the others have one.
    const protocol = providerType === "openai-compatible" ? normalizeModelProtocol(entry.protocol) : undefined;
    // Only a custom provider can serve the Decisions API.
    const decision = providerType === "openai-compatible" && entry.kind === "decision";
    // A price the file holds that does not parse is no price: Automatic.
    const price = parseModelPriceSetting(entry.price);
    models.push({
      id,
      input,
      ...(typeof entry.supportsReasoning === "boolean"
        ? { supportsReasoning: entry.supportsReasoning }
        : {}),
      ...(protocol ? { protocol } : {}),
      ...(decision ? { kind: "decision" as const } : {}),
      ...(price.ok ? { price: price.value } : {}),
      ...cacheLifetimeOf(entry.cacheLifetimeMinutes)
    });
    seen.add(id);
  }
  return models;
}

/** "chat" or "messages"; "responses", an unknown value or none is the
 *  default, kept as nothing. */
function normalizeModelProtocol(value: unknown): Exclude<ModelProtocol, "responses"> | undefined {
  return value === "chat" || value === "messages" ? value : undefined;
}

function normalizeModelInputs(value: unknown): ModelInputType[] {
  const inputs = new Set<ModelInputType>(["text"]);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== "string") continue;
      const normalized = item.trim().toLowerCase();
      if (MODEL_INPUT_TYPES.has(normalized as ModelInputType)) {
        inputs.add(normalized as ModelInputType);
      }
    }
  }
  return [...inputs];
}
