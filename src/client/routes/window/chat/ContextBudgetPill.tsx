import { useMemo, useState, type CSSProperties } from "react";
import { ChevronDown, ChevronUp, RefreshCw, X } from "lucide-react";
import { useInRouterContext } from "react-router";
import { positiveNumberOrNull } from "@shared/positive-number";
import {
  formatCompactCredits,
  formatCurrency,
  formatEntrySummary,
  formatResetCountdown,
  mostConstrainedBucket,
  quotaToneForPercent,
  shortWindowLabel,
  type QuotaTone
} from "@/components/acp-quota-format";
import { NavButton } from "@/components/NavButton";
import { ResponsivePopover } from "@/components/ResponsivePopover";
import { BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import {
  groupQuotaPools,
  type QuotaAccountItem,
  type QuotaPool
} from "@/routes/activity/quotas/quota-pools";
import type { AgentContextUsage } from "@/store/agent-chat";
import { useAcpQuotaStore } from "@/store/acp-quotas";

const RING_RADIUS = 7.25;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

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

/** How full the conversation's context is, measured on the last successful
 *  agent call. In chat headers this renders as a compact circular progress
 *  ring that opens a popover/sheet combining Context window details with all
 *  configured Subscription Quotas. Inside a worker's actions menu (`inMenu`)
 *  it stays a static inline meter line above Compact now. */
export function ContextBudgetPill({
  usage,
  compact = false,
  inMenu = false
}: {
  usage: AgentContextUsage | null;
  compact?: boolean;
  inMenu?: boolean;
}) {
  if (inMenu) {
    return <WorkerContextMenuLine usage={usage} />;
  }
  return <ContextQuotasRing usage={usage} compact={compact} />;
}

/** Static inline meter inside a worker's actions menu (`inMenu`). */
function WorkerContextMenuLine({ usage }: { usage: AgentContextUsage | null }) {
  const inputTokens = positiveNumberOrNull(usage?.inputTokens);
  const budgetTokens = positiveNumberOrNull(usage?.budgetTokens);
  if (inputTokens === null || budgetTokens === null) return null;
  const percent = Math.max(0, Math.round((inputTokens / budgetTokens) * 100));
  const fillPercent = Math.min(percent, 100);
  const level = percent >= 95 ? "full" : percent >= 85 ? "near" : "room";
  const fillTone = { room: "bg-faint", near: "bg-meter-warn", full: "bg-destructive" }[level];
  const textTone = { room: "text-faint", near: "text-meter-warn-fg", full: "text-destructive" }[level];
  const title = `Last successful agent call used ${formatTokenCount(inputTokens)} of ${formatTokenCount(budgetTokens)} compression budget.`;

  return (
    <div
      data-slot="context-line"
      className={cn("flex shrink-0 items-center gap-1.5 px-2 py-1.5 text-2xs", textTone)}
      title={title}
      aria-label={title}
    >
      <span className="block h-1 w-9 overflow-hidden rounded-full bg-sel">
        <span
          className={cn(
            "block h-full rounded-full transition-[width,background-color] duration-300 ease-(--ease-ui) motion-reduce:transition-none",
            fillTone
          )}
          style={{ width: `${fillPercent}%` }}
        />
      </span>
      <span className="whitespace-nowrap">
        <span>Context </span>
        {percent}%
      </span>
    </div>
  );
}

/** Compact circular context ring in chat headers that opens the Context &
 *  Subscription Quotas popover (desktop) or content-fitted BottomSheet (phone). */
function ContextQuotasRing({ usage, compact }: { usage: AgentContextUsage | null; compact: boolean }) {
  const inputTokens = positiveNumberOrNull(usage?.inputTokens);
  const budgetTokens = positiveNumberOrNull(usage?.budgetTokens);
  const hasContext = inputTokens !== null && budgetTokens !== null;

  // Keep the closed header ring subscribed only to whether any quota provider
  // exists; heavy quota pool grouping and 15s relative-time ticks mount only
  // inside `ContextQuotasPopoverBody` while the popover/sheet is open.
  const hasQuotas = useAcpQuotaStore((s) => s.providerNames.length > 0);
  const refreshStale = useAcpQuotaStore((s) => s.refreshStale);

  const [open, setOpen] = useState(false);

  // Hide completely when there is neither a measured context nor any configured
  // subscription quota provider, so fresh non-subscription chats stay quiet.
  if (!hasContext && !hasQuotas) return null;

  const percent = hasContext ? Math.max(0, Math.round((inputTokens / budgetTokens) * 100)) : 0;
  const fillPercent = Math.min(percent, 100);
  const level = !hasContext ? "empty" : percent >= 95 ? "full" : percent >= 85 ? "near" : "room";
  const ringTone = {
    empty: "text-faint",
    room: "text-muted-foreground",
    near: "text-meter-warn",
    full: "text-destructive"
  }[level];
  const barFillTone = {
    empty: "bg-faint",
    room: "bg-muted-foreground",
    near: "bg-meter-warn",
    full: "bg-destructive"
  }[level];
  const pctTextTone = {
    empty: "text-faint",
    room: "text-foreground",
    near: "text-meter-warn-fg",
    full: "text-destructive"
  }[level];

  const dashOffset = RING_CIRCUMFERENCE * (1 - fillPercent / 100);
  const ariaLabel = hasContext
    ? `Last successful agent call used ${formatTokenCount(inputTokens)} of ${formatTokenCount(budgetTokens)} compression budget.`
    : "Subscription quotas";

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      void refreshStale();
    }
  };

  return (
    <ResponsivePopover
      title="Context & Quotas"
      open={open}
      onOpenChange={handleOpenChange}
      popoverSlot="context-quotas-popover"
      sheetSlot="context-quotas-sheet"
      popoverSide="bottom"
      popoverAlign="end"
      popoverClassName="w-[21.5rem] max-w-[calc(100vw-1.5rem)] overflow-hidden p-0"
      sheetFitContent
      sheetHeader={({ close }) => (
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border-soft px-4">
          <BottomSheetTitle className="text-sm font-semibold text-foreground">
            Context &amp; Quotas
          </BottomSheetTitle>
          <BottomSheetClose asChild>
            <button
              type="button"
              onClick={close}
              aria-label="Close"
              className="-mr-2 flex size-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sel hover:text-foreground"
            >
              <X className="size-4" aria-hidden />
            </button>
          </BottomSheetClose>
        </div>
      )}
      sheetBodyClassName="p-0"
      trigger={(props) => (
        <button
          {...props}
          type="button"
          data-slot="context-ring-trigger"
          data-level={level}
          data-compact={compact ? "" : undefined}
          aria-label={ariaLabel}
          title={ariaLabel}
          className={cn(
            "hit relative inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:size-8",
            open && "bg-sel"
          )}
        >
          <span className="relative inline-flex size-[19px] items-center justify-center">
            <svg
              width="19"
              height="19"
              viewBox="0 0 19 19"
              aria-hidden
              className="block"
            >
              <circle
                cx="9.5"
                cy="9.5"
                r={RING_RADIUS}
                fill="none"
                stroke="currentColor"
                strokeWidth="2.1"
                className="text-foreground/15"
              />
              {fillPercent > 0 && (
                <circle
                  data-slot="context-ring-progress"
                  cx="9.5"
                  cy="9.5"
                  r={RING_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.1"
                  strokeLinecap="round"
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={dashOffset}
                  transform="rotate(-90 9.5 9.5)"
                  className={cn(
                    "transition-[stroke-dashoffset,color] duration-300 ease-(--ease-ui) motion-reduce:transition-none",
                    ringTone
                  )}
                />
              )}
            </svg>
          </span>
        </button>
      )}
    >
      {({ close, isMobile }) => (
        open ? (
          <ContextQuotasPopoverBody
            close={close}
            isMobile={isMobile}
            hasContext={hasContext}
            inputTokens={inputTokens}
            budgetTokens={budgetTokens}
            percent={percent}
            fillPercent={fillPercent}
            level={level}
            pctTextTone={pctTextTone}
            barFillTone={barFillTone}
          />
        ) : null
      )}
    </ResponsivePopover>
  );
}

function ContextQuotasPopoverBody({
  close,
  isMobile,
  hasContext,
  inputTokens,
  budgetTokens,
  percent,
  fillPercent,
  level,
  pctTextTone,
  barFillTone
}: {
  close: () => void;
  isMobile: boolean;
  hasContext: boolean;
  inputTokens: number | null;
  budgetTokens: number | null;
  percent: number;
  fillPercent: number;
  level: "empty" | "room" | "near" | "full";
  pctTextTone: string;
  barFillTone: string;
}) {
  const providerNames = useAcpQuotaStore((s) => s.providerNames);
  const byProvider = useAcpQuotaStore((s) => s.byProvider);
  const lastKnownGroup = useAcpQuotaStore((s) => s.lastKnownGroup);
  const quotaLoaded = useAcpQuotaStore((s) => s.loaded);
  const quotaLoading = useAcpQuotaStore((s) => s.loading);
  const quotaError = useAcpQuotaStore((s) => s.error);
  const refreshing = useAcpQuotaStore((s) => s.refreshing);
  const refreshAll = useAcpQuotaStore((s) => s.refreshAll);
  const refreshProvider = useAcpQuotaStore((s) => s.refreshProvider);
  const [expandedPools, setExpandedPools] = useState<Record<string, boolean>>({});
  const inRouter = useInRouterContext();
  const nowMs = useNow();

  const pools = useMemo(
    () => groupQuotaPools(providerNames, byProvider, lastKnownGroup),
    [providerNames, byProvider, lastKnownGroup]
  );
  const showQuotasSection = providerNames.length > 0 || quotaLoading || Boolean(quotaError);
  const togglePool = (poolId: string) => {
    setExpandedPools((prev) => ({ ...prev, [poolId]: !prev[poolId] }));
  };

  return (
    <div className="flex flex-col">
      <div className={cn("flex flex-col divide-y divide-border-soft", !isMobile && "max-h-[min(28rem,calc(100vh-7rem))] overflow-y-auto")}>
        {/* Section 1: Context window */}
        <div data-slot="context-popover-section" className="flex flex-col gap-2 px-3.5 py-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="label-micro text-faint">
              Context window
            </span>
            {hasContext && inputTokens !== null && budgetTokens !== null ? (
              <span className="num text-2xs text-muted-foreground">
                {formatTokenCount(inputTokens)} / {formatTokenCount(budgetTokens)} tokens
              </span>
            ) : (
              <span className="text-2xs text-faint">No calls yet</span>
            )}
          </div>

          {hasContext && (
            <>
              <div className="flex items-baseline justify-between gap-2">
                <span className={cn("num text-sm font-semibold leading-none", pctTextTone)}>
                  {percent}%
                </span>
                <span className="text-2xs text-faint">
                  {level === "full"
                    ? "Next turn will likely compact"
                    : level === "near"
                      ? "Nearing auto-compaction"
                      : "Measured on last call"}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-sel">
                <div
                  data-slot="context-popover-bar"
                  className={cn(
                    "h-full rounded-full transition-[width,background-color] duration-300 ease-(--ease-ui) motion-reduce:transition-none",
                    barFillTone
                  )}
                  style={{ width: `${fillPercent}%` }}
                />
              </div>
            </>
          )}
        </div>

        {/* Section 2: Subscription quotas */}
        {showQuotasSection && (
          <div data-slot="quotas-popover-section" className="flex flex-col gap-2.5 px-3.5 py-3">
            <div className="flex items-center justify-between gap-2">
              <span className="label-micro text-faint">
                Subscription quotas{providerNames.length > 0 ? ` (${providerNames.length})` : ""}
              </span>
              <button
                type="button"
                disabled={quotaLoading}
                onClick={() => void refreshAll()}
                aria-label="Refresh all quotas"
                className="hit relative inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-sel hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className={cn("size-3", quotaLoading && "animate-spin")} aria-hidden />
                {quotaLoading ? "Checking…" : "Refresh"}
              </button>
            </div>

            {!quotaLoaded && quotaLoading && providerNames.length === 0 ? (
              <LoadingLine>Loading quotas…</LoadingLine>
            ) : quotaError && providerNames.length === 0 ? (
              <InlineError detail={quotaError} onRetry={() => void refreshAll()}>
                Couldn&apos;t load subscription quotas.
              </InlineError>
            ) : (
              <>
                {quotaError && (
                  <InlineError detail={quotaError} onRetry={() => void refreshAll()}>
                    Couldn&apos;t refresh quotas.
                  </InlineError>
                )}
                <div className="flex flex-col gap-1.5">
                  {pools.map((pool) => (
                    <PopoverQuotaPoolRow
                      key={pool.id}
                      pool={pool}
                      expanded={Boolean(expandedPools[pool.id])}
                      onToggle={() => togglePool(pool.id)}
                      refreshing={refreshing}
                      loadingAll={quotaLoading}
                      onRefreshProvider={(key) => void refreshProvider(key)}
                      nowMs={nowMs}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {showQuotasSection && inRouter && (
        <div className="flex items-center justify-end gap-2 border-t border-border-soft bg-background/70 px-3.5 py-2 text-2xs text-faint">
          <NavButton
            to="/activity?tab=quotas"
            data-slot="context-popover-all-quotas"
            onClick={close}
            className="hit relative inline-flex shrink-0 items-center font-semibold text-foreground hover:underline"
          >
            All quotas →
          </NavButton>
        </div>
      )}
    </div>
  );
}

function PopoverQuotaPoolRow({
  pool,
  expanded,
  onToggle,
  refreshing,
  loadingAll,
  onRefreshProvider,
  nowMs
}: {
  pool: QuotaPool;
  expanded: boolean;
  onToggle: () => void;
  refreshing: Readonly<Record<string, boolean>>;
  loadingAll: boolean;
  onRefreshProvider: (key: string) => void;
  nowMs: number;
}) {
  const multi = pool.accounts.length > 1;
  const earliestReset = useMemo(() => {
    let bestIso: string | null = null;
    let bestMs = Infinity;
    for (const account of pool.accounts) {
      if (account.entry?.status !== "ok" || account.entry.buckets.length === 0) continue;
      const resetAt = mostConstrainedBucket(account.entry.buckets).resetAt;
      if (!resetAt) continue;
      const ms = Date.parse(resetAt);
      if (Number.isFinite(ms) && ms > 0 && ms < bestMs) {
        bestMs = ms;
        bestIso = resetAt;
      }
    }
    return formatResetCountdown(bestIso, nowMs);
  }, [pool.accounts, nowMs]);

  const rightSummary = (() => {
    if (pool.avgMinPercent !== null) {
      const tone = quotaToneForPercent(pool.avgMinPercent);
      return (
        <span className={cn("num font-semibold", toneTextClass(tone))}>
          {pool.avgMinPercent}%{multi ? " avg" : ""}
        </span>
      );
    }
    if (pool.creditOnlyAccounts.length > 0) {
      if (pool.creditOnlyAccounts.length === 1) {
        const only = pool.creditOnlyAccounts[0]!;
        if (only.entry?.status === "ok" && only.entry.balance?.kind === "unavailable") {
          return <span className="font-medium text-muted-foreground">Unavailable</span>;
        }
        const text = only.entry?.status === "ok" ? formatEntrySummary(only.entry, true) : "";
        return <span className="num font-semibold text-foreground">{text || "Balance"}</span>;
      }
      const balances = pool.creditOnlyAccounts
        .map((account) => (account.entry?.status === "ok" ? account.entry.balance : undefined))
        .filter((b): b is NonNullable<typeof b> => Boolean(b));
      if (balances.length === pool.creditOnlyAccounts.length && balances.every((b) => b.kind === "personal")) {
        const nums = balances.map((b) => Number(b.available.trim()));
        if (nums.every((n) => Number.isFinite(n))) {
          const total = nums.reduce((sum, n) => sum + n, 0);
          return <span className="num font-semibold text-foreground">{formatCompactCredits(String(total))} cr</span>;
        }
      }
      if (balances.length === pool.creditOnlyAccounts.length && balances.every((b) => b.kind === "org" && b.unlimited)) {
        return <span className="font-semibold text-foreground">Unlimited</span>;
      }
      return <span className="num font-medium text-muted-foreground">{pool.creditOnlyAccounts.length} balances</span>;
    }
    if (pool.accounts.some((a) => a.entry?.status === "error")) {
      return <span className="font-semibold text-destructive">Error</span>;
    }
    return <span className="font-medium text-faint">Not checked</span>;
  })();

  const allUnfetched = pool.accounts.length > 0 && pool.accounts.every((a) => a.entry?.status === "unfetched");

  return (
    <div
      data-slot="popover-quota-pool"
      data-pool-id={pool.id}
      className="overflow-hidden rounded-lg border border-border-soft bg-background/60"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex min-h-10 w-full flex-col gap-1.5 px-2.5 py-2 text-left transition-colors hover:bg-sel/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 pointer-coarse:min-h-11"
      >
        <div className="flex w-full items-center justify-between gap-2 text-xs">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn("size-1.5 shrink-0 rounded-full", allUnfetched ? "bg-faint/60" : toneDotClass(pool.tone))} aria-hidden />
            <span className="truncate font-semibold text-foreground">{pool.label}</span>
            {multi && (
              <span className="num shrink-0 rounded-full bg-sel px-1.5 text-[10px] font-semibold text-muted-foreground">
                {pool.accounts.length}
              </span>
            )}
            {pool.alertCount > 0 && (
              <span
                className={cn(
                  "num shrink-0 rounded-full px-1.5 text-[10px] font-semibold",
                  pool.tone === "danger"
                    ? "bg-destructive/10 text-destructive"
                    : "bg-meter-warn/15 text-meter-warn-fg"
                )}
              >
                {pool.alertCount} alert
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-2xs">
            {rightSummary}
            {earliestReset && <span className="num text-[10px] text-faint">{earliestReset}</span>}
            {expanded ? (
              <ChevronUp className="size-3.5 text-muted-foreground" aria-hidden />
            ) : (
              <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
            )}
          </span>
        </div>

        <PoolMiniMeter pool={pool} />
      </button>

      {expanded && (
        <div
          data-slot="popover-quota-accounts"
          className="divide-y divide-border-soft border-t border-border-soft bg-panel"
        >
          {pool.accounts.map((account) => (
            <PopoverAccountRow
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

function PoolMiniMeter({ pool }: { pool: QuotaPool }) {
  if (pool.accounts.length > 1) {
    return (
      <div className="flex h-1.5 w-full items-stretch gap-[3px]">
        {pool.accounts.map((account) => {
          const entry = account.entry;
          if (entry?.status === "error") {
            return (
              <div key={account.key} className="flex-1 overflow-hidden rounded-[2px] bg-sel">
                <div className="h-full w-full" style={ERROR_STRIPE_STYLE} />
              </div>
            );
          }
          if (entry?.status === "ok" && entry.buckets.length > 0) {
            const tight = mostConstrainedBucket(entry.buckets);
            const pct = Math.min(100, Math.max(0, Math.round(tight.remainingPercent)));
            return (
              <div key={account.key} className="flex-1 overflow-hidden rounded-[2px] bg-sel">
                <div
                  className={cn("h-full rounded-[2px]", toneBarClass(quotaToneForPercent(pct)))}
                  style={{ width: `${pct}%` }}
                />
              </div>
            );
          }
          if ((entry?.status === "ok" && entry.balance?.kind === "unavailable") || entry?.status === "unfetched") {
            return <div key={account.key} className="flex-1 overflow-hidden rounded-[2px] bg-sel" />;
          }
          const isZeroCredits = entry?.status === "ok" && entry.balance?.kind === "personal" && account.tone === "danger";
          return (
            <div key={account.key} className="flex-1 overflow-hidden rounded-[2px] bg-sel">
              {!isZeroCredits && (
                <div className={cn("h-full rounded-[2px]", toneBarClass(account.tone))} style={{ width: "100%" }} />
              )}
            </div>
          );
        })}
      </div>
    );
  }

  const single = pool.accounts[0];
  if (!single) return null;
  if (single.entry?.status === "error") {
    return (
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-sel">
        <div className="h-full w-full" style={ERROR_STRIPE_STYLE} />
      </div>
    );
  }
  if (single.entry?.status === "ok" && single.entry.buckets.length > 0) {
    const tight = mostConstrainedBucket(single.entry.buckets);
    const pct = Math.min(100, Math.max(0, Math.round(tight.remainingPercent)));
    return (
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-sel">
        <div
          className={cn("h-full rounded-full", toneBarClass(quotaToneForPercent(pct)))}
          style={{ width: `${pct}%` }}
        />
      </div>
    );
  }
  return null;
}

function PopoverAccountRow({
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
      data-slot="popover-quota-account-row"
      data-provider={account.providerName}
      className={cn(
        "flex justify-between gap-2 px-2.5 py-2 pointer-coarse:py-3",
        isError ? "items-start" : "items-center"
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <span className={cn("size-1.5 shrink-0 rounded-full", entry?.status === "unfetched" ? "bg-faint/60" : toneDotClass(account.tone))} aria-hidden />
          <span className="truncate font-mono text-2xs font-medium text-foreground">
            {account.providerName}
          </span>
        </span>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs tabular-nums">
          {isError ? (
            <span className="rounded border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 leading-snug text-destructive break-words [overflow-wrap:anywhere]">
              {entry.error || "Unavailable"}
            </span>
          ) : entry?.status === "ok" && entry.buckets.length > 0 ? (
            entry.buckets.map((bucket) => {
              const pct = Math.min(100, Math.max(0, Math.round(bucket.remainingPercent)));
              const reset = formatResetCountdown(bucket.resetAt, nowMs);
              return (
                <span key={bucket.id} className={cn("inline-flex items-baseline gap-1", toneTextClass(quotaToneForPercent(pct)))}>
                  <span className="text-muted-foreground">{shortWindowLabel(bucket.window)}</span>
                  <span className="font-semibold">{pct}%</span>
                  {reset && <span className="text-[10px] text-faint">({reset})</span>}
                </span>
              );
            })
          ) : entry?.status === "ok" && entry.balance ? (
            <span className="font-semibold text-foreground">
              {entry.balance.kind === "org" && entry.balance.unlimited
                ? `Unlimited · Spent ${formatCurrency(entry.balance.spend, entry.balance.currency)}`
                : entry.balance.kind === "unavailable"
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
        aria-label={`Refresh ${account.providerName} quota`}
        className="hit relative inline-flex h-7 shrink-0 items-center justify-center rounded-md border border-border-soft bg-background px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-sel hover:text-foreground disabled:opacity-50"
      >
        <RefreshCw className={cn("size-3", busy && "animate-spin")} aria-hidden />
      </button>
    </div>
  );
}

function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(value));
}
