import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { readerTimeZone } from "@/lib/time-zone";
import { InlineError, LoadingLine, StateAction, StateMessage } from "@/components/ViewState";
import { CallDetailPanel } from "../CallDetailPanel";
import { ActivityListSkeleton } from "../ActivitySkeleton";
import { useActivityData } from "../useActivityData";
import { useActivityFilters } from "../useActivityFilters";
import { buildModelOptions, buildPurposeOptions } from "./model-options";
import { useActivityFilterOptions } from "./use-filter-options";
import { LogListHeader, LogRow } from "./LogRow";
import { LogPresets } from "./LogPresets";
import {
  LogFilterBar,
  LogFilterMenu,
  type LogFilterStateProps
} from "./LogFilterControls";
import { cacheExpiryUnavailableText, PAID_ON_TOP, PRESETS, roleLabel } from "../ledger-copy";
import { formatUsd } from "../money";
import { formatWindow } from "../useActivitySummary";

/**
 * The stream, and the only surface on this page that pages.
 *
 * It owns its own query rather than taking it from the page: the Overview is
 * the landing tab, and a list fetch that ran whether or not anyone was looking
 * at the list is a request nobody asked for. Mounting this tab is what buys
 * the rows.
 */
interface LogsTabProps {
  /** Bumped by the page's Refresh button. */
  refreshToken: number;
  /** The page's window: the views that answer an Overview figure keep to it. */
  windowDays: number;
  /** Asks for the list again (the page's refresh). */
  onRetry: () => void;
  /** Reports loading/refreshing state to the page header's Refresh button. */
  onLoadingChange?: (loading: boolean) => void;
}

type TextFilters = {
  purpose: string | null;
  provider: string | null;
  model: string | null;
  q: string | null;
};

export function LogsTab({ refreshToken, windowDays, onRetry, onLoadingChange }: LogsTabProps) {
  const {
    statusFilter,
    purposeFilter,
    providerFilter,
    modelFilter,
    scopeTypeFilter,
    dayFilter,
    fallbackFilter,
    queryFilter,
    viewFilter,
    agentFilter,
    hasExplicitDays,
    queryFilters: linkFilters,
    filterKey: linkFilterKey,
    setStatusFilter,
    setPreset,
    setTextFilters,
    removeLinkFilter,
    clearFilters
  } = useActivityFilters();

  // Cache expired, Timers and an agent answer a figure the Overview counted
  // for the page's window, so they list that window with its totals heading.
  // Overview daily drill-downs carry an explicit `days=` param alongside `day=`
  // so a boundary day straddling `now - days` matches the Overview row, while a
  // standalone `/activity?tab=logs&day=YYYY-MM-DD` link queries the full day.
  const periodBound = viewFilter === "expired" || viewFilter === "timers" || agentFilter !== null;
  const windowBound = periodBound || (dayFilter !== null && hasExplicitDays);
  // The reader's zone is part of what the list is: their days are cut in it,
  // and a machine that moves to another zone reads the list again from the
  // top rather than paging on in a different day.
  const zone = readerTimeZone();
  const queryFilters = useMemo(
    () => ({ ...linkFilters, days: windowBound ? windowDays : null, tz: zone }),
    [linkFilters, windowBound, windowDays, zone]
  );
  const filterKey = `${linkFilterKey}|${windowBound ? windowDays : ""}|${zone}`;
  const {
    currentData,
    calls,
    error,
    paginationError,
    initialLoading,
    refreshing,
    loadingMore,
    hasMore,
    loadedAtMs,
    loadMore
  } = useActivityData({ filterKey, queryFilters, refreshToken });
  // Every model and purpose the log has, for its filters; the loaded rows
  // stand in until it answers.
  const known = useActivityFilterOptions(refreshToken);
  const [openCallId, setOpenCallId] = useState<string | null>(null);
  // Keep the card shell, presets, and filter controls mounted across filter
  // changes after the initial load so picking a model never unmounts the
  // filter menu or mobile BottomSheet mid-close.
  const [hasLoaded, setHasLoaded] = useState(() => Boolean(currentData));
  if (currentData && !hasLoaded) setHasLoaded(true);

  const logsLoading = initialLoading || refreshing;
  useEffect(() => {
    onLoadingChange?.(logsLoading);
  }, [logsLoading, onLoadingChange]);
  useEffect(() => () => { onLoadingChange?.(false); }, [onLoadingChange]);

  const textFilters: TextFilters = {
    purpose: purposeFilter,
    provider: providerFilter,
    model: modelFilter,
    q: queryFilter
  };
  const applyTextFilter = (patch: Partial<TextFilters>) => {
    setTextFilters({ ...textFilters, ...patch });
  };

  const purposeOptions = useMemo(
    () => buildPurposeOptions(calls, purposeFilter, known?.purposes),
    [calls, purposeFilter, known?.purposes]
  );
  const modelOptions = useMemo(
    () => buildModelOptions(calls, providerFilter, modelFilter, known?.models),
    [calls, providerFilter, modelFilter, known?.models]
  );

  const filterControlProps: LogFilterStateProps = {
    statusFilter,
    viewFilter,
    purposeFilter,
    providerFilter,
    modelFilter,
    queryFilter,
    scopeTypeFilter,
    dayFilter,
    fallbackFilter,
    agentFilter,
    purposeOptions,
    modelOptions,
    onStatusFilterChange: setStatusFilter,
    onPurposeFilterChange: (purpose) => applyTextFilter({ purpose }),
    onProviderModelFilterChange: (provider, model) => applyTextFilter({ provider, model }),
    onQueryFilterApply: (q) => applyTextFilter({ q }),
    onRemoveLinkFilter: removeLinkFilter,
    onClearAll: clearFilters
  };

  const hasAnyFilter =
    statusFilter !== "all" ||
    viewFilter !== null ||
    purposeFilter !== null ||
    providerFilter !== null ||
    modelFilter !== null ||
    queryFilter !== null ||
    scopeTypeFilter !== null ||
    dayFilter !== null ||
    fallbackFilter !== null ||
    agentFilter !== null;

  if (!currentData && !hasLoaded) {
    if (initialLoading) return <ActivityListSkeleton />;
    // A failure is said alone: "No data yet" beside it would claim the log
    // was read and found empty.
    if (error) {
      return <InlineError detail={error} onRetry={onRetry}>Couldn&apos;t load the log.</InlineError>;
    }
    return <ActivityListSkeleton />;
  }

  const missingData = !currentData;
  const loadingFiltered = missingData && (initialLoading || !error);

  return (
    <ErrorOr error={error} hasRows={!missingData} onRetry={onRetry}>
      {/* The container the row's narrow rules query. Sized by the card, not by
          the viewport: the assistant dock is resizable, so the width a row
          actually gets has no fixed relationship to the window. */}
      <section className="@container overflow-hidden rounded-lg border border-border-soft bg-panel">
        <header className="border-b border-border-soft">
          <div
            data-slot="logs-toolbar"
            className="flex flex-wrap items-center gap-2 px-3 py-2 pointer-coarse:py-2.5"
          >
            <LogPresets
              selected={viewFilter ?? (statusFilter === "failed" ? "failed" : "all")}
              onSelect={setPreset}
            />
            <div className="ml-auto flex shrink-0 items-center gap-2">
              {(refreshing || loadingFiltered) && (
                <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
              )}
              {(!missingData || loadingFiltered) && (
                <span className="num text-2xs text-chrome">
                  {loadingFiltered ? "Loading…" : `${calls.length} loaded`}
                </span>
              )}
              <LogFilterMenu {...filterControlProps} />
            </div>
          </div>

          {periodBound && (
            <div
              data-slot="logs-period-bar"
              className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border-soft bg-muted/20 px-3 py-1.5 text-xs"
            >
              <span className="font-medium text-foreground">
                {viewTitle(viewFilter, agentFilter)}
                <span className="num font-normal text-faint">
                  {` · last ${formatWindow(windowDays)}`}
                  {viewFilter === "expired" && currentData?.cacheExpiryUnavailable
                    ? " · Not tracked"
                    : currentData?.totals
                      ? ` · ${currentData.totals.calls.toLocaleString("en-US")} calls`
                      : ""}
                </span>
              </span>
              {viewFilter === "expired" &&
                !currentData?.cacheExpiryUnavailable &&
                currentData?.totals?.extraMicros != null && (
                  <span className="num text-2xs text-muted-foreground">
                    <span className="font-semibold text-amber">
                      {formatUsd(currentData.totals.extraMicros, true)}
                    </span>{" "}
                    {PAID_ON_TOP}
                  </span>
                )}
            </div>
          )}

          <LogFilterBar {...filterControlProps} />
        </header>

        {missingData ? (
          loadingFiltered ? (
            <div data-slot="logs-loading" className="flex min-h-[16rem] items-center justify-center px-4 py-8">
              <LoadingLine />
            </div>
          ) : null
        ) : calls.length === 0 ? (
          viewFilter === "expired" && currentData.cacheExpiryUnavailable ? (
            <div
              data-slot="cache-expiry-unavailable"
              className="flex flex-col items-center gap-2.5 px-4 py-6 text-center text-sm text-muted-foreground"
            >
              <p className="max-w-md">{cacheExpiryUnavailableText(currentData.cacheExpiryUnavailable.protocols)}</p>
              <button
                type="button"
                onClick={() => setPreset("no_cache_read")}
                className="hit relative inline-flex h-7 items-center rounded-md border border-border-soft bg-muted/60 px-2.5 text-xs font-medium text-foreground hover:border-border hover:bg-muted pointer-coarse:min-h-11"
              >
                Show calls with no cache read
              </button>
            </div>
          ) : (
            <div className="px-4 py-6">
              <StateMessage
                title="No matching calls."
                action={
                  hasAnyFilter ? (
                    <StateAction onClick={clearFilters}>Clear filters</StateAction>
                  ) : undefined
                }
              />
            </div>
          )
        ) : (
          <>
            <LogListHeader />
            <ul>
              {calls.map((call) => (
                <LogRow
                  key={call.id}
                  call={call}
                  nowMs={loadedAtMs}
                  selected={call.id === openCallId}
                  onOpen={setOpenCallId}
                />
              ))}
            </ul>
          </>
        )}

        {!missingData && (
          <FeedFooter
            hasMore={hasMore}
            loadingMore={loadingMore}
            failure={paginationError}
            onLoadMore={loadMore}
          />
        )}
      </section>
      <CallDetailPanel callId={openCallId} onClose={() => setOpenCallId(null)} />
    </ErrorOr>
  );
}

/** A period view's name: the preset's, else the agent's. */
function viewTitle(view: string | null, agent: string | null): string {
  const preset = PRESETS.find((p) => p.id === view && (view === "expired" || view === "timers"));
  return preset ? preset.label : agent ? roleLabel(agent) : "Recent calls";
}

/** The rows on screen, under a refresh that failed when one did: they are
 *  the last ones loaded. */
function ErrorOr({
  error,
  hasRows = true,
  onRetry,
  children
}: {
  error: string;
  hasRows?: boolean;
  onRetry: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
      {error && (
        <InlineError detail={error} onRetry={onRetry}>
          {hasRows ? "Couldn't refresh the log. Showing the last loaded calls." : "Couldn't load matching calls."}
        </InlineError>
      )}
      {children}
    </div>
  );
}

function FeedFooter({
  hasMore,
  loadingMore,
  failure,
  onLoadMore
}: {
  hasMore: boolean;
  loadingMore: boolean;
  /** Why the last page of older calls failed; empty when it didn't. */
  failure: string;
  onLoadMore: () => void;
}) {
  const failed = failure !== "";
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // Auto-trigger when the sentinel scrolls into view. The button below is
  // both a manual fallback and a visual hint that more data is reachable.
  useEffect(() => {
    if (!hasMore || loadingMore || failed) return undefined;
    const el = sentinelRef.current;
    if (!el) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadMore();
      },
      { rootMargin: "200px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, failed, onLoadMore]);

  if (!hasMore && !loadingMore) {
    return (
      <div className="border-t border-border-soft px-4 py-3 text-center text-2xs text-muted-foreground">
        No older calls.
      </div>
    );
  }

  // Failed: said here, where the next page would be, with its reason, and
  // not loaded again until asked.
  if (failed && !loadingMore) {
    return (
      <div className="border-t border-border-soft px-4 py-3 pointer-coarse:py-3.5">
        <InlineError detail={failure} onRetry={onLoadMore}>Couldn&apos;t load older calls.</InlineError>
      </div>
    );
  }

  return (
    <div
      ref={sentinelRef}
      // 14px above and below on a touch screen: the card clips, and the
      // button's touch area reaches 14px past it.
      className="flex items-center justify-center border-t border-border-soft px-4 py-3 pointer-coarse:py-3.5"
    >
      <button
        type="button"
        onClick={onLoadMore}
        disabled={loadingMore}
        className="hit relative inline-flex items-center gap-1.5 text-2xs text-muted-foreground hover:text-foreground disabled:opacity-50"
      >
        {loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
        <span>{loadingMore ? "Loading older…" : "Load older"}</span>
      </button>
    </div>
  );
}
