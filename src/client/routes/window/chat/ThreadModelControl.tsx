import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search, Star, X } from "lucide-react";
import type { ModelChoiceDto, ThreadModelDto } from "@shared/api-contracts";
import { useApi } from "@/hooks/useApi";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useScrollEdges } from "@/hooks/useScrollEdges";
import { api } from "@/lib/api-paths";
import { cn } from "@/lib/utils";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { AcpQuotaMenuBadge, AcpQuotaPillText, AcpQuotaRailText, AcpQuotaToolbarPill } from "@/components/AcpQuota";
import { ProviderMark } from "@/routes/settings/ProviderMark";
import { ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS, useAcpQuotaStore } from "@/store/acp-quotas";
import { selectFreshThreadModel, useThreadModelsStore } from "@/store/thread-models";
import { useWakeRuntimeStore } from "@/store/wake-runtime";
import { usePinnedModels } from "./pinned-models";
import { choiceName, defaultChoiceParts, modelLabelParts, modelTooltip, ownSettingsLabel, pausedNote, selectToolbarFitLevel, sharedModelShortNames, shortModelName, shownModel, type ToolbarFitLevel } from "./thread-model";
import { RunsAt, ThreadModelSettingsPanel, type ThreadModelSettingsChange } from "./ThreadModelSettings";

const TITLE = "Model for this thread";
const PINNED_TAB = "__pinned__";

interface FlatModelChoice {
  model: ModelChoiceDto;
  groupKey: string;
  providerName: string;
  name: string;
  searchHaystack: string;
}

function providerLetter(name: string): string {
  const match = name.match(/[a-zA-Z0-9]/);
  return (match ? match[0] : "M").toUpperCase();
}

type ThreadModelGroupDto = ThreadModelDto["choices"][number];

function groupKeyOf(group: ThreadModelGroupDto): string {
  return group.providerId ?? group.providerName;
}

function MobileProviderChips({
  choices,
  validTab,
  pinnedCount,
  onSelect
}: {
  choices: readonly ThreadModelGroupDto[];
  validTab: string;
  pinnedCount: number;
  onSelect: (tab: string) => void;
}) {
  const { ref, more, onFocus } = useScrollEdges<HTMLDivElement>(`${validTab}:${choices.map(groupKeyOf).join(",")}`);
  return (
    <div
      ref={ref}
      data-slot="model-provider-chips"
      data-more={more === "none" ? undefined : more}
      onFocus={onFocus}
      className="scroll-x-edges relative flex shrink-0 items-center gap-1.5 border-b border-border-soft px-3 py-2"
    >
      <button
        type="button"
        data-slot="model-provider-tab"
        data-provider-tab={PINNED_TAB}
        aria-pressed={validTab === PINNED_TAB}
        onClick={() => onSelect(PINNED_TAB)}
        className={cn(
          "hit relative inline-flex h-8 min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3 text-xs whitespace-nowrap transition-colors",
          validTab === PINNED_TAB
            ? "border-border bg-sel font-medium text-foreground"
            : "border-border-soft bg-panel text-muted-foreground"
        )}
      >
        <Star className="size-3 text-amber-500" fill="currentColor" aria-hidden />
        <span>Pinned</span>
        <span className="text-2xs tabular-nums text-faint">{pinnedCount}</span>
      </button>
      {choices.map((group) => {
        const gk = groupKeyOf(group);
        const isSelectedTab = validTab === gk;
        return (
          <button
            key={gk}
            type="button"
            data-slot="model-provider-tab"
            data-provider-tab={gk}
            aria-pressed={isSelectedTab}
            onClick={() => onSelect(gk)}
            className={cn(
              "hit relative inline-flex h-8 min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3 text-xs whitespace-nowrap transition-colors",
              isSelectedTab
                ? "border-border bg-sel font-medium text-foreground"
                : "border-border-soft bg-panel text-muted-foreground"
            )}
          >
            <span>{group.providerName}</span>
            {group.acpQuota ? <AcpQuotaRailText providerName={gk} /> : null}
          </button>
        );
      })}
    </div>
  );
}

/** The thread's model, read from the server: again when the server says it
 *  changed, and on demand (a picker opening: Settings may have moved Default). */
function useThreadModel(threadId: string) {
  const request = useApi();
  const state = useThreadModelsStore((s) => s.byThread.get(threadId) ?? null);
  const revision = useThreadModelsStore((s) => s.revision.get(threadId) ?? 0);
  // Each answer is kept only when no later request's answer is shown (the
  // store's tickets); a read waits for the thread's writes on their way.
  const read = useCallback(async () => {
    await useThreadModelsStore.getState().afterWrites(threadId);
    const ticket = useThreadModelsStore.getState().ticket(threadId);
    const r = await request<{ model: ThreadModelDto }>("GET", api.agentThreadModel(threadId));
    if (r) useThreadModelsStore.getState().put(threadId, r.model, ticket);
  }, [request, threadId]);
  useEffect(() => {
    if (selectFreshThreadModel(useThreadModelsStore.getState(), threadId)) return;
    void read();
  }, [read, revision, threadId]);
  // A thread's writes go one at a time.
  const change = useCallback((changes: { model?: string | null } & ThreadModelSettingsChange) => useThreadModelsStore.getState().queueWrite(threadId, async () => {
    const ticket = useThreadModelsStore.getState().ticket(threadId);
    const r = await request<{ model: ThreadModelDto }>("PUT", api.agentThreadModel(threadId), changes);
    if (r) useThreadModelsStore.getState().put(threadId, r.model, ticket);
  }), [request, threadId]);
  return { state, read, change };
}

/** The composer's model and effort controls: single-line ghost triggers that
 *  progressively shed secondary chrome (full quota -> effort -> provider ->
 *  L4 horizontal scroll) instead of wrapping or truncating mid-word. */
export function ThreadModelControl({ threadId, wakeId }: { threadId: string; wakeId: string | null }) {
  const { state, read, change } = useThreadModel(threadId);
  const live = useWakeRuntimeStore((s) => (wakeId ? s.modelByWake.get(wakeId) ?? null : null));
  const isMobile = useIsMobile();
  const { pinned, togglePin } = usePinnedModels();

  const [modelOpen, setModelOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const [dockSettingsOnOpen, setDockSettingsOnOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<string>("");
  const [fitLevel, setFitLevel] = useState<ToolbarFitLevel>(0);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);

  const slotRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const effortTriggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchComposingRef = useRef(false);

  // Offscreen measurement refs for progressive width fitting.
  const mNameRef = useRef<HTMLSpanElement>(null);
  const mProvRef = useRef<HTMLSpanElement>(null);
  const mEffortRef = useRef<HTMLSpanElement>(null);
  const mQuotaFullRef = useRef<HTMLSpanElement>(null);
  const mQuotaCompactRef = useRef<HTMLSpanElement>(null);

  // The model last asked for while its write is on its way: the rows still
  // check the one before, and a press on that one must not be taken as a
  // press on the picked model.
  const asked = useRef<{ ref: string; explicitModel: boolean } | null>(null);
  const selectedRef = useCallback((node: HTMLElement | null) => {
    if (node) requestAnimationFrame(() => node.scrollIntoView?.({ block: "nearest" }));
  }, []);

  const acpQuotaProviders = useMemo(
    () => (state ? new Set(state.choices.filter((group) => group.acpQuota).map((group) => groupKeyOf(group))) : null),
    [state]
  );
  const hasAcpQuota = Boolean(acpQuotaProviders && acpQuotaProviders.size > 0);
  const activeModel = state ? shownModel(state, live) : null;
  const activeProviderId = activeModel ? (activeModel.providerId ?? activeModel.providerName) : "";
  const activeQuotaEntry = useAcpQuotaStore((s) => (activeProviderId ? s.byProvider[activeProviderId] : undefined));
  const showQuotaPill = Boolean(activeProviderId && acpQuotaProviders?.has(activeProviderId));

  const prevWakeRef = useRef<{ wakeId: string | null; providerName: string }>({
    wakeId,
    providerName: activeProviderId
  });
  useEffect(() => {
    if (!hasAcpQuota) return;
    void useAcpQuotaStore.getState().ensureLoaded();
  }, [hasAcpQuota]);
  useEffect(() => {
    const prev = prevWakeRef.current;
    prevWakeRef.current = { wakeId, providerName: activeProviderId };
    if (prev.wakeId !== null && wakeId === null && acpQuotaProviders?.has(prev.providerName)) {
      void useAcpQuotaStore.getState().refreshProvider(prev.providerName, {
        minAgeMs: ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS
      });
    }
  }, [wakeId, activeProviderId, acpQuotaProviders]);

  const flatModels = useMemo<FlatModelChoice[]>(() => {
    if (!state) return [];
    const list: FlatModelChoice[] = [];
    for (const group of state.choices) {
      const gk = groupKeyOf(group);
      for (const model of group.models) {
        const name = choiceName(model);
        list.push({
          model,
          groupKey: gk,
          providerName: group.providerName,
          name,
          searchHaystack: `${name} ${group.providerName} ${shortModelName(name)}`.toLowerCase()
        });
      }
    }
    return list;
  }, [state]);

  const pinnedModels = useMemo(
    () => flatModels.filter((entry) => pinned.has(entry.model.ref)),
    [flatModels, pinned]
  );

  const baseModel = state ? (state.stickyFallback ?? state.override ?? state.default) : null;
  const onFallback = Boolean(state && activeModel && baseModel && activeModel.ref !== baseModel.ref);
  // Self-heal when a timed pause expires while the thread stays idle (even if
  // the client missed a pause-expiry SSE event or received an already-past deadline).
  const retriedExpiredUntilRef = useRef<string | null>(null);
  const activePauseUntil = (state?.pausedFallback ? baseModel?.pausedUntil : null) ?? state?.default.pausedUntil ?? null;
  useEffect(() => {
    if (!activePauseUntil) {
      retriedExpiredUntilRef.current = null;
      return;
    }
    const untilMs = Date.parse(activePauseUntil);
    if (!Number.isFinite(untilMs)) return;
    const rawDelayMs = untilMs - Date.now() + 50;
    if (rawDelayMs > 2_147_000_000) return;
    let delayMs = rawDelayMs;
    if (delayMs <= 0) {
      if (retriedExpiredUntilRef.current === activePauseUntil) return;
      retriedExpiredUntilRef.current = activePauseUntil;
      delayMs = 0;
    }
    const timer = window.setTimeout(() => { void read(); }, delayMs);
    return () => window.clearTimeout(timer);
  }, [activePauseUntil, read]);
  const shared = useMemo(() => (state ? sharedModelShortNames(state, live) : new Set<string>()), [state, live]);
  const parts = useMemo(
    () => (state ? modelLabelParts(state, live, shared) : { name: "", provider: null as string | null }),
    [state, live, shared]
  );

  const quotaVersion =
    activeQuotaEntry && activeQuotaEntry.status !== "unfetched"
      ? activeQuotaEntry.fetchedAt
      : activeQuotaEntry?.status ?? "";

  const measureFit = useCallback(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const availablePx = slot.clientWidth;
    const namePx = mNameRef.current?.getBoundingClientRect().width ?? 0;
    const providerPx = parts.provider ? (mProvRef.current?.getBoundingClientRect().width ?? 0) : 0;
    const effortPx = !onFallback ? (mEffortRef.current?.getBoundingClientRect().width ?? 0) : 0;
    const quotaFullPx = showQuotaPill ? (mQuotaFullRef.current?.getBoundingClientRect().width ?? 0) : 0;
    const quotaCompactPx = showQuotaPill ? (mQuotaCompactRef.current?.getBoundingClientRect().width ?? 0) : 0;
    const next = selectToolbarFitLevel({
      availablePx,
      namePx,
      providerPx,
      effortPx,
      quotaFullPx,
      quotaCompactPx,
      hasProvider: Boolean(parts.provider),
      hasEffort: !onFallback,
      hasQuota: showQuotaPill,
      isMobile
    });
    setFitLevel((prev) => (prev === next ? prev : next));
  }, [parts.provider, onFallback, showQuotaPill, isMobile]);

  useLayoutEffect(() => {
    measureFit();
    const slot = slotRef.current;
    if (!slot || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureFit());
    observer.observe(slot);
    return () => observer.disconnect();
  }, [measureFit, parts.name, parts.provider, state?.reasoningEffort, state?.serviceTier, state?.routeReasoningEffort, state?.routeServiceTier, state?.serviceTiers.length, quotaVersion]);

  const scrollActive = fitLevel === 4 || (effortOpen && fitLevel >= 2);

  const updateScrollFades = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !scrollActive) {
      setFadeLeft(false);
      setFadeRight(false);
      return;
    }
    const maxScroll = el.scrollWidth - el.clientWidth;
    setFadeLeft(el.scrollLeft > 2);
    setFadeRight(maxScroll > 2 && el.scrollLeft < maxScroll - 2);
  }, [scrollActive]);

  useEffect(() => {
    updateScrollFades();
    if (!scrollActive) return;
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => updateScrollFades();
    el.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => updateScrollFades());
      observer.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [scrollActive, updateScrollFades, parts.name, quotaVersion]);

  const [wasFallback, setWasFallback] = useState(onFallback);
  if (onFallback !== wasFallback) {
    setWasFallback(onFallback);
    if (onFallback && effortOpen) setEffortOpen(false);
  }

  if (!state) return null;

  const picked = state.stickyFallback?.ref ?? state.override?.ref ?? "";

  const ask = (changes: { model?: string | null } & ThreadModelSettingsChange, explicitModel: boolean) => {
    if (changes.model === undefined) return void change(changes);
    const mine = { ref: changes.model ?? "", explicitModel };
    asked.current = mine;
    void change(changes).finally(() => { if (asked.current === mine) asked.current = null; });
  };

  const pickModel = (ref: string | null, closeAfter: boolean) => {
    const nextRef = ref ?? "";
    const alreadyManual = asked.current?.explicitModel
      ? asked.current.ref === nextRef
      : !state.stickyFallback && (state.override?.ref ?? "") === nextRef;
    if (!alreadyManual) ask({ model: ref }, true);
    if (closeAfter) setModelOpen(false);
  };

  const changeSettings = (settings: ThreadModelSettingsChange) => {
    const model = asked.current !== null ? (asked.current.ref || null) : (state.override?.ref ?? null);
    ask({ model, ...settings }, Boolean(asked.current?.explicitModel));
  };

  const activeGroupKey = (() => {
    const targetRef = picked || state.pausedFallback?.ref || state.default.ref;
    const hit = state.choices.find((g) => g.models.some((m) => m.ref === targetRef));
    return hit ? groupKeyOf(hit) : (state.choices[0] ? groupKeyOf(state.choices[0]) : PINNED_TAB);
  })();

  const openModelPicker = (open: boolean) => {
    setModelOpen(open);
    if (!open) {
      setDockSettingsOnOpen(false);
      return;
    }
    setEffortOpen(false);
    setDockSettingsOnOpen(fitLevel >= 2);
    setQuery("");
    const currentRef = picked || state.pausedFallback?.ref || state.default.ref;
    const preferPinned = pinnedModels.length > 0 && (picked === "" || pinned.has(currentRef));
    setActiveTab(preferPinned ? PINNED_TAB : activeGroupKey);
    void read();
    if (hasAcpQuota) void useAcpQuotaStore.getState().refreshStale();
  };

  const openEffortPicker = (open: boolean) => {
    setEffortOpen(open);
    if (!open) return;
    setModelOpen(false);
    void read();
  };

  const own = onFallback ? null : ownSettingsLabel(state);
  const fullLabel = [parts.name, parts.provider, own].filter(Boolean).join(" · ");
  const defaultParts = defaultChoiceParts(state, shared);

  const showProviderInBar = Boolean(parts.provider) && fitLevel < 3;
  // Keep an already-open effort picker mounted if picking a longer effort/tier
  // label nudges fitLevel to 2; it collapses once the user dismisses it.
  const showEffortInBar = !onFallback && (fitLevel < 2 || effortOpen);
  const compactQuota = isMobile || fitLevel >= 1;
  // Keep the docked settings panel mounted for the lifetime of an open model
  // picker even if switching to a shorter effort label drops fitLevel below 2.
  const showDockedSettings = !onFallback && (fitLevel >= 2 || (modelOpen && dockSettingsOnOpen));

  const normalizedQuery = query.trim().toLowerCase();
  const searchTokens = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : [];
  const searchHits = searchTokens.length > 0
    ? flatModels.filter((entry) => searchTokens.every((t) => entry.searchHaystack.includes(t)))
    : [];
  const defaultMatchesSearch = searchTokens.length === 0 || searchTokens.every((t) =>
    `default ${defaultParts.name} ${defaultParts.provider ?? ""}`.toLowerCase().includes(t)
  );

  // Ensure activeTab stays valid if choices changed while open.
  const validTab = activeTab === PINNED_TAB || state.choices.some((g) => groupKeyOf(g) === activeTab)
    ? activeTab
    : activeGroupKey;
  const currentGroup = state.choices.find((g) => groupKeyOf(g) === validTab) ?? state.choices[0] ?? null;

  const modelTriggerButton = (
    <button
      ref={triggerRef}
      type="button"
      data-slot="thread-model"
      aria-label={`${TITLE}: ${fullLabel}`}
      title={modelTooltip(activeModel!)}
      onClick={isMobile ? () => openModelPicker(true) : undefined}
      // Its touch area grows past it (hit), as the toolbar's other buttons'
      // do: a taller button would make the composer taller on a touch screen.
      className={cn(
        "hit relative flex h-7 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-2xs whitespace-nowrap text-muted-foreground transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        modelOpen && "bg-sel text-foreground"
      )}
    >
      <span data-slot="thread-model-name" className="inline-flex items-center whitespace-nowrap">
        <span className="font-medium text-foreground">{parts.name}</span>
        {showProviderInBar && parts.provider ? (
          <span data-slot="thread-model-provider" className="whitespace-pre text-muted-foreground">{" · "}{parts.provider}</span>
        ) : null}
      </span>
      <ChevronDown className="size-3 shrink-0 opacity-70" aria-hidden />
    </button>
  );

  const effortTriggerButton = showEffortInBar ? (
    <button
      ref={effortTriggerRef}
      type="button"
      data-slot="thread-model-effort"
      aria-label={`Reasoning effort and service tier: ${fullLabel}`}
      onClick={isMobile ? () => openEffortPicker(true) : undefined}
      className={cn(
        "hit relative flex h-7 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-2xs whitespace-nowrap text-muted-foreground transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        effortOpen && "bg-sel text-foreground"
      )}
    >
      <span data-slot="thread-model-settings" className="inline-flex items-center whitespace-nowrap">
        <RunsAt state={state} />
      </span>
      <ChevronDown className="size-3 shrink-0 opacity-70" aria-hidden />
    </button>
  ) : null;

  const isComposingKey = (event: { isComposing?: boolean; keyCode?: number }) =>
    searchComposingRef.current || Boolean(event.isComposing) || event.keyCode === 229;

  const handlePickerEscapeKeyDown = (event: KeyboardEvent) => {
    if (isComposingKey(event)) {
      event.preventDefault();
    }
  };

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(event.nativeEvent)) return;
    if (event.key === "ArrowDown") {
      const container = event.currentTarget.closest('[data-slot="model-picker-surface"]');
      const firstChoice = container?.querySelector<HTMLElement>('[role="menuitemradio"]');
      if (firstChoice) {
        event.preventDefault();
        firstChoice.focus();
      }
      return;
    }
    if (event.key === "Enter" && searchTokens.length > 0) {
      event.preventDefault();
      if (searchHits.length > 0) {
        pickModel(searchHits[0]!.model.ref, !isMobile);
      } else if (defaultMatchesSearch) {
        pickModel(null, !isMobile);
      }
    }
  };

  const renderModelChoiceRow = (entry: FlatModelChoice, options: { showProviderBadge: boolean; touch: boolean }) => {
    const checked = picked === entry.model.ref;
    const isPinned = pinned.has(entry.model.ref);
    const paused = pausedNote(entry.model);
    const showBadge = options.showProviderBadge || Boolean(entry.model.providerName && shared.has(shortModelName(entry.name)) && state.choices.length <= 1);
    return (
      <div
        key={entry.model.ref}
        ref={checked ? selectedRef : undefined}
        className={cn(
          "group flex items-center gap-1 rounded-md transition-colors",
          checked ? "bg-sel" : "hover:bg-sel/70"
        )}
      >
        <button
          type="button"
          role="menuitemradio"
          aria-checked={checked}
          tabIndex={options.touch ? (checked ? 0 : -1) : 0}
          title={modelTooltip(entry.model)}
          onClick={() => pickModel(entry.model.ref, !options.touch)}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            options.touch ? "min-h-11 px-2 py-2 text-sm" : "min-h-8 pointer-coarse:min-h-11 px-2 py-1.5 text-xs"
          )}
        >
          <span className="flex size-4 shrink-0 items-center justify-center text-foreground" aria-hidden>
            {checked ? <Check className="size-3.5" /> : null}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate text-foreground">{entry.name}</span>
              {showBadge ? (
                <span
                  data-slot="model-provider-badge"
                  className="max-w-[45%] shrink-0 truncate rounded border border-border-soft bg-panel px-1.5 py-0.5 text-2xs text-muted-foreground"
                >
                  {entry.providerName}
                </span>
              ) : null}
            </span>
            {paused ? <span className="text-2xs text-faint">{paused}</span> : null}
          </span>
        </button>
        <button
          type="button"
          data-slot="model-pin-button"
          aria-label={isPinned ? `Unpin ${entry.name}` : `Pin ${entry.name}`}
          aria-pressed={isPinned}
          title={isPinned ? "Unpin model" : "Pin model"}
          onClick={(event) => {
            event.stopPropagation();
            togglePin(entry.model.ref);
          }}
          className={cn(
            "hit relative mr-1 flex shrink-0 items-center justify-center rounded-md transition-opacity focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            options.touch ? "size-9" : "size-6 pointer-coarse:size-8",
            isPinned
              ? "text-amber-500 opacity-100 hover:bg-sel"
              : "text-faint opacity-0 hover:bg-sel hover:text-foreground group-hover:opacity-100 pointer-coarse:opacity-70"
          )}
        >
          <Star className="size-3.5" fill={isPinned ? "currentColor" : "none"} aria-hidden />
        </button>
      </div>
    );
  };

  const renderDefaultRow = (touch: boolean) => {
    const checked = picked === "";
    const defaultTitle = !state.override && !state.stickyFallback && state.pausedFallback
      ? modelTooltip(state.pausedFallback)
      : modelTooltip(state.default);
    return (
      <button
        type="button"
        role="menuitemradio"
        aria-checked={checked}
        tabIndex={touch ? (checked ? 0 : -1) : 0}
        title={defaultTitle}
        onClick={() => pickModel(null, !touch)}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          touch ? "min-h-11 rounded-lg px-2 py-2 text-sm" : "min-h-8 pointer-coarse:min-h-11 border-b border-border-soft px-2.5 py-1.5 text-xs",
          checked ? "bg-sel" : "hover:bg-sel/70"
        )}
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-foreground" aria-hidden>
          {checked ? <Check className="size-3.5" /> : null}
        </span>
        <span className="shrink-0 font-medium text-foreground">Default</span>
        <span className="ml-auto flex min-w-0 items-center justify-end truncate text-right text-2xs text-faint">
          <DefaultNote parts={defaultParts} />
        </span>
      </button>
    );
  };

  const searchBar = (
    <div className="flex shrink-0 items-center gap-2 border-b border-border-soft px-2.5 py-2">
      <Search className="size-3.5 shrink-0 text-faint" aria-hidden />
      <input
        ref={searchInputRef}
        type="search"
        data-slot="model-picker-search"
        aria-label="Search models or providers"
        placeholder="Search models or providers…"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onCompositionStart={() => { searchComposingRef.current = true; }}
        onCompositionEnd={() => { searchComposingRef.current = false; }}
        onKeyDown={onSearchKeyDown}
        className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
      />
      {query ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => { setQuery(""); searchInputRef.current?.focus(); }}
          className="hit relative flex size-6 shrink-0 items-center justify-center rounded text-faint hover:bg-sel hover:text-foreground"
        >
          <X className="size-3" aria-hidden />
        </button>
      ) : null}
    </div>
  );

  // Offscreen sizing mirror — shares exact text/padding classes so ResizeObserver
  // computes true pixel widths for L0 -> L4 without layout jitter.
  const sizingMirror = (
    <div
      aria-hidden
      className="pointer-events-none invisible fixed -left-[9999px] -top-[9999px] flex items-center whitespace-nowrap"
    >
      <span ref={mNameRef} className="inline-flex h-7 items-center gap-0.5 px-1.5 text-2xs font-medium">
        {parts.name}
        <ChevronDown className="size-3 shrink-0" />
      </span>
      <span ref={mProvRef} className="text-2xs whitespace-pre">
        {parts.provider ? ` · ${parts.provider}` : ""}
      </span>
      <span ref={mEffortRef} className="inline-flex items-center gap-1">
        <span className="mx-0.5 h-3.5 w-px" />
        <span className="inline-flex h-7 items-center gap-0.5 px-1.5 text-2xs">
          <RunsAt state={state} />
          <ChevronDown className="size-3 shrink-0" />
        </span>
      </span>
      <span ref={mQuotaFullRef} className="inline-flex h-6 items-center gap-1.5 rounded-full border px-2 text-2xs tabular-nums">
        <span className="size-1.5 rounded-full" />
        <span>{showQuotaPill ? <AcpQuotaPillText providerName={activeProviderId} compact={false} /> : null}</span>
      </span>
      <span ref={mQuotaCompactRef} className="inline-flex h-6 items-center gap-1.5 rounded-full border px-2 text-2xs tabular-nums">
        <span className="size-1.5 rounded-full" />
        <span>{showQuotaPill ? <AcpQuotaPillText providerName={activeProviderId} compact /> : null}</span>
      </span>
    </div>
  );

  const toolbarContent = isMobile ? (
    <>
      {modelTriggerButton}
      {showEffortInBar ? (
        <>
          <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-border-soft" />
          {effortTriggerButton}
        </>
      ) : null}
      {showQuotaPill ? <AcpQuotaToolbarPill providerName={activeProviderId} displayName={activeModel?.providerName} compact={compactQuota} /> : null}
    </>
  ) : (
    <>
      <Popover open={modelOpen} onOpenChange={openModelPicker}>
        <PopoverTrigger asChild>{modelTriggerButton}</PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          collisionPadding={12}
          data-slot="model-picker-surface"
          onEscapeKeyDown={handlePickerEscapeKeyDown}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            searchInputRef.current?.focus();
          }}
          className="flex max-h-[min(32rem,var(--radix-popover-content-available-height))] w-[min(28.5rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-xl border-border-popover p-0 shadow-popover"
        >
          {searchBar}
          <div role="menu" aria-label={TITLE} onKeyDown={moveAmongChoices} className="flex min-h-0 flex-1 flex-col">
            {searchTokens.length === 0 ? <div className="shrink-0">{renderDefaultRow(false)}</div> : null}
            {searchTokens.length > 0 ? (
              <div className="flex max-h-72 min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
                {defaultMatchesSearch ? renderDefaultRow(false) : null}
                {searchHits.length > 0 ? (
                  searchHits.map((entry) => renderModelChoiceRow(entry, { showProviderBadge: true, touch: false }))
                ) : !defaultMatchesSearch ? (
                  <div className="px-3 py-6 text-center text-xs text-faint">No matching models.</div>
                ) : null}
              </div>
            ) : state.choices.length <= 1 ? (
              <div className="flex max-h-72 min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
                {currentGroup ? (
                  <>
                    <div className="flex items-center justify-between gap-2 px-2 py-1 text-2xs text-faint">
                      <span className="truncate font-medium text-muted-foreground">{currentGroup.providerName}</span>
                      {currentGroup.acpQuota ? <AcpQuotaMenuBadge providerName={groupKeyOf(currentGroup)} /> : <span>{currentGroup.models.length}</span>}
                    </div>
                    {flatModels.map((entry) => renderModelChoiceRow(entry, { showProviderBadge: false, touch: false }))}
                  </>
                ) : null}
              </div>
            ) : (
              <div className="grid h-72 max-h-full min-h-0 flex-1 grid-cols-[9.75rem_minmax(0,1fr)]">
                <div
                  data-slot="model-provider-rail"
                  className="flex flex-col gap-0.5 overflow-y-auto border-r border-border-soft bg-panel/50 p-1.5"
                >
                  <button
                    type="button"
                    data-slot="model-provider-tab"
                    data-provider-tab={PINNED_TAB}
                    aria-pressed={validTab === PINNED_TAB}
                    onClick={() => setActiveTab(PINNED_TAB)}
                    className={cn(
                      "flex min-h-8 pointer-coarse:min-h-11 w-full items-center justify-between gap-1.5 rounded-md px-1.5 py-1.5 text-left text-xs transition-colors",
                      validTab === PINNED_TAB ? "bg-sel font-medium text-foreground" : "text-muted-foreground hover:bg-sel/70 hover:text-foreground"
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="grid size-[18px] shrink-0 place-items-center rounded-[5px] border border-amber-500/35 bg-amber-500/10 text-amber-500" aria-hidden>
                        <Star className="size-2.5" fill="currentColor" />
                      </span>
                      <span className="truncate">Pinned</span>
                    </span>
                    <span className="shrink-0 text-2xs tabular-nums text-faint">{pinnedModels.length}</span>
                  </button>
                  <div className="mx-1 my-1 h-px shrink-0 bg-border-soft" aria-hidden />
                  {state.choices.map((group) => {
                    const gk = groupKeyOf(group);
                    const isSelectedTab = validTab === gk;
                    const hasActiveModel = group.models.some((m) => m.ref === (picked || state.default.ref));
                    return (
                      <button
                        key={gk}
                        type="button"
                        data-slot="model-provider-tab"
                        data-provider-tab={gk}
                        aria-pressed={isSelectedTab}
                        onClick={() => setActiveTab(gk)}
                        className={cn(
                          "flex min-h-8 pointer-coarse:min-h-11 w-full items-center justify-between gap-1.5 rounded-md px-1.5 py-1.5 text-left text-xs transition-colors",
                          isSelectedTab ? "bg-sel font-medium text-foreground" : "text-muted-foreground hover:bg-sel/70 hover:text-foreground"
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <ProviderMark letter={providerLetter(group.providerName)} size="sm" />
                          <span className="truncate">{group.providerName}</span>
                          {hasActiveModel && !isSelectedTab ? (
                            <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
                          ) : null}
                        </span>
                        {group.acpQuota ? (
                          <AcpQuotaRailText providerName={gk} />
                        ) : (
                          <span className="shrink-0 text-2xs tabular-nums text-faint">{group.models.length}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
                <div className="flex min-w-0 flex-col gap-0.5 overflow-y-auto p-1.5">
                  {validTab === PINNED_TAB ? (
                    <>
                      <div className="flex items-center justify-between gap-2 px-2 py-1 text-2xs text-faint">
                        <span>Pinned models</span>
                        <span>{pinnedModels.length}</span>
                      </div>
                      {pinnedModels.length > 0 ? (
                        pinnedModels.map((entry) => renderModelChoiceRow(entry, { showProviderBadge: true, touch: false }))
                      ) : (
                        <div className="px-3 py-8 text-center text-xs text-faint">
                          Star any model to pin it here.
                        </div>
                      )}
                    </>
                  ) : currentGroup ? (
                    <>
                      <div className="flex items-center justify-between gap-2 px-2 py-1 text-2xs text-faint">
                        <span className="truncate font-medium text-muted-foreground">{currentGroup.providerName}</span>
                        {currentGroup.acpQuota ? (
                          <AcpQuotaMenuBadge providerName={groupKeyOf(currentGroup)} />
                        ) : (
                          <span>{currentGroup.models.length}</span>
                        )}
                      </div>
                      {flatModels
                        .filter((entry) => entry.groupKey === groupKeyOf(currentGroup))
                        .map((entry) => renderModelChoiceRow(entry, { showProviderBadge: false, touch: false }))}
                    </>
                  ) : null}
                </div>
              </div>
            )}
          </div>
          {showDockedSettings ? (
            <div className="shrink-0 border-t border-border-soft">
              <ThreadModelSettingsPanel state={state} onChange={changeSettings} compact />
            </div>
          ) : null}
        </PopoverContent>
      </Popover>

      {showEffortInBar ? (
        <>
          <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-border-soft" />
          <Popover open={effortOpen && showEffortInBar} onOpenChange={openEffortPicker}>
            <PopoverTrigger asChild>{effortTriggerButton}</PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              collisionPadding={12}
              data-slot="effort-picker-surface"
              onCloseAutoFocus={(event) => {
                if (fitLevel >= 2) {
                  event.preventDefault();
                  triggerRef.current?.focus();
                }
              }}
              className="w-[272px] rounded-xl border-border-popover p-1.5 shadow-popover"
            >
              <ThreadModelSettingsPanel state={state} onChange={changeSettings} />
            </PopoverContent>
          </Popover>
        </>
      ) : null}

      {showQuotaPill ? <AcpQuotaToolbarPill providerName={activeProviderId} displayName={activeModel?.providerName} compact={compactQuota} /> : null}
    </>
  );

  return (
    <>
      {sizingMirror}
      <div
        ref={slotRef}
        data-slot="thread-model-slot"
        data-fit-level={fitLevel}
        className={cn(
          "relative flex min-w-0 flex-1 items-center",
          // Preserve vertical touch reach (.hit) when no scroll is needed; when
          // scrolling (L4 or an open effort trigger kept mounted past L2), pad
          // vertically with matching negative margin so .hit is never clipped.
          scrollActive ? "-my-2 overflow-hidden py-2" : "overflow-visible"
        )}
      >
        <div
          ref={scrollRef}
          onWheel={(event) => {
            if (!scrollActive) return;
            const el = scrollRef.current;
            if (!el || el.scrollWidth <= el.clientWidth) return;
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
              event.preventDefault();
              el.scrollLeft += event.deltaY;
            }
          }}
          className={cn(
            "flex min-w-0 flex-nowrap items-center gap-1",
            // Keep vertical clearance inside the actual scroll container too:
            // overflow-x-auto computes overflow-y as auto, which would otherwise
            // clip the 44px .hit touch target to 28px.
            scrollActive && "-my-2 w-full overflow-x-auto py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          )}
        >
          {toolbarContent}
        </div>
        {scrollActive && fadeLeft ? (
          <span aria-hidden className="pointer-events-none absolute inset-y-2 left-0 w-5 bg-gradient-to-r from-panel to-transparent" />
        ) : null}
        {scrollActive && fadeRight ? (
          <span aria-hidden className="pointer-events-none absolute inset-y-2 right-0 w-5 bg-gradient-to-l from-panel to-transparent" />
        ) : null}
      </div>

      {isMobile ? (
        <>
          <BottomSheet
            open={modelOpen}
            onOpenChange={openModelPicker}
            onEscapeKeyDown={handlePickerEscapeKeyDown}
            slot="thread-model-sheet"
            fullOnly
            returnFocus={() => triggerRef.current}
            bodyClassName="flex flex-col p-0"
            header={
              <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-soft pl-4 pr-1.5">
                <BottomSheetTitle className="truncate text-xs font-medium text-foreground">{TITLE}</BottomSheetTitle>
                <BottomSheetClose
                  aria-label="Close"
                  className="flex size-11 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <X className="size-5" aria-hidden />
                </BottomSheetClose>
              </div>
            }
          >
            <div data-slot="model-picker-surface" className="flex min-h-0 flex-1 flex-col">
              {searchBar}
              {searchTokens.length === 0 && state.choices.length > 1 ? (
                <MobileProviderChips
                  choices={state.choices}
                  validTab={validTab}
                  pinnedCount={pinnedModels.length}
                  onSelect={setActiveTab}
                />
              ) : null}

              <div role="menu" aria-label={TITLE} onKeyDown={moveAmongChoices} className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-2">
                {searchTokens.length > 0 ? (
                  <>
                    {defaultMatchesSearch ? renderDefaultRow(true) : null}
                    {searchHits.length > 0 ? (
                      searchHits.map((entry) => renderModelChoiceRow(entry, { showProviderBadge: true, touch: true }))
                    ) : !defaultMatchesSearch ? (
                      <div className="px-3 py-8 text-center text-xs text-faint">No matching models.</div>
                    ) : null}
                  </>
                ) : (
                  <>
                    {renderDefaultRow(true)}
                    <div className="mx-2 my-1 h-px shrink-0 bg-border-soft" aria-hidden />
                    {state.choices.length > 1 && validTab === PINNED_TAB ? (
                      pinnedModels.length > 0 ? (
                        pinnedModels.map((entry) => renderModelChoiceRow(entry, { showProviderBadge: true, touch: true }))
                      ) : (
                        <div className="px-3 py-8 text-center text-xs text-faint">
                          Star any model to pin it here.
                        </div>
                      )
                    ) : currentGroup ? (
                      <>
                        <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-1 text-2xs font-semibold text-muted-foreground">
                          <span>{currentGroup.providerName}</span>
                          {currentGroup.acpQuota ? <AcpQuotaMenuBadge providerName={groupKeyOf(currentGroup)} /> : null}
                        </div>
                        {flatModels
                          .filter((entry) => entry.groupKey === groupKeyOf(currentGroup))
                          .map((entry) => renderModelChoiceRow(entry, { showProviderBadge: false, touch: true }))}
                      </>
                    ) : null}
                  </>
                )}
              </div>

              {!onFallback ? (
                <div className="shrink-0 border-t border-border bg-panel px-2.5 py-2.5">
                  <ThreadModelSettingsPanel state={state} onChange={changeSettings} className="p-0" />
                </div>
              ) : null}
            </div>
          </BottomSheet>

          <BottomSheet
            open={effortOpen && showEffortInBar}
            onOpenChange={openEffortPicker}
            slot="thread-model-effort-sheet"
            returnFocus={() => (fitLevel >= 2 ? triggerRef.current : effortTriggerRef.current)}
            bodyClassName="px-3 pb-4 pt-2"
            header={
              <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-soft pl-4 pr-1.5">
                <BottomSheetTitle className="truncate text-xs font-medium text-foreground">Reasoning effort and service tier</BottomSheetTitle>
                <BottomSheetClose
                  aria-label="Close"
                  className="flex size-11 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <X className="size-5" aria-hidden />
                </BottomSheetClose>
              </div>
            }
          >
            <ThreadModelSettingsPanel state={state} onChange={changeSettings} />
          </BottomSheet>
        </>
      ) : null}
    </>
  );
}

/** The arrows, Home and End move focus among a picker's model choices. */
function moveAmongChoices(event: React.KeyboardEvent<HTMLElement>): void {
  const choices = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  if (choices.length === 0) return;
  const at = choices.indexOf(document.activeElement as HTMLElement);
  const last = choices.length - 1;
  const next = event.key === "ArrowDown" ? (at + 1) % choices.length
    : event.key === "ArrowUp" ? (at <= 0 ? last : at - 1)
    : event.key === "Home" ? 0
    : event.key === "End" ? last
    : -1;
  if (next < 0) return;
  event.preventDefault();
  choices[next]?.focus();
}

function DefaultNote({ parts }: { parts: { name: string; provider: string | null; paused: string | null } }) {
  return (
    <>
      <span className="min-w-0 truncate">{parts.name}</span>
      {parts.provider ? (
        <span data-slot="default-model-provider" className="max-w-full shrink-0 truncate whitespace-pre text-muted-foreground">{" · "}{parts.provider}</span>
      ) : null}
      {parts.paused ? <span className="shrink-0 whitespace-pre">{" · "}{parts.paused}</span> : null}
    </>
  );
}
