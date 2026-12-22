import { useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useSearchParams } from "react-router";
import type { ActivityGroupDto } from "@shared/api-contracts";
import { NavButton } from "@/components/NavButton";
import { Section } from "@/components/Section";
import { cn } from "@/lib/utils";
import {
  cacheHitRate,
  formatCount,
  formatPercentileMs,
  formatTokenCount,
  hasReportedOutput,
  modelLogsParams,
  reportedCacheInput,
  shortModelName
} from "../activity-model";
import { formatUsd, groupSpendLabel } from "../money";
import { logsQuery } from "../useActivityFilters";
import type { SummaryModelFilter } from "../useActivitySummary";

export const MODELS_PREVIEW_LIMIT = 10;

type SortKey = "tokens" | "spend" | "calls";
type SortDir = "desc" | "asc";

const HEAD = "label-micro px-2 @min-[28rem]:px-3 py-2 pointer-coarse:py-3.5 font-normal text-chrome whitespace-nowrap";

/** Sortable Models table shown on Overview under "All models".
 *  Clicking any row drills into that model's daily token & spend breakdown.
 *  When more than MODELS_PREVIEW_LIMIT models exist, long-tail rows fold behind
 *  a summary footer until expanded. */
export function ModelsSection({
  groups,
  day = null,
  windowDays = null,
  onSelectModel,
  embedded = false
}: {
  groups: ActivityGroupDto[];
  day?: string | null;
  windowDays?: number | null;
  onSelectModel: (filter: SummaryModelFilter) => void;
  /** When true, renders only the table body (caller provides the Section panel). */
  embedded?: boolean;
}) {
  const [searchParams] = useSearchParams();
  const [sortBy, setSortBy] = useState<SortKey>("tokens");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [expanded, setExpanded] = useState(false);

  const sorted = useMemo(() => {
    const metric = (row: ActivityGroupDto) => {
      switch (sortBy) {
        case "spend": return row.spendMicros;
        case "calls": return row.calls;
        case "tokens": return row.inputTokens;
      }
    };
    return [...groups].sort((a, b) => {
      const diff = metric(b) - metric(a);
      if (diff !== 0) return sortDir === "desc" ? diff : -diff;
      return b.outputTokens - a.outputTokens || b.calls - a.calls || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
  }, [groups, sortBy, sortDir]);

  const hasTail = sorted.length > MODELS_PREVIEW_LIMIT;
  const hiddenCount = hasTail ? sorted.length - MODELS_PREVIEW_LIMIT : 0;

  const tailSummary = useMemo(() => {
    if (sorted.length <= MODELS_PREVIEW_LIMIT) return "";
    let inputTokens = 0;
    let calls = 0;
    let spendMicros = 0;
    let pricedCalls = 0;
    let estimated = false;
    let allIncluded = true;
    for (const row of sorted.slice(MODELS_PREVIEW_LIMIT)) {
      inputTokens += row.inputTokens;
      calls += row.calls;
      spendMicros += row.spendMicros;
      pricedCalls += row.pricedCalls;
      if (row.spendEstimated) estimated = true;
      if (!(row.includedCalls > 0 && row.pricedCalls === 0 && row.unpricedCalls === 0)) allIncluded = false;
    }
    const parts = [`${formatTokenCount(inputTokens)} in`];
    if (pricedCalls > 0) parts.push(formatUsd(spendMicros, estimated));
    else if (allIncluded) parts.push("Included");
    parts.push(`${formatCount(calls)} ${calls === 1 ? "call" : "calls"}`);
    return parts.join(" · ");
  }, [sorted]);

  if (sorted.length === 0) return null;

  const visible = hasTail && !expanded ? sorted.slice(0, MODELS_PREVIEW_LIMIT) : sorted;

  const maxTokens = Math.max(1, ...sorted.map((g) => g.inputTokens + g.outputTokens));

  const toggleSort = (key: SortKey) => {
    if (sortBy === key) setSortDir((d) => (d === "desc" ? "asc" : "desc"));
    else {
      setSortBy(key);
      setSortDir("desc");
    }
  };
  const arrow = (key: SortKey) => (sortBy === key ? (sortDir === "desc" ? " ↓" : " ↑") : "");

  const content = (
    <div className="@container">
      <table data-slot="activity-models-table" className="w-full table-fixed border-collapse text-xs">
          <thead>
            <tr>
              <th className={`${HEAD} w-[40%] pl-3.5 text-left @min-[22rem]:w-[36%] @min-[40rem]:w-[30%] @min-[54rem]:w-[28%]`}>Model</th>
              <th className={`${HEAD} w-[30%] text-right @min-[22rem]:w-[21%] @min-[40rem]:w-auto`}>
                <button
                  type="button"
                  data-sort="tokens"
                  onClick={() => toggleSort("tokens")}
                  className={cn(
                    "hit relative cursor-pointer text-right transition-colors hover:text-foreground",
                    sortBy === "tokens" && "font-semibold text-foreground"
                  )}
                >
                  Input{arrow("tokens")}
                </button>
              </th>
              <th className={`${HEAD} text-right @max-[22rem]:hidden @min-[22rem]:w-[19%] @min-[40rem]:w-auto`}>Output</th>
              <th className={`${HEAD} text-right @max-[40rem]:hidden`}>Cache</th>
              <th className={`${HEAD} w-[30%] pr-3.5 text-right @min-[22rem]:w-[24%] @min-[40rem]:w-auto @min-[40rem]:pr-3`}>
                <button
                  type="button"
                  data-sort="spend"
                  onClick={() => toggleSort("spend")}
                  className={cn(
                    "hit relative cursor-pointer text-right transition-colors hover:text-foreground",
                    sortBy === "spend" && "font-semibold text-foreground"
                  )}
                >
                  Spend{arrow("spend")}
                </button>
              </th>
              <th className={`${HEAD} text-right @max-[40rem]:hidden`}>
                <button
                  type="button"
                  data-sort="calls"
                  onClick={() => toggleSort("calls")}
                  className={cn(
                    "hit relative cursor-pointer text-right transition-colors hover:text-foreground",
                    sortBy === "calls" && "font-semibold text-foreground"
                  )}
                >
                  Calls{arrow("calls")}
                </button>
              </th>
              <th className={`${HEAD} text-right @max-[54rem]:hidden`}>Failed</th>
              <th className={`${HEAD} text-right @max-[54rem]:hidden`}>p50 · tok/s</th>
              <th className={`${HEAD} w-16 pr-3.5 text-right @max-[40rem]:hidden`} />
            </tr>
          </thead>
          <tbody className="num">
            {visible.map((row) => {
              const provider = row.provider ?? null;
              const model = row.model ?? row.key;
              // Encode a legacy row without a recorded connection as `""` so it
              // narrows to the missing-provider bucket instead of wildcarding all connections.
              const filter: SummaryModelFilter = { provider: provider ?? "", model };
              const cacheDenom = reportedCacheInput(row);
              const cacheUnreported = cacheDenom === 0 && row.inputTokens > 0;
              const fresh = Math.max(0, cacheDenom - row.cacheReadTokens);
              const cached = cacheDenom > 0 ? cacheHitRate(cacheDenom, row.cacheReadTokens) : null;
              const outputReported = hasReportedOutput(row);
              const failRate = row.calls > 0 ? (row.failed / row.calls) * 100 : 0;
              const totalTok = row.inputTokens + row.outputTokens;
              const sharePct = (totalTok / maxTokens) * 100;
              const spendLabel = groupSpendLabel(row);
              const isIncluded = spendLabel === "Included";
              const logsHref = `/activity?${logsQuery(searchParams, {
                ...modelLogsParams(filter),
                ...(day ? { day, ...(windowDays !== null ? { days: String(windowDays) } : {}) } : {})
              })}`;

              return (
                <tr
                  key={row.key}
                  data-model-row={row.key}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest("a, button")) return;
                    onSelectModel(filter);
                  }}
                  className="cursor-pointer border-t border-border-soft transition-colors hover:bg-sel"
                >
                  <td className="py-2.5 pl-3.5 pr-2 @min-[28rem]:pr-3 align-middle">
                    <button
                      type="button"
                      onClick={() => onSelectModel(filter)}
                      title={row.label}
                      className="hit relative block w-full cursor-pointer text-left"
                    >
                      <div data-model-name className="truncate font-mono text-xs font-medium text-foreground">
                        {shortModelName(model)}
                      </div>
                      {provider && (
                        <div className="truncate font-sans text-2xs font-normal text-faint">
                          {row.providerName ?? provider}
                        </div>
                      )}
                      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-sel">
                        <div className="h-full rounded-full bg-faint" style={{ width: `${sharePct.toFixed(1)}%` }} />
                      </div>
                    </button>
                  </td>
                  <td className="px-2 @min-[28rem]:px-3 py-2.5 text-right align-middle whitespace-nowrap">
                    <div className="font-medium text-foreground">{formatTokenCount(row.inputTokens)}</div>
                    <div className="truncate text-2xs text-faint">
                      {cacheUnreported ? "cache unreported" : `${formatTokenCount(fresh)} fresh`}
                    </div>
                  </td>
                  <td className="px-2 @min-[28rem]:px-3 py-2.5 text-right align-middle font-medium text-foreground whitespace-nowrap @max-[22rem]:hidden">
                    {outputReported ? formatTokenCount(row.outputTokens) : "—"}
                  </td>
                  <td className="px-3 py-2.5 text-right align-middle text-muted-foreground @max-[40rem]:hidden">
                    {cached === null ? "—" : `${Math.round(cached)}%`}
                  </td>
                  <td className={cn("pl-2 pr-3.5 @min-[28rem]:pl-3 @min-[40rem]:pr-3 py-2.5 text-right align-middle whitespace-nowrap", isIncluded ? "text-faint" : "font-medium text-foreground")}>
                    {spendLabel}
                  </td>
                  <td className="px-3 py-2.5 text-right align-middle text-muted-foreground @max-[40rem]:hidden">
                    {formatCount(row.calls)}
                  </td>
                  <td
                    className={cn(
                      "px-3 py-2.5 text-right align-middle @max-[54rem]:hidden",
                      failRate >= 5 ? "font-medium text-destructive" : "text-muted-foreground"
                    )}
                  >
                    {failRate.toFixed(1)}%
                  </td>
                  <td className="px-3 py-2.5 text-right align-middle text-muted-foreground whitespace-nowrap @max-[54rem]:hidden">
                    {formatPercentileMs(row.p50Ms)} · {row.tokensPerSecondP50 !== null ? row.tokensPerSecondP50.toFixed(1) : "—"}
                  </td>
                  <td className="py-2.5 pl-2 pr-3.5 text-right align-middle @max-[40rem]:hidden">
                    <NavButton
                      to={logsHref}
                      data-model-logs={row.key}
                      className="hit relative whitespace-nowrap text-2xs text-muted-foreground transition-colors hover:text-foreground"
                    >
                      Logs →
                    </NavButton>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {hasTail && (
          <button
            type="button"
            data-slot="activity-models-tail-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            className="flex w-full cursor-pointer items-center justify-between gap-3 border-t border-border-soft px-3.5 py-2.5 text-left text-2xs text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-11"
          >
            <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground">
              <ChevronDown aria-hidden className={cn("size-3.5 text-faint transition-transform", expanded && "rotate-180")} />
              {expanded
                ? "Show fewer models"
                : `Show ${hiddenCount} more ${hiddenCount === 1 ? "model" : "models"}`}
            </span>
            <span data-slot="activity-models-tail-summary" className="num min-w-0 truncate text-faint">
              {expanded ? `Showing all ${sorted.length} models` : tailSummary}
            </span>
          </button>
        )}
    </div>
  );

  if (embedded) return content;

  return (
    <Section
      title="Models"
      trailing={
        <span className="num shrink-0 text-2xs text-faint">
          {sorted.length} {sorted.length === 1 ? "model" : "models"}
        </span>
      }
    >
      {content}
    </Section>
  );
}
