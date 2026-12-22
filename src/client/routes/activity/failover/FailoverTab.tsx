import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ChevronUp, Loader2, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import type {
  ActivityFailoverResponse,
  ActivityFailoverResumeResponse,
  ModelFailoverEventDto,
  ModelStatusDto,
  StickyFallbackThreadDto
} from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import { NavButton } from "@/components/NavButton";
import { Section } from "@/components/Section";
import { Button } from "@/components/ui/button";
import { SearchSelect, type SearchSelectOption } from "@/components/ui/search-select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { InlineError, LoadingLine, StateAction, StateMessage } from "@/components/ViewState";
import { useNow } from "@/hooks/useNow";
import { readJson } from "@/lib/api-json";
import { api } from "@/lib/api-paths";
import { formatClockMinutes, formatDateTimeTitle } from "@/lib/format";
import { cn } from "@/lib/utils";
import { FallbackThreadsModal } from "./FallbackThreadsModal";
import {
  buildRouteChains,
  collapseFailoverEvents,
  dedupeEventSub,
  FALLBACK_SUMMARY_THRESHOLD,
  formatRemaining,
  formatStickySince,
  groupStickyByTarget,
  hrefForLink,
  type CollapsedFailoverEvent,
  type FailoverRouteChain,
  type StickyModelGroup
} from "./failover-helpers";
import { nextPausedModelsSeq, usePausedModelsStore } from "./usePausedModels";

type HistoryFilter = "all" | "switch" | "status";

const HISTORY_PAGE_SIZE = 20;

const HISTORY_FILTERS: ReadonlyArray<{ id: HistoryFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "switch", label: "Switches" },
  { id: "status", label: "Pauses" }
];

function statusDotClass(model: Pick<ModelStatusDto, "status" | "kind">): string {
  if (model.status === "paused") {
    return model.kind === "quota" ? "bg-amber" : "bg-destructive";
  }
  if (model.status === "checking") return "bg-status-review";
  if (model.status === "degraded") return "bg-amber";
  return "bg-live";
}

function eventStatusMeta(event: ModelFailoverEventDto): {
  label: string;
  dotClass: string;
  textClass: string;
  rowTintClass: string;
} {
  switch (event.kind) {
    case "switch":
      return {
        label: "Switched",
        dotClass: "bg-status-review",
        textClass: "text-primary-soft",
        rowTintClass: ""
      };
    case "return":
      return {
        label: "Returned",
        dotClass: "bg-live",
        textClass: "text-live",
        rowTintClass: ""
      };
    case "paused":
      return event.pauseKind === "quota"
        ? {
            label: "Paused",
            dotClass: "bg-amber",
            textClass: "font-semibold text-amber",
            rowTintClass: "bg-amber/[0.04]"
          }
        : {
            label: "Paused",
            dotClass: "bg-destructive",
            textClass: "font-semibold text-destructive",
            rowTintClass: "bg-destructive/[0.04]"
          };
    case "extended":
      return {
        label: "Extended",
        dotClass: "bg-destructive",
        textClass: "font-semibold text-destructive",
        rowTintClass: "bg-destructive/[0.04]"
      };
    case "recovered":
      return {
        label: "Recovered",
        dotClass: "bg-live",
        textClass: "text-live",
        rowTintClass: ""
      };
    case "resumed":
      return {
        label: "Resumed",
        dotClass: "bg-live",
        textClass: "text-live",
        rowTintClass: ""
      };
  }
}

function ModelRoute({
  from,
  to,
  className,
  fromClassName,
  toClassName
}: {
  from?: string | null;
  to: string;
  className?: string;
  fromClassName?: string;
  toClassName?: string;
}) {
  if (!from) {
    return (
      <span className={cn("min-w-0 break-words [overflow-wrap:anywhere] font-mono", className, toClassName)}>
        {to}
      </span>
    );
  }
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 font-mono", className)}>
      <span className={cn("max-w-full break-words [overflow-wrap:anywhere]", fromClassName)}>{from}</span>
      <span className="inline-flex max-w-full items-baseline gap-1.5">
        <span className="shrink-0 text-faint" aria-hidden="true">→</span>
        <span className={cn("min-w-0 break-words [overflow-wrap:anywhere]", toClassName)}>{to}</span>
      </span>
    </span>
  );
}

function ModelStatusRow({
  model,
  nowMs,
  resuming,
  onResume
}: {
  model: ModelStatusDto;
  nowMs: number;
  resuming: boolean;
  onResume: (ref: string, label: string) => void;
}) {
  const remaining = formatRemaining(model.pausedUntil, nowMs);
  const untilClock = model.pausedUntil ? formatClockMinutes(model.pausedUntil) : "";
  const dotClass = statusDotClass(model);

  let chipText = "Healthy";
  let chipClass = "border-live/25 bg-live/10 text-live";
  if (model.status === "paused") {
    const prefix = model.quotaGuarded && model.kind === "quota"
      ? "Quota guard"
      : model.kind === "quota"
        ? "Quota paused"
        : "Paused";
    chipText = remaining ? `${prefix} · ${remaining}` : prefix;
    chipClass = model.kind === "quota"
      ? "border-amber/25 bg-amber/10 text-amber"
      : "border-destructive/25 bg-destructive/10 text-destructive";
  } else if (model.status === "checking") {
    chipText = "Checking";
    chipClass = "border-status-review/25 bg-status-review/10 text-status-review";
  } else if (model.status === "degraded") {
    chipText = `${model.failureCount ?? 1}/${model.failureThreshold ?? 3} before pause`;
    chipClass = "border-amber/25 bg-amber/10 text-amber";
  }

  const details: string[] = [];
  if (model.status === "paused") {
    if (untilClock) details.push(`Until ${untilClock}`);
    if (model.reason) details.push(model.reason);
    if (model.quotaProbing) details.push("probing every 3m");
  } else if (model.status === "checking") {
    details.push("cooldown expired · recovery check in flight");
  } else if (model.status === "degraded") {
    details.push(model.reason ? `last 15m · ${model.reason}` : "recent failures in last 15m");
  }
  const routesText = model.routes.join(", ");

  return (
    <div
      data-slot="failover-model-row"
      data-status={model.status}
      className="flex items-start justify-between gap-3 border-t border-border-soft px-3.5 py-2.5 transition-colors first:border-t-0 hover:bg-nav-hover sm:items-center"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} aria-hidden="true" />
          <span className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-xs font-semibold text-foreground">
            {model.label}
          </span>
          <span className={cn("inline-flex shrink-0 items-center rounded-[5px] border px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums leading-tight", chipClass)}>
            {chipText}
          </span>
        </div>
        {(details.length > 0 || routesText) && (
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-3 text-2xs text-muted-foreground">
            {details.map((part, idx) => (
              <span key={idx} className="inline-flex items-center gap-1.5">
                {idx > 0 && <span className="text-faint" aria-hidden="true">·</span>}
                <span>{part}</span>
              </span>
            ))}
            {routesText && (
              <span className="inline-flex items-center gap-1.5 text-faint">
                {details.length > 0 && <span aria-hidden="true">·</span>}
                <span>{routesText}</span>
              </span>
            )}
          </div>
        )}
      </div>
      {model.status === "paused" && (
        <div className="flex shrink-0 items-center">
          {model.quotaGuarded && model.kind === "quota" ? (
            <Button variant="outline" size="xs" asChild>
              <NavButton
                to={`/settings?tab=providers&provider=${encodeURIComponent(model.ref.slice(0, Math.max(0, model.ref.indexOf("/"))))}`}
              >
                Edit threshold
              </NavButton>
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={resuming}
              onClick={() => onResume(model.ref, model.label)}
            >
              {resuming ? "Resuming…" : "Resume"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function RouteChainMatrix({
  chains,
  attached = false
}: {
  chains: readonly FailoverRouteChain[];
  attached?: boolean;
}) {
  return (
    <div
      data-slot="failover-route-matrix"
      className={cn(
        "overflow-hidden border border-border-soft bg-panel",
        attached ? "rounded-b-lg border-t-0" : "mt-1.5 rounded-lg"
      )}
    >
      {chains.map((chain) => (
        <div
          key={chain.name}
          data-slot="failover-route-row"
          className="flex flex-col gap-1 border-t border-border-soft px-3.5 py-2 text-2xs first:border-t-0 sm:flex-row sm:items-baseline sm:gap-2.5"
        >
          <span className="shrink-0 font-semibold text-muted-foreground sm:w-26">{chain.name}</span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
            {chain.steps.map((step, idx) => {
              const healthyFallback = idx > 0 && step.model.status === "healthy";
              return (
                <span key={`${chain.name}:${step.model.ref}`} className="inline-flex min-w-0 items-center gap-1.5">
                  {idx > 0 && <span className="text-[10px] text-faint" aria-hidden="true">→</span>}
                  <span
                    className={cn(
                      "inline-flex min-w-0 items-center gap-1.5 break-words [overflow-wrap:anywhere] font-mono text-2xs",
                      healthyFallback ? "text-faint" : "text-foreground"
                    )}
                  >
                    <span className={cn("size-1.5 shrink-0 rounded-full", statusDotClass(step.model))} aria-hidden="true" />
                    <span>{step.model.label}</span>
                  </span>
                </span>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function StickyThreadRow({
  item,
  nowMs,
  resetting,
  disabled,
  onReset
}: {
  item: StickyFallbackThreadDto;
  nowMs: number;
  resetting: boolean;
  disabled: boolean;
  onReset: (item: StickyFallbackThreadDto) => void;
}) {
  const href = hrefForLink(item.link);
  const sinceText = formatStickySince(item.updatedAt, nowMs);
  const sinceTitle = formatDateTimeTitle(item.updatedAt);

  return (
    <div
      data-slot="failover-sticky-row"
      className="group/row flex items-start justify-between gap-3 border-t border-border-soft px-3.5 py-2.5 transition-colors first:border-t-0 hover:bg-nav-hover sm:items-center"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="size-1.5 shrink-0 rounded-full bg-amber" aria-hidden="true" />
          {href ? (
            <NavButton to={href} className="min-w-0 max-w-full truncate text-xs font-medium text-foreground hover:underline">
              {item.title}
            </NavButton>
          ) : (
            <span className="min-w-0 max-w-full truncate text-xs font-medium text-foreground">{item.title}</span>
          )}
          {sinceText && (
            <time className="shrink-0 text-2xs tabular-nums text-faint" dateTime={item.updatedAt} title={sinceTitle}>
              {sinceText}
            </time>
          )}
        </div>
        <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 pl-3 text-2xs text-muted-foreground">
          <ModelRoute
            from={item.fromLabel}
            to={item.toLabel}
            className="text-[10.5px]"
            fromClassName="text-muted-foreground"
            toClassName="text-foreground/85"
          />
          {item.reason && (
            <span className="inline-flex items-center gap-1.5 text-faint">
              <span aria-hidden="true">·</span>
              <span>{item.reason}</span>
            </span>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-slot="failover-sticky-reset"
          aria-label={resetting ? `Resetting ${item.title}` : `Reset ${item.title} to Default`}
          title="Reset to Default"
          disabled={disabled}
          onClick={() => onReset(item)}
          className="text-faint group-hover/row:text-muted-foreground hover:text-foreground"
        >
          {resetting
            ? <Loader2 className="animate-spin" aria-hidden="true" />
            : <RotateCcw aria-hidden="true" />}
        </Button>
      </div>
    </div>
  );
}

function StickyModelGroupRow({
  group,
  onInspect
}: {
  group: StickyModelGroup;
  onInspect: (toRef: string, trigger?: HTMLElement | null) => void;
}) {
  const allSameFrom = group.items.every(
    (item) => item.fromLabel && item.fromLabel === group.items[0]?.fromLabel
  );
  const sampleTitles = group.items.slice(0, 2).map((item) => item.title).join(", ");
  const extraCount = group.items.length - 2;
  const sampleText = extraCount > 0 ? `${sampleTitles} +${extraCount} more` : sampleTitles;

  return (
    <button
      type="button"
      data-slot="failover-sticky-group"
      onClick={(event) => onInspect(group.toRef, event.currentTarget)}
      className="group/row hit relative flex w-full items-center justify-between gap-3 border-t border-border-soft px-3.5 py-2.5 text-left transition-colors first:border-t-0 hover:bg-nav-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="size-1.5 shrink-0 rounded-full bg-amber" aria-hidden="true" />
          <span className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-xs font-semibold text-foreground">
            {group.toLabel}
          </span>
          <span className="inline-flex shrink-0 items-center rounded-[5px] border border-border-soft bg-sel/40 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums leading-tight text-muted-foreground">
            {group.items.length} {group.items.length === 1 ? "thread" : "threads"}
          </span>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 pl-3 text-2xs text-muted-foreground">
          {allSameFrom && group.items[0]?.fromLabel && (
            <>
              <span>
                From <span className="font-mono text-[10.5px]">{group.items[0].fromLabel}</span>
              </span>
              <span className="text-faint" aria-hidden="true">·</span>
            </>
          )}
          <span className="text-faint">{sampleText}</span>
        </div>
      </div>
      <ChevronRight
        className="size-3.5 shrink-0 text-faint transition-[color,transform] group-hover/row:translate-x-0.5 group-hover/row:text-foreground"
        aria-hidden="true"
      />
    </button>
  );
}

function HistoryEventRow({
  entry,
  expanded,
  onToggleExpand
}: {
  entry: CollapsedFailoverEvent;
  expanded: boolean;
  onToggleExpand: (id: string) => void;
}) {
  const event = entry.primary;
  const count = entry.items.length;
  const repeatable = count > 1;
  const status = eventStatusMeta(event);
  const href = hrefForLink(event.link);
  const clockText = formatClockMinutes(event.createdAt);
  const oldestEvent = entry.items[count - 1]!;
  const oldestClock = repeatable ? formatClockMinutes(oldestEvent.createdAt) : "";
  const spanText = repeatable && oldestClock && oldestClock !== clockText ? `${oldestClock}–${clockText}` : "";
  const timeTitle = repeatable && spanText
    ? `${count} occurrences (${spanText}) · latest ${formatDateTimeTitle(event.createdAt)}`
    : formatDateTimeTitle(event.createdAt);
  const subText = dedupeEventSub(event.reason, event.detail);

  return (
    <div>
      <div
        data-slot="failover-event-row"
        onClick={
          repeatable
            ? (ev) => {
                if ((ev.target as HTMLElement | null)?.closest("a, button")) return;
                onToggleExpand(entry.id);
              }
            : undefined
        }
        className={cn(
          "flex flex-col gap-1 px-3.5 py-2 transition-colors sm:grid sm:grid-cols-[44px_88px_minmax(0,1fr)] sm:items-baseline sm:gap-2.5",
          status.rowTintClass,
          repeatable && "cursor-pointer hover:bg-nav-hover"
        )}
      >
        <div className="flex items-center justify-between gap-2 sm:contents">
          <time
            className="shrink-0 text-2xs tabular-nums text-faint"
            dateTime={event.createdAt}
            title={timeTitle}
          >
            {clockText}
          </time>
          <span className={cn("inline-flex shrink-0 items-center gap-1.5 text-2xs font-medium whitespace-nowrap", status.textClass)}>
            <span className={cn("size-1.5 shrink-0 rounded-full", status.dotClass)} aria-hidden="true" />
            <span>{status.label}</span>
          </span>
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <ModelRoute
              from={event.fromLabel}
              to={event.modelLabel}
              className="text-xs"
              fromClassName="text-muted-foreground"
              toClassName="font-medium text-foreground"
            />
            {repeatable && (
              <button
                type="button"
                data-slot="failover-repeat-pill"
                aria-expanded={expanded}
                aria-label={`${expanded ? "Hide" : "Show"} ${count} occurrences`}
                title={`${count} occurrences`}
                onClick={() => onToggleExpand(entry.id)}
                className={cn(
                  "hit relative inline-flex h-[18px] shrink-0 items-center rounded-[5px] border px-1.5 text-[10.5px] font-semibold tabular-nums leading-none transition-colors",
                  expanded
                    ? "border-border bg-seg-thumb text-foreground"
                    : "border-border-soft bg-sel text-muted-foreground hover:border-border hover:text-foreground"
                )}
              >
                ×{count}
              </button>
            )}
          </div>
          {(event.scopeLabel || subText || spanText) && (
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-muted-foreground">
              {event.scopeLabel && (
                href ? (
                  <NavButton to={href} className="text-left text-foreground/80 hover:text-foreground hover:underline">
                    {event.scopeLabel}
                  </NavButton>
                ) : (
                  <span className="text-foreground/80">{event.scopeLabel}</span>
                )
              )}
              {event.scopeLabel && subText && (
                <span className="text-faint" aria-hidden="true">·</span>
              )}
              {subText && <span>{subText}</span>}
              {spanText && (
                <span className="inline-flex items-center gap-1.5 tabular-nums text-faint">
                  {(event.scopeLabel || subText) && <span aria-hidden="true">·</span>}
                  <span>{spanText}</span>
                </span>
              )}
            </div>
          )}
        </div>
      </div>
      {repeatable && expanded && (
        <div
          data-slot="failover-repeat-occurrences"
          className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-dashed border-border-soft bg-background/70 px-3.5 py-2 text-2xs tabular-nums text-faint sm:pl-[68px]"
        >
          <span>{count} occurrences:</span>
          {entry.items.map((occ) => {
            const occSub = dedupeEventSub(occ.reason, occ.detail);
            return (
              <time
                key={occ.id}
                dateTime={occ.createdAt}
                title={occSub ? `${formatDateTimeTitle(occ.createdAt)} · ${occSub}` : formatDateTimeTitle(occ.createdAt)}
                className="inline-flex items-center rounded border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
              >
                {formatClockMinutes(occ.createdAt)}
              </time>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Activity -> Failover tab: live model health, threads currently pinned on a
 *  fallback model, and persisted switch & pause/recovery history. */
export function FailoverTab({
  windowDays,
  refreshToken = 0,
  onLoadingChange
}: {
  windowDays: number;
  refreshToken?: number;
  onLoadingChange?: (loading: boolean) => void;
}) {
  const nowMs = useNow();
  const [data, setData] = useState<ActivityFailoverResponse | null>(null);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [showHealthy, setShowHealthy] = useState(false);
  const [histType, setHistType] = useState<HistoryFilter>("all");
  const [histModel, setHistModel] = useState("");
  const [resumingRef, setResumingRef] = useState<string | null>(null);
  const [resettingThreadId, setResettingThreadId] = useState<string | null>(null);
  const [resettingBatch, setResettingBatch] = useState(false);
  const [inspectOpen, setInspectOpen] = useState(false);
  const [inspectModelRef, setInspectModelRef] = useState("");
  const [expandedGroupsState, setExpandedGroupsState] = useState<{
    forFilter: string;
    ids: ReadonlySet<string>;
  }>({ forFilter: "", ids: new Set() });
  const [localRefresh, setLocalRefresh] = useState(0);
  const [pager, setPager] = useState<{
    forKey: string;
    loadingMore: boolean;
    error: string;
    hasPagedOnce: boolean;
  }>({ forKey: "", loadingMore: false, error: "", hasPagedOnce: false });
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inspectReturnFocusRef = useRef<HTMLElement | null>(null);
  const reqGen = useRef(0);
  const olderAbortRef = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);

  const requestKey = `${windowDays}:${histType}:${histModel}:${refreshToken}:${localRefresh}`;
  const loading = settledKey !== requestKey;
  const pageMatchesKey = loadedKey === requestKey;
  const loadingMore = pager.forKey === requestKey && pager.loadingMore;
  const loadMoreError = pager.forKey === requestKey ? pager.error : "";
  const hasPagedOnce = pager.forKey === requestKey && pager.hasPagedOnce;

  useEffect(() => {
    onLoadingChange?.(loading);
  }, [loading, onLoadingChange]);

  useEffect(() => {
    olderAbortRef.current?.abort();
    olderAbortRef.current = null;
    loadingMoreRef.current = false;
    const controller = new AbortController();
    const gen = ++reqGen.current;
    const pauseSeq = nextPausedModelsSeq();
    void fetch(
      api.activityFailover({
        days: windowDays,
        type: histType,
        model: histModel || null,
        limit: HISTORY_PAGE_SIZE
      }),
      { signal: controller.signal }
    )
      .then((res) => readJson<ActivityFailoverResponse>(res))
      .then((body) => {
        if (controller.signal.aborted || gen !== reqGen.current) return;
        setData(body);
        setError("");
        setSettledKey(requestKey);
        setLoadedKey(requestKey);
        setPager({ forKey: requestKey, loadingMore: false, error: "", hasPagedOnce: false });
        usePausedModelsStore.getState().setPaused(
          body.models
            .filter((m) => m.status === "paused")
            .map((m) => ({
              ref: m.ref,
              label: m.label,
              until: m.pausedUntil ?? "",
              kind: m.kind ?? "other",
              ...(m.reason ? { reason: m.reason } : {})
            })),
          pauseSeq
        );
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || gen !== reqGen.current) return;
        setError(errorText(err));
        setSettledKey(requestKey);
      });
    return () => {
      controller.abort();
      olderAbortRef.current?.abort();
      olderAbortRef.current = null;
      loadingMoreRef.current = false;
    };
  }, [windowDays, histType, histModel, requestKey]);

  const events = useMemo(() => data?.events ?? [], [data?.events]);
  const hasMore = Boolean(pageMatchesKey && data?.hasMore);
  const oldest = events.length > 0 ? events[events.length - 1]! : null;

  const handleLoadMore = useCallback(() => {
    if (loading || !pageMatchesKey || loadingMoreRef.current || !hasMore || !oldest) return;
    loadingMoreRef.current = true;
    olderAbortRef.current?.abort();
    const controller = new AbortController();
    olderAbortRef.current = controller;
    const gen = reqGen.current;
    const key = requestKey;
    setPager((prev) => ({
      forKey: key,
      loadingMore: true,
      error: "",
      hasPagedOnce: prev.forKey === key && prev.hasPagedOnce
    }));
    void fetch(
      api.activityFailover({
        days: windowDays,
        type: histType,
        model: histModel || null,
        limit: HISTORY_PAGE_SIZE,
        before: oldest.createdAt,
        beforeId: oldest.id
      }),
      { signal: controller.signal }
    )
      .then((res) => readJson<ActivityFailoverResponse>(res))
      .then((body) => {
        if (controller.signal.aborted || gen !== reqGen.current) return;
        setData((prev) => {
          if (!prev) return body;
          const seen = new Set(prev.events.map((ev) => ev.id));
          const appended = body.events.filter((ev) => !seen.has(ev.id));
          const merged = [...prev.events, ...appended];
          return {
            ...prev,
            events: merged,
            totalEvents: Math.max(merged.length, body.totalEvents ?? prev.totalEvents ?? merged.length),
            hasMore: appended.length > 0 ? Boolean(body.hasMore) : false
          };
        });
        setPager({ forKey: key, loadingMore: false, error: "", hasPagedOnce: true });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || gen !== reqGen.current) return;
        setPager((prev) => ({
          forKey: key,
          loadingMore: false,
          error: errorText(err),
          hasPagedOnce: prev.forKey === key && prev.hasPagedOnce
        }));
      })
      .finally(() => {
        if (olderAbortRef.current === controller) {
          olderAbortRef.current = null;
          loadingMoreRef.current = false;
        }
      });
  }, [loading, pageMatchesKey, hasMore, oldest, requestKey, windowDays, histType, histModel]);

  const handleResume = useCallback(async (modelRef: string, label: string) => {
    setResumingRef(modelRef);
    try {
      const res = await fetch(api.activityFailoverResume, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelRef })
      });
      const body = await readJson<ActivityFailoverResumeResponse>(res);
      if ("error" in body) throw new Error(body.error);
      usePausedModelsStore.getState().removeModel(modelRef);
      void usePausedModelsStore.getState().refresh();
      toast.message(body.resumed ? `Resumed ${label}` : `${label} is already healthy`);
      setLocalRefresh((n) => n + 1);
    } catch (err) {
      toast.error(`Couldn't resume model: ${errorText(err)}`);
    } finally {
      setResumingRef(null);
    }
  }, []);

  const handleResetSticky = useCallback(async (item: StickyFallbackThreadDto) => {
    setResettingThreadId(item.threadId);
    try {
      const res = await fetch(api.agentThreadModel(item.threadId), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: null })
      });
      await readJson(res);
      if (item.fromRef) usePausedModelsStore.getState().removeModel(item.fromRef);
      void usePausedModelsStore.getState().refresh();
      toast.message(`Reset ${item.title} to Default`);
      setLocalRefresh((n) => n + 1);
    } catch (err) {
      toast.error(`Couldn't reset thread: ${errorText(err)}`);
    } finally {
      setResettingThreadId(null);
    }
  }, []);

  const handleResetManySticky = useCallback(async (items: readonly StickyFallbackThreadDto[]) => {
    if (items.length === 0) return;
    setResettingBatch(true);
    try {
      const results = await Promise.allSettled(
        items.map(async (item) => {
          const res = await fetch(api.agentThreadModel(item.threadId), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: null })
          });
          await readJson(res);
          return item;
        })
      );
      const clearedRefs = new Set<string>();
      let succeeded = 0;
      let failed = 0;
      let firstError = "";
      for (const result of results) {
        if (result.status === "fulfilled") {
          succeeded += 1;
          if (result.value.fromRef) clearedRefs.add(result.value.fromRef);
        } else {
          failed += 1;
          if (!firstError) firstError = errorText(result.reason);
        }
      }
      for (const ref of clearedRefs) {
        usePausedModelsStore.getState().removeModel(ref);
      }
      if (succeeded > 0) {
        void usePausedModelsStore.getState().refresh();
        setLocalRefresh((n) => n + 1);
      }
      if (failed === 0) {
        toast.message(`Reset ${succeeded} ${succeeded === 1 ? "thread" : "threads"} to Default`);
      } else if (succeeded > 0) {
        toast.error(`Reset ${succeeded} of ${items.length} threads; ${failed} failed: ${firstError}`);
      } else {
        toast.error(`Couldn't reset threads: ${firstError}`);
      }
    } finally {
      setResettingBatch(false);
    }
  }, []);

  const openInspect = useCallback((modelRef: string, trigger?: HTMLElement | null) => {
    inspectReturnFocusRef.current =
      trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setInspectModelRef(modelRef);
    setInspectOpen(true);
  }, []);

  const resolveInspectReturnFocus = useCallback((): HTMLElement | null => {
    const original = inspectReturnFocusRef.current;
    if (original?.isConnected) return original;
    const root = rootRef.current;
    if (!root) return null;
    return (
      root.querySelector<HTMLElement>(
        '[data-slot="failover-sticky-group"], [data-slot="failover-inspect-all"], [data-slot="failover-sticky-reset"], [data-slot="failover-reset-all"], [data-slot="failover-healthy-toggle"]'
      ) ?? null
    );
  }, []);

  const modelFilterOptions = useMemo<SearchSelectOption[]>(() => {
    const known = data?.eventModels ?? [];
    const options: SearchSelectOption[] = [
      { value: "", label: known.length > 0 ? `All models (${known.length})` : "All models" }
    ];
    const seen = new Set<string>();
    if (histModel) {
      const match = known.find((m) => m.ref === histModel);
      options.push({ value: histModel, label: match?.label ?? histModel });
      seen.add(histModel);
    }
    for (const item of known) {
      if (seen.has(item.ref)) continue;
      seen.add(item.ref);
      options.push({ value: item.ref, label: item.label });
    }
    return options;
  }, [data?.eventModels, histModel]);

  const models = useMemo(() => data?.models ?? [], [data?.models]);
  const routeChains = useMemo(() => buildRouteChains(models), [models]);
  const stickyThreads = useMemo(() => data?.stickyThreads ?? [], [data?.stickyThreads]);
  const stickyGroups = useMemo(() => groupStickyByTarget(stickyThreads), [stickyThreads]);
  const filterScopeKey = `${windowDays}:${histType}:${histModel}`;
  const expandedGroupIds = expandedGroupsState.forFilter === filterScopeKey ? expandedGroupsState.ids : null;
  const toggleEventGroup = useCallback(
    (id: string) => {
      setExpandedGroupsState((prev) => {
        const next = new Set(prev.forFilter === filterScopeKey ? prev.ids : []);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { forFilter: filterScopeKey, ids: next };
      });
    },
    [filterScopeKey]
  );
  // When filtered to a single model, intermediate switches between other models
  // on the same thread are omitted by the server query, so avoid collapsing
  // switch rows across hidden transitions while still collapsing status repeats.
  const collapsedEvents = useMemo(
    () => collapseFailoverEvents(events, nowMs, { collapseSwitches: histModel === "" }),
    [events, nowMs, histModel]
  );

  if (!data && loading) {
    return (
      <div className="py-8">
        <LoadingLine />
      </div>
    );
  }

  const issues = models.filter((m) => m.status !== "healthy");
  const healthy = models.filter((m) => m.status === "healthy");
  const attentionMeta = [
    `${issues.length} ${issues.length === 1 ? "model" : "models"}`,
    healthy.length > 0 ? `${healthy.length} healthy` : null
  ].filter(Boolean).join(" · ");

  const stickyUsesSummary = stickyThreads.length >= FALLBACK_SUMMARY_THRESHOLD;
  const stickyBusy = resettingBatch || resettingThreadId !== null;

  const totalEvents = data ? Math.max(events.length, data.totalEvents ?? events.length) : 0;
  const remainingEvents = hasMore ? Math.max(0, totalEvents - events.length) : 0;
  const historyMeta = hasMore
    ? `${events.length} of ${totalEvents} events`
    : `${events.length} ${events.length === 1 ? "event" : "events"}`;
  const hasHistoryFilter = histType !== "all" || histModel !== "";
  const windowSummary = data?.summary;
  const showSummaryStrip = Boolean(windowSummary && (windowSummary.switches > 0 || windowSummary.pauses > 0));

  const historyControls = (
    <div className="flex flex-col gap-2 pointer-coarse:gap-3 @min-[42rem]:flex-row @min-[42rem]:items-center @min-[42rem]:gap-2">
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        aria-label="Event type"
        value={histType}
        onValueChange={(value) => {
          if (value) setHistType(value as HistoryFilter);
        }}
      >
        {HISTORY_FILTERS.map((filter) => (
          <ToggleGroupItem key={filter.id} value={filter.id} className="h-6 px-2.5 text-2xs">
            {filter.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <SearchSelect
        aria-label="Filter history by model"
        value={histModel}
        options={modelFilterOptions}
        searchPlaceholder="Search models…"
        onValueChange={setHistModel}
        className="h-7 w-auto max-w-[min(18rem,calc(100vw-2rem))] border-border-soft px-2 font-mono text-2xs focus:border-ring focus:ring-ring/30 @max-[42rem]:h-8 @max-[42rem]:w-full @max-[42rem]:max-w-none"
        itemClassName="font-mono text-xs"
      />
    </div>
  );

  return (
    <div ref={rootRef} className="flex flex-col gap-5">
      {error && (
        <InlineError detail={error} onRetry={() => setLocalRefresh((n) => n + 1)}>
          {data ? "Couldn't refresh failover status. Showing the last loaded view." : "Couldn't load failover status."}
        </InlineError>
      )}

      {/* 1. Live model health: quiet 1-line strip when all healthy, Attention needed card when issues exist */}
      {models.length === 0 ? (
        <div className="rounded-lg border border-border-soft bg-panel px-3.5 py-5">
          <StateMessage title="No routed models configured yet." />
        </div>
      ) : issues.length === 0 ? (
        <div>
          <button
            type="button"
            data-slot="failover-healthy-toggle"
            aria-expanded={showHealthy}
            onClick={() => setShowHealthy((v) => !v)}
            className={cn(
              "hit relative flex w-full items-center justify-between gap-2.5 border border-border-soft bg-panel px-3.5 py-2.5 text-left transition-colors hover:bg-nav-hover pointer-coarse:min-h-11",
              showHealthy ? "rounded-t-lg" : "rounded-lg"
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="size-1.5 shrink-0 rounded-full bg-live" aria-hidden="true" />
              <span className="truncate text-xs font-medium text-foreground">
                All {healthy.length} routed {healthy.length === 1 ? "model" : "models"} healthy
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-faint">
              <span>{showHealthy ? "Hide routes" : "Routes"}</span>
              {showHealthy
                ? <ChevronUp className="size-3.5" aria-hidden="true" />
                : <ChevronDown className="size-3.5" aria-hidden="true" />}
            </span>
          </button>
          {showHealthy && (
            routeChains.length > 0 ? (
              <RouteChainMatrix chains={routeChains} attached />
            ) : (
              <div className="overflow-hidden rounded-b-lg border border-t-0 border-border-soft bg-panel">
                {healthy.map((model) => (
                  <ModelStatusRow
                    key={model.ref}
                    model={model}
                    nowMs={nowMs}
                    resuming={false}
                    onResume={handleResume}
                  />
                ))}
              </div>
            )
          )}
        </div>
      ) : (
        <div>
          <Section
            title="Attention needed"
            meta={attentionMeta}
            trailing={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-slot="failover-healthy-toggle"
                aria-expanded={showHealthy}
                onClick={() => setShowHealthy((v) => !v)}
                className="text-muted-foreground"
              >
                <span>{showHealthy ? "Hide routes" : "All routes"}</span>
                {showHealthy
                  ? <ChevronUp className="size-3" aria-hidden="true" />
                  : <ChevronDown className="size-3" aria-hidden="true" />}
              </Button>
            }
          >
            {issues.map((model) => (
              <ModelStatusRow
                key={model.ref}
                model={model}
                nowMs={nowMs}
                resuming={resumingRef === model.ref}
                onResume={handleResume}
              />
            ))}
          </Section>
          {showHealthy && (
            routeChains.length > 0 ? (
              <RouteChainMatrix chains={routeChains} />
            ) : healthy.length > 0 ? (
              <div className="mt-1.5 overflow-hidden rounded-lg border border-border-soft bg-panel">
                {healthy.map((model) => (
                  <ModelStatusRow
                    key={model.ref}
                    model={model}
                    nowMs={nowMs}
                    resuming={false}
                    onResume={handleResume}
                  />
                ))}
              </div>
            ) : null
          )}
        </div>
      )}

      {/* 2. Active threads sticky-locked on a fallback model (< 5 inline rows; >= 5 grouped by target model + Inspect modal) */}
      {stickyThreads.length > 0 && (
        <Section
          title="Threads on fallback"
          meta={
            stickyUsesSummary
              ? `${stickyThreads.length} threads · ${stickyGroups.length} ${stickyGroups.length === 1 ? "model" : "models"}`
              : `${stickyThreads.length} ${stickyThreads.length === 1 ? "thread" : "threads"}`
          }
          trailing={
            stickyUsesSummary ? (
              <div className="flex items-center gap-1.5">
                {stickyGroups.length > 1 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-slot="failover-inspect-all"
                    onClick={(event) => openInspect("", event.currentTarget)}
                    className="text-muted-foreground"
                  >
                    Inspect all
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-slot="failover-reset-all"
                  disabled={stickyBusy}
                  onClick={() => void handleResetManySticky(stickyThreads)}
                >
                  {resettingBatch ? "Resetting…" : "Reset all"}
                </Button>
              </div>
            ) : stickyThreads.length > 1 ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-slot="failover-reset-all"
                disabled={stickyBusy}
                onClick={() => void handleResetManySticky(stickyThreads)}
              >
                {resettingBatch ? "Resetting…" : "Reset all"}
              </Button>
            ) : undefined
          }
        >
          {stickyUsesSummary
            ? stickyGroups.map((group) => (
                <StickyModelGroupRow key={group.toRef} group={group} onInspect={openInspect} />
              ))
            : stickyThreads.map((item) => (
                <StickyThreadRow
                  key={item.threadId}
                  item={item}
                  nowMs={nowMs}
                  resetting={resettingBatch || resettingThreadId === item.threadId}
                  disabled={stickyBusy}
                  onReset={handleResetSticky}
                />
              ))}
        </Section>
      )}

      <FallbackThreadsModal
        open={inspectOpen}
        onOpenChange={setInspectOpen}
        stickyThreads={stickyThreads}
        initialModelRef={inspectModelRef}
        nowMs={nowMs}
        resettingThreadId={resettingThreadId}
        resettingBatch={resettingBatch}
        onResetOne={handleResetSticky}
        onResetMany={(items) => void handleResetManySticky(items)}
        returnFocus={resolveInspectReturnFocus}
      />

      {/* 3. Persisted switch & pause/recovery history */}
      <Section
        title="History"
        meta={historyMeta}
        trailing={<div className="@max-[42rem]:hidden">{historyControls}</div>}
        subheader={<div className="pb-0.5 @min-[42rem]:hidden">{historyControls}</div>}
      >
        {showSummaryStrip && windowSummary && (
          <div
            data-slot="failover-history-summary"
            className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-border-soft px-3.5 py-1.5 text-2xs text-faint"
          >
            <span>
              {windowDays}d:{" "}
              <strong className="font-semibold tabular-nums text-muted-foreground">{windowSummary.switches}</strong>{" "}
              {windowSummary.switches === 1 ? "switch" : "switches"} ·{" "}
              <strong className="font-semibold tabular-nums text-muted-foreground">{windowSummary.pauses}</strong>{" "}
              {windowSummary.pauses === 1 ? "pause" : "pauses"}
            </span>
            {windowSummary.mostPaused && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  Most paused:{" "}
                  <strong className="font-mono text-[10.5px] font-semibold text-muted-foreground">
                    {windowSummary.mostPaused.label}
                  </strong>{" "}
                  ({windowSummary.mostPaused.count})
                </span>
              </>
            )}
          </div>
        )}
        {events.length === 0 ? (
          <div className="px-3.5 py-5">
            <StateMessage
              title="No model switches or pause events recorded in this window."
              action={
                hasHistoryFilter ? (
                  <StateAction
                    onClick={() => {
                      setHistType("all");
                      setHistModel("");
                    }}
                  >
                    Show all events
                  </StateAction>
                ) : undefined
              }
            />
          </div>
        ) : (
          <>
            <div>
              {collapsedEvents.map((entry, idx) => {
                const prevDayKey = idx > 0 ? collapsedEvents[idx - 1]!.day.key : "";
                const showDayHead = Boolean(entry.day.key && entry.day.key !== prevDayKey);
                return (
                  <div key={entry.id} className="border-t border-border-soft first:border-t-0">
                    {showDayHead && (
                      <div
                        data-slot="failover-day-head"
                        className="border-b border-border-soft bg-background px-3.5 py-1.5 text-2xs font-semibold text-faint"
                      >
                        {entry.day.label}
                      </div>
                    )}
                    <HistoryEventRow
                      entry={entry}
                      expanded={Boolean(expandedGroupIds?.has(entry.id))}
                      onToggleExpand={toggleEventGroup}
                    />
                  </div>
                );
              })}
            </div>
            <FailoverHistoryFooter
              hasMore={hasMore}
              hasPagedOnce={hasPagedOnce}
              remaining={remainingEvents}
              loading={loading}
              loadingMore={loadingMore}
              failure={loadMoreError}
              onLoadMore={handleLoadMore}
            />
          </>
        )}
      </Section>
    </div>
  );
}

/** Auto-loads older failover history as the sentinel scrolls into view
 *  (matching Activity -> Logs), with a manual button fallback and inline retry
 *  on failure. Hidden on single-page views where all events fit up front. */
function FailoverHistoryFooter({
  hasMore,
  hasPagedOnce,
  remaining,
  loading,
  loadingMore,
  failure,
  onLoadMore
}: {
  hasMore: boolean;
  hasPagedOnce: boolean;
  remaining: number;
  loading: boolean;
  loadingMore: boolean;
  failure: string;
  onLoadMore: () => void;
}) {
  const failed = failure !== "";
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!hasMore || loading || loadingMore || failed) return undefined;
    if (typeof IntersectionObserver === "undefined") return undefined;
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
  }, [hasMore, loading, loadingMore, failed, onLoadMore]);

  if (!hasMore && !loadingMore) {
    if (!hasPagedOnce) return null;
    return (
      <div
        data-slot="failover-history-end"
        className="border-t border-border-soft px-4 py-3 text-center text-2xs text-muted-foreground"
      >
        No older events.
      </div>
    );
  }

  if (failed && !loadingMore) {
    return (
      <div
        data-slot="failover-load-error"
        className="border-t border-border-soft px-4 py-3 pointer-coarse:py-3.5"
      >
        <InlineError detail={failure} onRetry={onLoadMore}>Couldn't load older events.</InlineError>
      </div>
    );
  }

  return (
    <div
      ref={sentinelRef}
      className="flex items-center justify-center border-t border-border-soft px-4 py-3 pointer-coarse:py-3.5"
    >
      <button
        type="button"
        data-slot="failover-load-older"
        onClick={onLoadMore}
        disabled={loadingMore}
        className="hit relative inline-flex items-center gap-1.5 text-2xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
      >
        {loadingMore && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
        <span>{loadingMore ? "Loading older…" : "Load older"}</span>
        {!loadingMore && remaining > 0 && (
          <span className="font-mono tabular-nums text-faint">({remaining} more)</span>
        )}
      </button>
    </div>
  );
}
