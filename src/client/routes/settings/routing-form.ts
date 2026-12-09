import {
  serviceTierTaken,
  stepTakesServiceTier,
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
  const selection = config.agent[`${route}Model` as const] ?? config.models.default;
  const fallbacks = config.agent[`${route}ModelFallbacks` as const] ?? [];
  return {
    override: Boolean(config.agent.modelOverrides?.[route]),
    selection: normalizeSelection(selection),
    fallbacks: fallbacks.map(normalizeSelection)
  };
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
 *  and it follows the default route (the subagent route: the route of the
 *  agent that asks). */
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

/** A chain not set yet: one step that asks for a model. */
const NO_STEP: AgentModelSelection = { model: "", reasoningEffort: "provider-default" };

/** Decisions: its chain, and whether it is on. Off keeps the chain. */
export type DecisionsForm = {
  enabled: boolean;
  selection: AgentModelSelection;
  fallbacks: AgentModelSelection[];
};

export function deriveDecisions(config: SettingsConfigResponse): DecisionsForm {
  return {
    enabled: Boolean(config.agent.decisionsEnabled),
    selection: normalizeSelection(config.agent.decisionsModel ?? NO_STEP),
    fallbacks: config.agent.decisionsModelFallbacks.map(normalizeSelection)
  };
}

/** The switch, with the chain's steps that have a model: a model added
 *  behind a first choice still asking for one becomes the first choice, and
 *  a chain with none is not sent. */
export function buildDecisionsPatch(form: DecisionsForm): SettingsConfigUpdate {
  const [first, ...rest] = [form.selection, ...form.fallbacks].filter((step) => step.model);
  return {
    agent: {
      decisionsEnabled: form.enabled,
      ...(first ? { decisionsModel: normalizeSelection(first), decisionsModelFallbacks: rest.map(normalizeSelection) } : {})
    }
  };
}

/** Whether Decisions runs: on, with a model. */
export function decisionsRun(config: SettingsConfigResponse): boolean {
  // Any step the server runs: one with a model on a provider still there (a
  // chain whose first step has none runs on the rest of it).
  return Boolean(config.agent.decisionsEnabled)
    && [config.agent.decisionsModel, ...config.agent.decisionsModelFallbacks].some((step) => onProvider(config, step?.model));
}

/** Whether Decisions runs with a chat model in it: what the tool-call
 *  review's second look runs on while it has no route of its own. */
export function decisionsChatRun(config: SettingsConfigResponse): boolean {
  return Boolean(config.agent.decisionsEnabled)
    && [config.agent.decisionsModel, ...config.agent.decisionsModelFallbacks].some((step) => runsAsChat(config, step?.model));
}

/** A ref on a provider that is still there: the server drops a step on a
 *  removed one. */
function onProvider(config: SettingsConfigResponse, ref: string | undefined): boolean {
  if (!ref) return false;
  const slash = ref.indexOf("/");
  const providers = config.models?.providers ?? {};
  return slash > 0 && Object.hasOwn(providers, ref.slice(0, slash));
}

/** A ref the server runs as a chat model: on a provider still there, and no
 *  decision model. */
function runsAsChat(config: SettingsConfigResponse, ref: string | undefined): boolean {
  return onProvider(config, ref) && !isDecisionModelRef(config, ref!);
}

/** A use of Decisions (manager request check, manager stop check, memory
 *  repeat check, the tool-call review's two stages). */
export type JudgementUse = "managerRequestCheck" | "managerStopCheck" | "memoryRepeatCheck" | "toolReviewScreen" | "toolReviewSecondLook";

/** Whether the tool-call review can be turned on: its second look has a chat
 *  model, on its own route or else in Decisions while that is on (the
 *  server's toolReviewAvailable). */
export function toolReviewAvailable(config: SettingsConfigResponse): boolean {
  const agent = config.agent;
  if (!agent.modelOverrides?.toolReviewSecondLook) return decisionsChatRun(config);
  return [agent.toolReviewSecondLookModel, ...agent.toolReviewSecondLookModelFallbacks].some((step) => runsAsChat(config, step?.model));
}

/** A use of Decisions' own route; while it has none, the chain it would
 *  start from is Decisions'. */
export function deriveJudgementUseRoute(config: SettingsConfigResponse, route: JudgementUse): AgentRouteForm {
  if (config.agent.modelOverrides?.[route]) return deriveAgentRoute(config, route);
  const decisions = deriveDecisions(config);
  return { override: false, selection: decisions.selection, fallbacks: decisions.fallbacks };
}

/** As Decisions' chain: a model added behind a first choice still asking
 *  for one (Decisions had none to start from) becomes the first choice. */
export function buildJudgementUseRoutePatch(route: JudgementUse, form: AgentRouteForm): SettingsConfigUpdate {
  const [first, ...rest] = agentChain(form).filter((step) => step.model);
  return buildAgentRoutePatch(route, first ? { ...form, selection: first, fallbacks: rest } : form);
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

/**
 * Every chat model's `provider/model` ref from the config, in config order (a
 * decision model only answers Decisions). A `current` ref that is not one of
 * them (a renamed or removed provider) is still offered — first — so an
 * existing choice renders and stays saveable.
 */
export function modelRefOptions(
  config: SettingsConfigResponse,
  current?: string
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [];
  for (const [providerId, provider] of Object.entries(config.models.providers)) {
    if (provider.type === "acp") continue;
    const providerLabel = providerDisplayLabel(config, providerId);
    for (const model of provider.models) {
      const ref = `${providerId}/${model.id}`;
      if (!model.id || model.kind === "decision" || seen.has(ref)) continue;
      seen.add(ref);
      options.push({ value: ref, label: `${providerLabel}/${model.id}` });
    }
  }
  if (current && !seen.has(current)) {
    options.unshift({ value: current, label: formatModelRefLabel(config, current) });
  }
  return options;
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
  return model?.kind !== "decision" && stepTakesServiceTier(provider.type, model?.protocol, provider.acp?.preset);
}

/** The step with no tier of its own. */
export function withoutTier(step: RouteStep): RouteStep {
  return { model: step.model, reasoningEffort: step.reasoningEffort };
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

/** The models set up in Providers, under their provider, for a step's model
 *  menu: one already on the route (`used`, other than the step's own `own`)
 *  is marked, so it is not picked twice. Decision models only for a route
 *  that makes decisions (`decisions`). Providers with no model are left out. */
export function modelMenuGroups(
  config: SettingsConfigResponse,
  used: ReadonlySet<string>,
  own?: string,
  opts: { decisions?: boolean; allowAcp?: boolean } = {}
): ModelMenuGroup[] {
  const groups: ModelMenuGroup[] = [];
  for (const [provider, settings] of Object.entries(config.models.providers)) {
    if (settings.type === "acp" && !opts.allowAcp) continue;
    const models = settings.models
      .filter((model) => model.id && (opts.decisions || model.kind !== "decision"))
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
