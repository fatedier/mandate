import {
  REASONING_EFFORT_OPTIONS,
  SERVICE_TIER_OPTIONS,
  isModelEnabled,
  orderedProviderEntries,
  providerSupportsEmbedding,
  serviceTierTaken,
  stepTakesServiceTier,
  type AcpPreset,
  type AgentModelSelection,
  type ProviderType,
  type ReasoningEffort,
  type ServiceTier,
  type SettingsConfigResponse,
  type SettingsConfigUpdate
} from "@shared/settings";

export type DefaultRouteForm = {
  model: string;
  reasoningEffort: ReasoningEffort;
  /** The first step's service tier, when it has one. */
  serviceTier?: ServiceTier;
  fallbacks: AgentModelSelection[];
};

/** A step's tier as its field: only one that is set. */
function tierField(serviceTier: ServiceTier | undefined): { serviceTier?: ServiceTier } {
  return serviceTier ? { serviceTier } : {};
}

export type AgentRouteForm = {
  override: boolean;
  selection: AgentModelSelection;
  fallbacks: AgentModelSelection[];
};

/** A copy of a selection, so the form edits its own. */
function normalizeSelection(selection: AgentModelSelection): AgentModelSelection {
  return { model: selection.model, reasoningEffort: selection.reasoningEffort, ...tierField(selection.serviceTier) };
}

export function deriveDefaultRoute(config: SettingsConfigResponse): DefaultRouteForm {
  return {
    model: config.models.default.model,
    reasoningEffort: config.models.default.reasoningEffort,
    ...tierField(config.models.default.serviceTier),
    fallbacks: config.models.default.modelFallbacks.map(normalizeSelection)
  };
}

/** The routes that can run on a chain of their own. */
export type AgentRoute = keyof SettingsConfigResponse["agent"]["modelOverrides"];

export function deriveAgentRoute(config: SettingsConfigResponse, route: AgentRoute): AgentRouteForm {
  const defaultSel: AgentModelSelection = {
    model: config.models.default.model,
    reasoningEffort: config.models.default.reasoningEffort,
    ...tierField(config.models.default.serviceTier)
  };
  const selection = config.agent[`${route}Model` as const] ?? defaultSel;
  const fallbacks = config.agent[`${route}ModelFallbacks` as const] ?? (route === "fast" ? config.models.default.modelFallbacks : []);
  return {
    override: Boolean(config.agent.modelOverrides?.[route]),
    selection: normalizeSelection(selection),
    fallbacks: fallbacks.map(normalizeSelection)
  };
}

export function deriveFastRoute(config: SettingsConfigResponse): AgentRouteForm {
  return deriveAgentRoute(config, "fast");
}

export function deriveManagerRoute(config: SettingsConfigResponse): AgentRouteForm {
  return deriveAgentRoute(config, "manager");
}

export function derivePersonalRoute(config: SettingsConfigResponse): AgentRouteForm {
  return deriveAgentRoute(config, "personal");
}

export function deriveVoiceAssistantRoute(config: SettingsConfigResponse): AgentRouteForm {
  const form = deriveAgentRoute(config, "voiceAssistant");
  const [first, ...rest] = [form.selection, ...form.fallbacks].filter(
    (step) => step.model && !isAcpModelRef(config, step.model)
  );
  return {
    override: form.override,
    selection: first ?? { model: "", reasoningEffort: "provider-default" },
    fallbacks: rest
  };
}

export function deriveWorkerRoute(config: SettingsConfigResponse): AgentRouteForm {
  return deriveAgentRoute(config, "worker");
}

export function buildDefaultRoutePatch(form: DefaultRouteForm): SettingsConfigUpdate {
  return {
    models: {
      default: {
        model: form.model,
        reasoningEffort: form.reasoningEffort,
        // Said even when there is none: that clears one saved before.
        serviceTier: form.serviceTier ?? "",
        modelFallbacks: form.fallbacks.map(normalizeSelection)
      }
    }
  };
}

/** Override off persists as null on both fields — the server clears the route
 *  and it follows the default route (the page updates route: Fast tasks when
 *  set, else Personal agent). */
export function buildAgentRoutePatch(route: AgentRoute, form: AgentRouteForm): SettingsConfigUpdate {
  const agent: NonNullable<SettingsConfigUpdate["agent"]> = {
    [`${route}Model`]: form.override ? normalizeSelection(form.selection) : null,
    [`${route}ModelFallbacks`]: form.override ? form.fallbacks.map(normalizeSelection) : null
  };
  return { agent };
}

export function buildManagerRoutePatch(form: AgentRouteForm): SettingsConfigUpdate {
  return buildAgentRoutePatch("manager", form);
}

export function buildPersonalRoutePatch(form: AgentRouteForm): SettingsConfigUpdate {
  return buildAgentRoutePatch("personal", form);
}

export function buildVoiceAssistantRoutePatch(form: AgentRouteForm): SettingsConfigUpdate {
  if (!form.override) return buildAgentRoutePatch("voiceAssistant", form);
  const [first, ...rest] = agentChain(form).filter((step) => step.model);
  return buildAgentRoutePatch("voiceAssistant", first ? { ...form, selection: first, fallbacks: rest } : form);
}

export function buildWorkerRoutePatch(form: AgentRouteForm): SettingsConfigUpdate {
  return buildAgentRoutePatch("worker", form);
}

export function buildFastRoutePatch(form: AgentRouteForm): SettingsConfigUpdate {
  return buildAgentRoutePatch("fast", form);
}

/** Clears every named agent role back to its inherited parent route in one patch. */
export function buildRestoreAllOverridesPatch(routes: readonly AgentRoute[]): SettingsConfigUpdate {
  const agent: NonNullable<SettingsConfigUpdate["agent"]> = {};
  for (const route of routes) {
    agent[`${route}Model` as const] = null;
    agent[`${route}ModelFallbacks` as const] = null;
  }
  return { agent };
}

/** An optional quick-judgement slot or chain (empty means unset / off). */
export type OptionalRouteForm = {
  steps: RouteStep[];
};

export type JudgementLlmMode = "follow-fast" | "custom" | "off";

export type JudgementLlmForm = {
  mode: JudgementLlmMode;
  steps: RouteStep[];
};

export function deriveDecisionSlot(config: SettingsConfigResponse): OptionalRouteForm {
  const model = config.agent.decisionModel?.model?.trim();
  return {
    steps: model ? [normalizeSelection(config.agent.decisionModel)] : []
  };
}

export function buildDecisionSlotPatch(form: OptionalRouteForm): SettingsConfigUpdate {
  const first = form.steps.find((step) => step.model.trim());
  return {
    agent: {
      decisionModel: first ? normalizeSelection(first) : null
    }
  };
}

export function deriveJudgementLlmRoute(config: SettingsConfigResponse): JudgementLlmForm {
  const steps = [config.agent.judgementLlmModel, ...config.agent.judgementLlmModelFallbacks]
    .filter((step) => step?.model?.trim())
    .map(normalizeSelection);
  if (steps.length > 0) return { mode: "custom", steps };
  if (config.agent.judgementLlmFollowFast) return { mode: "follow-fast", steps: [] };
  return { mode: "off", steps: [] };
}

export function buildJudgementLlmRoutePatch(form: JudgementLlmForm | OptionalRouteForm): SettingsConfigUpdate {
  if ("mode" in form) {
    if (form.mode === "follow-fast") {
      return {
        agent: {
          judgementLlmFollowFast: true,
          judgementLlmModel: null,
          judgementLlmModelFallbacks: null
        }
      };
    }
    if (form.mode === "off") {
      return {
        agent: {
          judgementLlmFollowFast: false,
          judgementLlmModel: null,
          judgementLlmModelFallbacks: null
        }
      };
    }
  }
  const [first, ...rest] = form.steps.filter((step) => step.model.trim()).map(normalizeSelection);
  return {
    agent: {
      judgementLlmFollowFast: false,
      judgementLlmModel: first ?? null,
      judgementLlmModelFallbacks: first ? rest : null
    }
  };
}

/** Effective steps of the Fast tasks tier (its own chain when set, else Default). */
export function resolveFastEffectiveSteps(config: SettingsConfigResponse): RouteStep[] {
  const fast = deriveFastRoute(config);
  const raw = fast.override
    ? agentChain(fast)
    : defaultChain(deriveDefaultRoute(config));
  return raw.filter((step) => step.model.trim());
}

/** Effective steps of Judgement LLM when following Fast tasks: non-ACP chat
 *  models from Fast tasks, forced to Low effort where reasoning is supported. */
export function resolveJudgementFollowFastSteps(config: SettingsConfigResponse): RouteStep[] {
  const seen = new Set<string>();
  const out: RouteStep[] = [];
  for (const step of resolveFastEffectiveSteps(config)) {
    if (!runsAsJudgementChat(config, step.model) || seen.has(step.model)) continue;
    seen.add(step.model);
    out.push({
      model: step.model,
      reasoningEffort: modelSupportsReasoning(config, step.model) ? "low" : "provider-default",
      ...tierField(step.serviceTier)
    });
  }
  return out;
}

/** A ref on a provider that is still there: the server drops a step on a
 *  removed one. */
function onProvider(config: SettingsConfigResponse, ref: string | undefined): boolean {
  if (!ref) return false;
  const slash = ref.indexOf("/");
  const providers = config.models?.providers ?? {};
  return slash > 0 && Object.hasOwn(providers, ref.slice(0, slash));
}

/** A ref the server runs as a non-ACP chat model: on a provider still there,
 *  neither ACP nor a non-chat model (decision or embedding). */
function runsAsJudgementChat(config: SettingsConfigResponse, ref: string | undefined): boolean {
  return onProvider(config, ref)
    && !isAcpModelRef(config, ref!)
    && !isDecisionModelRef(config, ref!)
    && !isEmbeddingModelRef(config, ref!);
}

/** Whether the tool-call review can be turned on: Judgement LLM has at least
 *  one configured non-ACP chat model (mirrors server `toolReviewAvailable`). */
export function toolReviewAvailable(config: SettingsConfigResponse): boolean {
  const agent = config.agent;
  const explicit = [agent.judgementLlmModel, ...agent.judgementLlmModelFallbacks].filter((step) => step?.model?.trim());
  if (explicit.length > 0) {
    return explicit.some((step) => runsAsJudgementChat(config, step?.model));
  }
  if (agent.judgementLlmFollowFast) {
    return resolveJudgementFollowFastSteps(config).length > 0;
  }
  return false;
}

/** The configured provider record for `providerId`, ignoring prototype keys. */
function providerEntry(
  config: SettingsConfigResponse,
  providerId: string
): SettingsConfigResponse["models"]["providers"][string] | undefined {
  const providers = config.models?.providers;
  if (!providers || !providerId || !Object.hasOwn(providers, providerId)) return undefined;
  return providers[providerId];
}

/** Human-facing display name for a provider ID, falling back to the ID itself. */
export function providerDisplayLabel(config: SettingsConfigResponse, providerId: string): string {
  if (!providerId) return "";
  const name = providerEntry(config, providerId)?.name?.trim();
  return name || providerId;
}

/** Human-facing `displayName/modelId` label for a stored `providerId/modelId` ref. */
export function formatModelRefLabel(config: SettingsConfigResponse, ref: string): string {
  const slash = ref.indexOf("/");
  if (slash <= 0) return ref;
  return `${providerDisplayLabel(config, ref.slice(0, slash))}/${ref.slice(slash + 1)}`;
}

/** Whether a `provider/model` ref names an ACP CLI model. */
export function isAcpModelRef(config: SettingsConfigResponse, ref: string): boolean {
  const slash = ref.indexOf("/");
  if (slash <= 0) return false;
  return providerEntry(config, ref.slice(0, slash))?.type === "acp";
}

/** Whether a `provider/model` ref names a decision model. */
export function isDecisionModelRef(config: SettingsConfigResponse, ref: string): boolean {
  const slash = ref.indexOf("/");
  if (slash <= 0) return false;
  const models = providerEntry(config, ref.slice(0, slash))?.models ?? [];
  return models.some((model) => model.id === ref.slice(slash + 1) && model.kind === "decision");
}

/** Whether a `provider/model` ref names an embedding model. */
export function isEmbeddingModelRef(config: SettingsConfigResponse, ref: string): boolean {
  const slash = ref.indexOf("/");
  if (slash <= 0) return false;
  const models = providerEntry(config, ref.slice(0, slash))?.models ?? [];
  return models.some((model) => model.id === ref.slice(slash + 1) && model.kind === "embedding");
}

/**
 * Every chat model's `provider/model` ref from the config, in config order
 * (decision and embedding models are excluded). A `current` ref that is not one
 * of them (a renamed or removed provider) is still offered — first — so an
 * existing choice renders and stays saveable.
 */
export function modelRefOptions(
  config: SettingsConfigResponse,
  current?: string
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  for (const [providerId, provider] of orderedProviderEntries(config.models.providers, config.models.providerOrder)) {
    if (provider.type === "acp") continue;
    const providerLabel = providerDisplayLabel(config, providerId);
    for (const model of provider.models) {
      const ref = `${providerId}/${model.id}`;
      if (!model.id || model.kind || !isModelEnabled(model) || seen.has(ref)) continue;
      seen.add(ref);
      options.push({ value: ref, label: `${providerLabel}/${model.id}` });
    }
  }
  if (current && !seen.has(current)) {
    options.unshift({ value: current, label: formatModelRefLabel(config, current) });
  }
  return options;
}

export interface EmbeddingModelOptionsResult {
  options: Array<{ value: string; label: string }>;
  /** True when at least one configured model is marked `kind: "embedding"` on a supporting provider. */
  hasEmbeddingModels: boolean;
  /** True when `current` points to a model on a supporting provider that is not yet marked `kind: "embedding"`. */
  currentIsLegacy: boolean;
  /** Display label of `current`'s provider when `currentIsLegacy` is true. */
  currentProviderLabel: string;
}

/**
 * Embedding model choices for Settings → Routing (Embeddings): only models
 * marked `kind: "embedding"` on embedding-capable providers (`openai`,
 * `openai-compatible`, `google`, `cindy`). An already-saved `current` ref that
 * is not marked yet stays listed first so existing setups remain editable.
 */
export function embeddingModelRefOptions(
  config: SettingsConfigResponse,
  current?: string
): EmbeddingModelOptionsResult {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  for (const [providerId, provider] of orderedProviderEntries(config.models.providers, config.models.providerOrder)) {
    if (!providerSupportsEmbedding(provider.type)) continue;
    const providerLabel = providerDisplayLabel(config, providerId);
    for (const model of provider.models) {
      const ref = `${providerId}/${model.id}`;
      if (!model.id || model.kind !== "embedding" || !isModelEnabled(model) || seen.has(ref)) continue;
      seen.add(ref);
      options.push({ value: ref, label: `${providerLabel}/${model.id}` });
    }
  }
  const hasEmbeddingModels = options.length > 0;
  let currentIsLegacy = false;
  let currentProviderLabel = "";
  const trimmedCurrent = current?.trim() ?? "";
  if (trimmedCurrent && !seen.has(trimmedCurrent)) {
    options.unshift({ value: trimmedCurrent, label: formatModelRefLabel(config, trimmedCurrent) });
    const slash = trimmedCurrent.indexOf("/");
    if (slash > 0) {
      const providerId = trimmedCurrent.slice(0, slash);
      const modelId = trimmedCurrent.slice(slash + 1);
      const provider = providerEntry(config, providerId);
      if (provider && providerSupportsEmbedding(provider.type) && provider.models.some((m) => m.id === modelId && m.kind !== "embedding")) {
        currentIsLegacy = true;
        currentProviderLabel = providerDisplayLabel(config, providerId);
      }
    }
  }
  return { options, hasEmbeddingModels, currentIsLegacy, currentProviderLabel };
}

/** One step of a route: the model tried, at its effort and, where its API
 *  has one, its service tier. */
export type RouteStep = AgentModelSelection;

/** A route as the chain it is tried in: its model, then its fallbacks. */
export function defaultChain(form: DefaultRouteForm): RouteStep[] {
  return [{ model: form.model, reasoningEffort: form.reasoningEffort, ...tierField(form.serviceTier) }, ...form.fallbacks];
}

export function withDefaultChain(form: DefaultRouteForm, steps: RouteStep[]): DefaultRouteForm {
  const [first, ...rest] = steps;
  if (!first) return form;
  const { serviceTier: _replaced, ...kept } = form;
  return { ...kept, model: first.model, reasoningEffort: first.reasoningEffort, ...tierField(first.serviceTier), fallbacks: rest };
}

/** Whether a step on this model has a service tier of its own to set: its
 *  provider's API has the field, and the model is not a decision model,
 *  which answers on the Decisions API (the server's rule, model-resolution.ts). */
export function stepTakesTier(config: SettingsConfigResponse, ref: string): boolean {
  const slash = ref.indexOf("/");
  const provider = slash > 0 ? providerEntry(config, ref.slice(0, slash)) : undefined;
  if (!provider) return false;
  const model = provider.models.find((entry) => entry.id === ref.slice(slash + 1));
  return !model?.kind && stepTakesServiceTier(provider.type, model?.protocol, provider.acp?.preset);
}

/** The step with no tier of its own. */
export function withoutTier(step: RouteStep): RouteStep {
  return { model: step.model, reasoningEffort: step.reasoningEffort };
}

/** Whether a model supports configurable reasoning effort. Decision models and
 *  models explicitly marked `supportsReasoning: false` do not. */
export function modelSupportsReasoning(config: SettingsConfigResponse, ref: string): boolean {
  const slash = ref.indexOf("/");
  if (slash <= 0) return true;
  const provider = providerEntry(config, ref.slice(0, slash));
  const model = provider?.models.find((entry) => entry.id === ref.slice(slash + 1));
  if (!model) return true;
  if (model.kind === "decision" || model.kind === "embedding") return false;
  return model.supportsReasoning !== false;
}

/** Adapts an existing step when switching to `newModelRef`: clears reasoning
 *  effort when the new model has no reasoning support, and drops any service
 *  tier the new model/provider does not take. Returns an optional notice. */
export function adaptStepForModel(
  config: SettingsConfigResponse,
  prevStep: RouteStep,
  newModelRef: string
): { step: RouteStep; notice: string | null } {
  const modelId = newModelRef.slice(newModelRef.indexOf("/") + 1) || newModelRef;
  const supportsReasoning = modelSupportsReasoning(config, newModelRef);
  const adjustments: string[] = [];

  let reasoningEffort = prevStep.reasoningEffort;
  if (!supportsReasoning && reasoningEffort !== "provider-default") {
    reasoningEffort = "provider-default";
    adjustments.push(`Effort cleared (${modelId} has no reasoning levels)`);
  }

  const candidate: RouteStep = {
    model: newModelRef,
    reasoningEffort,
    ...tierField(prevStep.serviceTier)
  };
  const kept = tierKept(config, candidate);
  if (prevStep.serviceTier && !kept.serviceTier) {
    adjustments.push(`Service tier cleared for ${modelId}`);
  }

  return {
    step: kept,
    notice: adjustments.length > 0 ? adjustments.join(" · ") : null
  };
}

/** The step as its model takes it: a tier only where the model's provider
 *  has the field and that tier (Ultrafast is OpenAI's own). */
export function tierKept(config: SettingsConfigResponse, step: RouteStep): RouteStep {
  if (!step.serviceTier) return step;
  const provider = providerEntry(config, step.model.slice(0, Math.max(0, step.model.indexOf("/"))));
  return stepTakesTier(config, step.model) && provider && serviceTierTaken(provider.type, step.serviceTier, provider.acp?.preset) ? step : withoutTier(step);
}

/** A route of its own, or Decisions: its first choice and fallbacks. */
type ChainForm = Pick<AgentRouteForm, "selection" | "fallbacks">;

export function agentChain(form: ChainForm): RouteStep[] {
  return [form.selection, ...form.fallbacks];
}

export function withAgentChain<F extends ChainForm>(form: F, steps: RouteStep[]): F {
  const [first, ...rest] = steps;
  if (!first) return form;
  return { ...form, selection: first, fallbacks: rest };
}

/** The chain with the step at `from` moved to `to`; out of range, unchanged. */
export function moveStep(steps: RouteStep[], from: number, to: number): RouteStep[] {
  if (from === to || from < 0 || to < 0 || from >= steps.length || to >= steps.length) return steps;
  const next = [...steps];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

export type ModelMenuGroup = {
  provider: string;
  providerName: string;
  providerType: ProviderType;
  models: Array<{ ref: string; modelId: string; used: boolean }>;
};

/** Exact patch for the memory embedding model slot. */
export function buildEmbeddingRoutePatch(model: string): SettingsConfigUpdate {
  return { memory: { embedding: { model: model.trim() } } };
}

/** The models set up in Providers, under their provider, for a step's model
 *  menu: one already on the route (`used`, other than the step's own `own`)
 *  is marked, so it is not picked twice. Decision models only for a route
 *  that makes decisions (`decisions`), or embedding models only for
 *  `embeddingsOnly`. Providers with no model are left out. */
export function modelMenuGroups(
  config: SettingsConfigResponse,
  used: ReadonlySet<string>,
  own?: string,
  opts: { decisions?: boolean; decisionsOnly?: boolean; embeddingsOnly?: boolean; allowAcp?: boolean } = {}
): ModelMenuGroup[] {
  const groups: ModelMenuGroup[] = [];
  for (const [provider, settings] of orderedProviderEntries(config.models.providers, config.models.providerOrder)) {
    if (opts.embeddingsOnly) {
      if (!providerSupportsEmbedding(settings.type)) continue;
    } else if (settings.type === "acp" && !opts.allowAcp) {
      continue;
    }
    const models = settings.models
      .filter((model) => {
        if (!model.id) return false;
        const ref = `${provider}/${model.id}`;
        if (!isModelEnabled(model) && ref !== own) return false;
        if (opts.embeddingsOnly) {
          return model.kind === "embedding" || ref === own;
        }
        return opts.decisionsOnly
          ? model.kind === "decision"
          : opts.decisions
            ? model.kind !== "embedding"
            : !model.kind;
      })
      .map((model) => {
        const ref = `${provider}/${model.id}`;
        return { ref, modelId: model.id, used: ref !== own && used.has(ref) };
      });
    if (models.length > 0) {
      groups.push({
        provider,
        providerName: providerDisplayLabel(config, provider),
        providerType: settings.type,
        models
      });
    }
  }
  return groups;
}

/** Splits a stored `provider/model` ref with display metadata from config. */
export function splitModelRef(
  config: SettingsConfigResponse,
  ref: string
): { provider: string; providerName: string; modelId: string; providerType: ProviderType; acpPreset?: AcpPreset } {
  const slash = ref.indexOf("/");
  const provider = slash > 0 ? ref.slice(0, slash) : "";
  const cfg = provider ? providerEntry(config, provider) : undefined;
  return {
    provider,
    providerName: providerDisplayLabel(config, provider),
    modelId: ref.slice(slash + 1),
    providerType: cfg?.type ?? "custom",
    acpPreset: cfg?.acp?.preset
  };
}

/** Short label for a reasoning effort level in compact UI chips. */
export function effortShortLabel(effort: ReasoningEffort): string {
  if (effort === "provider-default") return "Default";
  const label = REASONING_EFFORT_OPTIONS.find((option) => option.value === effort)?.label ?? effort;
  return label === "Medium" ? "Med" : label === "Extra high" ? "XHigh" : label;
}

/** The step's service tier label when set and supported by its provider API. */
export function stepTierLabel(config: SettingsConfigResponse, step: RouteStep): string {
  const ref = splitModelRef(config, step.model);
  if (!step.serviceTier || !stepTakesTier(config, step.model) || !serviceTierTaken(ref.providerType, step.serviceTier, ref.acpPreset)) {
    return "";
  }
  return SERVICE_TIER_OPTIONS.find((option) => option.value === step.serviceTier)?.label ?? "";
}

/** Whether a step's reasoning effort should be displayed in compact summaries. */
export function stepEffortShown(config: SettingsConfigResponse, step: RouteStep): boolean {
  return step.reasoningEffort !== "provider-default" && !isDecisionModelRef(config, step.model) && modelSupportsReasoning(config, step.model);
}

/** One-line label of a primary step (used inside compound trigger buttons). */
export function formatCompactStepLabel(config: SettingsConfigResponse, step: RouteStep | undefined): string {
  if (!step?.model) return "Not set";
  const { modelId } = splitModelRef(config, step.model);
  const name = modelId || step.model;
  const parts = [name];
  if (stepEffortShown(config, step)) parts.push(effortShortLabel(step.reasoningEffort));
  const tier = stepTierLabel(config, step);
  if (tier) parts.push(tier);
  return parts.join(" · ");
}

const OPTIMISTIC_ROUTES: readonly AgentRoute[] = [
  "manager",
  "worker",
  "personal",
  "voiceAssistant",
  "dream",
  "fast"
];

function coerceSelection(value: string | AgentModelSelection | null | undefined): AgentModelSelection {
  if (!value) return { model: "", reasoningEffort: "provider-default" };
  if (typeof value === "string") return { model: value, reasoningEffort: "provider-default" };
  return normalizeSelection(value);
}

/** Applies a routing-only `SettingsConfigUpdate` onto `base` so rapid edits
 *  made while an earlier POST is in flight build on top of pending changes
 *  rather than stale server snapshots. */
export function applyRoutingPatchOptimistically(
  base: SettingsConfigResponse,
  patch: SettingsConfigUpdate
): SettingsConfigResponse {
  const nextDefault = {
    ...base.models.default,
    modelFallbacks: base.models.default.modelFallbacks.map(normalizeSelection)
  };
  if (patch.models?.default) {
    const def = patch.models.default;
    if (Object.hasOwn(def, "model")) nextDefault.model = def.model ?? "";
    if (Object.hasOwn(def, "reasoningEffort")) {
      nextDefault.reasoningEffort = def.reasoningEffort ?? "provider-default";
    }
    if (Object.hasOwn(def, "serviceTier")) {
      if (def.serviceTier) nextDefault.serviceTier = def.serviceTier;
      else delete nextDefault.serviceTier;
    }
    if (Object.hasOwn(def, "modelFallbacks")) {
      nextDefault.modelFallbacks = (def.modelFallbacks ?? []).map(coerceSelection);
    }
  }

  const nextOverrides = { ...base.agent.modelOverrides };
  const nextAgent: SettingsConfigResponse["agent"] = {
    ...base.agent,
    modelOverrides: nextOverrides
  };

  if (patch.agent) {
    const agentPatch = patch.agent;
    const defaultSel: AgentModelSelection = {
      model: nextDefault.model,
      reasoningEffort: nextDefault.reasoningEffort,
      ...tierField(nextDefault.serviceTier)
    };
    for (const route of OPTIMISTIC_ROUTES) {
      const modelKey = `${route}Model` as const;
      const fbKey = `${route}ModelFallbacks` as const;
      const hasModel = Object.hasOwn(agentPatch, modelKey);
      const hasFb = Object.hasOwn(agentPatch, fbKey);
      if (!hasModel && !hasFb) continue;
      const rawModel = agentPatch[modelKey];
      const rawFb = agentPatch[fbKey];
      if (rawModel === null && (!hasFb || rawFb === null)) {
        nextOverrides[route] = false;
        nextAgent[modelKey] = defaultSel;
        nextAgent[fbKey] = nextDefault.modelFallbacks.map(normalizeSelection);
      } else {
        nextOverrides[route] = true;
        if (hasModel) nextAgent[modelKey] = coerceSelection(rawModel);
        if (hasFb) nextAgent[fbKey] = (rawFb ?? []).map(coerceSelection);
      }
    }

    if (Object.hasOwn(agentPatch, "decisionModel")) {
      nextAgent.decisionModel = coerceSelection(agentPatch.decisionModel);
    }
    if (Object.hasOwn(agentPatch, "judgementLlmFollowFast")) {
      nextAgent.judgementLlmFollowFast = Boolean(agentPatch.judgementLlmFollowFast);
    }
    if (Object.hasOwn(agentPatch, "judgementLlmModel")) {
      nextAgent.judgementLlmModel = coerceSelection(agentPatch.judgementLlmModel);
    }
    if (Object.hasOwn(agentPatch, "judgementLlmModelFallbacks")) {
      nextAgent.judgementLlmModelFallbacks = (agentPatch.judgementLlmModelFallbacks ?? []).map(coerceSelection);
    }
    if (Object.hasOwn(agentPatch, "toolReviewEnabled") && typeof agentPatch.toolReviewEnabled === "boolean") {
      nextAgent.toolReviewEnabled = agentPatch.toolReviewEnabled;
    }
  }

  let nextMemory = base.memory;
  if (patch.memory?.embedding && Object.hasOwn(patch.memory.embedding, "model")) {
    nextMemory = {
      ...base.memory,
      embedding: {
        ...base.memory?.embedding,
        model: patch.memory.embedding.model ?? ""
      }
    };
  }

  return {
    ...base,
    models: {
      ...base.models,
      default: nextDefault
    },
    agent: nextAgent,
    ...(nextMemory !== base.memory ? { memory: nextMemory } : {})
  };
}
