import type { LlmApi } from "../../shared/llm-api.js";
import { cindyModelApi } from "./cindy-model-apis.js";
import { kiloModelApi } from "./kilo-model-apis.js";
import { opencodeModelApi } from "./opencode-model-apis.js";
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
  SETTINGS_NUMBER_LIMITS,
  isModelEnabled,
  isOpenCodeProviderType,
  isValidModelQuotaPausePercent,
  isValidProviderQuotaPausePercent,
  inferQwenVoiceRegion,
  inferVoiceEndpointMode,
  isValidProviderProxy,
  normalizeProviderDisplayName,
  normalizeProviderProxy,
  orderedProviderEntries,
  parseModelPriceSetting,
  providerSupportsDecision,
  providerSupportsEmbedding,
  providerSupportsOrganizationId,
  providerSupportsQuota,
  serviceTierTaken,
  stepTakesServiceTier,
  type AgentModelSelection,
  type ModelProtocol,
  type ServiceTier,
  type VoiceProviderType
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
  const orderedIds: string[] = [];
  for (const [id, rawConfig] of orderedProviderEntries(config.models.providers ?? {}, config.models.providerOrder)) {
    if (!isValidProviderName(id)) continue;
    const type = normalizeProviderType(rawConfig.type);
    if (!type) continue;
    const defaults = PROVIDER_DEFAULTS[type] ?? { baseURL: "" };
    const acp = type === "acp" ? normalizeAcpProviderConfig(rawConfig.acp) : undefined;
    const supportsQuota = providerSupportsQuota({ type, acp });
    const proxy = type !== "acp" ? validProxyOf(rawConfig.proxy) : "";
    const displayName = normalizeProviderDisplayName(rawConfig.name) ?? id;
    providers[id] = {
      name: displayName,
      type,
      baseURL: type === "codex" || type === "cindy" || type === "acp" ? defaults.baseURL : normalizeOptionalString(rawConfig.baseURL) || defaults.baseURL,
      ...(proxy ? { proxy } : {}),
      apiKey: providerApiKey(type, rawConfig.apiKey),
      models: normalizeModelCapabilities(rawConfig.models, type, supportsQuota),
      ...(providerSupportsOrganizationId(type)
        ? { organizationId: normalizeOptionalString(rawConfig.organizationId) }
        : {}),
      ...(type === "codex" || (type === "acp" && acp?.preset === "codex")
        ? { serviceTier: normalizeProviderServiceTier(rawConfig.serviceTier) }
        : {}),
      ...(acp ? { acp } : {}),
      ...(supportsQuota && isValidProviderQuotaPausePercent(rawConfig.quotaPauseBelowPercent)
        ? { quotaPauseBelowPercent: rawConfig.quotaPauseBelowPercent }
        : {}),
      ...billingOf(rawConfig.billing)
    };
    orderedIds.push(id);
  }
  config.models.providers = providers;
  config.models.providerOrder = orderedIds;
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

export const AGENT_ROUTES: readonly AgentRoute[] = ["worker", "manager", "personal", "voiceAssistant", "dream", "fast"];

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
  // Shared Fast tasks tier (memory extraction and page updates): unset, inherits models.default.
  config.agent.fastRouteSet =
    hasExplicitAgentSelection(fileAgent, "fastModel") ||
    hasExplicitAgentSelection(fileAgent, "fastModelFallbacks");
  resolveDecisionSlot(config, fileAgent);
  resolveJudgementLlmRoute(config, fileAgent);
  // Idle compaction's numbers and toolReviewEnabled are the file's, or the
  // defaults (defaults.ts), as the check let them through.
}

export const QUICK_JUDGEMENT_ROUTES = ["decision", "judgementLlm"] as const;

/** Optional fast classifier for quick judgements: its own model where set,
 *  else empty — never inherits `models.default`. */
function resolveDecisionSlot(config: Config, fileAgent: JsonObject) {
  const selection = hasExplicitAgentSelection(fileAgent, "decisionModel")
    ? normalizeAgentModelSelection(config.agent.decisionModel, "")
    : { model: "", reasoningEffort: "provider-default" as const };
  const resolved = resolveModelSelection(config, selection);
  config.agent.decision = resolved;
  config.agent.decisionModel = { model: resolved.modelRef, reasoningEffort: resolved.reasoningEffort, ...tierField(selection.serviceTier) };
}

/** Optional fast non-ACP chat model (and fallbacks) for quick judgements:
 *  its own models where set, or Fast tasks filtered to non-ACP chat models at
 *  Low effort when `judgementLlmFollowFast` is explicitly enabled; else empty
 *  (never silently inherits `models.default`). */
function resolveJudgementLlmRoute(config: Config, fileAgent: JsonObject) {
  const hasExplicit =
    hasExplicitAgentSelection(fileAgent, "judgementLlmModel") ||
    hasExplicitAgentSelection(fileAgent, "judgementLlmModelFallbacks");
  const followFast = Boolean(config.agent.judgementLlmFollowFast) && !hasExplicit;
  config.agent.judgementLlmFollowFast = followFast;
  if (followFast) {
    config.agent.judgementLlmModel = { model: "", reasoningEffort: "provider-default" };
    config.agent.judgementLlmModelFallbacks = [];
    const fastSteps = [config.agent.fast, ...config.agent.fastFallbacks]
      .filter((step) => step.provider && step.model && step.providerType !== "acp" && !step.kind)
      .map((step) => ({
        ...step,
        reasoningEffort: step.supportsReasoning === false ? ("provider-default" as const) : ("low" as const)
      }));
    const deduped = dedupeJudgementSteps(fastSteps);
    config.agent.judgementLlm = deduped[0] ?? emptyResolvedProvider();
    config.agent.judgementLlmFallbacks = deduped.slice(1);
    return;
  }
  const selection = hasExplicitAgentSelection(fileAgent, "judgementLlmModel")
    ? normalizeAgentModelSelection(config.agent.judgementLlmModel, "")
    : { model: "", reasoningEffort: "provider-default" as const };
  const resolved = resolveModelSelection(config, selection);
  config.agent.judgementLlm = resolved;
  config.agent.judgementLlmModel = { model: resolved.modelRef, reasoningEffort: resolved.reasoningEffort, ...tierField(selection.serviceTier) };
  const fallbacks = hasExplicitAgentSelection(fileAgent, "judgementLlmModelFallbacks")
    ? normalizeAgentModelSelectionList(config.agent.judgementLlmModelFallbacks, resolved.modelRef)
      .filter((fallback) => fallback.model !== resolved.modelRef)
    : [];
  config.agent.judgementLlmModelFallbacks = fallbacks;
  config.agent.judgementLlmFallbacks = resolvedFallbackProviders(config, fallbacks);
}

function dedupeJudgementSteps(steps: readonly ResolvedProviderConfig[]): ResolvedProviderConfig[] {
  const seen = new Set<string>();
  const chain: ResolvedProviderConfig[] = [];
  for (const step of steps) {
    const key = step.modelRef || `${step.providerName}/${step.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chain.push(step);
  }
  return chain;
}

/** Non-ACP chat models configured in Judgement LLM (primary + fallbacks). */
export function quickJudgementLlmChain(config: Config): ResolvedProviderConfig[] {
  const raw = [config.agent.judgementLlm, ...config.agent.judgementLlmFallbacks];
  return dedupeJudgementSteps(
    raw.filter((step) => step.provider && step.model && step.providerType !== "acp" && !step.kind)
  );
}

/** Full quick-judgement chain: optional Decision model first, then Judgement LLM
 *  (with fallbacks). Empty when both slots are unset (quick judgements off). */
export function quickJudgementChain(config: Config): ResolvedProviderConfig[] {
  const decision = config.agent.decision;
  const first = decision.provider && decision.model && decision.providerType !== "acp" && decision.kind !== "embedding" ? [decision] : [];
  return dedupeJudgementSteps([...first, ...quickJudgementLlmChain(config)]);
}

/** The models manager request check asks: Decision model, then Judgement LLM. */
export function managerRequestCheckChain(config: Config): ResolvedProviderConfig[] {
  return quickJudgementChain(config);
}

/** The models manager stop check asks: Decision model, then Judgement LLM. */
export function managerStopCheckChain(config: Config): ResolvedProviderConfig[] {
  return quickJudgementChain(config);
}

/** The models memory repeat check asks: Decision model, then Judgement LLM. */
export function memoryRepeatCheckChain(config: Config): ResolvedProviderConfig[] {
  return quickJudgementChain(config);
}

/** The models the tool-call review screen asks: Decision model, then Judgement LLM. */
export function toolReviewScreenChain(config: Config): ResolvedProviderConfig[] {
  return quickJudgementChain(config);
}

/** The models the tool-call review second look asks: Judgement LLM chat models
 *  only, since it writes the reason a held call carries. */
export function toolReviewSecondLookChain(config: Config): ResolvedProviderConfig[] {
  return quickJudgementLlmChain(config);
}

/** Whether the review can run: it holds a call back only on a second look. */
export function toolReviewAvailable(config: Config): boolean {
  return toolReviewSecondLookChain(config).length > 0;
}

/** The models a command-monitor registration check's screen asks: Decision model,
 *  then Judgement LLM. Empty when both slots are unset. */
export function monitorCheckScreenChain(config: Config): ResolvedProviderConfig[] {
  return quickJudgementChain(config);
}

/** The chat models a command-monitor registration check's second look asks while
 *  quick judgements are configured: Judgement LLM first, then native fast-tasks models. */
export function monitorCheckSecondLookChain(config: Config): ResolvedProviderConfig[] {
  if (quickJudgementChain(config).length === 0) return [];
  const raw = [
    ...quickJudgementLlmChain(config),
    config.agent.fast,
    ...config.agent.fastFallbacks
  ];
  return dedupeJudgementSteps(
    raw.filter((step) => step.provider && step.model && !step.kind && step.providerType !== "acp")
  );
}

/** The chat models the ACP fallback judge asks while quick judgements are
 *  configured: reuses the Judgement LLM chain (falling back to native extraction). */
export function fallbackJudgeChain(config: Config): ResolvedProviderConfig[] {
  return monitorCheckSecondLookChain(config);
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

function normalizeVoiceProviderType(value: unknown): VoiceProviderType {
  const raw = normalizeOptionalString(value).toLowerCase();
  return raw === "qwen" ? "qwen" : "openai";
}

function normalizeOpenAiBaseURL(value: unknown): string {
  const rawBaseURL = normalizeOptionalString(value);
  const strippedBaseURL = rawBaseURL.replace(/\/+$/, "");
  return /\/realtime$/i.test(strippedBaseURL)
    ? strippedBaseURL.replace(/\/realtime$/i, "/live/sessions")
    : rawBaseURL;
}

/** Voice connects directly to OpenAI Live (OpenAI / Azure Foundry / custom
 *  gateway) or Alibaba Cloud DashScope Qwen Live using per-provider saved
 *  profiles, independent of `models.providers`. Legacy flat configs and
 *  legacy `voice.provider` values migrate cleanly into the `openai` profile. */
export function normalizeVoiceConfig(config: Config, fileVoice?: JsonObject) {
  const activeProvider = normalizeVoiceProviderType(
    fileVoice && Object.hasOwn(fileVoice, "provider") ? fileVoice.provider : config.voice.provider
  );
  const rawProfiles = fileVoice && isObject(fileVoice.profiles) ? fileVoice.profiles : null;
  const hasExplicitOpenAi = Boolean(rawProfiles && isObject(rawProfiles.openai));
  const hasExplicitQwen = Boolean(rawProfiles && isObject(rawProfiles.qwen));

  const openAiDefaults = DEFAULT_CONFIG.voice.profiles.openai;
  const qwenDefaults = DEFAULT_CONFIG.voice.profiles.qwen;

  const openAiSource: JsonObject = fileVoice !== undefined
    ? hasExplicitOpenAi
      ? (rawProfiles!.openai as JsonObject)
      : activeProvider === "openai"
        ? fileVoice
        : {}
    : activeProvider === "openai"
      ? (config.voice as unknown as JsonObject)
      : (isObject(config.voice.profiles?.openai) ? (config.voice.profiles.openai as unknown as JsonObject) : {});

  const qwenSource: JsonObject = fileVoice !== undefined
    ? hasExplicitQwen
      ? (rawProfiles!.qwen as JsonObject)
      : activeProvider === "qwen"
        ? fileVoice
        : {}
    : activeProvider === "qwen"
      ? (config.voice as unknown as JsonObject)
      : (isObject(config.voice.profiles?.qwen) ? (config.voice.profiles.qwen as unknown as JsonObject) : {});

  const rawOpenAiModel = normalizeOptionalString(openAiSource.model);
  const openAiBaseURL = normalizeOpenAiBaseURL(openAiSource.baseURL);
  const openAiDeployment = normalizeOptionalString(openAiSource.deployment);
  const openAiProfile = {
    endpoint: inferVoiceEndpointMode({
      endpoint: typeof openAiSource.endpoint === "string" ? openAiSource.endpoint : undefined,
      baseURL: openAiBaseURL,
      deployment: openAiDeployment
    }),
    apiKey: normalizeOptionalString(openAiSource.apiKey),
    model: !rawOpenAiModel || LEGACY_REALTIME_MODELS.has(rawOpenAiModel.toLowerCase())
      ? openAiDefaults.model
      : rawOpenAiModel,
    voice: normalizeOptionalString(openAiSource.voice) || openAiDefaults.voice,
    baseURL: openAiBaseURL,
    deployment: openAiDeployment,
    proxy: validProxyOf(openAiSource.proxy),
    delegationMode: normalizeOptionalString(openAiSource.delegationMode).toLowerCase() === "responses"
      ? ("responses" as const)
      : ("client" as const),
    delegationModel: normalizeOptionalString(openAiSource.delegationModel),
    delegationReasoningEffort: normalizeReasoningEffort(
      openAiSource.delegationReasoningEffort,
      openAiDefaults.delegationReasoningEffort
    ),
    delegationWebSearch: Boolean(openAiSource.delegationWebSearch)
  };

  const qwenBaseURL = normalizeOptionalString(qwenSource.baseURL);
  const qwenWorkspaceId = normalizeOptionalString(qwenSource.workspaceId);
  const qwenProfile = {
    region: inferQwenVoiceRegion({
      region: typeof qwenSource.region === "string" ? qwenSource.region : undefined,
      workspaceId: qwenWorkspaceId,
      baseURL: qwenBaseURL
    }),
    workspaceId: qwenWorkspaceId,
    baseURL: qwenBaseURL,
    apiKey: normalizeOptionalString(qwenSource.apiKey),
    model: normalizeOptionalString(qwenSource.model) || qwenDefaults.model,
    voice: normalizeOptionalString(qwenSource.voice) || qwenDefaults.voice,
    proxy: validProxyOf(qwenSource.proxy),
    delegationMode: normalizeOptionalString(qwenSource.delegationMode).toLowerCase() === "responses"
      ? ("responses" as const)
      : ("client" as const),
    delegationModel: normalizeOptionalString(qwenSource.delegationModel),
    delegationWebSearch: Boolean(qwenSource.delegationWebSearch)
  };

  config.voice.provider = activeProvider;
  config.voice.providerName = "";
  config.voice.providerType = activeProvider;
  config.voice.language =
    normalizeOptionalString(config.voice.language) || DEFAULT_CONFIG.voice.language;
  config.voice.profiles = {
    openai: openAiProfile,
    qwen: qwenProfile
  };

  // Project the active profile's fields onto top-level `config.voice` so every
  // runtime consumer (call factory, check endpoint, startup log) reads one shape.
  if (activeProvider === "qwen") {
    config.voice.endpoint = "custom";
    config.voice.region = qwenProfile.region;
    config.voice.workspaceId = qwenProfile.workspaceId;
    config.voice.apiKey = qwenProfile.apiKey;
    config.voice.model = qwenProfile.model;
    config.voice.voice = qwenProfile.voice;
    config.voice.baseURL = qwenProfile.baseURL;
    config.voice.deployment = "";
    config.voice.proxy = qwenProfile.proxy;
    config.voice.delegationMode = qwenProfile.delegationMode;
    config.voice.delegationModel = qwenProfile.delegationModel;
    config.voice.delegationReasoningEffort = "provider-default";
    config.voice.delegationWebSearch = qwenProfile.delegationWebSearch;
  } else {
    config.voice.endpoint = openAiProfile.endpoint;
    config.voice.region = qwenProfile.region;
    config.voice.workspaceId = qwenProfile.workspaceId;
    config.voice.apiKey = openAiProfile.apiKey;
    config.voice.model = openAiProfile.model;
    config.voice.voice = openAiProfile.voice;
    config.voice.baseURL = openAiProfile.baseURL;
    config.voice.deployment = openAiProfile.deployment;
    config.voice.proxy = openAiProfile.proxy;
    config.voice.delegationMode = openAiProfile.delegationMode;
    config.voice.delegationModel = openAiProfile.delegationModel;
    config.voice.delegationReasoningEffort = openAiProfile.delegationReasoningEffort;
    config.voice.delegationWebSearch = openAiProfile.delegationWebSearch;
  }
}

/** A model's configured context window in tokens, validated within limits, or
 *  nothing (falls back to the global compression threshold). */
function contextWindowOf(value: unknown): { contextWindowTokens?: number } {
  const limits = SETTINGS_NUMBER_LIMITS.models.contextWindowTokens;
  return typeof value === "number" && Number.isInteger(value) && value >= limits.min && value <= limits.max
    ? { contextWindowTokens: value }
    : {};
}

/** The optional context window in tokens configured for a native model;
 *  undefined when unset or the model is not listed. */
export function modelContextWindowTokens(config: Pick<Config, "models">, modelRef: string): number | undefined {
  return findModelCapability(config, modelRef)?.contextWindowTokens;
}

function findModelCapability(
  config: Pick<Config, "models">,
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
  // A custom provider or Cindy chat model may override its wire protocol.
  // Messages runs as the Anthropic family (its SDK, its options, its cache
  // marks); on openai-compatible, Responses is the default (absent protocol),
  // whereas on Cindy, absent protocol means automatic detection so an explicit
  // "responses" override is preserved.
  const protocol: ModelProtocol | undefined = providerCfg.type === "custom"
    ? (opts.api === "messages" ? "messages" : opts.api === "responses" ? undefined : capability?.protocol)
    : providerCfg.type === "cindy"
      ? (opts.api === "messages" || opts.api === "responses" ? opts.api : capability?.protocol)
      : undefined;
  // With no address of its own, a custom provider's Messages model would go
  // to Anthropic's host with whatever key it has: such a model is not
  // configured.
  const keyless = providerCfg.type === "custom" && protocol === "messages" && !providerCfg.baseURL;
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
    ...(capability?.kind ? { kind: capability.kind } : {}),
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
  const protocol = type === "custom" ? capability?.protocol : undefined;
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
  if (kind || !stepTakesServiceTier(providerCfg.type, protocol, acpPreset)) return "";
  const isCodexLike = providerCfg.type === "codex" || (providerCfg.type === "acp" && acpPreset === "codex");
  const tier = stepTier || (isCodexLike ? providerCfg.serviceTier ?? "" : "");
  return serviceTierTaken(providerCfg.type, tier, acpPreset) ? tier : "";
}

/** The family a model runs as: a custom provider's Messages model and a Kilo
 *  model tagged for Messages as Anthropic (its SDK, options and cache marks),
 *  a Kilo model tagged for Responses as OpenAI-compatible; otherwise its type. */
function familyOf(type: string, protocol: ModelProtocol | undefined, api: LlmApi | undefined): string {
  if (protocol === "messages") return "anthropic";
  if (type === "custom") return "openai-compatible";
  if (type === "kilo" && api === "messages") return "anthropic";
  if (type === "kilo" && api === "responses") return "openai-compatible";
  if (type === "cindy" || isOpenCodeProviderType(type)) {
    if (api === "messages") return "anthropic";
    if (api === "gemini") return "google";
    return "openai-compatible";
  }
  return type;
}

/** The API a model speaks: a Kilo or OpenCode model the one its catalog tags
 *  it with, a Cindy model its explicit protocol override else auto-detected
 *  API, a custom provider's its protocol (Responses by default), the others
 *  their one. */
function apiOf(type: string, protocol: ModelProtocol | undefined, providerName: string, model: string): LlmApi | undefined {
  switch (type) {
    case "kilo": return kiloModelApi(providerName, model);
    case "opencode-go":
    case "opencode": return opencodeModelApi(providerName, model);
    case "cindy": return protocol ?? cindyModelApi(providerName, model);
    case "custom": return protocol ?? "responses";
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
  const supportsQuota = providerSupportsQuota({ type, acp });
  const proxy = type !== "acp" ? validProxyOf(current?.proxy) : "";
  return {
    type,
    baseURL: type === "codex" || type === "cindy" || type === "acp" ? defaults.baseURL : normalizeOptionalString(current?.baseURL || defaults.baseURL),
    ...(proxy ? { proxy } : {}),
    apiKey: providerApiKey(type, current?.apiKey),
    models: normalizeModelCapabilities(current?.models, type, supportsQuota),
    ...(providerSupportsOrganizationId(type)
      ? { organizationId: normalizeOptionalString(current?.organizationId) }
      : {}),
    ...(type === "codex" || (type === "acp" && acp?.preset === "codex")
      ? { serviceTier: normalizeProviderServiceTier(current?.serviceTier) }
      : {}),
    ...(acp ? { acp } : {}),
    ...(supportsQuota && isValidProviderQuotaPausePercent(current?.quotaPauseBelowPercent)
      ? { quotaPauseBelowPercent: current.quotaPauseBelowPercent }
      : {}),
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
  config: Pick<Config, "models">,
  modelRef: string,
  opts: { allowAcp?: boolean } = {}
): string | null {
  const capability = findModelCapability(config, modelRef);
  const parsed = parseModelRef(modelRef);
  if (!capability || capability.kind || !isModelEnabled(capability) || !parsed) return null;
  if (!opts.allowAcp && config.models.providers[parsed.providerName]?.type === "acp") return null;
  return `${parsed.providerName}/${parsed.model}`;
}

/** The chat models Settings lists, by provider, both in Settings' order. */
export function chatModelChoices(
  config: Config,
  opts: { allowAcp?: boolean } = {}
): Array<{ providerName: string; models: string[] }> {
  return orderedProviderEntries(config.models.providers, config.models.providerOrder)
    .filter(([, provider]) => opts.allowAcp || provider.type !== "acp")
    .map(([providerName, provider]) => ({
      providerName,
      models: provider.models.filter((model) => !model.kind && isModelEnabled(model)).map((model) => model.id)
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
  if (providerType === "codex" || providerType === "cindy" || providerType === "acp") {
    return "";
  }
  return normalizeOptionalString(configured);
}

function normalizeModelCapabilities(value: unknown, providerType: string, supportsQuota = false): ModelCapabilityConfig[] {
  if (!Array.isArray(value)) return [];
  const models: ModelCapabilityConfig[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const id = normalizeOptionalString(entry.id);
    if (!id || seen.has(id)) continue;
    // An entry without `input` takes the default (text + image).
    const input = Array.isArray(entry.input) ? normalizeModelInputs(entry.input) : [...DEFAULT_MODEL_INPUTS];
    // Only custom gateways and Cindy serve the Decisions API; embedding models
    // are supported on OpenAI, OpenAI-compatible, Google, and Cindy.
    const kind = entry.kind === "decision" && providerSupportsDecision(providerType)
      ? ("decision" as const)
      : entry.kind === "embedding" && providerSupportsEmbedding(providerType)
        ? ("embedding" as const)
        : undefined;
    // Custom providers and Cindy can override a chat model's API protocol.
    // On openai-compatible, "responses" is the default and kept as absent;
    // on cindy, absent means automatic detection so "responses" is kept.
    const protocol = !kind && providerType === "custom"
      ? normalizeModelProtocol(entry.protocol, false)
      : !kind && providerType === "cindy"
        ? normalizeModelProtocol(entry.protocol, true)
        : undefined;
    // A price the file holds that does not parse is no price: Automatic.
    const price = parseModelPriceSetting(entry.price);
    models.push({
      id,
      input,
      ...(entry.enabled === false ? { enabled: false } : {}),
      ...(typeof entry.supportsReasoning === "boolean"
        ? { supportsReasoning: entry.supportsReasoning }
        : {}),
      ...(protocol ? { protocol } : {}),
      ...(kind ? { kind } : {}),
      ...(price.ok ? { price: price.value } : {}),
      ...(providerType !== "acp" && !kind ? contextWindowOf(entry.contextWindowTokens) : {}),
      ...(supportsQuota && isValidModelQuotaPausePercent(entry.quotaPauseBelowPercent)
        ? { quotaPauseBelowPercent: entry.quotaPauseBelowPercent }
        : {})
    });
    seen.add(id);
  }
  return models;
}

/** Normalizes a stored model protocol. When `keepResponses` is false
 *  (`openai-compatible`), `"responses"` is the default and kept as absent;
 *  when true (`cindy`), `"responses"` is an explicit override over auto-detect. */
function normalizeModelProtocol(value: unknown, keepResponses: boolean): ModelProtocol | undefined {
  if (value === "chat" || value === "messages") return value;
  if (keepResponses && value === "responses") return value;
  return undefined;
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
