import { useCallback, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import type { ActivitySummaryResponse } from "@shared/api-contracts";
import { PillTabs } from "@/components/PillTabs";
import { Section, SectionLink } from "@/components/Section";
import { InlineError } from "@/components/ViewState";
import { readEnum, withParam } from "@/lib/url-params";
import { cn } from "@/lib/utils";
import { dailyForDates, formatModelScope, modelLogsParams, shortModelName, summarizeDailyTotals } from "../activity-model";
import { ActivitySkeleton } from "../ActivitySkeleton";
import { estimateFootnote, LEDGER_COPY } from "../ledger-copy";
import { zeroSpendFallback } from "../money";
import { logsQuery } from "../useActivityFilters";
import { formatWindow, type SummaryModelFilter } from "../useActivitySummary";
import { AgentsSection } from "./AgentsSection";
import { ModelDailySection } from "./ModelDailySection";
import { ModelsSection } from "./ModelsSection";
import { SealPauseNotes } from "./SealPauseNotes";
import type { UsageChartMetric } from "./UsageChart";
import { UsageSection } from "./UsageSection";

const BREAKDOWN_TABS = ["primary", "agents"] as const;
type BreakdownTab = (typeof BREAKDOWN_TABS)[number];

/**
 * Activity Overview: Usage (5-KPI strip + Tokens/Spend daily chart) above a
 * tabbed breakdown switching between Models (or Daily usage under a single
 * model) and By agent without stacking long tables vertically.
 */
export function OverviewTab({
  data,
  loading,
  day = null,
  windowDays = data?.days ?? null,
  modelFilter = null,
  dayData = null,
  dayError = "",
  onRetryDay = () => {},
  onPickDay = () => {},
  onSelectModel = () => {},
  afterUsage
}: {
  data: ActivitySummaryResponse | null;
  loading: boolean;
  day?: string | null;
  /** The window the reader chose: the answers in hand may still be an earlier one's. */
  windowDays?: number | null;
  modelFilter?: SummaryModelFilter | null;
  dayData?: ActivitySummaryResponse | null;
  dayError?: string;
  onRetryDay?: () => void;
  onPickDay?: (day: string | null) => void;
  onSelectModel?: (filter: SummaryModelFilter | null) => void;
  afterUsage?: ReactNode;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [metric, setMetric] = useState<UsageChartMetric>("tokens");
  const requestedBreakdown = readEnum<BreakdownTab>(searchParams, "breakdown", BREAKDOWN_TABS, "primary");

  const setBreakdown = useCallback(
    (next: BreakdownTab) => {
      setSearchParams((prev) => withParam(prev, "breakdown", next === "primary" ? null : next), {
        replace: true
      });
    },
    [setSearchParams]
  );

  if (!data) return loading ? <ActivitySkeleton /> : null;

  const sameModel = (a: SummaryModelFilter | null | undefined, b: SummaryModelFilter | null) =>
    (a?.provider ?? null) === (b?.provider ?? null) && (a?.model ?? null) === (b?.model ?? null);
  // Keep rendering the scope `data` actually belongs to while a newly selected
  // model's summary is in flight, rather than labelling All models' numbers (or
  // a prior empty model's response) under the newly requested scope.
  const renderedFilter = data.filter ?? null;
  const modelPending = !sameModel(renderedFilter, modelFilter);

  const totals = summarizeDailyTotals(data.daily);
  if (totals.calls === 0) {
    return (
      <div
        data-slot={modelPending ? "activity-model-pending" : undefined}
        className={cn("transition-opacity", modelPending && "opacity-50")}
      >
        <Section
          title={renderedFilter ? (
            <span className="block truncate font-mono" title={formatModelScope(renderedFilter.providerName ?? renderedFilter.provider, renderedFilter.model)}>
              {formatModelScope(renderedFilter.providerName ?? renderedFilter.provider, renderedFilter.model)}
            </span>
          ) : "Usage"}
          meta={`last ${formatWindow(data.days)}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3 text-2xs text-faint">
            <p>
              {renderedFilter
                ? `No LLM calls for this model in the last ${formatWindow(data.days)}.`
                : "No LLM calls in this window. Anything the agent runs shows up here."}
            </p>
            {renderedFilter && (
              <button
                type="button"
                onClick={() => onSelectModel(null)}
                className="hit relative rounded-md border border-border-soft bg-background px-2 py-1 text-2xs font-medium text-foreground hover:bg-sel"
              >
                Show all models
              </button>
            )}
          </div>
          {/* A paused cache seal outlives the window's calls. */}
          <SealPauseNotes pauses={data.cacheSeal?.paused ?? []} modelFilter={renderedFilter} />
        </Section>
        {afterUsage ? <div className="mt-6">{afterUsage}</div> : null}
      </div>
    );
  }

  const daily = dailyForDates(data.daily, data.dates);
  const shown = day && dayData && sameModel(dayData.filter ?? null, renderedFilter) ? dayData : data;
  const dayPending = day !== null && (dayData?.day !== day || dayData.days !== windowDays || !sameModel(dayData.filter ?? null, renderedFilter));
  const pending = modelPending || dayPending;
  const estimated = shown.spend.estimated;
  const zeroSpendLabel = zeroSpendFallback(data.spend);

  const activeDailyCount = daily.filter((d) => d.calls > 0 || d.date === day).length;
  const primaryCount = renderedFilter ? activeDailyCount : shown.groups.length;
  const agentsCount = shown.ledger.agents.length;
  const hasPrimary = primaryCount > 0;
  const hasAgents = agentsCount > 0;
  const activeBreakdown: BreakdownTab =
    requestedBreakdown === "agents" && hasAgents
      ? "agents"
      : hasPrimary
        ? "primary"
        : "agents";

  const breakdownTabs = [
    ...(hasPrimary ? [{ id: "primary" as const, label: renderedFilter ? "Daily usage" : "Models", count: primaryCount }] : []),
    ...(hasAgents ? [{ id: "agents" as const, label: LEDGER_COPY.byAgent, count: agentsCount }] : [])
  ];

  const breakdownMeta = activeBreakdown === "agents"
    ? (renderedFilter ? shortModelName(renderedFilter.model) : "Across all models")
    : renderedFilter
      ? (
        <span className="font-mono">
          {formatModelScope(renderedFilter.providerName ?? renderedFilter.provider, renderedFilter.model)}
        </span>
      )
      : "Click a model to inspect its daily tokens";

  const logsHref = `/activity?${logsQuery(searchParams, {
    ...modelLogsParams(renderedFilter),
    ...(day ? { day } : {})
  })}`;

  return (
    <div className="flex flex-col gap-6">
      {day && dayError && (
        <InlineError detail={dayError} onRetry={onRetryDay}>Couldn't load this day.</InlineError>
      )}

      <UsageSection
        data={data}
        daily={daily}
        figures={shown}
        day={day}
        modelFilter={renderedFilter}
        metric={metric}
        onMetricChange={setMetric}
        pending={pending}
        onPickDay={onPickDay}
      />

      {afterUsage}

      {(hasPrimary || hasAgents) && (
        <section
          aria-label="Usage breakdown"
          data-slot={dayPending ? "activity-day-pending" : modelPending ? "activity-model-pending" : "activity-breakdown"}
          className={cn("@container flex min-w-0 flex-col gap-1.5 transition-opacity", pending && "opacity-50")}
        >
          <div data-slot="section-header" className="flex h-8 items-center gap-2">
            <div data-slot="activity-breakdown-tabs" className="min-w-0">
              <PillTabs
                items={breakdownTabs}
                value={activeBreakdown}
                onChange={setBreakdown}
                aria-label="Breakdown view"
                idPrefix="activity-breakdown"
              />
            </div>
            <span data-slot="section-meta" className="num min-w-0 truncate text-2xs text-faint @max-[40rem]:hidden">
              {breakdownMeta}
            </span>
            <span className="flex-1" />
            <SectionLink to={logsHref}>{LEDGER_COPY.openLogs}</SectionLink>
          </div>
          <div
            data-slot="section-panel"
            role="tabpanel"
            id={`activity-breakdown-panel-${activeBreakdown}`}
            aria-labelledby={`activity-breakdown-tab-${activeBreakdown}`}
            className="overflow-hidden rounded-lg border border-border-soft bg-panel"
          >
            {activeBreakdown === "agents" ? (
              <AgentsSection
                ledger={shown.ledger}
                estimated={estimated}
                day={day}
                modelFilter={renderedFilter}
                embedded
              />
            ) : renderedFilter ? (
              <ModelDailySection
                daily={daily}
                ledgerDays={data.ledger.days}
                modelFilter={renderedFilter}
                windowDays={data.days}
                estimated={data.spend.estimated}
                zeroSpendLabel={zeroSpendLabel}
                pickedDay={day}
                embedded
              />
            ) : (
              <ModelsSection
                groups={shown.groups}
                day={day}
                windowDays={data.days}
                onSelectModel={(next) => onSelectModel(next)}
                embedded
              />
            )}
          </div>
        </section>
      )}

      {estimated && shown.ledger.priceDataDate && (
        <p className="text-2xs text-faint">{estimateFootnote(shown.ledger.priceDataDate)}</p>
      )}
    </div>
  );
}
