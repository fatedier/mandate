import { memo } from "react";
import { errorMessageText, unwrapErrorReason } from "@shared/error-reason";
import { cn } from "@/lib/utils";
import { formatDateTimeTitle, formatRelativeTime } from "@/lib/format";
import {
  cacheHitRate,
  formatShare,
  formatCallDurationMs,
  formatTokenCount,
  tokensPerSecond
} from "../activity-model";
import { durationMsForCall } from "../format";
import { costLabel } from "../money";
import { threadLine, VERDICT_LABELS } from "../ledger-copy";
import type { ActivityCall } from "../types";

interface LogRowProps {
  call: ActivityCall;
  /** Keep elapsed time and relative timestamps on the list's refresh clock. */
  nowMs: number;
  selected: boolean;
  onOpen: (callId: string) => void;
}

export function LogListHeader() {
  return (
    <div
      data-slot="log-list-header"
      aria-hidden="true"
      className="flex items-center justify-between gap-x-4 border-b border-border-soft bg-muted/30 px-4 py-1.5 @max-[56rem]:hidden"
    >
      <span className="label-micro min-w-0 flex-1 text-chrome">Call</span>
      <span className="label-micro flex shrink-0 items-center gap-x-2.5 text-chrome">
        <span className={cn(HEAD_COL, COL_TOKENS)}>Tokens</span>
        <span className={cn(HEAD_COL, COL_CACHE)}>Cache</span>
        <span className={cn(HEAD_COL, COL_TTFT)}>TTFT</span>
        <span className={cn(HEAD_COL, COL_DURATION)}>Latency</span>
        <span className={cn(HEAD_COL, COL_RATE)}>Speed</span>
        <span className={cn(HEAD_COL, COL_COST)}>Cost</span>
      </span>
    </div>
  );
}

export const LogRow = memo(function LogRow({ call, nowMs, selected, onOpen }: LogRowProps) {
  const rate = tokensPerSecond(call.outputTokens, call.latencyMs);
  const cached = cacheHitRate(call.inputTokens, call.cacheReadTokens);
  const providerName = call.providerName;
  const providerTitle = providerName;
  const modelId = call.model || providerName;
  const model = modelId || "Unknown model";
  // A failed call has no tokens to read, so its row says why instead: the
  // reason the detail panel and the Breakdown show, out of the SDK's wrapper.
  const failed = call.status === "failed";
  const reason = failed && call.error ? unwrapErrorReason(errorMessageText(call.error)) : null;
  const amount = costLabel(call.cost);
  const verdict = call.ledger?.verdict ?? null;
  const cacheToneClass =
    verdict?.kind === "expired"
      ? "font-medium text-amber"
      : cached !== null && cached >= 70
        ? "font-medium text-phase-done"
        : "text-chrome";

  return (
    <li className="border-b border-border-soft last:border-b-0">
      <button
        type="button"
        data-log-row
        onClick={() => onOpen(call.id)}
        aria-haspopup="dialog"
        className={cn(
          "flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 text-left transition-colors hover:bg-sel @max-[56rem]:gap-y-1 @max-[56rem]:px-3 @max-[56rem]:py-2",
          selected && "bg-sel"
        )}
      >
        <span data-log-info className="flex min-w-0 flex-1 flex-col gap-1 @max-[56rem]:basis-full @max-[56rem]:gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {/* As the Breakdown table sets a model id: mono at 12px. "Unknown
                model" is words, in the body face. */}
            <span
              data-log-model
              className={cn("max-w-full truncate font-medium text-foreground", modelId ? "font-mono text-xs" : "text-sm")}
              title={model}
            >
              {model}
            </span>
            <span
              data-log-purpose
              className="max-w-full truncate rounded border border-border-soft bg-muted/40 px-1.5 py-0.5 text-2xs text-muted-foreground"
              title={call.purpose}
            >
              {call.purpose}
            </span>
            {verdict && (
              <span data-log-verdict-chip className={cn("pill shrink-0", verdict.kind === "expired" ? "pill-amber" : "pill-neutral")}>
                {VERDICT_LABELS[verdict.kind]}
              </span>
            )}
            {call.status === "succeeded" ? null : <StatusWord status={call.status} />}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs text-chrome @max-[56rem]:text-2xs">
            <time
              className="shrink-0 whitespace-nowrap"
              dateTime={call.createdAt}
              title={formatDateTimeTitle(call.createdAt) || undefined}
            >
              {formatRelativeTime(call.createdAt, nowMs)}
            </time>
            {providerName && (
              <>
                <span className="shrink-0 text-faint" aria-hidden="true">·</span>
                <span data-log-provider className="max-w-[8rem] shrink-0 truncate" title={providerTitle}>
                  {providerName}
                </span>
              </>
            )}
            {call.ledger && (
              <>
                <span className="shrink-0 text-faint" aria-hidden="true">·</span>
                <span data-log-thread className="min-w-0 truncate">{threadLine(call.ledger)}</span>
              </>
            )}
          </span>
          {reason && (
            <span data-log-reason className="truncate text-xs text-destructive/85" title={reason}>
              {reason}
            </span>
          )}
        </span>
        {/* Wide cards show clean numbers under LogListHeader (units hidden via
            container query); narrow cards hide the header and reveal short
            inline units inside a predictable 2x3 grid. */}
        <span
          data-log-metrics
          className="num flex shrink-0 items-center gap-x-2.5 text-xs @max-[56rem]:grid @max-[56rem]:w-full @max-[56rem]:grid-cols-[minmax(0,1fr)_4.5rem_4.25rem] @max-[56rem]:items-baseline @max-[56rem]:gap-x-1.5 @max-[56rem]:gap-y-0.5 @max-[56rem]:pt-0.5 @max-[56rem]:text-2xs @max-[56rem]:leading-tight"
        >
          {failed ? (
            <span aria-hidden="true" className={cn(METRIC, COL_TOKENS, CELL_TOKENS)} />
          ) : (
            <span data-log-tokens className={cn(METRIC, COL_TOKENS, CELL_TOKENS, "text-muted-foreground")} title="Input → output tokens">
              {formatTokenCount(call.inputTokens)} → {formatTokenCount(call.outputTokens)}
              <span className="sr-only @max-[56rem]:not-sr-only"> tokens</span>
            </span>
          )}
          {failed ? (
            <span aria-hidden="true" className={cn(METRIC, COL_CACHE, CELL_CACHE)} />
          ) : (
            <span data-log-cache className={cn(METRIC, COL_CACHE, CELL_CACHE, "text-2xs", cacheToneClass)}>
              {formatShare(cached)}
              <span className="sr-only @max-[56rem]:not-sr-only"> cache</span>
            </span>
          )}
          {call.ttftMs == null ? (
            <span aria-hidden="true" className={cn(METRIC, COL_TTFT, CELL_TTFT)} />
          ) : (
            <span data-log-ttft className={cn(METRIC, COL_TTFT, CELL_TTFT, "text-2xs text-chrome")} title="Time to first token">
              {formatCallDurationMs(call.ttftMs)}
              <span className="sr-only @max-[56rem]:not-sr-only"> TTFT</span>
            </span>
          )}
          <span data-log-duration className={cn(METRIC, COL_DURATION, CELL_DURATION, "text-foreground")} title="Latency">
            {formatCallDurationMs(durationMsForCall(call, nowMs))}
          </span>
          {failed || rate === null ? (
            <span aria-hidden="true" className={cn(METRIC, COL_RATE, CELL_RATE)} />
          ) : (
            <span data-log-rate className={cn(METRIC, COL_RATE, CELL_RATE, "text-2xs text-chrome")} title="Output tokens per second of the whole call">
              {rate.toFixed(1)}
              <span aria-hidden="true" className="@max-[56rem]:hidden">/s</span>
              <span className="sr-only @max-[56rem]:not-sr-only"> tok/s</span>
            </span>
          )}
          {amount ? (
            <span data-log-cost className={cn(METRIC, COL_COST, CELL_COST, "font-medium text-foreground")} title="Cost">
              {amount}
            </span>
          ) : (
            <span aria-hidden="true" className={cn(METRIC, COL_COST, CELL_COST)} />
          )}
        </span>
      </button>
    </li>
  );
});

/** Shared column widths for wide-card alignment between LogListHeader and LogRow. */
const COL_TOKENS = "w-[7.25rem]";
const COL_CACHE = "w-[3.25rem]";
const COL_TTFT = "w-[3.25rem]";
const COL_DURATION = "w-12";
const COL_RATE = "w-[3.5rem]";
const COL_COST = "w-16";

const HEAD_COL = "whitespace-nowrap text-right font-normal";

/** A reading's column on a wide card; on a narrow card it drops its fixed width
 *  and snaps into the 2x3 grid track. */
const METRIC = "whitespace-nowrap text-right @max-[56rem]:w-auto";

/** Narrow-card 2x3 grid coordinates:
 *  Row 1: Tokens (left) | Cache (mid-right) | Cost (top-right)
 *  Row 2: TTFT (left)   | Latency (mid-right) | Speed (bottom-right) */
const CELL_TOKENS = "@max-[56rem]:col-start-1 @max-[56rem]:row-start-1 @max-[56rem]:truncate @max-[56rem]:text-left";
const CELL_CACHE = "@max-[56rem]:col-start-2 @max-[56rem]:row-start-1";
const CELL_COST = "@max-[56rem]:col-start-3 @max-[56rem]:row-start-1";
const CELL_TTFT = "@max-[56rem]:col-start-1 @max-[56rem]:row-start-2 @max-[56rem]:text-left";
const CELL_DURATION = "@max-[56rem]:col-start-2 @max-[56rem]:row-start-2";
const CELL_RATE = "@max-[56rem]:col-start-3 @max-[56rem]:row-start-2";

function StatusWord({ status }: { status: string }) {
  return (
    <span
      data-log-status
      className={cn(
        "shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium",
        status === "running"
          ? "bg-phase-working/10 text-phase-working"
          : "bg-destructive/10 text-destructive"
      )}
    >
      {status}
    </span>
  );
}
