import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { CindyQuotaBody } from "@/components/AcpQuota";
import {
  formatCurrency,
  formatEntrySummary,
  formatFetchedAgo,
  formatResetCountdown,
  formatResetTime,
  quotaToneForPercent,
  type QuotaTone,
  shortWindowLabel
} from "@/components/acp-quota-format";
import { InlineError, LoadingLine, StateAction, StateMessage } from "@/components/ViewState";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import { useAcpQuotaStore } from "@/store/acp-quotas";
import {
  groupQuotaPools,
  type QuotaAccountItem,
  type QuotaPool,
  type QuotaPoolWindow,
  type QuotaPoolWindowSegment
} from "./quota-pools";

const POOL_REFRESH_CONCURRENCY = 2;

const ERROR_STRIPE_STYLE: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(-45deg, color-mix(in srgb, var(--destructive) 16%, transparent) 0px, color-mix(in srgb, var(--destructive) 16%, transparent) 3px, color-mix(in srgb, var(--destructive) 42%, transparent) 3px, color-mix(in srgb, var(--destructive) 42%, transparent) 6px)"
};

function toneDotClass(tone: QuotaTone): string {
  if (tone === "danger") return "bg-destructive";
  if (tone === "warn") return "bg-meter-warn";
  return "bg-live";
}

function toneTextClass(tone: QuotaTone): string {
  if (tone === "danger") return "text-destructive";
  if (tone === "warn") return "text-meter-warn-fg";
  return "text-foreground";
}

function toneBarClass(tone: QuotaTone): string {
  if (tone === "danger") return "bg-destructive";
  if (tone === "warn") return "bg-meter-warn";
  return "bg-live";
}

function segmentReadout(
  segment: QuotaPoolWindowSegment,
  shortLabel: string,
  nowMs: number
): string {
  if (segment.status === "error") {
    return `${segment.providerName} · ${segment.error}`;
  }
  const reset = formatResetCountdown(segment.resetAt, nowMs);
  return reset
    ? `${segment.providerName} · ${shortLabel} ${segment.percent}% · resets ${reset}`
    : `${segment.providerName} · ${shortLabel} ${segment.percent}%`;
}

/** Dedicated Activity -> Quotas view: compact pool filter toolbar + 2-column
 *  self-sized pool cards with unified ghost icon actions and expandable
 *  per-account details. */
export function QuotasTab() {
  const providerNames = useAcpQuotaStore((s) => s.providerNames);
  const byProvider = useAcpQuotaStore((s) => s.byProvider);
  const lastKnownGroup = useAcpQuotaStore((s) => s.lastKnownGroup);
  const loaded = useAcpQuotaStore((s) => s.loaded);
  const loading = useAcpQuotaStore((s) => s.loading);
  const error = useAcpQuotaStore((s) => s.error);
  const refreshing = useAcpQuotaStore((s) => s.refreshing);
  const refreshStale = useAcpQuotaStore((s) => s.refreshStale);
  const refreshAll = useAcpQuotaStore((s) => s.refreshAll);
  const refreshProvider = useAcpQuotaStore((s) => s.refreshProvider);
  const nowMs = useNow();

  const [providerFilter, setProviderFilter] = useState<string>("all");
  const [expandedByPool, setExpandedByPool] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const state = useAcpQuotaStore.getState();
    // Avoid firing a duplicate automatic fetch if ActivityPage's initial mount
    // discovery just failed while this lazy tab was loading; user Retry/Refresh handles it.
    if (!state.loaded && state.error !== null) return;
    void refreshStale();
  }, [refreshStale]);

  const pools = useMemo(
    () => groupQuotaPools(providerNames, byProvider, lastKnownGroup),
    [providerNames, byProvider, lastKnownGroup]
  );

  const effectiveFilter =
    providerFilter !== "all" && pools.some((pool) => pool.id === providerFilter)
      ? providerFilter
      : "all";

  const visiblePools = useMemo(
    () =>
      effectiveFilter === "all"
        ? pools
        : pools.filter((pool) => pool.id === effectiveFilter),
    [pools, effectiveFilter]
  );

  const totalAccounts = providerNames.length;
  const totalAlerts = useMemo(
    () => pools.reduce((sum, pool) => sum + pool.alertCount, 0),
    [pools]
  );
  const anyDanger = useMemo(
    () => pools.some((pool) => pool.alertCount > 0 && pool.tone === "danger"),
    [pools]
  );
  const totalUnfetched = useMemo(
    () => pools.reduce((sum, pool) => sum + pool.unfetchedCount, 0),
    [pools]
  );

  const multiAccountPools = useMemo(
    () => visiblePools.filter((pool) => pool.accounts.length > 1),
    [visiblePools]
  );

  const isPoolExpanded = (pool: QuotaPool): boolean => {
    const explicit = expandedByPool[pool.id];
    if (explicit !== undefined) return explicit;
    // When focused on a single provider pool via the filter strip, show its
    // individual accounts immediately unless the user collapses it.
    return effectiveFilter !== "all" && visiblePools.length === 1;
  };

  const allExpanded =
    multiAccountPools.length > 0 && multiAccountPools.every((pool) => isPoolExpanded(pool));

  const togglePool = (poolId: string, currentlyExpanded: boolean) => {
    setExpandedByPool((prev) => ({ ...prev, [poolId]: !currentlyExpanded }));
  };

  const toggleAllPools = () => {
    const next = !allExpanded;
    setExpandedByPool((prev) => {
      const updated = { ...prev };
      for (const pool of multiAccountPools) {
        updated[pool.id] = next;
      }
      return updated;
    });
  };

  const refreshPool = (pool: QuotaPool) => {
    const queue = pool.accounts.map((account) => account.key);
    let cursor = 0;
    const workerCount = Math.min(POOL_REFRESH_CONCURRENCY, queue.length);
    for (let i = 0; i < workerCount; i++) {
      void (async () => {
        while (cursor < queue.length) {
          const key = queue[cursor++]!;
          await refreshProvider(key);
        }
      })();
    }
  };

  if (!loaded && loading && totalAccounts === 0) {
    return (
      <div data-slot="activity-quotas-loading" className="py-4">
        <LoadingLine>Loading subscription quotas…</LoadingLine>
      </div>
    );
  }

  if ((!loaded || error) && totalAccounts === 0) {
    return (
      <div data-slot="activity-quotas-error">
        <InlineError detail={error ?? undefined} onRetry={() => void refreshAll()}>
          Couldn&apos;t load subscription quotas.
        </InlineError>
      </div>
    );
  }

  if (totalAccounts === 0) {
    return (
      <div data-slot="activity-quotas-empty">
        <StateMessage
          title="No subscription quotas"
          detail="Sign in to a supported provider in Settings."
          action={
            <StateAction onClick={() => void refreshAll()}>
              {loading ? "Checking…" : "Refresh"}
            </StateAction>
          }
        />
      </div>
    );
  }

  const showToolbar =
    pools.length >= 2 || multiAccountPools.length > 0 || totalAlerts > 0 || totalUnfetched > 0;

  return (
    <div data-slot="activity-quotas-tab" className="@container flex min-w-0 flex-col gap-3.5">
      {error && (
        <InlineError detail={error} onRetry={() => void refreshAll()}>
          Couldn&apos;t refresh subscription quotas. Showing the last loaded figures.
        </InlineError>
      )}

      {showToolbar && (
        <div
          data-slot="quota-toolbar"
          className="flex flex-wrap items-center justify-between gap-2"
        >
          {pools.length >= 2 ? (
            <div
              data-slot="quota-pool-strip"
              role="group"
              aria-label="Filter by provider pool"
              className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-border-soft bg-background/70 p-0.5 pointer-coarse:gap-1"
            >
              <button
                type="button"
                aria-pressed={effectiveFilter === "all"}
                data-slot="quota-pool-chip"
                data-pool-filter="all"
                onClick={() => setProviderFilter("all")}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors pointer-coarse:min-h-11 pointer-coarse:px-3",
                  effectiveFilter === "all"
                    ? "border-border-soft bg-panel text-foreground shadow-2xs"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                )}
              >
                <span>All</span>
                <span className="num text-2xs opacity-65">{totalAccounts}</span>
              </button>

              {pools.map((pool) => {
                const active = effectiveFilter === pool.id;
                const poolAllUnfetched = pool.unfetchedCount === pool.accounts.length;
                return (
                  <button
                    key={pool.id}
                    type="button"
                    aria-pressed={active}
                    data-slot="quota-pool-chip"
                    data-pool-filter={pool.id}
                    onClick={() => setProviderFilter(pool.id)}
                    className={cn(
                      "inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors pointer-coarse:min-h-11 pointer-coarse:px-3",
                      active
                        ? "border-border-soft bg-panel text-foreground shadow-2xs"
                        : "border-transparent text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {pool.alertCount > 0 ? (
                      <span
                        className={cn("size-1.5 shrink-0 rounded-full", toneDotClass(pool.tone))}
                        aria-hidden
                      />
                    ) : poolAllUnfetched ? (
                      <span className="size-1.5 shrink-0 rounded-full bg-faint/60" aria-hidden />
                    ) : null}
                    <span className="truncate">{pool.label}</span>
                    <span className="num text-2xs opacity-65">{pool.accounts.length}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <span />
          )}

          <div className="flex flex-wrap items-center gap-2 text-2xs">
            {totalAlerts > 0 ? (
              <span
                data-slot="quota-alert-summary"
                className={cn(
                  "num rounded-full border px-2 py-0.5 font-semibold",
                  anyDanger
                    ? "border-destructive/30 bg-destructive/10 text-destructive"
                    : "border-meter-warn/30 bg-meter-warn/10 text-meter-warn-fg"
                )}
              >
                {totalAlerts} {totalAlerts === 1 ? "alert" : "alerts"}
              </span>
            ) : totalUnfetched > 0 ? (
              <span data-slot="quota-unchecked-summary" className="num text-faint">
                {totalUnfetched} unchecked
              </span>
            ) : null}

            {multiAccountPools.length > 0 && (
              <button
                type="button"
                data-slot="quota-toggle-all"
                onClick={toggleAllPools}
                className="inline-flex h-7 items-center rounded-md px-2 text-2xs font-medium text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:min-h-11 pointer-coarse:px-3"
              >
                {allExpanded ? "Collapse all" : "Expand all"}
              </button>
            )}
          </div>
        </div>
      )}

      <div
        data-slot="quota-pool-grid"
        className="grid grid-cols-1 items-start gap-3 @min-[44rem]:grid-cols-2"
      >
        {visiblePools.map((pool) => (
          <QuotaPoolCard
            key={pool.id}
            pool={pool}
            expanded={isPoolExpanded(pool)}
            onToggleExpand={() => togglePool(pool.id, isPoolExpanded(pool))}
            refreshing={refreshing}
            loadingAll={loading}
            onRefreshPool={() => refreshPool(pool)}
            onRefreshProvider={(key) => void refreshProvider(key)}
            nowMs={nowMs}
          />
        ))}
      </div>
    </div>
  );
}

type SelectedSegment = { windowId: string; key: string };

function resolveSegmentReadout(
  pool: QuotaPool,
  target: SelectedSegment | null,
  nowMs: number
): string {
  if (!target) return "";
  const win = pool.windows.find((w) => w.id === target.windowId);
  if (!win) return "";
  const seg = win.segments.find((s) => s.key === target.key);
  if (!seg) return "";
  return segmentReadout(seg, win.shortLabel, nowMs);
}

function QuotaPoolCard({
  pool,
  expanded,
  onToggleExpand,
  refreshing,
  loadingAll,
  onRefreshPool,
  onRefreshProvider,
  nowMs
}: {
  pool: QuotaPool;
  expanded: boolean;
  onToggleExpand: () => void;
  refreshing: Readonly<Record<string, boolean>>;
  loadingAll: boolean;
  onRefreshPool: () => void;
  onRefreshProvider: (key: string) => void;
  nowMs: number;
}) {
  const [hoveredSeg, setHoveredSeg] = useState<SelectedSegment | null>(null);
  const [pinnedSeg, setPinnedSeg] = useState<SelectedSegment | null>(null);

  const isSingle = pool.accounts.length === 1;
  const allUnfetched = pool.accounts.every((a) => !a.entry || a.entry.status === "unfetched");
  const fetchedAgo = pool.latestFetchedAt ? formatFetchedAgo(pool.latestFetchedAt, nowMs) : "";
  const borderClass =
    pool.alertCount > 0 && pool.tone === "danger"
      ? "border-destructive/30"
      : pool.alertCount > 0 && pool.tone === "warn"
        ? "border-meter-warn/30"
        : "border-border-soft";

  if (isSingle) {
    const account = pool.accounts[0]!;
    const entry = account.entry;
    const busy = Boolean(refreshing[account.key]) || (loadingAll && !entry);
    const showProviderSub = account.providerName.trim().toLowerCase() !== pool.label.trim().toLowerCase();

    return (
      <div
        data-slot="quota-pool-card"
        data-pool-id={pool.id}
        className={cn(
          "@container flex flex-col overflow-hidden rounded-xl border bg-panel transition-colors",
          borderClass
        )}
      >
        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn("size-2 shrink-0 rounded-full", allUnfetched ? "bg-faint/60" : toneDotClass(pool.tone))}
              aria-hidden
            />
            <span className="truncate text-sm font-semibold text-foreground">{pool.label}</span>
            {showProviderSub && (
              <span className="truncate font-mono text-2xs text-faint">
                {account.providerName}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {fetchedAgo && (
              <span className="hidden text-2xs tabular-nums text-faint @min-[26rem]:inline">{fetchedAgo}</span>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => onRefreshProvider(account.key)}
              title={`Refresh ${account.providerName}`}
              aria-label={`Refresh ${account.providerName} quota`}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-sel hover:text-foreground disabled:opacity-40 pointer-coarse:size-11"
            >
              <RefreshCw className={cn("size-3.5", busy && "animate-spin")} aria-hidden />
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2.5 px-3.5 pb-3 pt-0.5">
          {entry?.status === "error" ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-2xs text-destructive break-words [overflow-wrap:anywhere]">
              {entry.error || "Could not load subscription quota from CLI."}
            </div>
          ) : entry?.status === "ok" && entry.balance ? (
            <CindyQuotaBody balance={entry.balance} columns={1} />
          ) : entry?.status === "ok" && pool.windows.length > 0 ? (
            <div className="flex flex-col gap-2.5">
              {pool.windows.map((win) => (
                <SingleAccountWindowBar key={win.id} window={win} nowMs={nowMs} />
              ))}
            </div>
          ) : (
            <p className="text-2xs text-faint">Not checked yet.</p>
          )}
        </div>
      </div>
    );
  }

  const poolBusy = pool.accounts.some(
    (account) => Boolean(refreshing[account.key]) || (loadingAll && !account.entry)
  );
  const displayedHint =
    resolveSegmentReadout(pool, hoveredSeg, nowMs) ||
    resolveSegmentReadout(pool, pinnedSeg, nowMs);

  return (
    <div
      data-slot="quota-pool-card"
      data-pool-id={pool.id}
      className={cn(
        "@container flex flex-col overflow-hidden rounded-xl border bg-panel transition-colors",
        borderClass
      )}
    >
      <div className="flex items-center justify-between gap-1 px-2 py-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          data-slot="quota-pool-toggle"
          onClick={onToggleExpand}
          className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-sel/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 pointer-coarse:min-h-11"
        >
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              allUnfetched ? "bg-faint/60" : toneDotClass(pool.tone)
            )}
            aria-hidden
          />
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="max-w-full truncate text-sm font-semibold text-foreground">{pool.label}</span>
            <span className="num shrink-0 text-2xs text-faint">
              {pool.accounts.length}
              <span className="hidden @min-[22rem]:inline"> accounts</span>
            </span>
            {pool.alertCount > 0 && (
              <span
                className={cn(
                  "num shrink-0 rounded-full border px-1.5 py-px text-[10px] font-semibold",
                  pool.tone === "danger"
                    ? "border-destructive/30 bg-destructive/10 text-destructive"
                    : "border-meter-warn/30 bg-meter-warn/10 text-meter-warn-fg"
                )}
              >
                {pool.alertCount} alert
              </span>
            )}
          </span>
          <span className="inline-flex shrink-0 items-center text-faint">
            {expanded ? (
              <ChevronUp className="size-3.5" aria-hidden />
            ) : (
              <ChevronDown className="size-3.5" aria-hidden />
            )}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1 pr-0.5">
          {fetchedAgo && (
            <span className="hidden text-2xs tabular-nums text-faint @min-[26rem]:inline">{fetchedAgo}</span>
          )}
          <button
            type="button"
            data-slot="quota-pool-refresh"
            disabled={poolBusy}
            onClick={onRefreshPool}
            title={`Refresh ${pool.label} pool`}
            aria-label={`Refresh ${pool.label} pool`}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-sel hover:text-foreground disabled:opacity-40 pointer-coarse:size-11"
          >
            <RefreshCw className={cn("size-3.5", poolBusy && "animate-spin")} aria-hidden />
          </button>
        </div>
      </div>

      <div className="flex flex-col gap-2.5 px-3.5 pb-3 pt-0.5">
        {pool.windows.map((win) => (
          <SegmentedPoolWindowBar
            key={win.id}
            window={win}
            nowMs={nowMs}
            onHover={setHoveredSeg}
            onPin={(next) =>
              setPinnedSeg((prev) =>
                prev && prev.windowId === next.windowId && prev.key === next.key ? null : next
              )
            }
          />
        ))}

        {pool.creditOnlyAccounts.length > 0 && (
          <div className="flex flex-col gap-1 border-t border-border-soft/70 pt-2 text-xs">
            {pool.creditOnlyAccounts.map((account) => {
              const balance = account.entry?.status === "ok" ? account.entry.balance : undefined;
              const kindLabel =
                balance?.kind === "org"
                  ? "Organization budget"
                  : balance?.kind === "personal"
                    ? "Personal credits"
                    : "Balance";
              const summary =
                balance?.kind === "org" && balance.unlimited
                  ? `Unlimited · Spent ${formatCurrency(balance.spend, balance.currency)}`
                  : balance?.kind === "unavailable"
                    ? balance.reason || "Unavailable"
                    : account.entry?.status === "ok"
                      ? formatEntrySummary(account.entry, false)
                      : "";
              return (
                <div key={account.key} className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-muted-foreground">
                    {kindLabel} · <span className="font-mono text-2xs">{account.providerName}</span>
                  </span>
                  <span className="num shrink-0 font-semibold text-foreground">{summary || "—"}</span>
                </div>
              );
            })}
          </div>
        )}

        {pool.windows.length === 0 && pool.creditOnlyAccounts.length === 0 && (
          pool.accounts.some((a) => a.entry?.status === "error") ? (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-2xs text-destructive">
              {pool.accounts.every((a) => a.entry?.status === "error")
                ? "All accounts in this pool returned an error. Expand to inspect and retry."
                : "Some accounts in this pool returned an error. Expand to inspect or refresh."}
            </div>
          ) : (
            <p className="text-2xs text-faint">Not checked yet.</p>
          )
        )}

        {displayedHint && (
          <div
            data-slot="quota-segment-readout"
            className="min-w-0 truncate font-mono text-2xs text-muted-foreground"
          >
            {displayedHint}
          </div>
        )}
      </div>

      {expanded && (
        <div
          data-slot="quota-pool-accounts"
          className="divide-y divide-border-soft border-t border-border-soft bg-background/55"
        >
          {pool.accounts.map((account) => (
            <PoolAccountRow
              key={account.key}
              account={account}
              busy={Boolean(refreshing[account.key]) || (loadingAll && !account.entry)}
              onRefresh={() => onRefreshProvider(account.key)}
              nowMs={nowMs}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SingleAccountWindowBar({ window, nowMs }: { window: QuotaPoolWindow; nowMs: number }) {
  const seg = window.segments[0];
  if (!seg || seg.status === "error") return null;
  const countdown = formatResetCountdown(seg.resetAt, nowMs);
  const resetText = countdown ? `resets ${countdown}` : formatResetTime(seg.resetAt, nowMs);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground">
          {window.title}
          {resetText && (
            <span className="ml-1.5 text-2xs font-normal tabular-nums text-faint">
              {resetText}
            </span>
          )}
        </span>
        <span className={cn("num shrink-0 font-semibold", toneTextClass(seg.tone))}>
          {seg.percent}%
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-sel">
        <div
          className={cn("h-full rounded-full transition-[width] duration-200", toneBarClass(seg.tone))}
          style={{ width: `${seg.percent}%` }}
        />
      </div>
    </div>
  );
}

function SegmentedPoolWindowBar({
  window,
  nowMs,
  onHover,
  onPin
}: {
  window: QuotaPoolWindow;
  nowMs: number;
  onHover: (target: SelectedSegment | null) => void;
  onPin: (target: SelectedSegment) => void;
}) {
  const nextReset = formatResetCountdown(window.nextResetAt, nowMs);
  const avgTone = window.avgPercent !== null ? quotaToneForPercent(window.avgPercent) : "danger";

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground">
          {window.title}
          {nextReset && (
            <span className="ml-1.5 text-2xs font-normal tabular-nums text-faint">
              resets {nextReset}
            </span>
          )}
        </span>
        <span className={cn("num shrink-0 font-semibold", toneTextClass(avgTone))}>
          {window.avgPercent !== null ? `${window.avgPercent}%` : "Unavailable"}
        </span>
      </div>

      <div
        data-slot="quota-segmented-bar"
        data-window={window.id}
        className="flex items-center gap-1"
      >
        {window.segments.map((seg) => {
          const hint = segmentReadout(seg, window.shortLabel, nowMs);
          const target: SelectedSegment = { windowId: window.id, key: seg.key };
          return (
            <button
              key={seg.key}
              type="button"
              data-slot="quota-segment"
              data-provider={seg.providerName}
              data-status={seg.status}
              aria-label={hint}
              title={hint}
              onMouseEnter={() => onHover(target)}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover(target)}
              onBlur={() => onHover(null)}
              onClick={() => onPin(target)}
              className="group -my-1.5 flex flex-1 cursor-pointer items-center rounded-[4px] py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:-my-3.5 pointer-coarse:py-3.5"
            >
              <span className="relative block h-2 w-full overflow-hidden rounded-[3px] bg-sel transition-transform pointer-fine:group-hover:scale-y-125">
                {seg.status === "error" ? (
                  <span className="block h-full w-full" style={ERROR_STRIPE_STYLE} />
                ) : (
                  <span
                    className={cn("block h-full rounded-[2px] transition-[width] duration-200", toneBarClass(seg.tone))}
                    style={{ width: `${seg.percent}%` }}
                  />
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PoolAccountRow({
  account,
  busy,
  onRefresh,
  nowMs
}: {
  account: QuotaAccountItem;
  busy: boolean;
  onRefresh: () => void;
  nowMs: number;
}) {
  const entry = account.entry;
  const isError = entry?.status === "error";

  return (
    <div
      data-slot="quota-account-row"
      data-provider={account.providerName}
      className={cn(
        "flex justify-between gap-2.5 py-2 pl-3.5 pr-2 pointer-coarse:py-2.5",
        isError ? "items-start" : "items-center"
      )}
    >
      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col gap-1",
          !isError && "@min-[24rem]:flex-row @min-[24rem]:items-center @min-[24rem]:justify-between @min-[24rem]:gap-3"
        )}
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              !entry || entry.status === "unfetched" ? "bg-faint/60" : toneDotClass(account.tone)
            )}
            aria-hidden
          />
          <span title={account.providerName} className="truncate font-mono text-xs font-medium text-foreground">
            {account.providerName}
          </span>
        </span>

        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs tabular-nums">
          {isError ? (
            <span
              data-slot="quota-account-error"
              className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 leading-snug text-destructive break-words [overflow-wrap:anywhere]"
            >
              {entry.error || "Unavailable"}
            </span>
          ) : entry?.status === "ok" && entry.buckets.length > 0 ? (
            entry.buckets.map((bucket) => {
              const pct = Math.min(100, Math.max(0, Math.round(bucket.remainingPercent)));
              const tone = quotaToneForPercent(pct);
              const reset = formatResetCountdown(bucket.resetAt, nowMs);
              return (
                <span key={bucket.id} className={cn("inline-flex items-baseline gap-1", toneTextClass(tone))}>
                  <span className="text-faint">{shortWindowLabel(bucket.window)}</span>
                  <span className="font-semibold">{pct}%</span>
                  {reset && <span className="text-[10px] text-faint">{reset}</span>}
                </span>
              );
            })
          ) : entry?.status === "ok" && entry.balance ? (
            <span className="font-semibold text-foreground">
              {entry.balance.kind === "unavailable"
                ? entry.balance.reason || "Balance unavailable"
                : formatEntrySummary(entry, false) || "Unavailable"}
            </span>
          ) : entry?.status === "unfetched" ? (
            <span className="text-faint">{busy ? "Checking…" : "Not checked yet"}</span>
          ) : (
            <span className="text-faint">Pending</span>
          )}
        </div>
      </div>

      <button
        type="button"
        disabled={busy}
        onClick={onRefresh}
        title={`Refresh ${account.providerName}`}
        aria-label={`Refresh ${account.providerName} quota`}
        className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-sel hover:text-foreground disabled:opacity-40 pointer-coarse:size-11"
      >
        <RefreshCw className={cn("size-3.5", busy && "animate-spin")} aria-hidden />
      </button>
    </div>
  );
}
