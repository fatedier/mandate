import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Search,
  SlidersHorizontal,
  X
} from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ViewState";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cn } from "@/lib/utils";
import { withParam } from "@/lib/url-params";
import { useSettingsSearchStore } from "@/store/settings-search";
import { markLetter } from "./provider-display";
import { ProviderMark } from "./ProviderMark";
import {
  RouteChain,
  RouteSummary,
  type CopyChainSource
} from "./RouteChain";
import { RouteModelPicker, type PickerSpecialOption } from "./RouteModelPicker";
import {
  adaptStepForModel,
  agentChain,
  applyRoutingPatchOptimistically,
  buildAgentRoutePatch,
  buildDecisionSlotPatch,
  buildDefaultRoutePatch,
  buildEmbeddingRoutePatch,
  buildFastRoutePatch,
  buildJudgementLlmRoutePatch,
  buildRestoreAllOverridesPatch,
  buildVoiceAssistantRoutePatch,
  defaultChain,
  deriveAgentRoute,
  deriveDecisionSlot,
  deriveDefaultRoute,
  deriveFastRoute,
  deriveJudgementLlmRoute,
  deriveVoiceAssistantRoute,
  embeddingModelRefOptions,
  formatCompactStepLabel,
  formatModelRefLabel,
  isAcpModelRef,
  modelMenuGroups,
  resolveJudgementFollowFastSteps,
  splitModelRef,
  toolReviewAvailable,
  withAgentChain,
  withDefaultChain,
  type AgentRoute,
  type RouteStep
} from "./routing-form";
import { useSettingsConfig } from "./settings-config";
import { errorText } from "@shared/error-text";
import type { SettingsConfigResponse, SettingsConfigUpdate } from "@shared/settings";

type TierId = "default" | "worker" | "dream" | "fast";
type AgentTierId = Exclude<TierId, "default">;
type RoutingGroupId = TierId | "judgements" | "embeddings";

const SPLIT_MIN_WIDTH = 680;
const ROUTING_GROUP_IDS: readonly RoutingGroupId[] = ["default", "worker", "dream", "fast", "judgements", "embeddings"];

function useSplitLayout(el: HTMLElement | null): boolean {
  const [split, setSplit] = useState(false);
  useLayoutEffect(() => {
    if (!el) return;
    const measure = () => setSplit(el.clientWidth >= SPLIT_MIN_WIDTH);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return split;
}

interface RoutingHistoryState {
  backToOverview?: boolean;
  backToTier?: TierId;
}

function readRoutingHistoryState(state: unknown): RoutingHistoryState {
  if (!state || typeof state !== "object") return {};
  const record = state as { backToOverview?: unknown; backToTier?: unknown };
  if (record.backToOverview === true) return { backToOverview: true };
  if (
    typeof record.backToTier === "string" &&
    TIER_DEFS.some((tier) => tier.id === record.backToTier)
  ) {
    return { backToTier: record.backToTier as TierId };
  }
  return {};
}

function isRoutingGroupId(value: string | null): value is RoutingGroupId {
  return value !== null && (ROUTING_GROUP_IDS as readonly string[]).includes(value);
}

interface NestedRoleDef {
  id: AgentRoute;
  parentTier: TierId;
  name: string;
  nativeOnly?: boolean;
}

interface TierDef {
  id: TierId;
  name: string;
  description?: string;
  alwaysCustom?: boolean;
  children: readonly NestedRoleDef[];
}

const TIER_DEFS: readonly TierDef[] = [
  {
    id: "default",
    name: "Default",
    alwaysCustom: true,
    children: [
      { id: "personal", parentTier: "default", name: "Personal agent" },
      { id: "manager", parentTier: "default", name: "Managers" },
      { id: "voiceAssistant", parentTier: "default", name: "Voice assistant", nativeOnly: true }
    ]
  },
  {
    id: "worker",
    name: "Workers",
    children: []
  },
  {
    id: "dream",
    name: "Dream & Skills",
    children: []
  },
  {
    id: "fast",
    name: "Fast tasks",
    description: "Used for memory extraction and page updates.",
    children: []
  }
];

const ALL_NESTED_ROLES: readonly NestedRoleDef[] = TIER_DEFS.flatMap((tier) => tier.children);
const GROUP_BY_ANCHOR: Readonly<Record<string, RoutingGroupId>> = {
  "route-default": "default",
  "route-worker": "worker",
  "route-dream": "dream",
  "route-fast": "fast",
  "route-decision": "judgements",
  "route-judgementLlm": "judgements",
  "embedding-model": "embeddings",
  ...Object.fromEntries(ALL_NESTED_ROLES.map((role) => [`route-${role.id}`, role.parentTier]))
};

function affectedOwnersFor(ownerKey: string, patch: SettingsConfigUpdate): string[] {
  const owners = new Set<string>([ownerKey]);
  if (ownerKey === "global") {
    const agent = patch.agent as Record<string, unknown> | undefined;
    if (agent) {
      for (const role of ALL_NESTED_ROLES) {
        if (`${role.id}Model` in agent || `${role.id}ModelFallbacks` in agent) {
          owners.add(role.id);
        }
      }
    }
  }
  return Array.from(owners);
}

interface RouteErrorState {
  message: string;
  detail?: string;
  retry: () => void;
}

interface ToastState {
  message: string;
  ownerKeys?: readonly string[];
  undo?: () => void;
}

type PickerRequest =
  | { kind: "tier"; tierId: AgentTierId }
  | { kind: "role"; role: NestedRoleDef }
  | { kind: "decision" }
  | { kind: "judgementLlm" }
  | { kind: "embedding" };

/**
 * Settings › Routing: split-pane rail + detail on wide screens (>= 680px) and
 * drill-down overview -> detail on phones/narrow panes (matching Providers),
 * with compound model/inheritance triggers, vertical ordered failover steppers,
 * immediate saves, and non-blocking undo/adjustment toasts.
 */
export function RoutingPane() {
  const { config: savedConfig, savePatch } = useSettingsConfig();
  const isMobile = useIsMobile();
  const targetAnchor = useSettingsSearchStore((s) => s.targetAnchor);
  const requestAnchor = useSettingsSearchStore((s) => s.requestAnchor);
  const handledAnchorSeqRef = useRef<number | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const split = useSplitLayout(rootEl);
  const [filterQuery, setFilterQuery] = useState("");
  const [picker, setPicker] = useState<PickerRequest | null>(null);
  const [errors, setErrors] = useState<Record<string, RouteErrorState>>({});
  const [toast, setToast] = useState<ToastState | null>(null);
  const [draftConfig, setDraftConfig] = useState<SettingsConfigResponse | null>(null);
  const savedConfigRef = useRef<SettingsConfigResponse | null>(savedConfig);
  savedConfigRef.current = savedConfig;
  const draftConfigRef = useRef<SettingsConfigResponse | null>(null);
  const inFlightRef = useRef(0);
  const latestSeqByOwnerRef = useRef<Record<string, number>>({});
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const config = draftConfig ?? savedConfig;

  const rawRouteParam = searchParams.get("route");
  const rawRoleParam = searchParams.get("role");
  const routeParam: RoutingGroupId | null = isRoutingGroupId(rawRouteParam) ? rawRouteParam : null;
  const activeGroup: RoutingGroupId | null = routeParam ?? (split ? "default" : null);
  const activeTierDef = activeGroup && activeGroup !== "judgements"
    ? TIER_DEFS.find((t) => t.id === activeGroup) ?? null
    : null;
  const activeRoleDef: NestedRoleDef | null = activeTierDef && rawRoleParam
    ? activeTierDef.children.find((role) => role.id === rawRoleParam) ?? null
    : null;
  const detailKey = activeGroup ? `${activeGroup}:${activeRoleDef?.id ?? ""}` : "";
  const [pickerDetailKey, setPickerDetailKey] = useState(detailKey);
  if (pickerDetailKey !== detailKey) {
    setPickerDetailKey(detailKey);
    if (picker !== null) setPicker(null);
  }
  const { backToOverview: canPopToOverview, backToTier: popTierTarget } =
    readRoutingHistoryState(location.state);

  const replaceStateFor = useCallback(
    (
      groupId: RoutingGroupId | null,
      roleId: AgentRoute | null
    ): RoutingHistoryState | undefined => {
      if (groupId === null) return undefined;
      if (canPopToOverview) return { backToOverview: true };
      if (roleId !== null && popTierTarget === groupId) {
        return { backToTier: popTierTarget };
      }
      return undefined;
    },
    [canPopToOverview, popTierTarget]
  );

  // Drop stale/invalid route or role params cleanly.
  useEffect(() => {
    const badRoute = rawRouteParam !== null && routeParam === null;
    const badRole = rawRoleParam !== null && activeRoleDef === null;
    if (!badRoute && !badRole) return;
    const nextRoute = badRoute ? null : routeParam;
    const nextRole = badRoute || badRole ? null : activeRoleDef?.id ?? null;
    setSearchParams(
      (prev) =>
        withParam(
          withParam(prev, "route", nextRoute),
          "role",
          nextRole
        ),
      { replace: true, state: replaceStateFor(nextRoute, nextRole) }
    );
  }, [rawRouteParam, rawRoleParam, routeParam, activeRoleDef, setSearchParams, replaceStateFor]);

  // Open the owning group once when the user jumps to any Routing anchor via
  // global Settings search so SettingsPage can scroll to and flash the target
  // row, then consume the request so later navigation never replays it.
  useEffect(() => {
    if (!targetAnchor || handledAnchorSeqRef.current === targetAnchor.seq) return;
    const targetGroup = GROUP_BY_ANCHOR[targetAnchor.anchor];
    if (!targetGroup) return;
    handledAnchorSeqRef.current = targetAnchor.seq;
    requestAnchor(null);
    setSearchParams(
      (prev) => withParam(withParam(prev, "route", targetGroup), "role", null),
      { replace: true, state: replaceStateFor(targetGroup, null) }
    );
  }, [targetAnchor, requestAnchor, setSearchParams, replaceStateFor]);

  const openGroup = useCallback(
    (groupId: RoutingGroupId, roleId: AgentRoute | null = null) => {
      if (split || rawRouteParam !== null) {
        setSearchParams(
          (prev) => withParam(withParam(prev, "route", groupId), "role", roleId),
          { replace: true, state: replaceStateFor(groupId, roleId) }
        );
        return;
      }
      setSearchParams(
        (prev) => withParam(withParam(prev, "route", groupId), "role", roleId),
        { state: { backToOverview: true } }
      );
    },
    [split, rawRouteParam, setSearchParams, replaceStateFor]
  );

  const openRolePage = useCallback(
    (tierId: TierId, roleId: AgentRoute) => {
      if (split) {
        setSearchParams(
          (prev) => withParam(withParam(prev, "route", tierId), "role", roleId),
          { replace: true, state: replaceStateFor(tierId, roleId) }
        );
        return;
      }
      setSearchParams(
        (prev) => withParam(withParam(prev, "route", tierId), "role", roleId),
        { state: { backToTier: tierId } }
      );
    },
    [split, setSearchParams, replaceStateFor]
  );

  const backToOverview = useCallback(() => {
    if (canPopToOverview) navigate(-1);
    else {
      setSearchParams(
        (prev) => withParam(withParam(prev, "route", null), "role", null),
        { replace: true, state: undefined }
      );
    }
  }, [canPopToOverview, navigate, setSearchParams]);

  const backToTier = useCallback(
    (tierId: TierId) => {
      if (!split && popTierTarget === tierId) navigate(-1);
      else {
        setSearchParams(
          (prev) => withParam(withParam(prev, "route", tierId), "role", null),
          { replace: true, state: replaceStateFor(tierId, null) }
        );
      }
    },
    [split, popTierTarget, navigate, setSearchParams, replaceStateFor]
  );

  const showToast = useCallback((message: string, undo?: () => void, ownerKeys?: readonly string[]) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ message, undo, ownerKeys });
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 5500);
  }, []);

  const invalidateToastForOwners = useCallback((nextOwners: readonly string[]) => {
    setToast((prev) => {
      if (!prev?.undo || !prev.ownerKeys?.length) return prev;
      const overlaps = prev.ownerKeys.some((key) => nextOwners.includes(key));
      if (overlaps) {
        if (toastTimerRef.current) {
          clearTimeout(toastTimerRef.current);
          toastTimerRef.current = null;
        }
        return null;
      }
      return prev;
    });
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  const commit = useCallback(
    async (
      ownerKey: string,
      patch: SettingsConfigUpdate,
      opts?: { notice?: string; undoPatch?: SettingsConfigUpdate }
    ) => {
      const base = draftConfigRef.current ?? savedConfigRef.current;
      const wasToolReviewEnabled = Boolean(base?.agent.toolReviewEnabled);
      const owners = affectedOwnersFor(ownerKey, patch);
      const expectedSeqs: Array<[string, number]> = owners.map((key) => {
        const nextSeq = (latestSeqByOwnerRef.current[key] ?? 0) + 1;
        latestSeqByOwnerRef.current[key] = nextSeq;
        return [key, nextSeq];
      });
      const isStillLatest = () =>
        expectedSeqs.every(([key, expected]) => latestSeqByOwnerRef.current[key] === expected);
      invalidateToastForOwners(owners);
      if (base) {
        const optimistic = applyRoutingPatchOptimistically(base, patch);
        draftConfigRef.current = optimistic;
        setDraftConfig(optimistic);
      }
      inFlightRef.current += 1;

      setErrors((prev) => {
        if (!prev[ownerKey]) return prev;
        const next = { ...prev };
        delete next[ownerKey];
        return next;
      });
      try {
        const saved = await savePatch(patch);
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
        if (inFlightRef.current === 0) {
          draftConfigRef.current = null;
          setDraftConfig(null);
        }
        if (isStillLatest()) {
          setErrors((prev) => {
            if (!prev[ownerKey]) return prev;
            const next = { ...prev };
            delete next[ownerKey];
            return next;
          });
          if (opts?.notice) {
            let undoPatch = opts.undoPatch;
            if (undoPatch && wasToolReviewEnabled && !saved.agent.toolReviewEnabled) {
              undoPatch = {
                ...undoPatch,
                agent: {
                  ...undoPatch.agent,
                  toolReviewEnabled: true
                }
              };
            }
            const toastOwners = undoPatch?.agent?.judgementLlmFollowFast
              ? [...owners, "fast", "default"]
              : owners;
            showToast(
              opts.notice,
              undoPatch
                ? () => {
                    if (!isStillLatest()) return;
                    let patchToApply = undoPatch!;
                    if (patchToApply.agent?.toolReviewEnabled === true) {
                      const latestBase = draftConfigRef.current ?? savedConfigRef.current;
                      if (latestBase) {
                        const preview = applyRoutingPatchOptimistically(latestBase, patchToApply);
                        if (!toolReviewAvailable(preview)) {
                          const { toolReviewEnabled: _omit, ...restAgent } = patchToApply.agent;
                          patchToApply = { ...patchToApply, agent: restAgent };
                        }
                      }
                    }
                    void commit(ownerKey, patchToApply);
                  }
                : undefined,
              toastOwners
            );
          }
        }
      } catch (err) {
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
        if (inFlightRef.current === 0) {
          draftConfigRef.current = null;
          setDraftConfig(null);
        }
        if (isStillLatest()) {
          setErrors((prev) => ({
            ...prev,
            [ownerKey]: {
              message: "Couldn't save routing change.",
              detail: errorText(err),
              retry: () => {
                if (!isStillLatest()) return;
                void commit(ownerKey, patch, opts);
              }
            }
          }));
        }
      }
    },
    [invalidateToastForOwners, savePatch, showToast]
  );

  if (!config) return null;

  const defaultForm = deriveDefaultRoute(config);
  const defaultSteps = defaultChain(defaultForm).filter((s) => s.model);
  const workerForm = deriveAgentRoute(config, "worker");
  const dreamForm = deriveAgentRoute(config, "dream");
  const fastForm = deriveFastRoute(config);
  const decisionForm = deriveDecisionSlot(config);
  const judgementForm = deriveJudgementLlmRoute(config);
  const judgementFollowSteps = resolveJudgementFollowFastSteps(config);
  const embeddingModel = config.memory?.embedding?.model?.trim() ?? "";
  const embeddingMeta = embeddingModelRefOptions(config, embeddingModel);

  const tierEffectiveSteps = (tierId: TierId): { steps: RouteStep[]; via: string | null } => {
    if (tierId === "default") return { steps: defaultSteps, via: null };
    const form = tierId === "worker" ? workerForm : tierId === "dream" ? dreamForm : fastForm;
    if (form.override) {
      return { steps: agentChain(form).filter((s) => s.model), via: null };
    }
    return { steps: defaultSteps, via: "Default" };
  };

  const roleFormOf = (roleId: AgentRoute) =>
    roleId === "voiceAssistant" ? deriveVoiceAssistantRoute(config) : deriveAgentRoute(config, roleId);

  const rolePatchOf = (roleId: AgentRoute, form: ReturnType<typeof deriveAgentRoute>) =>
    roleId === "voiceAssistant" ? buildVoiceAssistantRoutePatch(form) : buildAgentRoutePatch(roleId, form);

  /** What `role` would inherit if not overridden (resolved purely from its
   *  parent tier, including native-only filtering). */
  const roleInherited = (
    role: NestedRoleDef
  ): {
    steps: RouteStep[];
    followLabel: string;
    viaLabel: string;
    needsApiModel: boolean;
  } => {
    const parent = tierEffectiveSteps(role.parentTier);
    const parentName = TIER_DEFS.find((t) => t.id === role.parentTier)!.name;
    let steps = parent.steps;
    if (role.nativeOnly) {
      steps = steps.filter((s) => !isAcpModelRef(config, s.model));
    }
    const viaLabel = parent.via ? `${parentName} → ${parent.via}` : parentName;
    return {
      steps,
      followLabel: role.nativeOnly ? `Follow ${parentName} (native)` : `Follow ${parentName}`,
      viaLabel,
      needsApiModel: Boolean(role.nativeOnly && parent.steps.length > 0 && steps.length === 0)
    };
  };

  const roleEffective = (
    role: NestedRoleDef
  ): {
    custom: boolean;
    steps: RouteStep[];
    followLabel: string;
    viaLabel: string;
    needsApiModel: boolean;
  } => {
    const form = roleFormOf(role.id);
    if (form.override) {
      return {
        custom: true,
        steps: agentChain(form).filter((s) => s.model),
        followLabel: "",
        viaLabel: "",
        needsApiModel: false
      };
    }
    return { custom: false, ...roleInherited(role) };
  };

  // Copy-from sources for chains (Default + any customized shared tier).
  const allCopySources: CopyChainSource[] = [
    ...(defaultSteps.length > 0 ? [{ id: "tier:default", label: "Default", steps: defaultSteps }] : []),
    ...(workerForm.override ? [{ id: "tier:worker", label: "Workers", steps: agentChain(workerForm).filter((s) => s.model) }] : []),
    ...(dreamForm.override ? [{ id: "tier:dream", label: "Dream & Skills", steps: agentChain(dreamForm).filter((s) => s.model) }] : []),
    ...(fastForm.override ? [{ id: "tier:fast", label: "Fast tasks", steps: agentChain(fastForm).filter((s) => s.model) }] : [])
  ];

  const overriddenRoleIds: AgentRoute[] = ALL_NESTED_ROLES
    .filter((role) => Boolean(config.agent.modelOverrides?.[role.id]))
    .map((r) => r.id);

  const restoreAllOverrides = () => {
    if (overriddenRoleIds.length === 0) return;
    const undoAgent: NonNullable<SettingsConfigUpdate["agent"]> = {};
    for (const roleId of overriddenRoleIds) {
      const form = roleFormOf(roleId);
      const patch = rolePatchOf(roleId, form);
      Object.assign(undoAgent, patch.agent);
    }
    const patch = buildRestoreAllOverridesPatch(overriddenRoleIds);
    void commit("global", patch, {
      notice: `Restored ${overriddenRoleIds.length} role ${overriddenRoleIds.length === 1 ? "override" : "overrides"} to follow their tier`,
      undoPatch: { agent: undoAgent }
    });
  };

  // Search filtering across tiers, nested roles, quick judgements, and resolved models.
  // On mobile, SettingsPage's top Search settings box already covers jumping to routes,
  // so the duplicate in-pane filter input is omitted and ignored.
  const q = isMobile ? "" : filterQuery.trim().toLowerCase();
  const matchesText = (haystack: string) => !q || haystack.toLowerCase().includes(q);
  const stepsSearchText = (steps: readonly RouteStep[]) =>
    steps.map((s) => `${s.model} ${formatModelRefLabel(config, s.model)}`).join(" ");

  const tierSearchMatch = (tier: TierDef) => {
    const eff = tierEffectiveSteps(tier.id);
    const tierHit = matchesText(`${tier.name} ${tier.description ?? ""} ${stepsSearchText(eff.steps)}`);
    const childHits = new Set(
      tier.children
        .filter((role) => {
          const rEff = roleEffective(role);
          return matchesText(`${role.name} ${stepsSearchText(rEff.steps)}`);
        })
        .map((r) => r.id)
    );
    return { visible: !q || tierHit || childHits.size > 0, tierHit, childHits };
  };

  const decisionText = `Decision model classifier screen ${stepsSearchText(decisionForm.steps)}`;
  const judgementText = `Judgement LLM quick judgements tool review ${
    judgementForm.mode === "follow-fast"
      ? `follow fast ${stepsSearchText(judgementFollowSteps)}`
      : stepsSearchText(judgementForm.steps)
  }`;
  const showQuickCard = !q || matchesText(`Quick judgements ${decisionText} ${judgementText}`);
  const showEmbeddingsCard =
    !q ||
    matchesText(
      `Embeddings Embedding model memory recall vector semantic ${embeddingModel} ${embeddingModel ? formatModelRefLabel(config, embeddingModel) : "words only"}`
    );

  const visibleTiers = TIER_DEFS.map((tier) => ({ tier, match: tierSearchMatch(tier) })).filter((entry) => entry.match.visible);
  const hasAnyVisible = visibleTiers.length > 0 || showQuickCard || showEmbeddingsCard;

  // Save helpers for tiers & roles.
  const saveDefaultSteps = (nextSteps: RouteStep[], undo?: { previousSteps: RouteStep[]; message: string }) => {
    const nextForm = withDefaultChain(defaultForm, nextSteps);
    void commit("default", buildDefaultRoutePatch(nextForm), undo
      ? { notice: undo.message, undoPatch: buildDefaultRoutePatch(withDefaultChain(defaultForm, undo.previousSteps)) }
      : undefined
    );
  };

  const saveAgentSteps = (
    routeId: AgentRoute,
    nextSteps: RouteStep[],
    undo?: { previousForm: ReturnType<typeof deriveAgentRoute>; message: string }
  ) => {
    const currentForm = roleFormOf(routeId);
    const nextForm =
      nextSteps.length === 0
        ? { ...currentForm, override: false }
        : withAgentChain({ ...currentForm, override: true }, nextSteps);
    const patch = routeId === "fast" ? buildFastRoutePatch(nextForm) : rolePatchOf(routeId, nextForm);
    const undoPatch = undo
      ? (routeId === "fast" ? buildFastRoutePatch(undo.previousForm) : rolePatchOf(routeId, undo.previousForm))
      : undefined;
    void commit(
      routeId,
      patch,
      undo && undoPatch
        ? { notice: undo.message, undoPatch }
        : undefined
    );
  };

  const resetAgentRoute = (routeId: AgentRoute, label: string) => {
    const previousForm = roleFormOf(routeId);
    const patch =
      routeId === "fast"
        ? buildFastRoutePatch({ ...previousForm, override: false })
        : rolePatchOf(routeId, { ...previousForm, override: false });
    const undoPatch = routeId === "fast" ? buildFastRoutePatch(previousForm) : rolePatchOf(routeId, previousForm);
    void commit(routeId, patch, {
      notice: `${label} reset to follow parent`,
      undoPatch
    });
  };

  const saveDecisionSteps = (nextSteps: RouteStep[], undo?: { previousSteps: RouteStep[]; message: string }) => {
    void commit(
      "decision",
      buildDecisionSlotPatch({ steps: nextSteps }),
      undo
        ? { notice: undo.message, undoPatch: buildDecisionSlotPatch({ steps: undo.previousSteps }) }
        : undefined
    );
  };

  const saveJudgementForm = (
    nextForm: ReturnType<typeof deriveJudgementLlmRoute>,
    undo?: { previousForm: ReturnType<typeof deriveJudgementLlmRoute>; message: string }
  ) => {
    void commit(
      "judgementLlm",
      buildJudgementLlmRoutePatch(nextForm),
      undo
        ? { notice: undo.message, undoPatch: buildJudgementLlmRoutePatch(undo.previousForm) }
        : undefined
    );
  };

  const saveEmbeddingModel = (
    nextModel: string,
    undo?: { previousModel: string; message: string }
  ) => {
    void commit(
      "embedding",
      buildEmbeddingRoutePatch(nextModel),
      undo
        ? { notice: undo.message, undoPatch: buildEmbeddingRoutePatch(undo.previousModel) }
        : undefined
    );
  };

  // Build active picker props when `picker !== null`.
  const fallbackFocusForRoute = (routeId: string): HTMLElement | null => {
    const container = rootEl?.querySelector<HTMLElement>(`[data-route="${routeId}"]`);
    if (!container) return null;
    return (
      container.querySelector<HTMLElement>('[data-step="0"]') ??
      container.querySelector<HTMLElement>("[data-step]") ??
      container.querySelector<HTMLElement>('[data-slot="compound-trigger"]') ??
      container.querySelector<HTMLElement>('[data-slot="choose-model-btn"]') ??
      container.querySelector<HTMLElement>('[data-slot="judgement-mode"] [aria-pressed="true"]')
    );
  };

  const renderPicker = () => {
    if (!picker) return null;

    if (picker.kind === "tier") {
      const tier = TIER_DEFS.find((t) => t.id === picker.tierId)!;
      const agentTierId: AgentTierId = picker.tierId;
      const form = roleFormOf(agentTierId);
      const steps = form.override ? agentChain(form).filter((s) => s.model) : [];
      const otherUsed = new Set(steps.slice(1).map((s) => s.model));
      const defaultSummary = defaultSteps.length > 0
        ? `${formatCompactStepLabel(config, defaultSteps[0])}${defaultSteps.length > 1 ? ` +${defaultSteps.length - 1}` : ""}`
        : "No default model set";

      const specials: PickerSpecialOption[] = [
        {
          id: "follow-default",
          label: "Follow Default",
          description: defaultSummary,
          active: !form.override,
          onSelect: () => {
            if (form.override) resetAgentRoute(agentTierId, tier.name);
          }
        }
      ];

      return (
        <RouteModelPicker
          open
          onOpenChange={(open) => { if (!open) setPicker(null); }}
          title={`${tier.name} · Primary model`}
          config={config}
          used={otherUsed}
          current={form.override ? steps[0]?.model : undefined}
          allowAcp
          specialOptions={specials}
          resolveFallbackFocus={() => fallbackFocusForRoute(agentTierId)}
          onPickModel={(modelRef) => {
            const prevFirst = form.override && steps[0]
              ? steps[0]
              : { model: "", reasoningEffort: "provider-default" as const };
            const { step: adapted, notice } = adaptStepForModel(config, prevFirst, modelRef);
            const rest = form.override ? steps.slice(1).filter((s) => s.model !== modelRef) : [];
            const nextSteps = [adapted, ...rest];
            const nextForm = withAgentChain({ ...form, override: true }, nextSteps);
            const patch = agentTierId === "fast" ? buildFastRoutePatch(nextForm) : buildAgentRoutePatch(agentTierId, nextForm);
            void commit(agentTierId, patch, notice ? { notice } : undefined);
          }}
        />
      );
    }

    if (picker.kind === "role") {
      const role = picker.role;
      const form = roleFormOf(role.id);
      const inherited = roleInherited(role);
      const steps = form.override ? agentChain(form).filter((s) => s.model) : [];
      const otherUsed = new Set(steps.slice(1).map((s) => s.model));
      const parentSummary = inherited.steps.length > 0
        ? `${formatCompactStepLabel(config, inherited.steps[0])}${inherited.steps.length > 1 ? ` +${inherited.steps.length - 1}` : ""}`
        : role.nativeOnly
          ? "No direct API model in Default"
          : "No model set";
      const followOptionLabel = inherited.followLabel;

      const specials: PickerSpecialOption[] = [
        {
          id: "follow-parent",
          label: followOptionLabel,
          description: parentSummary,
          active: !form.override,
          onSelect: () => {
            if (form.override) resetAgentRoute(role.id, role.name);
          }
        }
      ];

      return (
        <RouteModelPicker
          open
          onOpenChange={(open) => { if (!open) setPicker(null); }}
          title={role.name}
          config={config}
          used={otherUsed}
          current={form.override ? steps[0]?.model : undefined}
          allowAcp={!role.nativeOnly}
          specialOptions={specials}
          footerNote={role.nativeOnly ? "Direct API & plan models only." : undefined}
          resolveFallbackFocus={() => fallbackFocusForRoute(role.id)}
          onPickModel={(modelRef) => {
            const prevFirst = form.override && steps[0]
              ? steps[0]
              : { model: "", reasoningEffort: "provider-default" as const };
            const { step: adapted, notice } = adaptStepForModel(config, prevFirst, modelRef);
            const rest = form.override ? steps.slice(1).filter((s) => s.model !== modelRef) : [];
            const nextSteps = [adapted, ...rest];
            const nextForm = withAgentChain({ ...form, override: true }, nextSteps);
            void commit(role.id, rolePatchOf(role.id, nextForm), notice ? { notice } : undefined);
          }}
        />
      );
    }

    if (picker.kind === "decision") {
      const currentRef = decisionForm.steps[0]?.model;
      const hasDecisionModels = modelMenuGroups(config, new Set(), undefined, {
        decisionsOnly: true,
        allowAcp: false
      }).some((g) => g.models.length > 0);
      const specials: PickerSpecialOption[] = [
        {
          id: "off",
          label: "Off",
          description: "Disable the fast decision classifier.",
          active: !currentRef,
          onSelect: () => {
            if (currentRef) {
              saveDecisionSteps([], {
                previousSteps: decisionForm.steps,
                message: "Decision model turned off"
              });
            }
          }
        }
      ];
      return (
        <RouteModelPicker
          open
          onOpenChange={(open) => { if (!open) setPicker(null); }}
          title="Decision model"
          config={config}
          current={currentRef}
          decisionsOnly
          allowAcp={false}
          specialOptions={specials}
          footerNote="Decision models only."
          emptyNotice={
            !hasDecisionModels ? (
              <span>
                No decision model is set up yet. Mark one in{" "}
                <NavButton
                  to="/settings?tab=providers"
                  onClick={() => setPicker(null)}
                  className="inline underline underline-offset-2 hover:text-foreground"
                >
                  Providers
                </NavButton>{" "}
                (Custom API or Cindy).
              </span>
            ) : undefined
          }
          onPickModel={(modelRef) => {
            saveDecisionSteps([{ model: modelRef, reasoningEffort: "provider-default" }]);
          }}
        />
      );
    }

    if (picker.kind === "embedding") {
      const specials: PickerSpecialOption[] = [
        {
          id: "none",
          label: "None — recall by words only",
          description: "Search memories using full-text keywords only.",
          active: !embeddingModel,
          onSelect: () => {
            if (embeddingModel) {
              saveEmbeddingModel("", {
                previousModel: embeddingModel,
                message: "Embedding model cleared — recall by words only"
              });
            }
          }
        }
      ];
      return (
        <RouteModelPicker
          open
          onOpenChange={(open) => { if (!open) setPicker(null); }}
          title="Embedding model"
          config={config}
          current={embeddingModel || undefined}
          embeddingsOnly
          allowAcp={false}
          specialOptions={specials}
          footerNote="Embedding models only."
          resolveFallbackFocus={() => fallbackFocusForRoute("embedding")}
          emptyNotice={
            !embeddingMeta.hasEmbeddingModels ? (
              <span>
                No embedding models yet. Add one in{" "}
                <NavButton
                  to="/settings?tab=providers"
                  onClick={() => setPicker(null)}
                  className="inline underline underline-offset-2 hover:text-foreground"
                >
                  Providers
                </NavButton>{" "}
                with Kind = Embedding.
              </span>
            ) : undefined
          }
          onPickModel={(modelRef) => {
            saveEmbeddingModel(modelRef);
          }}
        />
      );
    }

    // Judgement LLM custom model picker (Off and Follow Fast live on the row's mode control).
    const otherUsed = new Set(judgementForm.steps.slice(1).map((s) => s.model));
    return (
      <RouteModelPicker
        open
        onOpenChange={(open) => { if (!open) setPicker(null); }}
        title="Judgement LLM"
        config={config}
        used={otherUsed}
        current={judgementForm.mode === "custom" ? judgementForm.steps[0]?.model : undefined}
        allowAcp={false}
        footerNote="Direct API & plan models only."
        resolveFallbackFocus={() => fallbackFocusForRoute("judgementLlm")}
        onPickModel={(modelRef) => {
          const prevFirst = judgementForm.mode === "custom" && judgementForm.steps[0]
            ? judgementForm.steps[0]
            : { model: "", reasoningEffort: "provider-default" as const };
          const { step: adapted, notice } = adaptStepForModel(config, prevFirst, modelRef);
          const rest = judgementForm.mode === "custom"
            ? judgementForm.steps.slice(1).filter((s) => s.model !== modelRef)
            : [];
          void commit(
            "judgementLlm",
            buildJudgementLlmRoutePatch({ mode: "custom", steps: [adapted, ...rest] }),
            notice ? { notice } : undefined
          );
        }}
      />
    );
  };

  const renderTierOverviewText = (tier: TierDef) => {
    const isDefault = tier.id === "default";
    const agentTierId: AgentTierId | null = tier.id === "default" ? null : tier.id;
    const tierForm = agentTierId ? roleFormOf(agentTierId) : null;
    const isCustom = isDefault || Boolean(tierForm?.override);
    const effective = tierEffectiveSteps(tier.id);
    const first = effective.steps[0];
    const extra = Math.max(0, effective.steps.length - 1);
    const compact = first ? formatCompactStepLabel(config, first) : "";
    if (!isCustom) {
      return first ? `Follow Default · ${compact}${extra > 0 ? ` +${extra}` : ""}` : "Follow Default";
    }
    return first ? `${compact}${extra > 0 ? ` +${extra}` : ""}` : "No model";
  };

  const quickOverviewText = () => {
    const decisionPart = decisionForm.steps[0]?.model
      ? formatCompactStepLabel(config, decisionForm.steps[0])
      : "Decision Off";
    const llmPart =
      judgementForm.mode === "follow-fast"
        ? "Follow Fast"
        : judgementForm.mode === "off"
          ? "LLM Off"
          : judgementForm.steps[0]?.model
            ? `${formatCompactStepLabel(config, judgementForm.steps[0])}${judgementForm.steps.length > 1 ? ` +${judgementForm.steps.length - 1}` : ""}`
            : "LLM Off";
    return `${decisionPart} · ${llmPart}`;
  };

  const embeddingOverviewText = () =>
    embeddingModel
      ? formatCompactStepLabel(config, { model: embeddingModel, reasoningEffort: "provider-default" })
      : "Words only";

  const renderRail = () => (
    <aside
      data-slot="routing-rail"
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-lg border border-border-soft bg-panel",
        split && "sticky top-0 max-h-[calc(100dvh-180px)]"
      )}
    >
      {!isMobile ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border-soft p-2">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search className="pointer-events-none absolute left-2 size-3.5 text-chrome" aria-hidden />
            <input
              type="search"
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              placeholder="Filter roles or models…"
              aria-label="Filter routing roles or models"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="h-7 w-full rounded-md border border-border bg-background pl-7 pr-6 text-xs text-foreground outline-none placeholder:text-chrome focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-9 [&::-webkit-search-cancel-button]:hidden"
            />
            {filterQuery ? (
              <button
                type="button"
                aria-label="Clear routing filter"
                onClick={() => setFilterQuery("")}
                className="absolute right-1 flex size-5 items-center justify-center rounded text-chrome hover:bg-sel hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div
        className={cn(
          split ? "min-h-0 overflow-y-auto overscroll-contain p-1.5 flex flex-col gap-0.5" : "divide-y divide-border-soft"
        )}
      >
        {visibleTiers.map(({ tier, match }) => {
          const isDefault = tier.id === "default";
          const agentTierId: AgentTierId | null = tier.id === "default" ? null : tier.id;
          const tierForm = agentTierId ? roleFormOf(agentTierId) : null;
          const isCustom = isDefault || Boolean(tierForm?.override);
          const overriddenCount = tier.children.filter((role) => Boolean(config.agent.modelOverrides?.[role.id])).length;
          const selected = activeGroup === tier.id;
          const summaryText = renderTierOverviewText(tier);
          const childHits = q
            ? tier.children.filter((role) => match.childHits.has(role.id))
            : [];
          return (
            <div key={tier.id} className="flex flex-col">
              <button
                type="button"
                data-routing-item={tier.id}
                aria-current={selected ? "true" : undefined}
                onClick={() => openGroup(tier.id)}
                className={cn(
                  "flex w-full min-w-0 items-center gap-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                  split
                    ? cn("min-h-11 rounded-md px-2.5 py-2", selected ? "bg-sel" : "hover:bg-nav-hover")
                    : "min-h-13 px-3.5 py-2.5 hover:bg-sel"
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className={cn("truncate font-semibold text-foreground", split ? "text-xs" : "text-sm")}>
                      {tier.name}
                    </span>
                    {!isDefault && isCustom ? (
                      <span className="rounded bg-status-review/15 px-1.5 py-px text-2xs font-medium text-status-review">
                        Custom
                      </span>
                    ) : null}
                    {overriddenCount > 0 ? (
                      <span
                        data-slot="tier-override-pill"
                        className="rounded-full border border-status-review/35 bg-status-review/10 px-1.5 py-px text-2xs font-medium text-status-review"
                      >
                        {split ? overriddenCount : `${overriddenCount} ${overriddenCount === 1 ? "override" : "overrides"}`}
                      </span>
                    ) : null}
                  </span>
                  <span
                    data-slot="rail-summary"
                    className="mt-0.5 block truncate font-mono text-2xs text-faint"
                  >
                    {summaryText}
                  </span>
                </span>
                {!split ? <ChevronRight className="size-4 shrink-0 text-chrome" aria-hidden /> : null}
              </button>
              {childHits.map((role) => (
                <button
                  key={role.id}
                  type="button"
                  data-role-hit={role.id}
                  onClick={() => openGroup(tier.id, role.id)}
                  className="ml-4 truncate rounded px-2 py-1 text-left text-2xs text-status-review hover:bg-sel"
                >
                  ↳ {role.name}
                </button>
              ))}
            </div>
          );
        })}

        {showQuickCard ? (
          <button
            type="button"
            data-routing-item="judgements"
            aria-current={activeGroup === "judgements" ? "true" : undefined}
            onClick={() => openGroup("judgements")}
            className={cn(
              "flex w-full min-w-0 items-center gap-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              split
                ? cn("min-h-11 rounded-md px-2.5 py-2", activeGroup === "judgements" ? "bg-sel" : "hover:bg-nav-hover")
                : "min-h-13 px-3.5 py-2.5 hover:bg-sel"
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className={cn("truncate font-semibold text-foreground", split ? "text-xs" : "text-sm")}>
                  Quick judgements
                </span>
              </span>
              <span
                data-slot="rail-summary"
                className="mt-0.5 block truncate font-mono text-2xs text-faint"
              >
                {quickOverviewText()}
              </span>
            </span>
            {!split ? <ChevronRight className="size-4 shrink-0 text-chrome" aria-hidden /> : null}
          </button>
        ) : null}

        {showEmbeddingsCard ? (
          <button
            type="button"
            data-routing-item="embeddings"
            aria-current={activeGroup === "embeddings" ? "true" : undefined}
            onClick={() => openGroup("embeddings")}
            className={cn(
              "flex w-full min-w-0 items-center gap-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              split
                ? cn("min-h-11 rounded-md px-2.5 py-2", activeGroup === "embeddings" ? "bg-sel" : "hover:bg-nav-hover")
                : "min-h-13 px-3.5 py-2.5 hover:bg-sel"
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className={cn("truncate font-semibold text-foreground", split ? "text-xs" : "text-sm")}>
                  Embeddings
                </span>
              </span>
              <span
                data-slot="rail-summary"
                className="mt-0.5 block truncate font-mono text-2xs text-faint"
              >
                {embeddingOverviewText()}
              </span>
            </span>
            {!split ? <ChevronRight className="size-4 shrink-0 text-chrome" aria-hidden /> : null}
          </button>
        ) : null}

        {!hasAnyVisible ? (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground">
            No routing tier or role matches “<span className="text-foreground">{filterQuery.trim()}</span>”.
          </p>
        ) : null}
      </div>
    </aside>
  );

  const renderRoleDetail = (tier: TierDef, role: NestedRoleDef) => {
    const rForm = roleFormOf(role.id);
    const rEff = roleEffective(role);
    const rError = errors[role.id];
    const inherited = roleInherited(role);
    return (
      <div data-slot="routing-detail" className="flex min-w-0 flex-col gap-3.5">
        <div data-slot="routing-back-bar" className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => backToTier(tier.id)}
            className="hit relative -ml-1.5 inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-chrome transition-colors hover:bg-sel hover:text-foreground"
          >
            <ChevronLeft className="size-4" aria-hidden />
            <span>{tier.name}</span>
          </button>
          {rEff.custom ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label={`Reset ${role.name}`}
              onClick={() => resetAgentRoute(role.id, role.name)}
              className="gap-1.5"
            >
              <RotateCcw className="size-3" aria-hidden />
              <span>Reset to follow</span>
            </Button>
          ) : null}
        </div>

        <section
          data-route={role.id}
          className={cn(
            "overflow-hidden rounded-xl border bg-panel",
            rEff.custom ? "border-status-review/35" : "border-border-soft"
          )}
        >
          <div
            id={`setting-route-${role.id}`}
            data-slot="section-header"
            className="flex min-h-12 scroll-mt-4 flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 data-slot="section-title" className="text-sm font-semibold text-foreground">
                  {role.name}
                </h2>
                {role.nativeOnly ? (
                  <span className="rounded border border-border-soft px-1.5 py-px text-[10px] text-faint">
                    API only
                  </span>
                ) : null}
                {rEff.custom ? (
                  <span className="rounded bg-status-review/15 px-1.5 py-px text-2xs font-medium text-status-review">
                    Custom
                  </span>
                ) : null}
                {rEff.needsApiModel ? (
                  <span
                    data-slot="route-warning"
                    className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-px text-2xs font-medium text-amber-600 dark:text-amber-400"
                  >
                    <AlertTriangle className="size-3" aria-hidden />
                    Needs API model
                  </span>
                ) : null}
              </div>
            </div>

            {rEff.custom ? (
              rEff.steps.length > 0 ? (
                <span className="shrink-0 text-2xs tabular-nums text-faint">
                  {rEff.steps.length} {rEff.steps.length === 1 ? "model" : "models"}
                </span>
              ) : null
            ) : (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-slot="choose-model-btn"
                aria-label={`Choose model for ${role.name}`}
                onClick={() => setPicker({ kind: "role", role })}
                className="shrink-0"
              >
                Choose model
              </Button>
            )}
          </div>

          {rError ? (
            <div className="border-t border-border-soft px-3.5 py-2">
              <InlineError detail={rError.detail} onRetry={rError.retry}>
                {rError.message}
              </InlineError>
            </div>
          ) : null}

          <div className="border-t border-border-soft bg-background/45 px-3.5 py-3">
            {rEff.custom ? (
              <RouteChain
                steps={agentChain(rForm)}
                config={config}
                routeLabel={role.name}
                allowAcp={!role.nativeOnly}
                allowEmpty
                copySources={allCopySources}
                onChange={(nextSteps) => saveAgentSteps(role.id, nextSteps)}
                onNotice={(msg) => showToast(msg)}
                onUndoableChange={(nextSteps, _prevSteps, msg) =>
                  saveAgentSteps(role.id, nextSteps, { previousForm: rForm, message: msg })
                }
              />
            ) : (
              <div
                data-slot="route-follows"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-dashed border-border bg-panel px-3 py-2.5 text-xs text-muted-foreground"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span>{inherited.followLabel}:</span>
                  {inherited.steps.length > 0 ? (
                    <RouteSummary steps={inherited.steps} config={config} />
                  ) : (
                    <span className="text-faint">{inherited.viaLabel}</span>
                  )}
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    if (inherited.steps.length > 0) {
                      saveAgentSteps(role.id, inherited.steps.map((s) => ({ ...s })));
                    } else {
                      setPicker({ kind: "role", role });
                    }
                  }}
                  className="shrink-0"
                >
                  Customize chain
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
    );
  };

  const renderTierDetail = (tier: TierDef) => {
    const isDefault = tier.id === "default";
    const agentTierId: AgentTierId | null = tier.id === "default" ? null : tier.id;
    const tierForm = agentTierId ? roleFormOf(agentTierId) : null;
    const isCustom = isDefault || Boolean(tierForm?.override);
    const tierOverriddenChildren = tier.children.filter((role) => Boolean(config.agent.modelOverrides?.[role.id]));
    const tierError = errors[tier.id];
    const copySources = allCopySources.filter((src) => src.id !== `tier:${tier.id}`);

    return (
      <div data-slot="routing-detail" className="flex min-w-0 flex-col gap-3.5">
        {!split ? (
          <div data-slot="routing-back-bar" className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={backToOverview}
              className="hit relative -ml-1.5 inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-chrome transition-colors hover:bg-sel hover:text-foreground"
            >
              <ChevronLeft className="size-4" aria-hidden />
              <span>Routing</span>
            </button>
            {agentTierId && isCustom ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                aria-label={`Reset ${tier.name} to follow Default`}
                onClick={() => resetAgentRoute(agentTierId, tier.name)}
                className="gap-1.5"
              >
                <RotateCcw className="size-3" aria-hidden />
                <span>Follow Default</span>
              </Button>
            ) : null}
          </div>
        ) : null}

        <section
          data-route={tier.id}
          className="overflow-hidden rounded-xl border border-border-soft bg-panel"
        >
          <div
            id={`setting-route-${tier.id}`}
            data-slot="section-header"
            className="flex min-h-12 scroll-mt-4 flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 data-slot="section-title" className="text-sm font-semibold text-foreground">
                  {tier.name}
                </h2>
                {!isDefault && isCustom ? (
                  <span className="rounded bg-status-review/15 px-1.5 py-px text-2xs font-medium text-status-review">
                    Custom
                  </span>
                ) : null}
              </div>
              {tier.id === "fast" ? (
                <p className="mt-0.5 text-2xs text-chrome">
                  {isCustom
                    ? "Used for memory extraction and page updates."
                    : "Used for memory extraction; page updates also use it once customized."}
                </p>
              ) : tier.description ? (
                <p className="mt-0.5 text-2xs text-chrome">{tier.description}</p>
              ) : null}
            </div>

            {isDefault ? (
              defaultSteps.length > 0 ? (
                <span className="shrink-0 text-2xs tabular-nums text-faint">
                  {defaultSteps.length} {defaultSteps.length === 1 ? "model" : "models"}
                </span>
              ) : null
            ) : agentTierId && isCustom ? (
              split ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  aria-label={`Reset ${tier.name} to follow Default`}
                  onClick={() => resetAgentRoute(agentTierId, tier.name)}
                  className="shrink-0 gap-1.5"
                >
                  <RotateCcw className="size-3" aria-hidden />
                  <span>Follow Default</span>
                </Button>
              ) : null
            ) : agentTierId ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-slot="choose-model-btn"
                aria-label={`Choose model for ${tier.name}`}
                onClick={() => setPicker({ kind: "tier", tierId: agentTierId })}
                className="shrink-0"
              >
                Choose model
              </Button>
            ) : null}
          </div>

          {tierError ? (
            <div className="border-t border-border-soft px-3.5 py-2">
              <InlineError detail={tierError.detail} onRetry={tierError.retry}>
                {tierError.message}
              </InlineError>
            </div>
          ) : null}

          <div className="border-t border-border-soft bg-background/45 px-3.5 py-3">
            {isDefault ? (
              <RouteChain
                steps={defaultChain(defaultForm)}
                config={config}
                routeLabel="Default"
                allowAcp
                copySources={copySources}
                onChange={(nextSteps) => saveDefaultSteps(nextSteps)}
                onNotice={(msg) => showToast(msg)}
                onUndoableChange={(nextSteps, prevSteps, msg) =>
                  saveDefaultSteps(nextSteps, { previousSteps: prevSteps, message: msg })
                }
              />
            ) : agentTierId && isCustom ? (
              <RouteChain
                steps={agentChain(tierForm!)}
                config={config}
                routeLabel={tier.name}
                allowAcp
                allowEmpty
                copySources={copySources}
                onChange={(nextSteps) => saveAgentSteps(agentTierId, nextSteps)}
                onNotice={(msg) => showToast(msg)}
                onUndoableChange={(nextSteps, _prevSteps, msg) =>
                  saveAgentSteps(agentTierId, nextSteps, { previousForm: tierForm!, message: msg })
                }
              />
            ) : (
              <div
                data-slot="route-follows"
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-dashed border-border bg-panel px-3 py-2.5 text-xs text-muted-foreground"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span>Follows Default:</span>
                  <RouteSummary steps={defaultSteps} config={config} />
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    if (agentTierId && defaultSteps.length > 0) {
                      saveAgentSteps(agentTierId, defaultSteps.map((s) => ({ ...s })));
                    } else if (agentTierId) {
                      setPicker({ kind: "tier", tierId: agentTierId });
                    }
                  }}
                  className="shrink-0"
                >
                  Customize chain
                </Button>
              </div>
            )}
          </div>
        </section>

        {tier.children.length > 0 ? (
          <section
            data-slot="nested-roles"
            className="overflow-hidden rounded-xl border border-border-soft bg-panel"
          >
            <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
              <h3 className="text-xs font-semibold text-foreground">Roles</h3>
              <span className="text-2xs text-faint">
                {tierOverriddenChildren.length > 0
                  ? `${tierOverriddenChildren.length} customized`
                  : `All following ${tier.name}`}
              </span>
            </div>

            <div className="divide-y divide-border-soft border-t border-border-soft bg-background/45">
              {tier.children.map((role) => {
                const rEff = roleEffective(role);
                const rError = errors[role.id];
                return (
                  <div
                    key={role.id}
                    data-route={role.id}
                    className={cn(
                      "transition-colors",
                      rEff.custom && "border-l-2 border-l-status-review/60"
                    )}
                  >
                    <div
                      id={`setting-route-${role.id}`}
                      data-slot="section-header"
                      className="flex min-h-11 scroll-mt-4 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 transition-colors"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span data-slot="section-title" className="text-xs font-medium text-foreground">
                            {role.name}
                          </span>
                          {role.nativeOnly ? (
                            <span className="rounded border border-border-soft px-1.5 py-px text-[10px] text-faint">
                              API only
                            </span>
                          ) : null}
                          {rEff.custom ? (
                            <span className="rounded bg-status-review/15 px-1.5 py-px text-2xs font-medium text-status-review">
                              Custom
                            </span>
                          ) : null}
                          {rEff.needsApiModel ? (
                            <span
                              data-slot="route-warning"
                              className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-px text-2xs font-medium text-amber-600 dark:text-amber-400"
                            >
                              <AlertTriangle className="size-3" aria-hidden />
                              Needs API model
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 pointer-coarse:gap-2 @max-[34rem]:w-full">
                        <CompoundTrigger
                          config={config}
                          ariaLabel={`Choose model for ${role.name}`}
                          inherited={!rEff.custom}
                          inheritedPrefix={rEff.followLabel}
                          inheritedEmptyNote={rEff.needsApiModel ? "Needs API model" : undefined}
                          step={rEff.steps[0]}
                          extraCount={Math.max(0, rEff.steps.length - 1)}
                          onClick={() => setPicker({ kind: "role", role })}
                        />
                        {rEff.custom ? (
                          <>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              data-role-open={role.id}
                              aria-label={`Edit ${role.name} chain`}
                              onClick={() => openRolePage(tier.id, role.id)}
                              className="h-7 gap-1 px-2 text-2xs text-muted-foreground"
                            >
                              <SlidersHorizontal className="size-3" aria-hidden />
                              <span>Chain</span>
                            </Button>
                            <button
                              type="button"
                              aria-label={`Reset ${role.name}`}
                              title="Reset to follow parent"
                              onClick={() => resetAgentRoute(role.id, role.name)}
                              className="hit relative flex size-7 shrink-0 items-center justify-center rounded-md text-faint outline-none transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30"
                            >
                              <RotateCcw className="size-3.5" />
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>

                    {rError ? (
                      <div className="border-t border-border-soft px-3.5 py-2">
                        <InlineError detail={rError.detail} onRetry={rError.retry}>
                          {rError.message}
                        </InlineError>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
      </div>
    );
  };

  const renderQuickJudgementsDetail = () => (
    <div data-slot="routing-detail" className="flex min-w-0 flex-col gap-3.5">
      {!split ? (
        <div data-slot="routing-back-bar" className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={backToOverview}
            className="hit relative -ml-1.5 inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-chrome transition-colors hover:bg-sel hover:text-foreground"
          >
            <ChevronLeft className="size-4" aria-hidden />
            <span>Routing</span>
          </button>
        </div>
      ) : null}

      <section
        data-route="judgements"
        className="overflow-hidden rounded-xl border border-border-soft bg-panel"
      >
        <div className="px-3.5 py-2.5">
          <h2 className="text-sm font-semibold text-foreground">Quick judgements</h2>
        </div>

        <div className="divide-y divide-border-soft border-t border-border-soft bg-background/45">
          {/* Decision model row */}
          <div
            data-route="decision"
            className={cn(decisionForm.steps.length > 0 && "border-l-2 border-l-status-review/60")}
          >
            <div
              id="setting-route-decision"
              data-slot="section-header"
              className="flex min-h-11 scroll-mt-4 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 transition-colors"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span data-slot="section-title" className="text-xs font-medium text-foreground">
                    Decision model
                  </span>
                  <span className="rounded border border-border-soft px-1.5 py-px text-[10px] text-faint">
                    Classifier
                  </span>
                </div>
              </div>

              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 pointer-coarse:gap-2 @max-[34rem]:w-full">
                <CompoundTrigger
                  config={config}
                  ariaLabel="Choose Decision model"
                  off={decisionForm.steps.length === 0}
                  offLabel="Off"
                  step={decisionForm.steps[0]}
                  extraCount={0}
                  onClick={() => setPicker({ kind: "decision" })}
                />
                {decisionForm.steps.length > 0 ? (
                  <button
                    type="button"
                    aria-label="Turn off Decision model"
                    title="Turn off"
                    onClick={() =>
                      saveDecisionSteps([], {
                        previousSteps: decisionForm.steps,
                        message: "Decision model turned off"
                      })
                    }
                    className="hit relative flex size-7 shrink-0 items-center justify-center rounded-md text-faint outline-none transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </div>
            {errors.decision ? (
              <div className="border-t border-border-soft px-3.5 py-2">
                <InlineError detail={errors.decision.detail} onRetry={errors.decision.retry}>
                  {errors.decision.message}
                </InlineError>
              </div>
            ) : null}
          </div>

          {/* Judgement LLM row */}
          <div
            data-route="judgementLlm"
            className={cn(judgementForm.mode === "custom" && "border-l-2 border-l-status-review/60")}
          >
            <div
              id="setting-route-judgementLlm"
              data-slot="section-header"
              className="flex min-h-11 scroll-mt-4 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 transition-colors"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span data-slot="section-title" className="text-xs font-medium text-foreground">
                    Judgement LLM
                  </span>
                  <span className="rounded border border-border-soft px-1.5 py-px text-[10px] text-faint">
                    API only
                  </span>
                  {judgementForm.mode === "custom" ? (
                    <span className="rounded bg-status-review/15 px-1.5 py-px text-2xs font-medium text-status-review">
                      Custom
                    </span>
                  ) : null}
                  {judgementForm.mode === "follow-fast" && judgementFollowSteps.length === 0 ? (
                    <span
                      data-slot="route-warning"
                      className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-px text-2xs font-medium text-amber-600 dark:text-amber-400"
                    >
                      <AlertTriangle className="size-3" aria-hidden />
                      Needs API model
                    </span>
                  ) : null}
                </div>
              </div>

              <div
                data-slot="judgement-mode"
                role="group"
                aria-label="Judgement LLM mode"
                className="inline-flex max-w-full shrink-0 items-center gap-0.5 rounded-[8px] border border-seg-track-border bg-seg-track p-0.5 shadow-seg-track @max-[34rem]:w-full"
              >
                {(
                  [
                    { id: "off", label: "Off" },
                    { id: "follow-fast", label: "Follow Fast" },
                    { id: "custom", label: "Custom" }
                  ] as const
                ).map((opt) => {
                  const active = judgementForm.mode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      data-mode={opt.id}
                      onClick={() => {
                        if (opt.id === "off") {
                          if (judgementForm.mode !== "off") {
                            saveJudgementForm(
                              { mode: "off", steps: [] },
                              { previousForm: judgementForm, message: "Judgement LLM turned off" }
                            );
                          }
                        } else if (opt.id === "follow-fast") {
                          if (judgementForm.mode !== "follow-fast") {
                            saveJudgementForm(
                              { mode: "follow-fast", steps: [] },
                              { previousForm: judgementForm, message: "Judgement LLM now follows Fast tasks (Low)" }
                            );
                          }
                        } else if (judgementForm.mode !== "custom") {
                          setPicker({ kind: "judgementLlm" });
                        }
                      }}
                      className={cn(
                        "hit relative inline-flex min-h-7 items-center justify-center rounded-[6px] border border-transparent px-2.5 text-2xs font-medium outline-none transition-[color,background-color,border-color,box-shadow] duration-150 focus-visible:ring-[3px] focus-visible:ring-ring/45 @max-[34rem]:flex-1 pointer-coarse:min-h-8",
                        active
                          ? "border-seg-thumb-border bg-seg-thumb text-foreground shadow-seg-thumb"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {errors.judgementLlm ? (
              <div className="border-t border-border-soft px-3.5 py-2">
                <InlineError detail={errors.judgementLlm.detail} onRetry={errors.judgementLlm.retry}>
                  {errors.judgementLlm.message}
                </InlineError>
              </div>
            ) : null}

            {judgementForm.mode === "custom" ? (
              <div className="border-t border-border-soft/70 bg-panel/45 px-3.5 py-3">
                <RouteChain
                  steps={judgementForm.steps}
                  config={config}
                  routeLabel="Judgement LLM"
                  allowAcp={false}
                  allowEmpty
                  copySources={allCopySources}
                  onChange={(nextSteps) =>
                    saveJudgementForm(
                      nextSteps.length > 0 ? { mode: "custom", steps: nextSteps } : { mode: "off", steps: [] }
                    )
                  }
                  onNotice={(msg) => showToast(msg)}
                  onUndoableChange={(nextSteps, _prevSteps, msg) =>
                    saveJudgementForm(
                      nextSteps.length > 0 ? { mode: "custom", steps: nextSteps } : { mode: "off", steps: [] },
                      { previousForm: judgementForm, message: msg }
                    )
                  }
                />
              </div>
            ) : judgementForm.mode === "follow-fast" ? (
              <div className="border-t border-border-soft/70 bg-panel/45 px-3.5 py-3">
                <div
                  data-slot="route-follows"
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-dashed border-border bg-panel px-3 py-2.5 text-xs text-muted-foreground"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span>Follows Fast tasks (Low):</span>
                    {judgementFollowSteps.length > 0 ? (
                      <RouteSummary steps={judgementFollowSteps} config={config} />
                    ) : (
                      <span className="text-faint">No direct API model in Fast tasks</span>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => {
                      if (judgementFollowSteps.length > 0) {
                        saveJudgementForm(
                          { mode: "custom", steps: judgementFollowSteps.map((s) => ({ ...s })) },
                          { previousForm: judgementForm, message: "Judgement LLM customized from Fast tasks" }
                        );
                      } else {
                        setPicker({ kind: "judgementLlm" });
                      }
                    }}
                    className="shrink-0"
                  >
                    Customize chain
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );

  const renderEmbeddingsDetail = () => (
    <div data-slot="routing-detail" className="flex min-w-0 flex-col gap-3.5">
      {!split ? (
        <div data-slot="routing-back-bar" className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={backToOverview}
            className="hit relative -ml-1.5 inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-chrome transition-colors hover:bg-sel hover:text-foreground"
          >
            <ChevronLeft className="size-4" aria-hidden />
            <span>Routing</span>
          </button>
        </div>
      ) : null}

      <section
        data-route="embedding"
        className="overflow-hidden rounded-xl border border-border-soft bg-panel"
      >
        <div className="px-3.5 py-2.5">
          <h2 className="text-sm font-semibold text-foreground">Embeddings</h2>
        </div>

        <div className="border-t border-border-soft bg-background/45">
          <div className={cn(Boolean(embeddingModel) && "border-l-2 border-l-status-review/60")}>
            <div
              id="setting-embedding-model"
              data-slot="section-header"
              className="flex min-h-11 scroll-mt-4 flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 transition-colors"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span data-slot="section-title" className="text-xs font-medium text-foreground">
                    Embedding model
                  </span>
                  <span className="rounded border border-border-soft px-1.5 py-px text-[10px] text-faint">
                    Memory recall
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Enables semantic memory recall. Without one, recall matches words only.
                </p>
              </div>

              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 pointer-coarse:gap-2 @max-[34rem]:w-full">
                <CompoundTrigger
                  config={config}
                  ariaLabel="Embedding model"
                  off={!embeddingModel}
                  offLabel="None — recall by words only"
                  step={embeddingModel ? { model: embeddingModel, reasoningEffort: "provider-default" } : undefined}
                  extraCount={0}
                  onClick={() => setPicker({ kind: "embedding" })}
                />
                {embeddingModel ? (
                  <button
                    type="button"
                    aria-label="Clear Embedding model"
                    title="Turn off"
                    onClick={() =>
                      saveEmbeddingModel("", {
                        previousModel: embeddingModel,
                        message: "Embedding model cleared — recall by words only"
                      })
                    }
                    className="hit relative flex size-7 shrink-0 items-center justify-center rounded-md text-faint outline-none transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </div>

            {embeddingMeta.currentIsLegacy ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-soft/70 px-3.5 py-2 text-xs text-amber-600 dark:text-amber-400">
                <span>
                  This model is not marked as an Embedding model yet. Open {embeddingMeta.currentProviderLabel} in Providers to update its Kind.
                </span>
                <Button variant="outline" size="xs" asChild className="shrink-0">
                  <NavButton to="/settings?tab=providers">Open Providers</NavButton>
                </Button>
              </div>
            ) : !embeddingMeta.hasEmbeddingModels && !embeddingModel ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-soft/70 px-3.5 py-2 text-xs text-faint">
                <span>No embedding models yet. Add one in Providers with Kind = Embedding.</span>
                <Button variant="outline" size="xs" asChild className="shrink-0">
                  <NavButton to="/settings?tab=providers">Open Providers</NavButton>
                </Button>
              </div>
            ) : null}

            {errors.embedding ? (
              <div className="border-t border-border-soft px-3.5 py-2">
                <InlineError detail={errors.embedding.detail} onRetry={errors.embedding.retry}>
                  {errors.embedding.message}
                </InlineError>
              </div>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );

  let detail: ReactNode = null;
  if (activeGroup === "judgements") {
    detail = renderQuickJudgementsDetail();
  } else if (activeGroup === "embeddings") {
    detail = renderEmbeddingsDetail();
  } else if (activeTierDef && activeRoleDef) {
    detail = renderRoleDetail(activeTierDef, activeRoleDef);
  } else if (activeTierDef) {
    detail = renderTierDetail(activeTierDef);
  }

  return (
    <div
      ref={setRootEl}
      data-slot="routing-pane"
      data-layout={split ? "split" : "stacked"}
      className="flex min-w-0 flex-col gap-3.5"
    >
      {/* Restore all (shown on overview & desktop split when any role is overridden) */}
      {(split || !detail) && overriddenRoleIds.length > 0 ? (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-slot="restore-all-overrides"
            onClick={restoreAllOverrides}
            className="shrink-0 gap-1.5"
          >
            <RotateCcw className="size-3" aria-hidden />
            <span>Restore all ({overriddenRoleIds.length})</span>
          </Button>
        </div>
      ) : null}

      {errors.global ? (
        <InlineError detail={errors.global.detail} onRetry={errors.global.retry}>
          {errors.global.message}
        </InlineError>
      ) : null}

      <div className={split ? "grid min-w-0 grid-cols-[220px_minmax(0,1fr)] items-start gap-4 @min-[54rem]:grid-cols-[252px_minmax(0,1fr)] @min-[54rem]:gap-5" : "flex min-w-0 flex-col"}>
        {split || !detail ? renderRail() : null}
        {detail ? <div key={detailKey} className="min-w-0">{detail}</div> : null}
      </div>

      {renderPicker()}

      {toast ? (
        <div
          role="status"
          aria-live="polite"
          data-slot="routing-toast"
          className="fixed bottom-5 left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-lg border border-border bg-popover px-3.5 py-2 text-xs text-foreground shadow-lg"
        >
          <span className="min-w-0 truncate">{toast.message}</span>
          {toast.undo ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                const fn = toast.undo;
                setToast(null);
                fn?.();
              }}
              className="shrink-0"
            >
              Undo
            </Button>
          ) : null}
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setToast(null)}
            className="hit relative flex size-6 shrink-0 items-center justify-center rounded text-chrome hover:bg-sel hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Single compound selector button displaying either:
 * - Off state ("Off")
 * - Inherited state ("Follow <Parent> · <resolved model>")
 * - Custom state (ProviderMark + "<model · effort · tier>" + "+N")
 */
function CompoundTrigger({
  config,
  ariaLabel,
  off = false,
  offLabel = "Off",
  inherited = false,
  inheritedPrefix,
  inheritedEmptyNote,
  step,
  extraCount,
  onClick
}: {
  config: SettingsConfigResponse;
  ariaLabel: string;
  off?: boolean;
  offLabel?: string;
  inherited?: boolean;
  inheritedPrefix?: string;
  inheritedEmptyNote?: string;
  step?: RouteStep;
  extraCount: number;
  onClick: () => void;
}) {
  const named = Boolean(step?.model);
  const { providerName, modelId } = named ? splitModelRef(config, step!.model) : { providerName: "", modelId: "" };
  const compact = named ? formatCompactStepLabel(config, step) : "";
  const fullRef = named ? formatModelRefLabel(config, step!.model) : "";

  return (
    <button
      type="button"
      data-slot="compound-trigger"
      aria-label={ariaLabel}
      title={fullRef || undefined}
      onClick={onClick}
      className={cn(
        "hit relative inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-md border px-2.5 text-left text-xs outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/30 @max-[34rem]:flex-1 pointer-coarse:h-9",
        off
          ? "border-border-soft bg-transparent text-faint hover:bg-sel hover:text-foreground"
          : inherited
            ? "border-border-soft bg-transparent text-muted-foreground hover:bg-sel hover:text-foreground"
            : "border-border bg-background text-foreground hover:bg-sel"
      )}
    >
      {off ? (
        <span data-slot="section-summary" className="min-w-0 flex-1 truncate">
          {offLabel}
        </span>
      ) : inherited ? (
        <span data-slot="section-summary" className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="shrink-0 truncate">{inheritedPrefix}</span>
          {named ? (
            <>
              <span className="shrink-0 text-faint" aria-hidden>·</span>
              <span className="min-w-0 truncate font-mono text-2xs text-faint">{compact}</span>
            </>
          ) : inheritedEmptyNote ? (
            <>
              <span className="shrink-0 text-faint" aria-hidden>·</span>
              <span className="truncate text-2xs text-amber-600 dark:text-amber-400">{inheritedEmptyNote}</span>
            </>
          ) : null}
          {extraCount > 0 ? (
            <span className="shrink-0 rounded bg-sel px-1 py-px text-2xs tabular-nums text-faint">
              +{extraCount}
            </span>
          ) : null}
        </span>
      ) : (
        <span data-slot="section-summary" className="flex min-w-0 flex-1 items-center gap-1.5">
          {named ? <ProviderMark letter={markLetter(providerName || modelId)} size="sm" /> : null}
          <span className={cn("min-w-0 truncate", named ? "font-mono text-xs font-medium" : "text-chrome")}>
            {named ? compact : "Choose a model"}
          </span>
          {extraCount > 0 ? (
            <span className="shrink-0 rounded bg-sel px-1.5 py-px text-2xs tabular-nums text-muted-foreground">
              +{extraCount}
            </span>
          ) : null}
        </span>
      )}
      <ChevronDown className="ml-0.5 size-3.5 shrink-0 text-faint" aria-hidden />
    </button>
  );
}
