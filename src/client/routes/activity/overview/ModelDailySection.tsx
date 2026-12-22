import { useNavigate, useSearchParams } from "react-router";
import type { ActivityDailyDto, ActivityLedgerDayDto } from "@shared/api-contracts";
import { NavButton } from "@/components/NavButton";
import { Section } from "@/components/Section";
import { formatCalendarDay } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  cacheHitRate,
  formatCount,
  formatModelScope,
  formatTokenCount,
  hasReportedOutput,
  modelLogsParams,
  reportedCacheInput
} from "../activity-model";
import { formatUsd } from "../money";
import { logsQuery } from "../useActivityFilters";
import type { SummaryModelFilter } from "../useActivitySummary";

const HEAD = "label-micro px-2 @min-[28rem]:px-3 py-2 font-normal text-chrome whitespace-nowrap";

/** Day-by-day exact token & spend breakdown table shown when Overview is
 *  filtered to a single model. Clicking a day row jumps to Logs for that model + day. */
export function ModelDailySection({
  daily,
  ledgerDays,
  modelFilter,
  windowDays,
  estimated,
  zeroSpendLabel = null,
  pickedDay = null,
  embedded = false
}: {
  daily: ActivityDailyDto[];
  ledgerDays: ActivityLedgerDayDto[];
  modelFilter: SummaryModelFilter;
  windowDays: number;
  estimated: boolean;
  zeroSpendLabel?: string | null;
  pickedDay?: string | null;
  /** When true, renders only the table body (caller provides the Section panel). */
  embedded?: boolean;
}) {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const ledgerByDate = new Map(ledgerDays.map((d) => [d.date, d]));

  // Show active days (plus the picked day if it had 0 calls), newest first.
  const rows = [...daily]
    .filter((d) => d.calls > 0 || d.date === pickedDay)
    .reverse();

  if (rows.length === 0) return null;

  const modelParams = modelLogsParams(modelFilter);

  const content = (
    <div className="@container">
      <table data-slot="activity-model-daily-table" className="w-full table-fixed border-collapse text-xs">
          <thead>
            <tr>
              <th className={`${HEAD} w-[36%] pl-3.5 text-left @min-[22rem]:w-[28%] @min-[40rem]:w-[18%]`}>Day</th>
              <th className={`${HEAD} w-[30%] text-right @min-[22rem]:w-[23%] @min-[40rem]:w-auto`}>Input</th>
              <th className={`${HEAD} text-right @max-[40rem]:hidden`}>Fresh</th>
              <th className={`${HEAD} text-right @max-[40rem]:hidden`}>Cache</th>
              <th className={`${HEAD} text-right @max-[22rem]:hidden @min-[22rem]:w-[23%] @min-[40rem]:w-auto`}>Output</th>
              <th className={`${HEAD} w-[34%] pr-3.5 text-right @min-[22rem]:w-[26%] @min-[40rem]:w-auto @min-[40rem]:pr-3`}>Spend</th>
              <th className={`${HEAD} text-right @max-[40rem]:hidden`}>Calls</th>
              <th className={`${HEAD} pr-3.5 text-right @max-[54rem]:hidden`}>Failed</th>
            </tr>
          </thead>
          <tbody className="num">
            {rows.map((day) => {
              const cacheDenom = reportedCacheInput(day);
              const cacheUnreported = cacheDenom === 0 && day.inputTokens > 0;
              const fresh = Math.max(0, cacheDenom - day.cacheReadTokens);
              const cached = cacheDenom > 0 ? cacheHitRate(cacheDenom, day.cacheReadTokens) : null;
              const outputReported = hasReportedOutput(day);
              const failRate = day.calls > 0 ? (day.failed / day.calls) * 100 : 0;
              const spendMicros = ledgerByDate.get(day.date)?.spendMicros ?? 0;
              const isPicked = day.date === pickedDay;
              const href = `/activity?${logsQuery(searchParams, { ...modelParams, day: day.date, days: String(windowDays) })}`;

              return (
                <tr
                  key={day.date}
                  data-daily-row={day.date}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest("a, button")) return;
                    void navigate(href);
                  }}
                  className={cn(
                    "cursor-pointer border-t border-border-soft transition-colors hover:bg-sel",
                    isPicked && "bg-sel"
                  )}
                >
                  <td className="py-2.5 pl-3.5 pr-2 @min-[28rem]:pr-3 align-middle">
                    <NavButton
                      to={href}
                      className="hit relative inline-flex items-baseline gap-1.5 font-medium text-foreground hover:text-muted-foreground pointer-coarse:min-h-11 pointer-coarse:items-center"
                    >
                      <span>{formatCalendarDay(day.date)}</span>
                      <span className="text-2xs font-normal text-faint @max-[28rem]:hidden">{day.date.slice(0, 4)}</span>
                    </NavButton>
                  </td>
                  <td className="px-2 @min-[28rem]:px-3 py-2.5 text-right align-middle font-medium text-foreground whitespace-nowrap">
                    {formatTokenCount(day.inputTokens)}
                  </td>
                  <td className="px-3 py-2.5 text-right align-middle text-muted-foreground @max-[40rem]:hidden">
                    {cacheUnreported ? "—" : formatTokenCount(fresh)}
                  </td>
                  <td className="px-3 py-2.5 text-right align-middle text-muted-foreground whitespace-nowrap @max-[40rem]:hidden">
                    {cacheUnreported ? (
                      "—"
                    ) : (
                      <>
                        {formatTokenCount(day.cacheReadTokens)}{" "}
                        <span className="text-faint">({cached === null ? "—" : `${Math.round(cached)}%`})</span>
                      </>
                    )}
                  </td>
                  <td className="px-2 @min-[28rem]:px-3 py-2.5 text-right align-middle font-medium text-foreground whitespace-nowrap @max-[22rem]:hidden">
                    {outputReported ? formatTokenCount(day.outputTokens) : "—"}
                  </td>
                  <td className={cn("pl-2 pr-3.5 @min-[28rem]:pl-3 @min-[40rem]:pr-3 py-2.5 text-right align-middle whitespace-nowrap", spendMicros === 0 && zeroSpendLabel ? "text-faint" : "text-foreground")}>
                    {spendMicros > 0 ? formatUsd(spendMicros, estimated) : day.calls > 0 ? (zeroSpendLabel ?? "—") : "—"}
                  </td>
                  <td className="px-3 py-2.5 text-right align-middle text-muted-foreground @max-[40rem]:hidden">
                    {formatCount(day.calls)}
                  </td>
                  <td
                    className={cn(
                      "py-2.5 pl-3 pr-3.5 text-right align-middle whitespace-nowrap @max-[54rem]:hidden",
                      day.failed > 0 && failRate >= 5 ? "font-medium text-destructive" : "text-muted-foreground"
                    )}
                  >
                    {day.failed > 0 ? `${formatCount(day.failed)} (${failRate.toFixed(1)}%)` : "0"}
                  </td>
                </tr>
              );
            })}
        </tbody>
      </table>
    </div>
  );

  if (embedded) return content;

  return (
    <Section
      title="Daily usage"
      meta={<span className="font-mono">{formatModelScope(modelFilter.providerName ?? modelFilter.provider, modelFilter.model)}</span>}
      trailing={
        <span className="num shrink-0 text-2xs text-faint">
          {rows.length} {rows.length === 1 ? "day" : "days"}
        </span>
      }
    >
      {content}
    </Section>
  );
}
