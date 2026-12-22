import { useEffect } from "react";
import { RefreshCw } from "lucide-react";
import {
  CINDY_DAILY_SOFT_LIMIT_FACTOR,
  type AcpProviderQuotaEntry,
  type AcpQuotaBucketDto,
  type CindyBalanceDto
} from "@shared/api-contracts";
import { ResponsivePopover } from "@/components/ResponsivePopover";
import { Section } from "@/components/Section";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import { useAcpQuotaStore } from "@/store/acp-quotas";
import {
  entryTone,
  formatCredits,
  formatCurrency,
  formatEntrySummary,
  formatFetchedAgo,
  formatResetDate,
  formatResetTime,
  fullWindowLabel,
  isPositiveAmount,
  quotaHeadingLabel,
  quotaToneForPercent,
  type QuotaTone
} from "./acp-quota-format";

/** Shared Cindy personal balance / org quota (monthly + daily soft limit) view
 *  used by Settings, Chat quota popovers, and Activity Overview. */
export function CindyQuotaBody({
  balance,
  columns = 2,
  thresholdPercent
}: {
  balance: CindyBalanceDto;
  columns?: 1 | 2;
  thresholdPercent?: number | null;
}) {
  if (balance.kind === "unavailable") {
    return <p className="text-xs text-muted-foreground">{balance.reason || "Balance unavailable."}</p>;
  }
  if (balance.kind === "personal") {
    return (
      <div className="flex flex-col gap-1.5 text-xs">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-muted-foreground">Available credits</span>
          <span data-slot="cindy-balance-available" className="text-sm font-semibold tabular-nums text-foreground">
            {formatCredits(balance.available)}
          </span>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-2xs tabular-nums text-muted-foreground">
          <span>Plan: {formatCredits(balance.planCredits)}</span>
          {isPositiveAmount(balance.purchasedCredits) ? (
            <span>Purchased: {formatCredits(balance.purchasedCredits)}</span>
          ) : null}
          {isPositiveAmount(balance.promotionalCredits) ? (
            <span>Promo: {formatCredits(balance.promotionalCredits)}</span>
          ) : null}
          {balance.accountTier ? <span className="capitalize">Tier: {balance.accountTier}</span> : null}
        </div>
      </div>
    );
  }

  const resetLabel = formatResetDate(balance.budgetResetAt);
  if (balance.unlimited || balance.maxBudget === null || balance.maxBudget <= 0) {
    return (
      <div className="flex flex-col gap-1.5 text-xs">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-muted-foreground">Budget</span>
          <span data-slot="cindy-quota-summary" className="font-semibold tabular-nums text-foreground">
            Unlimited · Spent {formatCurrency(balance.spend, balance.currency)}
          </span>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-2xs tabular-nums text-faint">
          {balance.todaySpend !== null ? (
            <span>Today: {formatCurrency(balance.todaySpend, balance.currency)}</span>
          ) : null}
          {resetLabel ? <span>Resets {resetLabel}</span> : null}
        </div>
      </div>
    );
  }

  const maxBudget = balance.maxBudget;
  const moRemaining = Math.max(0, maxBudget - balance.spend);
  const moRemPct = Math.round(Math.min(100, Math.max(0, (moRemaining * 100) / maxBudget)));
  const moTone = quotaToneForPercent(moRemPct);

  const hasDaily = balance.dailyLimitEnabled && balance.todaySpend !== null;
  const dailyLimit = hasDaily ? (maxBudget / 30) * CINDY_DAILY_SOFT_LIMIT_FACTOR : 0;
  const dailySpend = hasDaily ? balance.todaySpend! : 0;
  const dailyRemaining = hasDaily ? Math.max(0, dailyLimit - dailySpend) : 0;
  const dailyRemPct = hasDaily ? Math.round(Math.min(100, Math.max(0, (dailyRemaining * 100) / dailyLimit))) : 100;
  const dailyOver = hasDaily && dailySpend > dailyLimit;
  const dailyTone = quotaToneForPercent(dailyRemPct);

  return (
    <div className="flex flex-col gap-2.5 text-xs">
      <div className={cn("grid gap-3", hasDaily && columns === 2 ? "sm:grid-cols-2" : "grid-cols-1")}>
        {hasDaily ? (
          <div data-slot="cindy-daily-quota" className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <span>Today</span>
                <span className="rounded bg-sel px-1 py-px text-[10px] font-normal text-faint">soft limit</span>
              </span>
              <span
                className={cn(
                  "font-semibold tabular-nums",
                  dailyTone === "danger"
                    ? "text-destructive"
                    : dailyTone === "warn"
                      ? "text-meter-warn-fg"
                      : "text-foreground"
                )}
              >
                {dailyOver ? "Soft limit reached" : `${dailyRemPct}% left`}
              </span>
            </div>
            <div className="relative h-1.5 rounded-full bg-sel">
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-200",
                  dailyTone === "danger" ? "bg-destructive" : dailyTone === "warn" ? "bg-meter-warn" : "bg-live"
                )}
                style={{ width: `${dailyRemPct}%` }}
              />
              {typeof thresholdPercent === "number" ? (
                <div
                  data-slot="quota-threshold-tick"
                  aria-hidden
                  title={`Auto-pause below ${thresholdPercent}%`}
                  className="pointer-events-none absolute -top-0.5 -bottom-0.5 w-0.5 rounded-full bg-foreground/85 ring-1 ring-panel"
                  style={{ left: `${thresholdPercent}%` }}
                />
              ) : null}
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-2xs tabular-nums text-faint">
              <span>
                {formatCurrency(dailySpend, balance.currency)} / {formatCurrency(dailyLimit, balance.currency)} used
              </span>
              {dailyOver ? (
                <span>+{formatCurrency(dailySpend - dailyLimit, balance.currency)} over</span>
              ) : null}
            </div>
          </div>
        ) : null}

        <div data-slot="cindy-monthly-quota" className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className="font-medium text-foreground">Monthly budget</span>
            <span
              className={cn(
                "font-semibold tabular-nums",
                moTone === "danger"
                  ? "text-destructive"
                  : moTone === "warn"
                    ? "text-meter-warn-fg"
                    : "text-foreground"
              )}
            >
              {moRemPct}% left
            </span>
          </div>
          <div className="relative h-1.5 rounded-full bg-sel">
            <div
              className={cn(
                "h-full rounded-full transition-[width] duration-200",
                moTone === "danger" ? "bg-destructive" : moTone === "warn" ? "bg-meter-warn" : "bg-live"
              )}
              style={{ width: `${moRemPct}%` }}
            />
            {typeof thresholdPercent === "number" ? (
              <div
                data-slot="quota-threshold-tick"
                aria-hidden
                title={`Auto-pause below ${thresholdPercent}%`}
                className="pointer-events-none absolute -top-0.5 -bottom-0.5 w-0.5 rounded-full bg-foreground/85 ring-1 ring-panel"
                style={{ left: `${thresholdPercent}%` }}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-2xs tabular-nums text-faint">
            <span data-slot="cindy-quota-summary">
              {formatCurrency(balance.spend, balance.currency)} / {formatCurrency(maxBudget, balance.currency)} used
            </span>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-x-3 gap-y-1 text-2xs tabular-nums text-faint">
        {resetLabel ? <span>Resets {resetLabel}</span> : null}
        {hasDaily ? <span>Daily soft limit = 15% of monthly budget</span> : null}
      </div>
    </div>
  );
}

function QuotaBucketBar({
  bucket,
  nowMs,
  thresholdPercent
}: {
  bucket: AcpQuotaBucketDto;
  nowMs: number;
  thresholdPercent?: number | null;
}) {
  const tone = quotaToneForPercent(bucket.remainingPercent);
  const resetLine = formatResetTime(bucket.resetAt, nowMs);
  const clampedPct = Math.min(100, Math.max(0, bucket.remainingPercent));

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{fullWindowLabel(bucket)}</span>
        <span
          className={cn(
            "font-semibold tabular-nums",
            tone === "danger"
              ? "text-destructive"
              : tone === "warn"
                ? "text-meter-warn-fg"
                : "text-foreground"
          )}
        >
          {clampedPct}% remaining
        </span>
      </div>
      <div className="relative h-1.5 rounded-full bg-sel">
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200",
            tone === "danger" ? "bg-destructive" : tone === "warn" ? "bg-meter-warn" : "bg-live"
          )}
          style={{ width: `${clampedPct}%` }}
        />
        {typeof thresholdPercent === "number" ? (
          <div
            data-slot="quota-threshold-tick"
            aria-hidden
            title={`Auto-pause below ${thresholdPercent}%`}
            className="pointer-events-none absolute -top-0.5 -bottom-0.5 w-0.5 rounded-full bg-foreground/85 ring-1 ring-panel"
            style={{ left: `${thresholdPercent}%` }}
          />
        ) : null}
      </div>
      {resetLine ? <span className="text-2xs tabular-nums text-faint">{resetLine}</span> : null}
    </div>
  );
}

/** Shared body for quota popovers, sheets, Settings cards, and Activity strips. */
export function AcpQuotaDetails({
  providerName,
  displayName,
  entry,
  loading,
  refreshing,
  onRefresh,
  columns = 1,
  thresholdPercent
}: {
  providerName: string;
  displayName?: string;
  entry: AcpProviderQuotaEntry | undefined;
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  columns?: 1 | 2;
  thresholdPercent?: number | null;
}) {
  const nowMs = useNow();
  const busy = refreshing || (loading && !entry);
  const fetchedAgo = entry?.status === "ok" ? formatFetchedAgo(entry.fetchedAt, nowMs) : "";
  const shownProvider = entry?.providerName || displayName || providerName;

  return (
    <div data-slot="acp-quota-details" className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">{quotaHeadingLabel(entry)}</span>
          <span className="truncate rounded border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
            {shownProvider}
          </span>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onRefresh}
          aria-label={`Refresh ${shownProvider} quota`}
          className="hit relative inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-border-soft bg-background px-2 text-2xs text-muted-foreground transition-colors hover:bg-sel hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className={cn("size-3", busy && "animate-spin")} aria-hidden />
          {busy ? "Checking…" : "Refresh"}
        </button>
      </div>

      {!entry && busy ? (
        <div className="flex flex-col gap-2 py-1" aria-label="Loading quota">
          <div className="h-1.5 w-4/5 animate-pulse rounded-full bg-sel" />
          <div className="h-1.5 w-3/5 animate-pulse rounded-full bg-sel" />
        </div>
      ) : entry?.status === "error" ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-2xs text-destructive">
          {entry.error || "Could not load subscription quota from CLI."}
        </div>
      ) : entry?.status === "ok" ? (
        <>
          {entry.balance ? (
            <CindyQuotaBody balance={entry.balance} columns={columns} thresholdPercent={thresholdPercent} />
          ) : (
            <div className={cn("grid gap-3", columns === 2 ? "sm:grid-cols-2" : "grid-cols-1")}>
              {entry.buckets.map((bucket) => (
                <QuotaBucketBar key={bucket.id} bucket={bucket} nowMs={nowMs} thresholdPercent={thresholdPercent} />
              ))}
            </div>
          )}
          {fetchedAgo ? (
            <div className="flex items-center justify-end border-t border-border-soft pt-1.5 text-2xs text-faint">
              <span className="shrink-0 tabular-nums">{fetchedAgo}</span>
            </div>
          ) : null}
        </>
      ) : (
        <p className="text-2xs text-faint">Quota has not been checked yet.</p>
      )}
    </div>
  );
}

/** Plain text label matching AcpQuotaToolbarPill, rendered inside offscreen width mirrors. */
export function AcpQuotaPillText({ providerName, compact }: { providerName: string; compact: boolean }) {
  const entry = useAcpQuotaStore((s) => s.byProvider[providerName]);
  const loaded = useAcpQuotaStore((s) => s.loaded);
  const loading = useAcpQuotaStore((s) => s.loading);
  if ((!entry && loaded && !loading) || entry?.status === "unfetched") return null;
  const text =
    entry?.status === "ok"
      ? formatEntrySummary(entry, compact)
      : entry?.status === "error"
        ? (compact ? "!" : "Quota")
        : (compact ? "…" : "Quota…");
  return <>{text}</>;
}

/** Inline pill rendered beside ThreadModelControl when the active provider has subscription quota or balance. */
export function AcpQuotaToolbarPill({ providerName, displayName, compact }: { providerName: string; displayName?: string; compact?: boolean }) {
  const isMobile = useIsMobile();
  const useCompact = compact ?? isMobile;
  const entry = useAcpQuotaStore((s) => s.byProvider[providerName]);
  const loaded = useAcpQuotaStore((s) => s.loaded);
  const loading = useAcpQuotaStore((s) => s.loading);
  const refreshing = useAcpQuotaStore((s) => Boolean(s.refreshing[providerName]));
  const refreshProvider = useAcpQuotaStore((s) => s.refreshProvider);

  if ((!entry && loaded && !loading) || entry?.status === "unfetched") return null;

  const tone: QuotaTone = entry?.status === "ok" ? entryTone(entry) : "ok";
  const isError = entry?.status === "error";
  const text =
    entry?.status === "ok"
      ? formatEntrySummary(entry, useCompact)
      : isError
        ? (useCompact ? "!" : "Quota")
        : (useCompact ? "…" : "Quota…");
  if (entry?.status === "ok" && !text) return null;

  const pillClasses = cn(
    "hit relative inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2 text-2xs tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
    isError || (entry?.status === "ok" && tone === "danger")
      ? "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15"
      : "border-border-soft bg-panel text-muted-foreground hover:border-border hover:bg-sel hover:text-foreground"
  );

  const dotClass = isError
    ? "bg-destructive"
    : entry?.status === "ok"
      ? tone === "danger"
        ? "bg-destructive"
        : tone === "warn"
          ? "bg-meter-warn"
          : "bg-live"
      : "bg-faint/60";

  const heading = quotaHeadingLabel(entry);
  const shownProvider = entry?.providerName || displayName || providerName;

  return (
    <ResponsivePopover
      title={heading}
      trigger={(props) => (
        <button
          {...props}
          type="button"
          data-slot="acp-quota-pill"
          aria-label={`${heading} for ${shownProvider}: ${entry?.status === "ok" ? formatEntrySummary(entry, false) : isError ? "unavailable" : "loading"}`}
          title={`${heading} (${shownProvider})`}
          className={pillClasses}
        >
          <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} aria-hidden />
          <span>{text}</span>
        </button>
      )}
      popoverSide="top"
      popoverAlign="start"
      popoverClassName="w-72 p-3"
      sheetSlot="acp-quota-sheet"
      sheetBodyClassName="px-4 pb-5 pt-3"
    >
      <AcpQuotaDetails
        providerName={providerName}
        displayName={displayName}
        entry={entry}
        loading={loading}
        refreshing={refreshing}
        onRefresh={() => void refreshProvider(providerName)}
        columns={1}
      />
    </ResponsivePopover>
  );
}

/** Compact percentage text for provider rails/chips inside the model picker. */
export function AcpQuotaRailText({ providerName }: { providerName: string }) {
  const entry = useAcpQuotaStore((s) => s.byProvider[providerName]);
  if (!entry || entry.status !== "ok") return null;
  const label = formatEntrySummary(entry, true);
  if (!label) return null;
  const tone = entryTone(entry);
  return (
    <span
      className={cn(
        "shrink-0 text-2xs tabular-nums",
        tone === "danger" ? "text-destructive" : tone === "warn" ? "text-meter-warn-fg" : "text-live"
      )}
    >
      {label}
    </span>
  );
}

/** Inline quota badge shown on the provider group label inside the model picker menu/sheet. */
export function AcpQuotaMenuBadge({ providerName }: { providerName: string }) {
  const entry = useAcpQuotaStore((s) => s.byProvider[providerName]);
  const loaded = useAcpQuotaStore((s) => s.loaded);
  const loading = useAcpQuotaStore((s) => s.loading);

  if ((!entry && (!loading || loaded)) || entry?.status === "unfetched") return null;
  const tone: QuotaTone = entry?.status === "ok" ? entryTone(entry) : "ok";
  const label =
    entry?.status === "ok"
      ? formatEntrySummary(entry, false)
      : entry?.status === "error"
        ? "Unavailable"
        : "Checking…";
  if (entry?.status === "ok" && !label) return null;

  return (
    <span
      data-slot="acp-quota-menu-badge"
      className={cn(
        "ml-auto shrink-0 rounded-full border px-1.5 py-0.5 text-2xs font-normal tabular-nums",
        entry?.status === "error" || (entry?.status === "ok" && tone === "danger")
          ? "border-destructive/40 bg-destructive/10 text-destructive"
          : entry?.status === "ok" && tone === "warn"
            ? "border-meter-warn/40 bg-meter-warn/10 text-meter-warn-fg"
            : "border-border-soft bg-panel text-muted-foreground"
      )}
    >
      {label}
    </span>
  );
}

/** Quota card for Settings -> Providers (`agy` / `grok` / `codex` / `cindy` provider detail page). */
export function AcpQuotaProviderCard({
  providerName,
  displayName,
  thresholdPercent
}: {
  providerName: string;
  displayName?: string;
  thresholdPercent?: number | null;
}) {
  const entry = useAcpQuotaStore((s) => s.byProvider[providerName]);
  const loading = useAcpQuotaStore((s) => s.loading);
  const refreshing = useAcpQuotaStore((s) => Boolean(s.refreshing[providerName]));
  const refreshStale = useAcpQuotaStore((s) => s.refreshStale);
  const refreshProvider = useAcpQuotaStore((s) => s.refreshProvider);

  useEffect(() => {
    void refreshStale();
  }, [refreshStale, providerName]);

  return (
    <div data-slot="acp-quota-provider-card" className="rounded-lg border border-border-soft bg-panel px-3.5 py-3">
      <AcpQuotaDetails
        providerName={providerName}
        displayName={displayName}
        entry={entry}
        loading={loading}
        refreshing={refreshing}
        onRefresh={() => void refreshProvider(providerName)}
        columns={2}
        thresholdPercent={thresholdPercent}
      />
    </div>
  );
}

/** Compact strip for Activity -> Overview; renders nothing when no matching quota provider is configured. */
export function ActivityAcpQuotaStrip({ providerFilter = null }: { providerFilter?: string | null }) {
  const providerNames = useAcpQuotaStore((s) => s.providerNames);
  const byProvider = useAcpQuotaStore((s) => s.byProvider);
  const loading = useAcpQuotaStore((s) => s.loading);
  const refreshing = useAcpQuotaStore((s) => s.refreshing);
  const refreshStale = useAcpQuotaStore((s) => s.refreshStale);
  const refreshProvider = useAcpQuotaStore((s) => s.refreshProvider);

  useEffect(() => {
    void refreshStale();
  }, [refreshStale]);

  const visibleProviders = providerFilter !== null
    ? providerNames.filter((name) => name === providerFilter)
    : providerNames;

  if (visibleProviders.length === 0) return null;

  return (
    <Section title="Subscription quotas">
      <div data-slot="activity-acp-quotas" className="divide-y divide-border-soft">
        {visibleProviders.map((providerName) => (
          <div key={providerName} className="px-3.5 py-3">
            <AcpQuotaDetails
              providerName={providerName}
              entry={byProvider[providerName]}
              loading={loading}
              refreshing={Boolean(refreshing[providerName])}
              onRefresh={() => void refreshProvider(providerName)}
              columns={2}
            />
          </div>
        ))}
      </div>
    </Section>
  );
}
