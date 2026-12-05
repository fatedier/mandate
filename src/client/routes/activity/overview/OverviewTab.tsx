import { useState, type ReactNode } from "react";
import type { ActivitySummaryResponse } from "@shared/api-contracts";
import { Section } from "@/components/Section";
import { InlineError } from "@/components/ViewState";
import { cn } from "@/lib/utils";
import { dailyForDates, formatModelScope, summarizeDailyTotals } from "../activity-model";
import { ActivitySkeleton } from "../ActivitySkeleton";
import { estimateFootnote } from "../ledger-copy";
import { zeroSpendFallback } from "../money";
import { formatWindow, type SummaryModelFilter } from "../useActivitySummary";
import { AgentsSection } from "./AgentsSection";
import { ModelDailySection } from "./ModelDailySection";
import { ModelsSection } from "./ModelsSection";
import { SealPauseNotes } from "./SealPauseNotes";
import type { UsageChartMetric } from "./UsageChart";
import { UsageSection } from "./UsageSection";

/**
 * Activity Overview: three focused sections over one rolling window (or a
 * picked single day), scoped either to all models or to one provider + model:
 * 1. Usage (5-KPI strip with compact cache-expiry jump + Tokens/Spend daily chart)
 * 2. Models table (under All models) or Daily usage table (under one model)
 * 3. By agent (Tokens, Share with amber expired slice, Spend, Expired, Calls)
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
  const [metric, setMetric] = useState<UsageChartMetric>("tokens");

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
            <span className="block truncate font-mono" title={formatModelScope(renderedFilter.provider, renderedFilter.model)}>
              {formatModelScope(renderedFilter.provider, renderedFilter.model)}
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

      <div
        data-slot={dayPending ? "activity-day-pending" : modelPending ? "activity-model-pending" : undefined}
        className={cn("flex flex-col gap-6 transition-opacity", pending && "opacity-50")}
      >
        {renderedFilter ? (
          <ModelDailySection
            daily={daily}
            ledgerDays={data.ledger.days}
            modelFilter={renderedFilter}
            windowDays={data.days}
            estimated={data.spend.estimated}
            zeroSpendLabel={zeroSpendLabel}
            pickedDay={day}
          />
        ) : (
          <ModelsSection
            groups={shown.groups}
            day={day}
            windowDays={data.days}
            onSelectModel={(next) => onSelectModel(next)}
          />
        )}

        <AgentsSection
          ledger={shown.ledger}
          estimated={estimated}
          day={day}
          modelFilter={renderedFilter}
        />
      </div>

      {estimated && shown.ledger.priceDataDate && (
        <p className="text-2xs text-faint">{estimateFootnote(shown.ledger.priceDataDate)}</p>
      )}
    </div>
  );
}
