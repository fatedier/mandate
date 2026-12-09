import type { Config } from "../config.js";
import { chatModelChoices, listedChatModelRef, providerDisplayName } from "../config/model-resolution.js";
import type { AgentStore, ThreadModelSettings } from "../modules/agent/agent-store.js";
import type { AgentSseEmitter } from "../modules/sse/sse-events.js";
import { SSE_EVENTS } from "../../shared/api-contracts.js";
import type { ModelChoiceDto, ModelRefDto, ThreadModelDto } from "../../shared/api/agents.js";
import {
  REASONING_EFFORT_VALUES,
  SERVICE_TIER_VALUES,
  supportsAcpQuota,
  type ReasoningEffort,
  type ServiceTier
} from "../../shared/settings.js";

interface ThreadModelsDeps {
  config: () => Config;
  agentStore: Pick<AgentStore, "getThreadById" | "setThreadModelOverride" | "threadModelSettings" | "setThreadModelSettings">;
  router: {
    /** What the thread's route runs on first. */
    routeModelRefFor(threadId: string): string;
    /** The thread's pick as it runs now (null: none, or one Settings no longer lists). */
    pickFor(threadId: string): string | null;
    /** The model it runs first (the pick given, else its own), what Default
     *  means for it, and the tiers its API takes. */
    firstModelFor(threadId: string, pick?: string | null): { ref: string; routeReasoningEffort: ReasoningEffort; routeServiceTier: string; serviceTiers: ServiceTier[] };
  };
  sse?: Pick<AgentSseEmitter, "emit">;
  /** The end of a model's pause while it is ahead (model-pauses.ts); absent, none is. */
  pausedUntil?: (ref: string) => number | null;
}

export type SetThreadModelResult =
  | { ok: true; state: ThreadModelDto }
  | { ok: false; status: 400 | 404; error: string };

/** What a composer changes at once: a key left out stays as it is, null puts
 *  it back to Default (the route's). */
export interface ThreadModelChanges {
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
}

const EFFORTS: ReadonlySet<string> = new Set(REASONING_EFFORT_VALUES);
const TIERS: ReadonlySet<string> = new Set(SERVICE_TIER_VALUES.filter((tier) => tier !== ""));

/** `provider/model` and its parts: the provider is what comes before the
 *  first slash (a model id may hold slashes of its own). */
function modelRef(ref: string, config: Config): ModelRefDto {
  const slash = ref.indexOf("/");
  if (slash < 0) return { ref, providerId: "", providerName: "", model: ref };
  const providerId = ref.slice(0, slash);
  return {
    ref,
    providerId,
    providerName: providerDisplayName(config, providerId),
    model: ref.slice(slash + 1)
  };
}

/** A thread's model as its composer shows and sets it: Default (its route's
 *  first model) or a chat model Settings lists, and the effort and tier that
 *  model runs at, stored on the thread. */
export function createThreadModels(deps: ThreadModelsDeps) {
  /** A model as the menu shows it: with the end of its pause, when it is paused. */
  const shown = (ref: string, config: Config): ModelRefDto => {
    const until = deps.pausedUntil?.(ref) ?? null;
    const base = modelRef(ref, config);
    return until === null ? base : { ...base, pausedUntil: new Date(until).toISOString() };
  };
  const isAcpSelectableScope = (scope: string) =>
    scope === "personal" || scope === "manager" || scope === "worker" || scope === "side_chat";

  const state = (threadId: string): ThreadModelDto | null => {
    const thread = deps.agentStore.getThreadById(threadId);
    if (!thread) return null;
    const config = deps.config();
    const allowAcp = isAcpSelectableScope(thread.scope);
    const pick = deps.router.pickFor(threadId);
    const first = deps.router.firstModelFor(threadId);
    const own = deps.agentStore.threadModelSettings(threadId);
    // Each choice as it would run once picked: Default's is the route's own first model.
    const choice = (ref: string, asPick: string | null): ModelChoiceDto => {
      const runs = deps.router.firstModelFor(threadId, asPick);
      return { ...shown(ref, config), routeReasoningEffort: runs.routeReasoningEffort, routeServiceTier: runs.routeServiceTier as ServiceTier, serviceTiers: runs.serviceTiers };
    };
    return {
      default: choice(deps.router.routeModelRefFor(threadId), null),
      override: pick ? shown(pick, config) : null,
      choices: chatModelChoices(config, { allowAcp }).map((group) => {
        const providerId = group.providerName;
        const providerCfg = config.models.providers[providerId];
        const acpQuota = providerCfg?.type === "acp" && supportsAcpQuota(providerCfg.acp) ? true : undefined;
        return {
          providerId,
          providerName: providerDisplayName(config, providerId),
          ...(acpQuota ? { acpQuota } : {}),
          models: group.models.map((model) => choice(`${providerId}/${model}`, `${providerId}/${model}`))
        };
      }),
      reasoningEffort: own.reasoningEffort,
      // One the model no longer has (Settings changed since) is Default, as it runs.
      serviceTier: own.serviceTier && first.serviceTiers.includes(own.serviceTier) ? own.serviceTier : null,
      routeReasoningEffort: first.routeReasoningEffort,
      routeServiceTier: first.routeServiceTier as ServiceTier,
      serviceTiers: first.serviceTiers
    };
  };

  /** Changes the thread's model, effort or tier, any of them, all or none
   *  stored: a refusal leaves the thread as it was. */
  const update = (threadId: string, changes: ThreadModelChanges): SetThreadModelResult => {
    const thread = deps.agentStore.getThreadById(threadId);
    if (!thread) return { ok: false, status: 404, error: "thread not found" };
    if (thread.scope === "subagent") return { ok: false, status: 400, error: "A subagent runs on the model of the agent that started it." };
    const { model, reasoningEffort, serviceTier } = changes;
    const allowAcp = isAcpSelectableScope(thread.scope);
    // Stored as Settings names it, so it is the same model as the route's.
    const listed = typeof model === "string" ? listedChatModelRef(deps.config(), model, { allowAcp }) : null;
    if (typeof model === "string" && listed === null) return { ok: false, status: 400, error: `Not a chat model in Settings: ${model}` };
    if (typeof reasoningEffort === "string" && !EFFORTS.has(reasoningEffort)) return { ok: false, status: 400, error: `Not a reasoning effort: ${reasoningEffort}` };
    if (typeof serviceTier === "string" && !TIERS.has(serviceTier)) return { ok: false, status: 400, error: `Not a service tier: ${serviceTier}` };
    // The model it will run first: the new pick's tiers decide.
    const first = deps.router.firstModelFor(threadId, model === undefined ? undefined : listed);
    if (typeof serviceTier === "string" && !first.serviceTiers.includes(serviceTier as ServiceTier)) {
      return { ok: false, status: 400, error: `${first.ref} has no service tier ${serviceTier}` };
    }
    const before = deps.agentStore.threadModelSettings(threadId);
    const next: ThreadModelSettings = {
      reasoningEffort: reasoningEffort === undefined ? before.reasoningEffort : (reasoningEffort as ReasoningEffort | null),
      serviceTier: serviceTier === undefined ? before.serviceTier : (serviceTier as ServiceTier | null)
    };
    // A model switched to one that lacks the thread's tier runs without it.
    if (next.serviceTier !== null && !first.serviceTiers.includes(next.serviceTier)) next.serviceTier = null;
    if (model !== undefined) deps.agentStore.setThreadModelOverride(threadId, listed);
    deps.agentStore.setThreadModelSettings(threadId, next);
    deps.sse?.emit(SSE_EVENTS.agentThreadModelChanged, { threadId });
    return { ok: true, state: state(threadId)! };
  };

  return {
    state,
    update,
    /** Switches the thread to `ref`, or back to Default with null. */
    set(threadId: string, ref: string | null): SetThreadModelResult {
      return update(threadId, { model: ref });
    }
  };
}

export type ThreadModels = ReturnType<typeof createThreadModels>;
