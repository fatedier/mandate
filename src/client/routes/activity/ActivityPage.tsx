import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { LazyBoundary } from "@/components/LazyBoundary";
import { NavButton } from "@/components/NavButton";
import { PillTabs } from "@/components/PillTabs";
import { RefreshButton } from "@/components/RefreshButton";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useTabFade } from "@/hooks/useTabFade";
import { useAcpQuotaStore } from "@/store/acp-quotas";
import { SearchSelect, type SearchSelectOption } from "@/components/ui/search-select";
import { InlineError } from "@/components/ViewState";
import { useHasPaneHeaderTitleSlot } from "@/shell/pane-header-context";
import { PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { PaneHeaderTabs } from "@/shell/PaneHeaderTabs";
import { readEnum, readString, withParam } from "@/lib/url-params";
import { cn } from "@/lib/utils";
import { formatModelScope, modelLogsParams } from "./activity-model";
import { ActivityListSkeleton, ActivitySkeleton } from "./ActivitySkeleton";
import { usePausedModelsStore } from "./failover/usePausedModels";
import { collectQuotaAlerts } from "./quotas/quota-pools";

const FailoverTab = lazy(() => import("./failover/FailoverTab").then((m) => ({ default: m.FailoverTab })));
const LogsTab = lazy(() => import("./logs/LogsTab").then((m) => ({ default: m.LogsTab })));
const OverviewTab = lazy(() => import("./overview/OverviewTab").then((m) => ({ default: m.OverviewTab })));
const QuotasTab = lazy(() => import("./quotas/QuotasTab").then((m) => ({ default: m.QuotasTab })));
import { logsQuery } from "./useActivityFilters";
import {
  ACTIVITY_WINDOW_OPTIONS,
  DEFAULT_ACTIVITY_WINDOW_DAYS,
  useActivitySummary,
  type SummaryModelFilter
} from "./useActivitySummary";

const ACTIVITY_TABS = [
  { id: "overview", label: "Overview" },
  { id: "logs", label: "Logs" },
  { id: "failover", label: "Failover" },
  { id: "quotas", label: "Quotas" }
] as const;

type ActivityTab = (typeof ACTIVITY_TABS)[number]["id"];

const TAB_IDS = ACTIVITY_TABS.map((tab) => tab.id) as readonly ActivityTab[];

function encodeModelFilter(filter: SummaryModelFilter | null): string {
  return filter ? JSON.stringify([filter.provider, filter.model]) : "";
}

function decodeModelFilter(value: string): SummaryModelFilter | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed) || typeof parsed[1] !== "string" || !parsed[1]) return null;
    return {
      provider: typeof parsed[0] === "string" ? parsed[0] : null,
      model: parsed[1]
    };
  } catch {
    return null;
  }
}

/**
 * Two tabs over one window: Overview (usage trends, per-model daily breakdown,
 * and agent attribution) and Logs (paginated call stream and detail panel).
 *
 * The Overview summary lives up here so switching to Logs and back never
 * refetches a fresh summary; Logs mounts only while active.
 */
export function ActivityPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  // Overview is the landing tab (stale ?tab=breakdown falls back here).
  const tab = readEnum<ActivityTab>(searchParams, "tab", TAB_IDS, "overview");
  const windowDays = readWindowDays(searchParams);

  // Preserve explicit empty `?provider=` (legacy no-connection bucket) separately
  // from an absent `provider` param (wildcard across all connections for `model`).
  const rawProviderParam = searchParams.get("provider");
  const providerParam = rawProviderParam === null ? null : rawProviderParam.trim();
  const modelParam = readString(searchParams, "model");
  const selectedModel = useMemo<SummaryModelFilter | null>(
    () => (modelParam ? { provider: providerParam, model: modelParam } : null),
    [providerParam, modelParam]
  );

  const {
    data: summaryData,
    error: summaryError,
    loading: summaryLoading,
    refresh: refreshSummary
  } = useActivitySummary(tab === "overview" ? "model" : null, windowDays, null, selectedModel);

  // A day picked on the Overview: one of the dates its chart draws, or none.
  const dayParam = searchParams.get("day");
  const pickedDay = tab === "overview" && dayParam && summaryData?.dates.includes(dayParam) ? dayParam : null;
  const {
    data: dayData,
    error: dayError,
    refresh: refreshDay
  } = useActivitySummary(pickedDay ? "model" : null, windowDays, pickedDay, selectedModel);

  const [logsRefreshToken, setLogsRefreshToken] = useState(0);
  const [logsLoading, setLogsLoading] = useState(false);
  const [failoverRefreshToken, setFailoverRefreshToken] = useState(0);
  const [failoverLoading, setFailoverLoading] = useState(false);
  const pausedModels = usePausedModelsStore((s) => s.paused);
  const quotaProviderNames = useAcpQuotaStore((s) => s.providerNames);
  const quotaByProvider = useAcpQuotaStore((s) => s.byProvider);
  const quotaLoading = useAcpQuotaStore((s) => s.loading);
  const tabBarRef = useRef<HTMLDivElement>(null);
  useTabFade(tabBarRef, tab);
  const isMobile = useIsMobile();
  const hasTitleSlot = useHasPaneHeaderTitleSlot();
  const tabsInHeader = !isMobile && hasTitleSlot;

  useEffect(() => {
    void usePausedModelsStore.getState().refresh();
    void useAcpQuotaStore.getState().ensureLoaded();
  }, []);

  const pausedBadgeCount = pausedModels.length;
  const quotaAlerts = useMemo(
    () => collectQuotaAlerts(quotaProviderNames, quotaByProvider),
    [quotaProviderNames, quotaByProvider]
  );
  const quotaBadgeCount = quotaAlerts.length;
  const activityTabItems = useMemo(
    () => ACTIVITY_TABS.map((item) => {
      if (item.id === "failover" && pausedBadgeCount > 0) return { ...item, count: pausedBadgeCount };
      if (item.id === "quotas" && quotaBadgeCount > 0) return { ...item, count: quotaBadgeCount };
      return item;
    }),
    [pausedBadgeCount, quotaBadgeCount]
  );

  const setTab = useCallback(
    (next: ActivityTab) => {
      setSearchParams((prev) => withParam(prev, "tab", next === "overview" ? null : next), {
        replace: true
      });
    },
    [setSearchParams]
  );

  const setWindowDays = useCallback(
    (next: number) => {
      // A picked day is a day of the old window: a new window lets it go.
      setSearchParams(
        (prev) =>
          withParam(
            withParam(prev, "day", null),
            "days",
            next === DEFAULT_ACTIVITY_WINDOW_DAYS ? null : String(next)
          ),
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const pickDay = useCallback(
    (next: string | null) => {
      setSearchParams((prev) => withParam(prev, "day", next), { replace: true });
    },
    [setSearchParams]
  );

  const selectModel = useCallback(
    (next: SummaryModelFilter | null) => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          // Switching models resets a picked day so the model's full daily trend shows immediately.
          updated.delete("day");
          if (next) {
            if (next.provider !== null) updated.set("provider", next.provider);
            else updated.delete("provider");
            updated.set("model", next.model);
          } else {
            updated.delete("provider");
            updated.delete("model");
          }
          return updated;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const modelOptions = useMemo<SearchSelectOption[]>(() => {
    const known = summaryData?.models ?? [];
    const modelCounts = new Map<string, number>();
    for (const item of known) modelCounts.set(item.model, (modelCounts.get(item.model) ?? 0) + 1);
    const seen = new Set<string>();
    const displayNames = new Map<string, string>();
    for (const item of known) {
      if (item.provider && item.providerName) displayNames.set(item.provider, item.providerName);
    }
    const options: SearchSelectOption[] = [
      { value: "", label: known.length > 0 ? `All models (${known.length})` : "All models" }
    ];
    const labelFor = (provider: string | null, model: string, displayName?: string | null) => {
      if (provider) return formatModelScope(displayName || displayNames.get(provider) || provider, model);
      const multiple = (modelCounts.get(model) ?? 0) > 1;
      if (provider === "") return multiple ? `${model} (no connection)` : model;
      return multiple ? `${model} (all connections)` : model;
    };
    const push = (provider: string | null, model: string, displayName?: string | null) => {
      const value = encodeModelFilter({ provider, model });
      if (seen.has(value)) return;
      seen.add(value);
      options.push({ value, label: labelFor(provider, model, displayName) });
    };
    if (selectedModel) push(selectedModel.provider, selectedModel.model, summaryData?.filter?.providerName);
    // Each bucket in `summaryData.models` with `provider === null` is the legacy
    // missing-provider bucket, encoded as `provider: ""` rather than wildcard `null`.
    for (const item of known) push(item.provider ?? "", item.model, item.providerName);
    return options;
  }, [summaryData?.models, summaryData?.filter?.providerName, selectedModel]);

  const viewLogsHref = useMemo(() => {
    if (!selectedModel) return "";
    return `/activity?${logsQuery(searchParams, {
      ...modelLogsParams(selectedModel),
      ...(pickedDay ? { day: pickedDay, days: String(windowDays) } : {})
    })}`;
  }, [searchParams, selectedModel, pickedDay, windowDays]);

  const refreshActiveTab = useCallback(() => {
    if (tab === "logs") setLogsRefreshToken((token) => token + 1);
    else if (tab === "failover") setFailoverRefreshToken((token) => token + 1);
    else if (tab === "quotas") void useAcpQuotaStore.getState().refreshAll();
    else {
      void refreshSummary();
      if (pickedDay) void refreshDay();
      void useAcpQuotaStore.getState().refreshAll();
      void usePausedModelsStore.getState().refresh();
    }
  }, [tab, refreshSummary, pickedDay, refreshDay]);

  useEffect(() => {
    const onSettingsChanged = () => {
      if (tab === "logs") setLogsRefreshToken((token) => token + 1);
      else if (tab === "failover") setFailoverRefreshToken((token) => token + 1);
      else if (tab === "quotas") void useAcpQuotaStore.getState().ensureLoaded();
      else {
        void refreshSummary();
        if (pickedDay) void refreshDay();
        void usePausedModelsStore.getState().refresh();
        void useAcpQuotaStore.getState().ensureLoaded();
      }
    };
    window.addEventListener("mandate:settings-changed", onSettingsChanged);
    return () => window.removeEventListener("mandate:settings-changed", onSettingsChanged);
  }, [tab, refreshSummary, pickedDay, refreshDay]);

  const busy =
    tab === "overview"
      ? summaryLoading
      : tab === "logs"
        ? logsLoading
        : tab === "failover"
          ? failoverLoading
          : tab === "quotas"
            ? quotaLoading
            : false;

  return (
    <div
      data-slot="page-column"
      className={cn(
        "mx-auto flex w-full max-w-[1280px] flex-col px-4 pointer-coarse:pt-2 pb-6 md:px-8",
        tabsInHeader ? "gap-4 pt-2" : "gap-6 pt-1"
      )}
    >
      {tabsInHeader && (
        <PaneHeaderTitle>
          <PaneHeaderTabs
            title="Activity"
            items={activityTabItems}
            value={tab}
            onChange={setTab}
            aria-label="Activity views"
            idPrefix="activity"
          />
        </PaneHeaderTitle>
      )}
      <PaneHeaderActions>
        {tab !== "quotas" && (
          <div
            role="group"
            aria-label="Window"
            data-slot="activity-window"
            className="flex items-center gap-0.5 rounded-md border border-border-soft p-0.5"
          >
            {ACTIVITY_WINDOW_OPTIONS.map((option) => (
              <button
                key={option.days}
                type="button"
                aria-pressed={option.days === windowDays}
                aria-label={`Last ${option.label}`}
                onClick={() => setWindowDays(option.days)}
                className={cn(
                  "hit relative num inline-flex h-7 items-center justify-center rounded px-2 text-2xs transition-colors pointer-coarse:min-w-9",
                  option.days === windowDays
                    ? "bg-sel font-semibold text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {option.short}
              </button>
            ))}
          </div>
        )}
        <RefreshButton refreshing={busy} onRefresh={refreshActiveTab} size="icon-xs" />
      </PaneHeaderActions>

      {(!tabsInHeader || tab === "overview") && (
        <div
          ref={tabBarRef}
          className={cn(
            "flex flex-wrap items-center gap-2.5 pointer-coarse:gap-y-4",
            tabsInHeader ? "justify-end" : "justify-between"
          )}
        >
          {!tabsInHeader && (
            <PillTabs
              items={activityTabItems}
              value={tab}
              onChange={setTab}
              aria-label="Activity views"
              idPrefix="activity"
            />
          )}

          {tab === "overview" && (
            <div data-slot="activity-model-scope" className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full pointer-coarse:gap-x-3 pointer-coarse:gap-y-4">
              {selectedModel && (
                <button
                  type="button"
                  data-slot="activity-all-models-btn"
                  onClick={() => selectModel(null)}
                  className="hit relative inline-flex h-7 shrink-0 items-center rounded-md border border-border-soft bg-panel px-2 text-2xs text-muted-foreground transition-colors hover:border-border hover:text-foreground max-sm:h-8 max-sm:px-2.5"
                >
                  ← All models
                </button>
              )}
              <SearchSelect
                aria-label="Filter by model"
                value={encodeModelFilter(selectedModel)}
                options={modelOptions}
                searchPlaceholder="Search models…"
                onValueChange={(value) => selectModel(decodeModelFilter(value))}
                className="h-7 w-auto max-w-[min(22rem,calc(100vw-2rem))] border-border-soft px-2 font-mono text-2xs focus:border-ring focus:ring-ring/30 max-sm:h-8 max-sm:min-w-0 max-sm:max-w-none max-sm:flex-1"
                itemClassName="font-mono text-xs"
              />
              {selectedModel && (
                <NavButton
                  to={viewLogsHref}
                  data-slot="activity-view-model-logs"
                  className="hit relative inline-flex h-7 shrink-0 items-center px-1 text-2xs text-muted-foreground transition-colors hover:text-foreground max-sm:h-8 max-sm:px-2"
                >
                  View logs →
                </NavButton>
              )}
            </div>
          )}
        </div>
      )}

      {tab === "logs" ? (
        <div role="tabpanel" id="activity-panel-logs" aria-labelledby="activity-tab-logs">
          <LazyBoundary resetKey={tab} fallback={<ActivityListSkeleton />}>
            <LogsTab
              refreshToken={logsRefreshToken}
              windowDays={windowDays}
              onRetry={() => setLogsRefreshToken((token) => token + 1)}
              onLoadingChange={setLogsLoading}
            />
          </LazyBoundary>
        </div>
      ) : tab === "failover" ? (
        <div role="tabpanel" id="activity-panel-failover" aria-labelledby="activity-tab-failover">
          <LazyBoundary resetKey={tab} fallback={<ActivityListSkeleton />}>
            <FailoverTab
              windowDays={windowDays}
              refreshToken={failoverRefreshToken}
              onLoadingChange={setFailoverLoading}
            />
          </LazyBoundary>
        </div>
      ) : tab === "quotas" ? (
        <div role="tabpanel" id="activity-panel-quotas" aria-labelledby="activity-tab-quotas">
          <LazyBoundary resetKey={tab} fallback={<ActivityListSkeleton />}>
            <QuotasTab />
          </LazyBoundary>
        </div>
      ) : (
        <div role="tabpanel" id="activity-panel-overview" aria-labelledby="activity-tab-overview">
          {summaryError && (
            <InlineError className="mb-3" detail={summaryError} onRetry={() => void refreshSummary()}>
              {summaryData ? "Couldn't refresh activity. Showing the last loaded figures." : "Couldn't load activity."}
            </InlineError>
          )}
          <LazyBoundary resetKey={tab} fallback={<ActivitySkeleton />}>
            <OverviewTab
              data={summaryData}
              loading={summaryLoading}
              day={pickedDay}
              windowDays={windowDays}
              modelFilter={selectedModel}
              dayData={dayData}
              dayError={dayError}
              onRetryDay={() => void refreshDay()}
              onPickDay={pickDay}
              onSelectModel={selectModel}
            />
          </LazyBoundary>
        </div>
      )}
    </div>
  );
}

/** The window the url asks for, or the default. Only the spans the selector
 *  offers are honoured so a hand-typed `?days=53` cannot produce a state the
 *  control has no way to express. */
function readWindowDays(params: URLSearchParams): number {
  const raw = Number(params.get("days"));
  return ACTIVITY_WINDOW_OPTIONS.some((option) => option.days === raw)
    ? raw
    : DEFAULT_ACTIVITY_WINDOW_DAYS;
}
