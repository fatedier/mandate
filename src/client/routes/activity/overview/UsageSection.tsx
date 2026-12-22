import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useSearchParams } from "react-router";
import type { ActivityDailyDto, ActivitySummaryResponse } from "@shared/api-contracts";
import { NavButton } from "@/components/NavButton";
import { formatCalendarDay } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  cacheHitRate,
  formatCount,
  formatModelScope,
  formatShare,
  formatTokenCount,
  hasReportedOutput,
  modelLogsParams,
  shortModelName,
  summarizeDailyTotals
} from "../activity-model";
import { LEDGER_COPY, oneDayOf, showAll } from "../ledger-copy";
import { formatUsd, isIncludedOnlySpend, spendLine, spendValue, zeroSpendFallback } from "../money";
import { logsQuery } from "../useActivityFilters";
import { formatWindow, type SummaryModelFilter } from "../useActivitySummary";
import { UsageChart, type UsageChartMetric, type UsageDay } from "./UsageChart";

/**
 * Top Overview section: 5-KPI usage strip (input tokens, output tokens, cache
 * hit with subtle cache-expiry jump, spend / Included, calls) above a daily
 * stacked bar chart toggled between Tokens (default) and Spend.
 */
export function UsageSection({
  data,
  daily,
  figures = data,
  day = null,
  modelFilter = null,
  metric,
  onMetricChange,
  pending = false,
  onPickDay = () => {}
}: {
  data: ActivitySummaryResponse;
  daily: ActivityDailyDto[];
  figures?: ActivitySummaryResponse;
  day?: string | null;
  modelFilter?: SummaryModelFilter | null;
  metric: UsageChartMetric;
  onMetricChange: (next: UsageChartMetric) => void;
  pending?: boolean;
  onPickDay?: (day: string | null) => void;
}) {
  const [searchParams] = useSearchParams();
  const totals = summarizeDailyTotals(figures.daily);
  const cacheDenom = totals.cacheReportedInputTokens;
  const cacheUnreported = cacheDenom === 0 && totals.inputTokens > 0;
  const freshInput = Math.max(0, cacheDenom - totals.cacheReadTokens);
  const failedRate = totals.calls ? (totals.failed / totals.calls) * 100 : 0;
  const cached = cacheDenom > 0 ? cacheHitRate(cacheDenom, totals.cacheReadTokens) : null;
  const outputReported = hasReportedOutput(totals);
  const includedOnly = isIncludedOnlySpend(figures.spend);
  const chartZeroSpendLabel = zeroSpendFallback(data.spend);
  const chartHasSpend = data.spend.pricedCalls > 0;
  const effectiveMetric: UsageChartMetric = metric === "spend" && !chartHasSpend ? "tokens" : metric;
  const estimated = figures.spend.estimated;

  const expiredRow = figures.ledger.cache.rows.find((row) => row.kind === "expired") ?? null;
  const modelParams = modelLogsParams(modelFilter);
  const expiredHref = `/activity?${logsQuery(searchParams, {
    ...modelParams,
    ...(day ? { day } : {}),
    view: "expired"
  })}`;

  const byDate = new Map(data.ledger.days.map((d) => [d.date, d]));
  const usageDays: UsageDay[] = daily.map((d) => {
    const ledgerDay = byDate.get(d.date);
    return {
      date: d.date,
      calls: d.calls,
      failed: d.failed,
      inputTokens: d.inputTokens,
      outputTokens: d.outputTokens,
      cacheReadTokens: d.cacheReadTokens,
      cacheReportedInputTokens: d.cacheReportedInputTokens,
      outputReportedCalls: d.outputReportedCalls,
      freshInputTokens: Math.max(0, d.inputTokens - d.cacheReadTokens),
      spendMicros: ledgerDay?.spendMicros ?? 0,
      expiredExtraMicros: ledgerDay?.expiredExtraMicros ?? 0,
      expiredCalls: ledgerDay?.expiredCalls ?? 0,
      expiredRewrittenTokens: ledgerDay?.expiredRewrittenTokens ?? 0
    };
  });

  const window = formatWindow(data.days);
  const rangeMeta = day
    ? oneDayOf(window)
    : daily.length > 0
      ? `${formatCalendarDay(daily[0]!.date)} → ${formatCalendarDay(daily[daily.length - 1]!.date)}`
      : `last ${window}`;
  const scopeLabel = modelFilter ? shortModelName(modelFilter.model) : "All models";
  const pickOrLetGo = (date: string) => onPickDay(date === day ? null : date);

  const spendSub = includedOnly
    ? "Plan subscription"
    : spendLine(figures.spend) || (day ? "selected day" : `last ${window}`);

  const metricToggle = (
    <div
      role="group"
      aria-label="Chart metric"
      data-slot="activity-metric-toggle"
      className="flex shrink-0 items-center gap-0.5 rounded-md border border-border-soft p-0.5"
    >
      <button
        type="button"
        aria-pressed={effectiveMetric === "tokens"}
        onClick={() => onMetricChange("tokens")}
        className={cn(
          "hit relative inline-flex h-6 items-center justify-center rounded px-2 text-2xs transition-colors pointer-coarse:min-w-9",
          effectiveMetric === "tokens"
            ? "bg-sel font-semibold text-foreground"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        Tokens
      </button>
      <button
        type="button"
        aria-pressed={effectiveMetric === "spend"}
        disabled={!chartHasSpend}
        title={!chartHasSpend ? "No priced calls in this view" : undefined}
        onClick={() => onMetricChange("spend")}
        className={cn(
          "hit relative inline-flex h-6 items-center justify-center rounded px-2 text-2xs transition-colors pointer-coarse:min-w-9 disabled:cursor-not-allowed disabled:opacity-40",
          effectiveMetric === "spend"
            ? "bg-sel font-semibold text-foreground"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        Spend
      </button>
    </div>
  );

  return (
    <section className="@container flex min-w-0 flex-col gap-1.5">
      <div
        data-slot="section-header"
        className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 @min-[34rem]:flex @min-[34rem]:h-8 @min-[34rem]:flex-nowrap"
      >
        <div className="flex h-8 min-w-0 items-center gap-2 @min-[34rem]:contents">
          <span data-slot="section-title" className="min-w-0 truncate whitespace-nowrap text-xs font-semibold text-foreground @min-[34rem]:order-1">
            {modelFilter ? (
              <span className="block truncate font-mono" title={formatModelScope(modelFilter.providerName ?? modelFilter.provider, modelFilter.model)}>
                {shortModelName(modelFilter.model)}
              </span>
            ) : "Usage"}
          </span>
          <span data-slot="section-meta" className="num min-w-0 truncate text-2xs text-faint @max-[34rem]:hidden @min-[34rem]:order-2">
            {rangeMeta}
          </span>
        </div>
        <span className="hidden @min-[34rem]:order-3 @min-[34rem]:block @min-[34rem]:flex-1" />
        <div className="flex h-8 shrink-0 items-center @min-[34rem]:order-5">
          {metricToggle}
        </div>
        {day && (
          <div className="col-span-2 flex items-center justify-between gap-2 @min-[34rem]:order-4 @min-[34rem]:col-auto @min-[34rem]:h-8">
            <span className="text-2xs text-faint @min-[34rem]:hidden">{oneDayOf(window)}</span>
            <DayChip day={day} dates={data.dates} window={window} onPickDay={onPickDay} />
          </div>
        )}
      </div>
      <div data-slot="section-panel" className="overflow-hidden rounded-lg border border-border-soft bg-panel">
      <div
        data-slot="activity-totals"
        className={cn(
          "grid grid-cols-2 items-start gap-x-4 gap-y-3 px-3.5 pt-3.5 pb-1 transition-opacity @min-[28rem]:grid-cols-3 @min-[28rem]:gap-y-3.5 @min-[50rem]:flex @min-[50rem]:flex-wrap @min-[50rem]:gap-x-7 @min-[50rem]:gap-y-3",
          pending && "opacity-50"
        )}
      >
        <Total
          value={formatTokenCount(totals.inputTokens)}
          label="input tokens"
          detail={
            cacheUnreported
              ? "cache unreported"
              : `${formatTokenCount(freshInput)} fresh · ${formatTokenCount(totals.cacheReadTokens)} cached`
          }
        />
        <Total
          value={outputReported ? formatTokenCount(totals.outputTokens) : "—"}
          label="output tokens"
        />
        <Total
          value={formatShare(cached)}
          label="cache hit"
          detailNode={
            expiredRow && expiredRow.calls > 0 ? (
              <NavButton
                to={expiredHref}
                data-slot="activity-expired-link"
                title="Open cache-expired calls in Logs"
                className="hit relative mt-0.5 inline-flex items-center gap-0.5 text-2xs font-medium leading-snug text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                {figures.spend.pricedCalls > 0 && expiredRow.pricedCalls > 0
                  ? `${formatUsd(expiredRow.extraMicros, estimated)} expired · ${formatCount(expiredRow.calls)} ${expiredRow.calls === 1 ? "call" : "calls"} →`
                  : `${formatCount(expiredRow.calls)} expired · ${formatTokenCount(expiredRow.rewrittenTokens)} tok →`}
              </NavButton>
            ) : (
              <div data-slot="activity-total-detail" className="mt-0.5 text-2xs leading-snug text-faint">
                no cache expiry
              </div>
            )
          }
        />
        <Total
          value={spendValue(figures.spend)}
          label="spend"
          detail={spendSub}
        />
        <Total
          value={formatCount(totals.calls)}
          label="calls"
          detail={`${failedRate.toFixed(1)}% failed · ${formatCount(totals.failed)}`}
          tone={failedRate >= 5 ? "alert" : undefined}
        />
      </div>

      <div className="px-3.5 pt-2 pb-3">
        <UsageChart
          days={usageDays}
          metric={effectiveMetric}
          estimated={data.spend.estimated}
          zeroSpendLabel={chartZeroSpendLabel}
          scopeLabel={scopeLabel}
          picked={day}
          onPick={pickOrLetGo}
        />
      </div>
      </div>
    </section>
  );
}

/** The picked day, stepping controls, and the way back to the whole window. */
function DayChip({
  day,
  dates,
  window,
  onPickDay
}: {
  day: string;
  dates: readonly string[];
  window: string;
  onPickDay: (day: string | null) => void;
}) {
  const index = dates.indexOf(day);
  const earlier = index > 0 ? dates[index - 1] : undefined;
  const later = index >= 0 && index < dates.length - 1 ? dates[index + 1] : undefined;
  const control =
    "hit relative flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground disabled:opacity-35 disabled:hover:bg-transparent pointer-coarse:size-8";
  return (
    <span data-slot="activity-day-chip" className="num flex shrink-0 items-center rounded-full bg-sel text-2xs text-foreground">
      <button type="button" aria-label={LEDGER_COPY.previousDay} disabled={!earlier} onClick={() => earlier && onPickDay(earlier)} className={control}>
        <ChevronLeft className="size-3.5" aria-hidden />
      </button>
      <span className="px-0.5">{formatCalendarDay(day)}</span>
      <button type="button" aria-label={LEDGER_COPY.nextDay} disabled={!later} onClick={() => later && onPickDay(later)} className={control}>
        <ChevronRight className="size-3.5" aria-hidden />
      </button>
      <span className="mx-0.5 h-3.5 w-px bg-border-soft pointer-coarse:mx-2" aria-hidden />
      <button type="button" aria-label={showAll(window)} onClick={() => onPickDay(null)} className={cn(control, "mr-0.5")}>
        <X className="size-3" aria-hidden />
      </button>
    </span>
  );
}

function Total({
  value,
  label,
  tone,
  detail,
  detailNode
}: {
  value: string;
  label: string;
  tone?: "alert";
  detail?: string;
  detailNode?: React.ReactNode;
}) {
  return (
    <div data-slot="activity-total" className="min-w-0">
      <div className={cn("num text-xl font-semibold leading-none", tone === "alert" && "text-destructive")}>{value}</div>
      <div className="mt-1 text-2xs text-faint">{label}</div>
      {detailNode ?? (detail ? (
        <div
          data-slot="activity-total-detail"
          className="mt-0.5 text-2xs leading-snug text-faint @min-[50rem]:truncate"
        >
          {detail}
        </div>
      ) : null)}
    </div>
  );
}
