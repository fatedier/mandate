import type { Config } from "../config.js";
import { chatModelChoices, listedChatModelRef, providerDisplayName } from "../config/model-resolution.js";
import type { AgentStore, CurrentTurnBoundaryOptions, ThreadModelSettings } from "../modules/agent/agent-store.js";
import { turnCandidateRef, type WakeTurnCandidate } from "../modules/agent/wake-step-prompt.js";
import type { AgentSseEmitter } from "../modules/sse/sse-events.js";
import { resolveActiveTurnCandidate } from "./agent-compression-planning.js";
import { SSE_EVENTS } from "../../shared/api-contracts.js";
import type { AgentContextUsageDto, ModelChoiceDto, ModelRefDto, ThreadModelDto } from "../../shared/api/agents.js";
import {
  REASONING_EFFORT_VALUES,
  SERVICE_TIER_VALUES,
  providerSupportsQuota,
  type ReasoningEffort,
  type ServiceTier
} from "../../shared/settings.js";

interface ThreadModelsDeps {
  config: () => Config;
  agentStore: Pick<AgentStore, "getThreadById" | "setThreadModelOverride" | "threadModelSettings" | "setThreadModelSettings"> &
    Partial<Pick<AgentStore, "getActiveMessages" | "clearThreadFallbackState" | "listChildSubagentThreadIds" | "bumpThreadModelSelectionVersion">>;
  router: {
    /** What the thread's route runs on first. */
    routeModelRefFor(threadId: string): string;
    /** Ordered mixed ACP + native turn candidates walked by WakeScheduler. */
    turnCandidatesFor?(threadId: string): WakeTurnCandidate[];
    supportsInputForThread?(threadId: string, input: "text" | "image"): boolean;
    supportsToolResultImagesForThread?(threadId: string): boolean;
    /** The thread's pick as it runs now (null: none, or one Settings no longer lists). */
    pickFor(threadId: string): string | null;
    /** Thread whose composer choices `threadId` inherits (parent for inheriting subagents). */
    ownerOf?(threadId: string): string | undefined;
    /** Effective sticky automatic-fallback model ref for this thread, if active. */
    stickyFor?(threadId: string): string | null;
    /** The model it runs first (the pick given, else its own), what Default
     *  means for it, and the tiers its API takes. */
    firstModelFor(threadId: string, pick?: string | null): { ref: string; routeReasoningEffort: ReasoningEffort; routeServiceTier: string; serviceTiers: ServiceTier[] };
  };
  sse?: Pick<AgentSseEmitter, "emit">;
  /** The end of a model's pause while it is ahead (model-pauses.ts); absent, none is. */
  pausedUntil?: (ref: string) => number | null;
  /** Whether a model is currently skipped by runtime failover (paused, quota-guarded,
   *  or trial check in flight); defaults to `pausedUntil(ref) !== null`. */
  isBlocked?: (ref: string) => boolean;
  /** Active ACP turn boundary (running wake trigger/recovery + pending interleaved
   *  messages) so image eligibility mirrors `WakeScheduler`. */
  acpTurnBoundaryForThread?: (threadId: string) => CurrentTurnBoundaryOptions;
  /** Unlocks any active pause on a model when the user explicitly selects it. */
  clearModelPause?: (ref: string) => void;
  /** Called when an explicit model change clears an active sticky fallback lock. */
  onStickyCleared?: (event: { threadId: string; fromRef: string; toRef: string; returnedToDefault: boolean }) => void;
  /** Reads the thread's updated context usage after an explicit model switch
   *  so open chat headers refresh their compaction budget immediately. */
  contextUsageForThread?: (threadId: string) => AgentContextUsageDto;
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
    const sticky = deps.router.stickyFor?.(threadId) ?? null;
    const first = deps.router.firstModelFor(threadId);
    const own = deps.agentStore.threadModelSettings(threadId);
    const isBlocked = (ref: string): boolean =>
      deps.isBlocked ? deps.isBlocked(ref) : (deps.pausedUntil?.(ref) ?? null) !== null;
    // Mirror WakeScheduler.runStep: a manually picked model never falls back,
    // and image-eligibility filtering runs before skipping a blocked leading
    // candidate so we never preview a fallback that cannot run this thread.
    const pausedFallbackRef = (() => {
      if (pick) return null;
      const turnCandidates = deps.router.turnCandidatesFor?.(threadId);
      if (!turnCandidates || turnCandidates.length < 2) return null;
      const leadingRef = turnCandidateRef(turnCandidates[0]!);
      if (!leadingRef || !isBlocked(leadingRef)) return null;
      const includeImages = deps.router.supportsInputForThread?.(threadId, "image") ?? true;
      const acpTurnBoundary = deps.acpTurnBoundaryForThread?.(threadId);
      const nextCandidate = resolveActiveTurnCandidate({
        turnCandidates,
        activeMessages: deps.agentStore.getActiveMessages?.(threadId) ?? [],
        includeImages,
        includeToolResultImages: deps.router.supportsToolResultImagesForThread?.(threadId) ?? includeImages,
        ...(acpTurnBoundary ? { acpTurnBoundary } : {}),
        isBlocked
      });
      const next = nextCandidate ? turnCandidateRef(nextCandidate) : null;
      return next && next !== leadingRef ? next : null;
    })();
    // Each choice as it would run once picked: Default's is the route's own first model.
    const choice = (ref: string, asPick: string | null): ModelChoiceDto => {
      const runs = deps.router.firstModelFor(threadId, asPick);
      return { ...shown(ref, config), routeReasoningEffort: runs.routeReasoningEffort, routeServiceTier: runs.routeServiceTier as ServiceTier, serviceTiers: runs.serviceTiers };
    };
    return {
      default: choice(deps.router.routeModelRefFor(threadId), null),
      ...(pausedFallbackRef ? { pausedFallback: shown(pausedFallbackRef, config) } : {}),
      override: pick ? shown(pick, config) : null,
      ...(sticky ? { stickyFallback: shown(sticky, config) } : {}),
      choices: chatModelChoices(config, { allowAcp }).map((group) => {
        const providerId = group.providerName;
        const providerCfg = config.models.providers[providerId];
        const acpQuota = providerSupportsQuota(providerCfg) ? true : undefined;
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
    // A settings-only edit (effort/tier) that echoes the unchanged effective model
    // must NOT clear an active sticky fallback or unlock a paused primary.
    const existingOverride = deps.router.pickFor(threadId);
    const explicitModelChange =
      model !== undefined &&
      (listed !== existingOverride || (reasoningEffort === undefined && serviceTier === undefined));
    // The model it will run first: the new pick's tiers decide, or the active
    // sticky/current model when changing only effort or service tier.
    const first = deps.router.firstModelFor(threadId, explicitModelChange ? listed : undefined);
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
    if (explicitModelChange) {
      const prevSticky = deps.router.stickyFor?.(threadId) ?? null;
      deps.agentStore.setThreadModelOverride(threadId, listed);
      deps.agentStore.clearThreadFallbackState?.(threadId);
      for (const childId of deps.agentStore.listChildSubagentThreadIds?.(threadId) ?? []) {
        if (deps.router.ownerOf && deps.router.ownerOf(childId) !== threadId) continue;
        deps.agentStore.clearThreadFallbackState?.(childId);
        deps.agentStore.bumpThreadModelSelectionVersion?.(childId);
      }
      if (first.ref) deps.clearModelPause?.(first.ref);
      if (prevSticky && first.ref && prevSticky !== first.ref) {
        deps.onStickyCleared?.({
          threadId,
          fromRef: prevSticky,
          toRef: first.ref,
          returnedToDefault: listed === null
        });
      }
    }
    deps.agentStore.setThreadModelSettings(threadId, next);
    deps.sse?.emit(SSE_EVENTS.agentThreadModelChanged, { threadId });
    if (explicitModelChange && deps.contextUsageForThread) {
      deps.sse?.emit(SSE_EVENTS.agentContextUsageUpdated, {
        threadId,
        wakeId: "",
        contextUsage: deps.contextUsageForThread(threadId)
      });
    }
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
