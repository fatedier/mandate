import { useState } from "react";
import { formatCalendarDay } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  cacheHitRate,
  formatCount,
  formatShare,
  formatTokenCount,
  hasReportedOutput,
  reportedCacheInput
} from "../activity-model";
import { formatUsd } from "../money";

export type UsageChartMetric = "tokens" | "spend";

export interface UsageDay {
  date: string;
  calls: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheReportedInputTokens?: number;
  outputReportedCalls?: number;
  freshInputTokens: number;
  spendMicros: number;
  expiredExtraMicros: number;
  expiredCalls: number;
  expiredRewrittenTokens: number;
}

/**
 * Daily usage bar chart in two modes:
 * - `tokens` (default): stacked bars of Cache read (base), Fresh input (middle),
 *   and Output (top).
 * - `spend`: stacked bars of Cache expired extra (amber base) and Rest of spend.
 *
 * Clicking any bar picks (or clears) that day. Hovering or focusing a bar shows
 * its floating breakdown card positioned inside the panel.
 */
export function UsageChart({
  days,
  metric,
  estimated,
  zeroSpendLabel = null,
  scopeLabel = "All models",
  picked = null,
  onPick = () => {}
}: {
  days: UsageDay[];
  metric: UsageChartMetric;
  estimated: boolean;
  /** Label shown instead of `$0.0000` on active zero-spend days when the scope
   *  has no priced calls (e.g. `"Included"`, `"Unpriced"`, or `"—"`). */
  zeroSpendLabel?: string | null;
  scopeLabel?: string;
  picked?: string | null;
  onPick?: (date: string) => void;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  if (days.length === 0) return null;

  const valueOf = (day: UsageDay) => (metric === "tokens" ? day.inputTokens + day.outputTokens : day.spendMicros);
  const peak = Math.max(1, ...days.map(valueOf));
  const peakIndex = days.findIndex((day) => valueOf(day) === peak);
  const sparse = days.length > 7;
  const last = days.length - 1;
  const active = hovered === null || days[hovered]?.date === picked ? null : days[hovered] ?? null;

  const formatBarValue = (value: number) =>
    value <= 0 ? "" : metric === "tokens" ? formatTokenCount(value) : formatUsd(value, estimated);

  return (
    <div className="@container relative" data-usage-chart={metric}>
      {/* Peak labels sit above the bars in the top padding band so bar heights
          stay strictly proportional to their daily values. */}
      <div
        className={cn(
          "relative flex h-48 items-end pt-5",
          days.length > 45 ? "gap-[2px]" : days.length > 14 ? "gap-1 @min-[40rem]:gap-1.5" : "gap-1.5 @min-[40rem]:gap-3"
        )}
        onMouseLeave={() => setHovered(null)}
      >
        <div className="pointer-events-none absolute inset-x-0 top-[25%] h-px bg-border-soft" aria-hidden />
        <div className="pointer-events-none absolute inset-x-0 top-[50%] h-px bg-border-soft" aria-hidden />
        <div className="pointer-events-none absolute inset-x-0 top-[75%] h-px bg-border-soft" aria-hidden />
        {days.map((day, index) => {
          const val = valueOf(day);
          const totalPct = (val / peak) * 100;
          const isPicked = day.date === picked;
          const isDimmed = picked !== null && !isPicked;
          const totalTokens = day.inputTokens + day.outputTokens;
          const ariaValue = metric === "tokens"
            ? `${formatTokenCount(totalTokens)} tokens`
            : formatUsd(day.spendMicros, estimated);

          let segments: React.ReactNode;
          if (metric === "tokens") {
            const outPct = totalTokens > 0 && day.outputTokens > 0 ? Math.max(2, (day.outputTokens / totalTokens) * 100) : 0;
            const freshPct = totalTokens > 0 ? Math.min(100 - outPct, (day.freshInputTokens / totalTokens) * 100) : 0;
            const cachePct = Math.max(0, 100 - outPct - freshPct);
            segments = (
              <div
                data-spend-bar
                data-usage-bar
                className="absolute inset-x-0 bottom-0 flex flex-col justify-end overflow-hidden rounded-t-[2px]"
                style={{ height: `${totalPct}%` }}
              >
                {outPct > 0 && <div data-bar-output className="bg-chart-1" style={{ height: `${outPct}%` }} />}
                {freshPct > 0 && <div data-bar-fresh className="bg-foreground/75" style={{ height: `${freshPct}%` }} />}
                {cachePct > 0 && <div data-bar-cached className="bg-foreground/20" style={{ height: `${cachePct}%` }} />}
              </div>
            );
          } else {
            const expiredShare = day.spendMicros > 0
              ? (Math.min(day.expiredExtraMicros, day.spendMicros) / day.spendMicros) * 100
              : 0;
            segments = (
              <div
                data-spend-bar
                data-usage-bar
                className="absolute inset-x-0 bottom-0 flex flex-col justify-end overflow-hidden rounded-t-[2px]"
                style={{ height: `${totalPct}%` }}
              >
                <div className="min-h-0 flex-1 bg-faint" />
                {expiredShare > 0 && <div data-spend-expired className="bg-amber" style={{ height: `${expiredShare}%` }} />}
              </div>
            );
          }

          return (
            <button
              type="button"
              key={day.date}
              data-spend-day={day.date}
              data-usage-day={day.date}
              aria-pressed={isPicked}
              aria-label={`${formatCalendarDay(day.date)}: ${ariaValue}`}
              onClick={() => onPick(day.date)}
              onMouseEnter={() => setHovered(index)}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered((current) => (current === index ? null : current))}
              className={cn(
                "relative h-full min-w-0 flex-1 cursor-pointer rounded-sm transition-opacity",
                (hovered === index || isPicked) && "bg-sel",
                isDimmed && "opacity-35"
              )}
            >
              {segments}
              <span
                data-spend-label
                className={cn(
                  "num pointer-events-none absolute text-2xs text-faint",
                  !sparse && (index === peakIndex
                    ? "whitespace-nowrap @min-[40rem]:inset-x-0 @min-[40rem]:truncate @min-[40rem]:text-center"
                    : "inset-x-0 hidden truncate text-center @min-[40rem]:block"),
                  sparse && (index === peakIndex ? "whitespace-nowrap" : "hidden"),
                  (sparse || index === peakIndex) && (
                    index === last
                      ? "right-0 text-right"
                      : index === 0
                        ? "left-0"
                        : "left-1/2 -translate-x-1/2"
                  )
                )}
                style={{ bottom: `calc(${totalPct}% + 2px)` }}
              >
                {formatBarValue(val)}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex justify-between pt-1 text-2xs text-faint">
        <span className="num">{formatCalendarDay(days[0]?.date ?? "")}</span>
        <span className="num">{formatCalendarDay(days[days.length - 1]?.date ?? "")}</span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 pt-2 text-2xs text-muted-foreground">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {metric === "tokens" ? (
            <>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-[2px] bg-foreground/75" aria-hidden />
                Fresh input
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-[2px] bg-foreground/20" aria-hidden />
                Cache read
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-[2px] bg-chart-1" aria-hidden />
                Output
              </span>
            </>
          ) : (
            <>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-[2px] bg-amber" aria-hidden />
                Cache expired
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-[2px] bg-faint" aria-hidden />
                Rest of spend
              </span>
            </>
          )}
        </div>
        <span className="text-faint @max-[28rem]:hidden">Click a day to filter</span>
      </div>

      {active && hovered !== null && (() => {
        const ratio = (hovered + 0.5) / days.length;
        const alignRight = ratio > 0.55;
        const offsetPct = `${(alignRight ? 100 - ratio * 100 : ratio * 100).toFixed(2)}%`;
        return (
          <div
            data-spend-card={active.date}
            data-usage-card={active.date}
            style={{ "--tip-x": offsetPct } as React.CSSProperties}
            // Clamp within the chart panel so Section's overflow-hidden never clips
            // the 14rem card on phones or narrow panes when hovering middle bars.
            className={cn(
              "pointer-events-none absolute top-0 z-10 w-56 max-w-[calc(100%-1rem)] rounded-lg border border-border-soft bg-popover p-2.5 text-2xs shadow-md",
              alignRight
                ? "right-[clamp(0.5rem,calc(var(--tip-x)+0.75rem),calc(100%-14.5rem))]"
                : "left-[clamp(0.5rem,calc(var(--tip-x)+0.75rem),calc(100%-14.5rem))]"
            )}
          >
            <div className="num truncate text-faint">
              {formatCalendarDay(active.date)} · {scopeLabel}
            </div>
            <div className="num mt-0.5 text-base font-semibold leading-snug text-foreground">
              {metric === "tokens"
                ? `${formatTokenCount(active.inputTokens + active.outputTokens)} tokens`
                : formatUsd(active.spendMicros, estimated)}
            </div>
            <div className="num mt-1.5 flex flex-col gap-0.5 border-t border-border-soft pt-1.5 text-muted-foreground">
              {(() => {
                const activeCacheDenom = reportedCacheInput(active);
                const activeCacheUnreported = activeCacheDenom === 0 && active.inputTokens > 0;
                const activeFresh = activeCacheUnreported
                  ? active.inputTokens
                  : Math.max(0, activeCacheDenom - active.cacheReadTokens);
                const activeCached = activeCacheDenom > 0 ? cacheHitRate(activeCacheDenom, active.cacheReadTokens) : null;
                return (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-[2px] bg-foreground/75" aria-hidden />
                        {activeCacheUnreported ? "Input" : "Fresh input"}
                      </span>
                      <span>{formatTokenCount(activeFresh)}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-[2px] bg-foreground/20" aria-hidden />
                        Cache read
                      </span>
                      <span>
                        {activeCacheUnreported
                          ? "—"
                          : `${formatTokenCount(active.cacheReadTokens)} (${formatShare(activeCached)})`}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-[2px] bg-chart-1" aria-hidden />
                        Output
                      </span>
                      <span>{hasReportedOutput(active) ? formatTokenCount(active.outputTokens) : "—"}</span>
                    </div>
                  </>
                );
              })()}
              <div className="flex items-center justify-between gap-2">
                <span>Spend</span>
                <span>
                  {active.spendMicros > 0
                    ? formatUsd(active.spendMicros, estimated)
                    : active.calls === 0
                      ? "—"
                      : zeroSpendLabel ?? formatUsd(0, estimated)}
                </span>
              </div>
              {(active.expiredCalls > 0 || active.expiredExtraMicros > 0) && (
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5">
                    <span className="size-2 rounded-[2px] bg-amber" aria-hidden />
                    Cache expired
                  </span>
                  <span className="text-amber">
                    {active.expiredExtraMicros > 0
                      ? `${formatUsd(active.expiredExtraMicros, estimated)} · ${formatCount(active.expiredCalls)}`
                      : `${formatCount(active.expiredCalls)} ${active.expiredCalls === 1 ? "call" : "calls"}`}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span>Calls</span>
                <span>
                  {formatCount(active.calls)}
                  {active.failed > 0 && <span className="ml-1.5 text-destructive">{formatCount(active.failed)} failed</span>}
                </span>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
