import type { AcpProviderQuotaEntry, AcpQuotaBucketDto } from "@shared/api-contracts";

export type QuotaTone = "ok" | "warn" | "danger";

export function quotaToneForPercent(percent: number): QuotaTone {
  if (percent <= 5) return "danger";
  if (percent <= 15) return "warn";
  return "ok";
}

export function worstTone(buckets: readonly AcpQuotaBucketDto[]): QuotaTone {
  if (buckets.length === 0) return "ok";
  let min = 100;
  for (const b of buckets) {
    if (b.remainingPercent < min) min = b.remainingPercent;
  }
  return quotaToneForPercent(min);
}

export function shortWindowLabel(window: string): string {
  const w = window.trim().toLowerCase();
  if (w === "5h" || w.includes("5")) return "5h";
  if (w === "weekly" || w === "7d" || w.includes("week")) return "7d";
  if (w === "daily" || w === "day") return "Day";
  if (w === "monthly" || w === "month") return "Mo";
  return window.trim() || "limit";
}

export function fullWindowLabel(bucket: AcpQuotaBucketDto): string {
  const w = bucket.window.trim().toLowerCase();
  if (w === "5h" || w.includes("5")) return "5-hour limit";
  if (w === "weekly" || w === "7d" || w.includes("week")) return "Weekly limit";
  if (w === "daily" || w === "day") return "Today";
  if (w === "monthly" || w === "month") return bucket.name.trim() || "Monthly budget";
  return bucket.name;
}

export function mostConstrainedBucket(buckets: readonly AcpQuotaBucketDto[]): AcpQuotaBucketDto {
  let tightest = buckets[0]!;
  for (let i = 1; i < buckets.length; i += 1) {
    const candidate = buckets[i]!;
    if (
      candidate.remainingPercent < tightest.remainingPercent ||
      (candidate.remainingPercent === tightest.remainingPercent &&
        candidate.remainingFraction < tightest.remainingFraction)
    ) {
      tightest = candidate;
    }
  }
  return tightest;
}

export function formatQuotaSummary(buckets: readonly AcpQuotaBucketDto[], compact = false): string {
  if (buckets.length === 0) return "";
  if (compact) {
    const tightest = mostConstrainedBucket(buckets);
    return `${shortWindowLabel(tightest.window)} ${tightest.remainingPercent}%`;
  }
  return buckets.map((b) => `${shortWindowLabel(b.window)} ${b.remainingPercent}%`).join(" · ");
}

export function formatCurrency(amount: number, currency: "CNY" | "USD"): string {
  const symbol = currency === "CNY" ? "CN¥" : "$";
  if (!Number.isFinite(amount)) return `${symbol}0.00`;
  return `${symbol}${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatResetDate(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

export function formatCredits(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "0";
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return trimmed;
  return Math.abs(num) >= 100
    ? num.toLocaleString(undefined, { maximumFractionDigits: 2 })
    : num.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

export function formatCompactCredits(raw: string): string {
  const num = Number(raw.trim());
  if (!Number.isFinite(num)) return raw.trim() || "0";
  if (Math.abs(num) >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return Math.abs(num) >= 100 ? String(Math.round(num)) : num.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

export function isPositiveAmount(raw: string): boolean {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0;
}

export function entryTone(entry: Extract<AcpProviderQuotaEntry, { status: "ok" }>): QuotaTone {
  if (entry.buckets.length > 0) return worstTone(entry.buckets);
  if (entry.balance?.kind === "personal") {
    return isPositiveAmount(entry.balance.available) ? "ok" : "danger";
  }
  return "ok";
}

export function quotaEntryTone(entry: AcpProviderQuotaEntry | undefined): QuotaTone {
  if (!entry || entry.status === "unfetched") return "ok";
  if (entry.status === "error") return "danger";
  return entryTone(entry);
}

export function isQuotaAlertEntry(entry: AcpProviderQuotaEntry | undefined): boolean {
  if (!entry || entry.status === "unfetched") return false;
  if (entry.status === "error") return true;
  return entryTone(entry) !== "ok";
}

export function formatEntrySummary(entry: Extract<AcpProviderQuotaEntry, { status: "ok" }>, compact = false): string {
  if (entry.buckets.length > 0) return formatQuotaSummary(entry.buckets, compact);
  if (entry.balance?.kind === "personal") {
    return compact
      ? `${formatCompactCredits(entry.balance.available)} cr`
      : `${formatCredits(entry.balance.available)} credits`;
  }
  if (entry.balance?.kind === "org" && entry.balance.unlimited) {
    return compact ? "Unlim" : "Unlimited";
  }
  return "";
}

export function formatResetCountdown(iso: string | null, nowMs = Date.now()): string | null {
  if (!iso) return null;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs) || targetMs <= 0) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "soon";
  const totalMin = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function formatResetTime(iso: string | null, nowMs = Date.now()): string | null {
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

export function formatFetchedAgo(iso: string, nowMs = Date.now()): string {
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

export function quotaHeadingLabel(entry: AcpProviderQuotaEntry | undefined): string {
  if (entry?.status === "ok" && entry.balance?.kind === "personal") {
    return "Cindy balance";
  }
  if (entry?.status === "ok" && entry.groupName.trim()) {
    return `${entry.groupName.trim()} quota`;
  }
  if (entry?.status === "unfetched" && entry.groupName?.trim()) {
    return `${entry.groupName.trim()} quota`;
  }
  return "Subscription quota";
}
