import type { MandateStore } from "../app/store.js";
import { modelSupportsInput, providerDisplayName, type AgentRoute, type Config } from "../config.js";
import {
  fallbackJudgeChain,
  listedChatModelRef,
  managerRequestCheckChain,
  modelContextWindowTokens,
  resolveModelSelection,
  managerStopCheckChain,
  memoryRepeatCheckChain,
  modelServiceTiers,
  monitorCheckScreenChain,
  monitorCheckSecondLookChain,
  toolReviewScreenChain,
  toolReviewSecondLookChain
} from "../config/model-resolution.js";
import { createAgentProvider } from "../modules/agent/llm-provider.js";
import { agentProviderConfigFromResolved } from "./agent-provider-config.js";
import type { AcpTaskRunner } from "../modules/acp/acp-task-runner.js";
import type { AcpReplayDigestCandidate } from "../modules/acp/acp-replay-digest.js";
import type { ResolvedProviderConfig } from "../config/types.js";
import type { ExtractionCandidate } from "../modules/memory/extraction.js";
import { judgementCandidatesOf, type JudgementCandidate } from "../modules/manager-checks/judge.js";
import { AgentLlmCallRecorder } from "../modules/activity/llm-call-recorder.js";
import type { AgentScope, AgentStore, ThreadModelSettings } from "../modules/agent/agent-store.js";
import type { ReasoningEffort, ServiceTier } from "../../shared/settings.js";
import type { BackgroundTaskStore } from "../modules/agent/background-task-store.js";
import type { createAgentRuntimeLlmRecorders } from "./agent-llm-recorders.js";
import type { AgentProviderInstance } from "../modules/agent/llm-provider.js";
import type { createAgentRuntimeProviders } from "./agent-providers.js";
import { providerInstanceSupportsToolResultImages } from "./agent-scopes.js";
import type { WakeTurnCandidate } from "../modules/agent/wake-loop.js";
import type { CompressionCandidate } from "./agent-compression-planning.js";

type ModelInput = Parameters<typeof modelSupportsInput>[2];

/** What the router reads. Getters, because a config reload replaces all
 *  three: the next call routes by the new ones. */
interface AgentModelRouterSources {
  config: () => Config;
  providers: () => ReturnType<typeof createAgentRuntimeProviders>;
  recorders: () => ReturnType<typeof createAgentRuntimeLlmRecorders>;
  store: MandateStore;
  /** The thread's scope; undefined for a thread that is gone (routed as a worker). */
  scopeOf: (threadId: string) => AgentScope | undefined;
  /** A subagent thread's parent, the thread whose agent started it, as its
   *  background task names it; undefined for any other thread, or a task
   *  that is gone. */
  parentOf: (threadId: string) => string | undefined;
  /** A subagent thread is a page subagent's. */
  isPageSubagent?: (threadId: string) => boolean;
  /** The model a thread was switched to in its composer (`provider/model`);
   *  null: its route's. */
  modelOverrideOf?: (threadId: string) => string | null;
  /** The thread's own reasoning effort and service tier; null: its route's. */
  modelSettingsOf?: (threadId: string) => ThreadModelSettings;
  /** Persisted sticky automatic-fallback model ref for `threadId` (`provider/model`),
   *  placed ahead of the route primary so ACP fallback threads do not ping-pong. */
  stickyFallbackOf?: (threadId: string) => string | null;
  /** The conversation whose prompt cache a thread's calls read, when not its
   *  own: a side chat's, the personal agent's open thread. */
  cacheThreadOf?: (threadId: string) => string | null;
  /** Optional shared ephemeral ACP task runner for background routes (e.g. extraction). */
  acpTaskRunner?: Pick<AcpTaskRunner, "run">;
}

/** The routes a thread's own turns and compaction run on. */
type ThreadRoute = Extract<AgentRoute, "manager" | "worker" | "personal" | "fast">;

/** The router's two thread lookups, read from the stores. */
export function threadRouteSources(stores: {
  agentStore: Pick<AgentStore, "getThreadById" | "threadModelOverride" | "threadModelSettings" | "openPersonalThread">;
  backgroundTasks: Pick<BackgroundTaskStore, "getByChildThread">;
}): Pick<AgentModelRouterSources, "scopeOf" | "parentOf" | "isPageSubagent" | "modelOverrideOf" | "modelSettingsOf" | "cacheThreadOf"> {
  return {
    modelOverrideOf: (threadId) => stores.agentStore.threadModelOverride(threadId),
    modelSettingsOf: (threadId) => stores.agentStore.threadModelSettings(threadId),
    cacheThreadOf: (threadId) => stores.agentStore.getThreadById(threadId)?.scope === "side_chat"
      ? stores.agentStore.openPersonalThread()?.id ?? null
      : null,
    scopeOf: (threadId) => stores.agentStore.getThreadById(threadId)?.scope,
    parentOf: (threadId) => stores.backgroundTasks.getByChildThread(threadId)?.parentThreadId,
    isPageSubagent: (threadId) => stores.backgroundTasks.getByChildThread(threadId)?.type === "page"
  };
}

/** Which model, fallbacks and Activity recorder each kind of call a thread
 *  makes uses: a manager thread the manager's, the personal agent's its own, a
 *  worker's the worker's. A general subagent always inherits the route of the
 *  agent that started it; a page subagent runs on its own route (or Fast tasks)
 *  when set, else Personal agent's route. Memory extraction runs on its own
 *  route, whatever the thread. */
export function createAgentModelRouter(sources: AgentModelRouterSources) {
  /** A thread that is gone, and a subagent whose task or parent is, runs as a worker. */
  const routeOf = (threadId: string): ThreadRoute => {
    const scope = sources.scopeOf(threadId);
    // A side chat is the personal agent's conversation, forked: its route too.
    if (scope === "side_chat") return "personal";
    if (scope !== "subagent") return scope ?? "worker";
    // A page subagent uses Fast tasks when set; else inherits Personal agent's
    // route like any other subagent.
    if (sources.config().agent.fastRouteSet && sources.isPageSubagent?.(threadId)) return "fast";
    const parentThreadId = sources.parentOf(threadId);
    const parentScope = parentThreadId ? sources.scopeOf(parentThreadId) : undefined;
    return parentScope && parentScope !== "subagent" && parentScope !== "side_chat" ? parentScope : "worker";
  };

  /** Whose composer choices a thread runs on: its own, or a subagent's on
   *  its parent's route its parent's; a page subagent on Fast tasks, none. */
  const ownerOf = (threadId: string): string | undefined => sources.scopeOf(threadId) === "subagent"
    ? (routeOf(threadId) === "fast" ? undefined : sources.parentOf(threadId))
    : threadId;

  /** Thread scopes that execute main turns via WakeScheduler and may run ACP. */
  const isAcpEligibleScope = (scope: AgentScope | undefined): boolean =>
    scope === "personal" || scope === "manager" || scope === "worker" || scope === "subagent" || scope === "side_chat";

  /** The model the thread runs on first: its own pick, or a subagent's on its
   *  parent's route its parent's. A subagent on a route of its own, a pick
   *  Settings no longer lists, and a decision model: none. */
  const pickOf = (threadId: string): string | null => {
    const owner = ownerOf(threadId);
    const ref = owner ? sources.modelOverrideOf?.(owner) ?? null : null;
    const allowAcp = isAcpEligibleScope(sources.scopeOf(threadId));
    return ref ? listedChatModelRef(sources.config(), ref, { allowAcp }) : null;
  };

  const NO_SETTINGS: ThreadModelSettings = { reasoningEffort: null, serviceTier: null };
  const settingsOf = (threadId: string): ThreadModelSettings => {
    const owner = ownerOf(threadId);
    return owner ? sources.modelSettingsOf?.(owner) ?? NO_SETTINGS : NO_SETTINGS;
  };

  /** Instances built for picks, per provider set: a config reload builds new ones. */
  const pickInstances = new WeakMap<object, Map<string, AgentProviderInstance>>();
  const pickInstance = (ref: string, reasoningEffort: ReasoningEffort, serviceTier: string): AgentProviderInstance | null => {
    const providers = sources.providers();
    let built = pickInstances.get(providers);
    if (!built) pickInstances.set(providers, built = new Map());
    const key = `${ref}\u0000${reasoningEffort}\u0000${serviceTier}`;
    let instance = built.get(key);
    if (!instance) {
      const resolved = resolveModelSelection(sources.config(), { model: ref, reasoningEffort, serviceTier: serviceTier as ServiceTier });
      if (!resolved.provider || !resolved.model) return null;
      instance = createAgentProvider(agentProviderConfigFromResolved(resolved));
      built.set(key, instance);
    }
    return instance;
  };

  const refOf = (candidate: AgentProviderInstance) => `${candidate.meta.providerName}/${candidate.meta.model}`;

  /** The route's steps as resolved: each with its effort and the tier it asks for. */
  const stepsOf = (threadRoute: ThreadRoute) => {
    const config = sources.config();
    return [config.agent[threadRoute], ...config.agent[`${threadRoute}Fallbacks` as const]];
  };

  /** Resolved native (non-ACP) fallback steps from `models.default`. */
  const defaultNativeSteps = () => {
    const config = sources.config();
    const selections = [
      {
        model: config.models.default.model,
        reasoningEffort: config.models.default.reasoningEffort,
        ...(config.models.default.serviceTier ? { serviceTier: config.models.default.serviceTier } : {})
      },
      ...config.models.default.modelFallbacks
    ];
    const out: ReturnType<typeof resolveModelSelection>[] = [];
    const seen = new Set<string>();
    for (const sel of selections) {
      if (!sel.model || seen.has(sel.model)) continue;
      seen.add(sel.model);
      const resolved = resolveModelSelection(config, sel);
      if (!resolved.provider || !resolved.model || resolved.providerType === "acp") continue;
      out.push(resolved);
    }
    return out;
  };

  /** Effective route steps for a thread: when an auxiliary scope (e.g.
   *  side_chat) inherits a route containing ACP steps, prefer any native steps
   *  configured on that route before falling back to `models.default` so
   *  thread-level effort/tier overrides and input capability checks apply to
   *  the native model that will actually run. */
  const effectiveStepsOf = (threadId: string) => {
    const steps = stepsOf(routeOf(threadId));
    if (!isAcpEligibleScope(sources.scopeOf(threadId))) {
      const routeNative = steps.filter((step) => step.providerType !== "acp" && step.provider && step.model);
      if (routeNative.length > 0) return routeNative;
      if (steps[0]?.providerType === "acp") {
        const nativeSteps = defaultNativeSteps();
        if (nativeSteps.length > 0) return nativeSteps;
      }
    }
    return steps;
  };

  /** The model the thread runs first, and what it runs at: the thread's own
   *  effort and tier, each else its route's — the route's step for that
   *  model, else (effort) the route's first step and (tier) none. A saved
   *  tier the model no longer takes (Settings changed since) is none. */
  const firstOf = (threadId: string, pickGiven?: string | null) => {
    const steps = effectiveStepsOf(threadId);
    const pick = pickGiven === undefined ? pickOf(threadId) : pickGiven;
    // Sticky automatic fallback applies only on Default threads (no manual pick).
    const stickyRaw = pickGiven === undefined && !pick ? (sources.stickyFallbackOf?.(threadId) ?? null) : null;
    const sticky = stickyRaw && steps.some((s) => s.modelRef === stickyRaw) ? stickyRaw : null;
    const ref = pick ?? sticky ?? steps[0]!.modelRef;
    const step = steps.find((s) => s.modelRef === ref);
    const routeReasoningEffort = (step ?? steps[0]!).reasoningEffort;
    const { serviceTiers, providerServiceTier } = modelServiceTiers(sources.config(), ref);
    const routeServiceTier = step ? step.serviceTier : providerServiceTier;
    const saved = settingsOf(threadId);
    const own = { ...saved, serviceTier: saved.serviceTier !== null && serviceTiers.includes(saved.serviceTier) ? saved.serviceTier : null };
    return {
      ref,
      pick,
      sticky,
      routeReasoningEffort,
      routeServiceTier,
      serviceTiers,
      reasoningEffort: own.reasoningEffort ?? routeReasoningEffort,
      serviceTier: own.serviceTier ?? routeServiceTier,
      own
    };
  };

  /** Native (non-ACP) fallback candidate instances from `models.default`. */
  const defaultNativeCandidates = (): AgentProviderInstance[] => {
    const out: AgentProviderInstance[] = [];
    for (const resolved of defaultNativeSteps()) {
      const inst = pickInstance(resolved.modelRef, resolved.reasoningEffort, resolved.serviceTier);
      if (inst) out.push(inst);
    }
    return out;
  };

  /** The thread's models in order: the one it runs first, at its effort and
   *  tier, then its route's other models, each once. Excludes ACP candidates
   *  from the native LLM loop defensively (ACP turns run via AcpTurnRunner). */
  const chainFor = (threadId: string, provider: { meta: AgentProviderInstance["meta"]; candidates: AgentProviderInstance[] }) => {
    const nativeOnly = (list: AgentProviderInstance[]) =>
      list.filter((candidate) => candidate.meta.providerType !== "acp");
    const routeNative = nativeOnly(provider.candidates);
    const baseCandidates =
      !isAcpEligibleScope(sources.scopeOf(threadId)) && routeNative.length === 0
        ? defaultNativeCandidates()
        : provider.candidates;
    const first = firstOf(threadId);
    if (!first.pick && !first.sticky && first.own.reasoningEffort === null && first.own.serviceTier === null) {
      const filtered = nativeOnly(baseCandidates);
      return filtered.length > 0 ? filtered : baseCandidates;
    }
    // A step run as the route has it is the route's own model.
    const same = first.reasoningEffort === first.routeReasoningEffort && first.serviceTier === first.routeServiceTier
      ? baseCandidates.find((candidate) => refOf(candidate) === first.ref)
      : undefined;
    const lead = same ?? pickInstance(first.ref, first.reasoningEffort, first.serviceTier);
    if (!lead) {
      const filtered = nativeOnly(baseCandidates);
      return filtered.length > 0 ? filtered : baseCandidates;
    }
    // A manually picked model runs strictly on itself without falling back to route steps.
    if (first.pick) {
      return [lead];
    }
    const combined = [lead, ...baseCandidates.filter((candidate) => refOf(candidate) !== first.ref)];
    const filtered = nativeOnly(combined);
    return filtered.length > 0 ? filtered : combined;
  };

  const nativeChainFor = (threadId: string, provider: { meta: AgentProviderInstance["meta"]; candidates: AgentProviderInstance[] }) => {
    const chain = chainFor(threadId, provider).filter((c) => c.meta.providerType !== "acp");
    if (chain.length > 0) return chain;
    const routeNative = provider.candidates.filter((c) => c.meta.providerType !== "acp");
    if (routeNative.length > 0) return routeNative;
    const fallback = defaultNativeCandidates();
    return fallback.length > 0 ? fallback : provider.candidates;
  };

  /** Resolved ACP provider target for a thread when it should execute via ACP.
   *  Null when the thread runs natively or is an auxiliary non-ACP scope. */
  const acpTargetFor = (threadId: string) => {
    if (!isAcpEligibleScope(sources.scopeOf(threadId))) return null;
    const first = firstOf(threadId);
    if (!first.ref) return null;
    const resolved = resolveModelSelection(sources.config(), {
      model: first.ref,
      reasoningEffort: first.reasoningEffort,
      ...(first.serviceTier ? { serviceTier: first.serviceTier as ServiceTier } : {})
    });
    if (resolved.providerType !== "acp" || !resolved.model) return null;
    return resolved;
  };

  const route = (threadId: string) => {
    const providers = sources.providers();
    const recorders = sources.recorders();
    const routes = {
      manager: {
        provider: providers.managerProvider,
        wake: recorders.managerWakeRecorder,
        compression: recorders.compressionManagerRecorder
      },
      worker: {
        provider: providers.workerProvider,
        wake: recorders.workerWakeRecorder,
        compression: recorders.compressionWorkerRecorder
      },
      personal: {
        provider: providers.personalProvider,
        wake: recorders.personalWakeRecorder,
        compression: recorders.compressionPersonalRecorder
      },
      fast: {
        provider: providers.fastProvider,
        wake: recorders.fastWakeRecorder,
        compression: recorders.compressionFastRecorder
      }
    } satisfies Record<ThreadRoute, unknown>;
    return routes[routeOf(threadId)];
  };

  /** A judgement's models, each with its own recorder. */
  const judgementCandidates = (chain: ReturnType<typeof managerRequestCheckChain>): JudgementCandidate[] =>
    judgementCandidatesOf(chain, (step) => new AgentLlmCallRecorder({
      store: sources.store,
      provider: step.provider,
      providerId: step.providerName,
      providerName: step.providerName,
      providerDisplayName: () => providerDisplayName(sources.config(), step.providerName),
      api: step.api,
      requestedServiceTier: step.serviceTier || undefined,
      providerType: step.providerType,
      model: step.model,
      baseURL: step.baseURL || "",
      apiMode: step.kind === "decision" ? "decisions" : "streamText"
    }));

  /** A fallback model's own recorder; the primary's is the configured one. */
  const fallbackRecorder = (candidate: AgentProviderInstance, apiMode: string) =>
    new AgentLlmCallRecorder({
      store: sources.store,
      provider: candidate.meta.provider,
      providerId: candidate.meta.providerName,
      providerName: candidate.meta.providerName,
      providerDisplayName: () => providerDisplayName(sources.config(), candidate.meta.providerName),
      api: candidate.meta.api,
      requestedServiceTier: candidate.meta.serviceTier,
      providerType: candidate.meta.providerType,
      model: candidate.meta.model,
      baseURL: candidate.meta.baseURL || "",
      apiMode
    });

  const supportsInputOnRoute = (threadRoute: ThreadRoute, input: ModelInput) => {
    if (input === "text") return true;
    const config = sources.config();
    return modelSupportsInput(config, config.agent[threadRoute].modelRef, input);
  };
  /** By scope alone. A subagent's route depends on its thread, so asked by
   *  scope it answers as for a thread the router cannot place: a worker's. */
  const supportsInputForScope = (scope: AgentScope, input: ModelInput) => {
    if (input === "text") return true;
    return supportsInputOnRoute(scope === "subagent" ? "worker" : scope === "side_chat" ? "personal" : scope, input);
  };
  const supportsInputForThread = (threadId: string, input: ModelInput) => {
    if (input === "text") return true;
    const ref = firstOf(threadId).ref;
    return ref ? modelSupportsInput(sources.config(), ref, input) : supportsInputOnRoute(routeOf(threadId), input);
  };

  const toNativeWakeCandidate = (
    candidate: AgentProviderInstance,
    provider: { candidates: AgentProviderInstance[] },
    wake: AgentLlmCallRecorder,
    cacheThreadId: string | null
  ) => {
    const config = sources.config();
    const recorderOf = (c: AgentProviderInstance) =>
      c === provider.candidates[0] ? wake : fallbackRecorder(c, "streamText");
    return {
      model: candidate.model,
      meta: candidate.meta,
      ...(cacheThreadId ? { cacheThreadId } : {}),
      ...(candidate.construction ? { construction: candidate.construction } : {}),
      supportsImageInput: modelSupportsInput(config, refOf(candidate), "image"),
      supportsToolResultImages: providerInstanceSupportsToolResultImages(candidate),
      llmCallRecorder: recorderOf(candidate)
    };
  };

  /** Ordered wake-turn candidates for `threadId`, preserving mixed ACP and
   *  native steps in route order (with any thread composer pick placed first). */
  const turnCandidatesFor = (threadId: string): WakeTurnCandidate[] => {
    const { provider, wake } = route(threadId);
    const cacheThreadId = sources.cacheThreadOf?.(threadId) ?? null;
    if (!isAcpEligibleScope(sources.scopeOf(threadId))) {
      return nativeChainFor(threadId, provider).map((candidate) => ({
        kind: "native" as const,
        candidate: toNativeWakeCandidate(candidate, provider, wake, cacheThreadId)
      }));
    }
    const config = sources.config();
    const steps = stepsOf(routeOf(threadId));
    const first = firstOf(threadId);
    const orderedSteps: ReturnType<typeof resolveModelSelection>[] = [];
    const seen = new Set<string>();
    if (first.ref) {
      const matchingStep = steps.find((s) => s.modelRef === first.ref);
      const lead =
        !first.pick && first.own.reasoningEffort === null && first.own.serviceTier === null && matchingStep
          ? matchingStep
          : resolveModelSelection(config, {
              model: first.ref,
              reasoningEffort: first.reasoningEffort,
              ...(first.serviceTier ? { serviceTier: first.serviceTier as ServiceTier } : {})
            });
      if (lead.modelRef) {
        orderedSteps.push(lead);
        seen.add(lead.modelRef);
      }
    }
    // A manually picked model never auto-falls back to route alternatives;
    // only Default threads walk the configured fallback chain.
    if (!first.pick) {
      for (const step of steps) {
        if (!step.modelRef || seen.has(step.modelRef)) continue;
        seen.add(step.modelRef);
        orderedSteps.push(step);
      }
    }

    const out: WakeTurnCandidate[] = [];
    for (const step of orderedSteps) {
      if (step.providerType === "acp") {
        if (step.model) {
          out.push({
            kind: "acp",
            target: step,
            supportsImageInput: modelSupportsInput(config, step.modelRef, "image")
          });
        }
        continue;
      }
      if (!step.provider || !step.model) continue;
      const existing = provider.candidates.find(
        (candidate) =>
          candidate.meta.providerType !== "acp" &&
          refOf(candidate) === step.modelRef &&
          candidate.meta.reasoningEffort === step.reasoningEffort &&
          (candidate.meta.serviceTier ?? "") === step.serviceTier
      );
      const inst = existing ?? pickInstance(step.modelRef, step.reasoningEffort, step.serviceTier);
      if (!inst) continue;
      out.push({
        kind: "native",
        candidate: toNativeWakeCandidate(inst, provider, wake, cacheThreadId)
      });
    }
    if (out.length > 0) return out;
    // Unconfigured / disabled fallback so WakeScheduler reports the normal setup error.
    return nativeChainFor(threadId, provider).map((candidate) => ({
      kind: "native" as const,
      candidate: toNativeWakeCandidate(candidate, provider, wake, cacheThreadId)
    }));
  };

  return {
    acpTargetFor,
    turnCandidatesFor,
    llmForThread(threadId: string) {
      const { provider, wake } = route(threadId);
      // The route's own recorder files the route's primary; any other model,
      // a pick first among them, files its calls under its own name.
      const recorderOf = (candidate: AgentProviderInstance) =>
        candidate === provider.candidates[0] ? wake : fallbackRecorder(candidate, "streamText");
      // ACP turns execute via turnCandidatesFor() + AcpTurnRunner, so llmForThread()
      // only serves native LLM paths (native wakes, stepPromptFor compaction,
      // side-chat summaries) and must always resolve native candidates.
      const chain = nativeChainFor(threadId, provider);
      const first = chain[0];
      const cacheThreadId = sources.cacheThreadOf?.(threadId) ?? null;
      return {
        model: first?.model ?? provider.model,
        llmCallRecorder: first ? recorderOf(first) : wake,
        candidates: chain.map((candidate) => toNativeWakeCandidate(candidate, provider, wake, cacheThreadId)),
        turnCandidates: turnCandidatesFor(threadId)
      };
    },
    compressionForThread(threadId: string) {
      const { provider, compression } = route(threadId);
      const config = sources.config();
      const recorderOf = (candidate: AgentProviderInstance) =>
        candidate === provider.candidates[0] ? compression : fallbackRecorder(candidate, "streamText");
      const chain = nativeChainFor(threadId, provider);
      const first = chain[0] ?? provider;
      return {
        model: first.model,
        provider: first.meta.provider,
        reasoningEffort: first.meta.reasoningEffort,
        supportsReasoning: first.meta.supportsReasoning,
        supportsImageInput: modelSupportsInput(config, refOf(first), "image"),
        supportsToolResultImages: providerInstanceSupportsToolResultImages(first),
        recorder: chain[0] ? recorderOf(chain[0]) : compression,
        candidates: chain.map((candidate) => ({
          model: candidate.model,
          provider: candidate.meta.provider,
          reasoningEffort: candidate.meta.reasoningEffort,
          supportsReasoning: candidate.meta.supportsReasoning,
          supportsImageInput: modelSupportsInput(config, refOf(candidate), "image"),
          supportsToolResultImages: providerInstanceSupportsToolResultImages(candidate),
          recorder: recorderOf(candidate)
        }))
      };
    },
    /** The voice assistant's candidate chain (native-only; follows default unless overridden). */
    llmForVoiceAssistant() {
      const provider = sources.providers().voiceAssistantProvider;
      const primary = sources.recorders().voiceAssistantRecorder;
      const config = sources.config();
      const recorderOf = (candidate: AgentProviderInstance) =>
        candidate === provider.candidates[0] ? primary : fallbackRecorder(candidate, "streamText");
      return provider.candidates
        .filter((candidate) => candidate.meta.provider !== "" && candidate.meta.model !== "" && candidate.meta.providerType !== "acp")
        .map((candidate) => ({
          model: candidate.model,
          meta: candidate.meta,
          ...(candidate.construction ? { construction: candidate.construction } : {}),
          supportsImageInput: modelSupportsInput(config, refOf(candidate), "image"),
          supportsToolResultImages: providerInstanceSupportsToolResultImages(candidate),
          llmCallRecorder: recorderOf(candidate)
        }));
    },
    /** Manager request check's models now, each with its own recorder; none, it is off. */
    managerRequestCheck(): JudgementCandidate[] {
      return judgementCandidates(managerRequestCheckChain(sources.config()));
    },
    /** Manager stop check's models now, the same way. */
    managerStopCheck(): JudgementCandidate[] {
      return judgementCandidates(managerStopCheckChain(sources.config()));
    },
    /** Command-monitor registration check's models now: reuses the Decisions
     *  route for screening, and chat fallbacks (Decisions → tool-review
     *  second look → extraction) for the advisory warning. */
    monitorCheck(): { screen: JudgementCandidate[]; secondLook: JudgementCandidate[] } {
      const config = sources.config();
      return {
        screen: judgementCandidates(monitorCheckScreenChain(config)),
        secondLook: judgementCandidates(monitorCheckSecondLookChain(config))
      };
    },
    /** ACP fallback judge chat models now (Judgement LLM chain; empty when off). */
    fallbackJudge(): JudgementCandidate[] {
      return judgementCandidates(fallbackJudgeChain(sources.config()));
    },
    /** The tool-call review's models now: its screen's, its second look's,
     *  and the thread's own first model, asked last when the second look's
     *  all fail. */
    toolReview(threadId: string): { screen: JudgementCandidate[]; secondLook: JudgementCandidate[]; own: JudgementCandidate | null } {
      const config = sources.config();
      const { provider } = route(threadId);
      const first = nativeChainFor(threadId, provider).find((c) => c.meta.providerType !== "acp");
      return {
        screen: judgementCandidates(toolReviewScreenChain(config)),
        secondLook: judgementCandidates(toolReviewSecondLookChain(config)),
        own: first ? {
          kind: "chat",
          model: first.model,
          provider: first.meta.provider,
          reasoningEffort: first.meta.reasoningEffort,
          supportsReasoning: first.meta.supportsReasoning,
          recorder: fallbackRecorder(first, "streamText")
        } : null
      };
    },
    /** Memory extraction's models, and memory repeat check's (none while it
     *  is off), which reads each memory before it is stored. */
    memoryExtraction(): { candidates: ExtractionCandidate[]; repeatCheck: JudgementCandidate[] } {
      const config = sources.config();
      const provider = sources.providers().fastProvider;
      const primaryRecorder = sources.recorders().memoryExtractionRecorder;
      const resolvedSteps = [config.agent.fast, ...config.agent.fastFallbacks];
      const candidates: ExtractionCandidate[] = [];
      const acpRecorder = (target: ResolvedProviderConfig) => new AgentLlmCallRecorder({
        store: sources.store,
        provider: "acp",
        providerType: "acp",
        providerId: target.providerName,
        providerName: target.providerName,
        providerDisplayName: () => providerDisplayName(sources.config(), target.providerName),
        requestedServiceTier: target.serviceTier || undefined,
        model: target.model,
        baseURL: "",
        apiMode: "acp"
      });
      for (let index = 0; index < resolvedSteps.length; index++) {
        const resolved = resolvedSteps[index]!;
        if (resolved.providerType === "acp") {
          if (sources.acpTaskRunner && resolved.acp?.command?.trim() && resolved.model.trim()) {
            candidates.push({
              kind: "acp",
              provider: "acp",
              modelName: resolved.model,
              target: resolved,
              runner: sources.acpTaskRunner,
              recorder: acpRecorder(resolved)
            });
          }
          continue;
        }
        const native = provider.candidates[index];
        if (!native || !resolved.provider || !resolved.model) continue;
        candidates.push({
          model: native.model,
          provider: native.meta.provider,
          reasoningEffort: native.meta.reasoningEffort,
          supportsReasoning: native.meta.supportsReasoning,
          recorder: index === 0 ? primaryRecorder : fallbackRecorder(native, "streamText")
        });
      }
      return {
        candidates,
        repeatCheck: judgementCandidates(memoryRepeatCheckChain(config))
      };
    },
    /** Fast-route candidates for summarizing budget-omitted ACP replay history
     *  (reuses the same `fast` + `fastFallbacks` tier as memory extraction). */
    acpReplayDigestCandidates(): AcpReplayDigestCandidate[] {
      const config = sources.config();
      const provider = sources.providers().fastProvider;
      const resolvedSteps = [config.agent.fast, ...config.agent.fastFallbacks];
      const candidates: AcpReplayDigestCandidate[] = [];
      const acpRecorder = (target: ResolvedProviderConfig) => new AgentLlmCallRecorder({
        store: sources.store,
        provider: "acp",
        providerType: "acp",
        providerId: target.providerName,
        providerName: target.providerName,
        providerDisplayName: () => providerDisplayName(sources.config(), target.providerName),
        requestedServiceTier: target.serviceTier || undefined,
        model: target.model,
        baseURL: "",
        apiMode: "acp"
      });
      for (let index = 0; index < resolvedSteps.length; index++) {
        const resolved = resolvedSteps[index]!;
        const contextWindowTokens = resolved.modelRef
          ? modelContextWindowTokens(config, resolved.modelRef)
          : undefined;
        if (resolved.providerType === "acp") {
          if (sources.acpTaskRunner && resolved.acp?.command?.trim() && resolved.model.trim()) {
            candidates.push({
              kind: "acp",
              provider: "acp",
              modelName: resolved.model,
              target: resolved,
              runner: sources.acpTaskRunner,
              ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
              recorder: acpRecorder(resolved)
            });
          }
          continue;
        }
        const native = provider.candidates[index];
        if (!native || !resolved.provider || !resolved.model) continue;
        candidates.push({
          model: native.model,
          provider: native.meta.provider,
          reasoningEffort: native.meta.reasoningEffort,
          supportsReasoning: native.meta.supportsReasoning,
          ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
          recorder: fallbackRecorder(native, "streamText")
        });
      }
      return candidates;
    },
    /** Native candidates from the `Fast tasks` route (`fast` + `fastFallbacks`)
     *  for cold compaction (0% prompt cache). Returns empty when `Fast tasks`
     *  is not explicitly configured (`fastRouteSet === false`) so default
     *  installs keep compacting on each thread's own route. */
    coldCompactionFastCandidates(): CompressionCandidate[] {
      const config = sources.config();
      if (!config.agent.fastRouteSet) return [];
      const provider = sources.providers().fastProvider;
      const resolvedSteps = [config.agent.fast, ...config.agent.fastFallbacks];
      const candidates: CompressionCandidate[] = [];
      for (let index = 0; index < resolvedSteps.length; index++) {
        const resolved = resolvedSteps[index]!;
        if (resolved.providerType === "acp") continue;
        const native = provider.candidates[index];
        if (!native || !resolved.provider || !resolved.model) continue;
        const modelRef = resolved.modelRef || refOf(native);
        const contextWindowTokens = modelRef ? modelContextWindowTokens(config, modelRef) : undefined;
        candidates.push({
          model: native.model,
          provider: native.meta.provider,
          reasoningEffort: native.meta.reasoningEffort,
          supportsReasoning: native.meta.supportsReasoning,
          supportsImageInput: modelSupportsInput(config, modelRef, "image"),
          supportsToolResultImages: providerInstanceSupportsToolResultImages(native),
          ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
          recorder: fallbackRecorder(native, "streamText")
        });
      }
      return candidates;
    },
    supportsInputForScope,
    supportsInputForThread,
    supportsToolResultImagesForThread(threadId: string) {
      if (acpTargetFor(threadId)) {
        return supportsInputForThread(threadId, "image");
      }
      const { provider } = route(threadId);
      const first = nativeChainFor(threadId, provider)[0] ?? provider;
      return supportsInputForThread(threadId, "image") && providerInstanceSupportsToolResultImages(first);
    },
    /** The model a thread's route runs on first, as `provider/model`: what
     *  Default means in its composer. */
    routeModelRefFor(threadId: string): string {
      const effectiveLead = effectiveStepsOf(threadId)[0]?.modelRef;
      if (effectiveLead) return effectiveLead;
      const { provider } = route(threadId);
      return refOf(provider.candidates[0] ?? provider);
    },
    /** The thread's pick as it runs now: null when it has none, or one
     *  Settings no longer lists. */
    pickFor: pickOf,
    /** Thread whose composer choices this thread runs on (parent for an
     *  inheriting subagent, undefined for an independent subagent). */
    ownerOf,
    /** Effective sticky automatic-fallback model ref for this thread, if active. */
    stickyFor(threadId: string): string | null {
      return firstOf(threadId).sticky;
    },
    /** The model the thread runs first (or would, with `pick`: null for
     *  Default), what its Default effort and tier are, and the tiers its API
     *  takes. */
    firstModelFor(threadId: string, pick?: string | null): { ref: string; routeReasoningEffort: ReasoningEffort; routeServiceTier: string; serviceTiers: ServiceTier[] } {
      const first = firstOf(threadId, pick);
      return { ref: first.ref, routeReasoningEffort: first.routeReasoningEffort, routeServiceTier: first.routeServiceTier, serviceTiers: first.serviceTiers };
    }
  };
}
