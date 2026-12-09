import { useEffect } from "react";
import { RefreshCw } from "lucide-react";
import type { AcpProviderQuotaEntry, AcpQuotaBucketDto } from "@shared/api-contracts";
import { ResponsivePopover } from "@/components/ResponsivePopover";
import { Section } from "@/components/Section";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import { useAcpQuotaStore } from "@/store/acp-quotas";

type QuotaTone = "ok" | "warn" | "danger";

function quotaToneForPercent(percent: number): QuotaTone {
  if (percent <= 5) return "danger";
  if (percent <= 20) return "warn";
  return "ok";
}

function worstTone(buckets: readonly AcpQuotaBucketDto[]): QuotaTone {
  if (buckets.length === 0) return "ok";
  let min = 100;
  for (const b of buckets) {
    if (b.remainingPercent < min) min = b.remainingPercent;
  }
  return quotaToneForPercent(min);
}

function shortWindowLabel(window: string): string {
  const w = window.trim().toLowerCase();
  if (w === "5h" || w.includes("5")) return "5h";
  if (w === "weekly" || w === "7d" || w.includes("week")) return "7d";
  return window.trim() || "limit";
}

function fullWindowLabel(bucket: AcpQuotaBucketDto): string {
  const w = bucket.window.trim().toLowerCase();
  if (w === "5h" || w.includes("5")) return "5-hour limit";
  if (w === "weekly" || w === "7d" || w.includes("week")) return "Weekly limit";
  return bucket.name;
}

function formatQuotaSummary(buckets: readonly AcpQuotaBucketDto[], compact = false): string {
  if (buckets.length === 0) return "";
  if (compact) {
    const min = Math.min(...buckets.map((b) => b.remainingPercent));
    return `${min}%`;
  }
  return buckets.map((b) => `${shortWindowLabel(b.window)} ${b.remainingPercent}%`).join(" · ");
}

function formatResetTime(iso: string | null, nowMs = Date.now()): string | null {
  if (!iso) return null;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs) || targetMs <= 0) return null;
  const diffMs = targetMs - nowMs;
  const date = new Date(targetMs);
  const timePart = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const datePart = date.toLocaleDateString([], { month: "short", day: "numeric" });
  if (diffMs <= 0) {
    return `Refreshes soon (${timePart})`;
  }
  const totalMin = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    return `Resets in ${days}d ${hours}h (${datePart}, ${timePart})`;
  }
  if (hours > 0) {
    return `Resets in ${hours}h ${mins}m (${timePart})`;
  }
  return `Resets in ${mins}m (${timePart})`;
}

function formatFetchedAgo(iso: string, nowMs = Date.now()): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (sec < 15) return "Updated just now";
  if (sec < 60) return `Updated ${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `Updated ${min}m ago`;
  const hrs = Math.floor(min / 60);
  return `Updated ${hrs}h ago`;
}

function QuotaBucketBar({ bucket, nowMs }: { bucket: AcpQuotaBucketDto; nowMs: number }) {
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
      <div className="h-1.5 overflow-hidden rounded-full bg-sel">
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200",
            tone === "danger" ? "bg-destructive" : tone === "warn" ? "bg-meter-warn" : "bg-live"
          )}
          style={{ width: `${clampedPct}%` }}
        />
      </div>
      {resetLine ? <span className="text-2xs tabular-nums text-faint">{resetLine}</span> : null}
    </div>
  );
}

function quotaHeadingLabel(entry: AcpProviderQuotaEntry | undefined): string {
  if (entry?.status === "ok" && entry.groupName.trim()) {
    return `${entry.groupName.trim()} quota`;
  }
  return "Subscription quota";
}

/** Shared body for quota popovers, sheets, Settings cards, and Activity strips. */
export function AcpQuotaDetails({
  providerName,
  entry,
  loading,
  refreshing,
  onRefresh,
  columns = 1
}: {
  providerName: string;
  entry: AcpProviderQuotaEntry | undefined;
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  columns?: 1 | 2;
}) {
  const nowMs = useNow();
  const busy = refreshing || (loading && !entry);
  const fetchedAgo = entry?.status === "ok" ? formatFetchedAgo(entry.fetchedAt, nowMs) : "";
  const shownProvider = entry?.providerName || providerName;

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
          <div className={cn("grid gap-3", columns === 2 ? "sm:grid-cols-2" : "grid-cols-1")}>
            {entry.buckets.map((bucket) => (
              <QuotaBucketBar key={bucket.id} bucket={bucket} nowMs={nowMs} />
            ))}
          </div>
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
  const text =
    entry?.status === "ok"
      ? formatQuotaSummary(entry.buckets, compact)
      : entry?.status === "error"
        ? (compact ? "!" : "Quota")
        : (compact ? "…" : "Quota…");
  return <>{text}</>;
}

/** Inline pill rendered beside ThreadModelControl when the active provider is an ACP quota provider. */
export function AcpQuotaToolbarPill({ providerName, compact }: { providerName: string; compact?: boolean }) {
  const isMobile = useIsMobile();
  const useCompact = compact ?? isMobile;
  const entry = useAcpQuotaStore((s) => s.byProvider[providerName]);
  const loading = useAcpQuotaStore((s) => s.loading);
  const refreshing = useAcpQuotaStore((s) => Boolean(s.refreshing[providerName]));
  const refreshProvider = useAcpQuotaStore((s) => s.refreshProvider);

  const tone: QuotaTone = entry?.status === "ok" ? worstTone(entry.buckets) : "ok";
  const isError = entry?.status === "error";
  const text =
    entry?.status === "ok"
      ? formatQuotaSummary(entry.buckets, useCompact)
      : isError
        ? (useCompact ? "!" : "Quota")
        : (useCompact ? "…" : "Quota…");

  const pillClasses = cn(
    "hit relative inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2 text-2xs tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
    isError || (entry?.status === "ok" && tone === "danger")
      ? "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15"
      : entry?.status === "ok" && tone === "warn"
        ? "border-meter-warn/40 bg-meter-warn/10 text-meter-warn-fg hover:bg-meter-warn/15"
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

  return (
    <ResponsivePopover
      title={heading}
      trigger={(props) => (
        <button
          {...props}
          type="button"
          data-slot="acp-quota-pill"
          aria-label={`${heading} for ${providerName}: ${entry?.status === "ok" ? formatQuotaSummary(entry.buckets, false) : isError ? "unavailable" : "loading"}`}
          title={`${heading} (${providerName})`}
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
  if (!entry || entry.status !== "ok" || entry.buckets.length === 0) return null;
  const tone = worstTone(entry.buckets);
  return (
    <span
      className={cn(
        "shrink-0 text-2xs tabular-nums",
        tone === "danger" ? "text-destructive" : tone === "warn" ? "text-meter-warn-fg" : "text-live"
      )}
    >
      {formatQuotaSummary(entry.buckets, true)}
    </span>
  );
}

/** Inline quota badge shown on the `agy` group label inside the model picker menu/sheet. */
export function AcpQuotaMenuBadge({ providerName }: { providerName: string }) {
  const entry = useAcpQuotaStore((s) => s.byProvider[providerName]);
  const loading = useAcpQuotaStore((s) => s.loading);

  if (!entry && !loading) return null;
  const tone: QuotaTone = entry?.status === "ok" ? worstTone(entry.buckets) : "ok";
  const label =
    entry?.status === "ok"
      ? formatQuotaSummary(entry.buckets, false)
      : entry?.status === "error"
        ? "Unavailable"
        : "Checking…";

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

/** Quota card for Settings -> Providers (`agy` provider detail page). */
export function AcpQuotaProviderCard({ providerName }: { providerName: string }) {
  const entry = useAcpQuotaStore((s) => s.byProvider[providerName]);
  const loading = useAcpQuotaStore((s) => s.loading);
  const refreshing = useAcpQuotaStore((s) => Boolean(s.refreshing[providerName]));
  const ensureLoaded = useAcpQuotaStore((s) => s.ensureLoaded);
  const refreshProvider = useAcpQuotaStore((s) => s.refreshProvider);

  useEffect(() => {
    void ensureLoaded();
  }, [ensureLoaded, providerName]);

  return (
    <div data-slot="acp-quota-provider-card" className="rounded-lg border border-border-soft bg-panel px-3.5 py-3">
      <AcpQuotaDetails
        providerName={providerName}
        entry={entry}
        loading={loading}
        refreshing={refreshing}
        onRefresh={() => void refreshProvider(providerName)}
        columns={2}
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
  const ensureLoaded = useAcpQuotaStore((s) => s.ensureLoaded);
  const refreshProvider = useAcpQuotaStore((s) => s.refreshProvider);

  useEffect(() => {
    void ensureLoaded();
  }, [ensureLoaded]);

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
