import type { AcpProviderQuotaEntry, AcpQuotaBucketDto } from "@shared/api-contracts";
import type { LastKnownQuotaGroup } from "@/store/acp-quotas";
import {
  formatEntrySummary,
  fullWindowLabel,
  isQuotaAlertEntry,
  mostConstrainedBucket,
  quotaEntryTone,
  quotaToneForPercent,
  shortWindowLabel,
  type QuotaTone
} from "@/components/acp-quota-format";

export interface QuotaAccountItem {
  key: string;
  providerName: string;
  entry: AcpProviderQuotaEntry | undefined;
  tone: QuotaTone;
  isAlert: boolean;
}

export type QuotaPoolWindowSegment =
  | {
      key: string;
      providerName: string;
      status: "ok";
      percent: number;
      tone: QuotaTone;
      resetAt: string | null;
    }
  | {
      key: string;
      providerName: string;
      status: "error";
      error: string;
    };

export interface QuotaPoolWindow {
  id: string;
  shortLabel: string;
  title: string;
  segments: QuotaPoolWindowSegment[];
  avgPercent: number | null;
  nextResetAt: string | null;
}

export interface QuotaPool {
  id: string;
  label: string;
  accounts: QuotaAccountItem[];
  windows: QuotaPoolWindow[];
  creditOnlyAccounts: QuotaAccountItem[];
  alertCount: number;
  unfetchedCount: number;
  tone: QuotaTone;
  avgMinPercent: number | null;
  latestFetchedAt: string | null;
}

export interface QuotaAlertNotice {
  key: string;
  providerName: string;
  tone: "warn" | "danger";
  summary: string;
  isError: boolean;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function poolIdentityForGroup(
  groupName: string,
  isCindy: boolean,
  providerName: string
): { id: string; label: string } {
  if (isCindy) {
    return { id: "cindy", label: "Cindy" };
  }
  const group = groupName.trim();
  if (group) {
    return { id: `group:${group.toLowerCase()}`, label: group };
  }
  const fallback = providerName.trim() || "Subscription";
  return { id: `provider:${fallback.toLowerCase()}`, label: fallback };
}

function windowIdForBucket(bucket: AcpQuotaBucketDto): string {
  const short = shortWindowLabel(bucket.window).toLowerCase();
  return short || bucket.id.trim().toLowerCase() || "limit";
}

function poolWindowTitle(bucket: AcpQuotaBucketDto, multiAccount: boolean): string {
  if (!multiAccount) return fullWindowLabel(bucket);
  const short = shortWindowLabel(bucket.window).toLowerCase();
  if (short === "5h") return "5-hour pool";
  if (short === "7d") return "Weekly pool";
  if (short === "day") return "Daily soft limit";
  if (short === "mo") return bucket.name.trim().toLowerCase().includes("budget") ? "Monthly budget" : "Monthly pool";
  return fullWindowLabel(bucket);
}

function pickEarliestReset(isos: ReadonlyArray<string | null>): string | null {
  let bestIso: string | null = null;
  let bestMs = Infinity;
  for (const iso of isos) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    if (ms < bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

function pickLatestIso(isos: ReadonlyArray<string | null | undefined>): string | null {
  let bestIso: string | null = null;
  let bestMs = -Infinity;
  for (const iso of isos) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) continue;
    if (ms > bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso;
}

function mergeTone(a: QuotaTone, b: QuotaTone): QuotaTone {
  if (a === "danger" || b === "danger") return "danger";
  if (a === "warn" || b === "warn") return "warn";
  return "ok";
}

/** Collect accounts needing attention (errored or <= 15% remaining) for tab badges and Overview banner. */
export function collectQuotaAlerts(
  providerNames: readonly string[],
  byProvider: Readonly<Record<string, AcpProviderQuotaEntry | undefined>>
): QuotaAlertNotice[] {
  const alerts: QuotaAlertNotice[] = [];
  for (const key of providerNames) {
    const entry = byProvider[key];
    if (!isQuotaAlertEntry(entry) || !entry) continue;
    const providerName = entry.providerName || key;
    if (entry.status === "error") {
      alerts.push({
        key,
        providerName,
        tone: "danger",
        summary: entry.error || "Unavailable",
        isError: true
      });
      continue;
    }
    if (entry.status !== "ok") continue;
    const tone = quotaEntryTone(entry);
    alerts.push({
      key,
      providerName,
      tone: tone === "danger" ? "danger" : "warn",
      summary: formatEntrySummary(entry, true) || "Low quota",
      isError: false
    });
  }
  return alerts;
}

/** Group individual quota accounts into provider pools for the Quotas tab.
 *  Errored accounts preserve their last-known pool membership when available
 *  and stay in their own standalone card when their provider group is unknown,
 *  so failures are never attributed to an unrelated provider pool. */
export function groupQuotaPools(
  providerNames: readonly string[],
  byProvider: Readonly<Record<string, AcpProviderQuotaEntry | undefined>>,
  lastKnownGroup?: Readonly<Record<string, LastKnownQuotaGroup | undefined>>
): QuotaPool[] {
  interface MutablePool {
    id: string;
    label: string;
    accounts: QuotaAccountItem[];
  }

  const pools: MutablePool[] = [];
  const poolById = new Map<string, MutablePool>();

  const getOrCreatePool = (id: string, label: string): MutablePool => {
    const existing = poolById.get(id);
    if (existing) return existing;
    const created: MutablePool = { id, label, accounts: [] };
    poolById.set(id, created);
    pools.push(created);
    return created;
  };

  for (const key of providerNames) {
    const entry = byProvider[key];
    const providerName = entry?.providerName || key;
    const item: QuotaAccountItem = {
      key,
      providerName,
      entry,
      tone: quotaEntryTone(entry),
      isAlert: isQuotaAlertEntry(entry)
    };
    if (entry?.status === "ok") {
      const { id, label } = poolIdentityForGroup(entry.groupName, Boolean(entry.balance), providerName);
      getOrCreatePool(id, label).accounts.push(item);
    } else if (entry?.status === "unfetched") {
      const known = lastKnownGroup?.[key];
      const groupName = entry.groupName?.trim() || known?.groupName || "";
      const isCindy = Boolean(entry.isCindy || known?.isCindy);
      const { id, label } = poolIdentityForGroup(groupName, isCindy, providerName);
      getOrCreatePool(id, label).accounts.push(item);
    } else {
      const known = lastKnownGroup?.[key];
      if (known) {
        const { id, label } = poolIdentityForGroup(known.groupName, known.isCindy, providerName);
        getOrCreatePool(id, label).accounts.push(item);
      } else {
        getOrCreatePool(`error:${key.toLowerCase()}`, providerName).accounts.push(item);
      }
    }
  }

  return pools.map((pool): QuotaPool => {
    const windowOrder: string[] = [];
    const sampleByWindow = new Map<string, AcpQuotaBucketDto>();
    for (const account of pool.accounts) {
      if (account.entry?.status !== "ok") continue;
      for (const bucket of account.entry.buckets) {
        const wId = windowIdForBucket(bucket);
        if (!sampleByWindow.has(wId)) {
          windowOrder.push(wId);
          sampleByWindow.set(wId, bucket);
        }
      }
    }

    const windows: QuotaPoolWindow[] = windowOrder.map((wId) => {
      const sample = sampleByWindow.get(wId)!;
      const segments: QuotaPoolWindowSegment[] = [];
      for (const account of pool.accounts) {
        if (account.entry?.status === "error") {
          segments.push({
            key: account.key,
            providerName: account.providerName,
            status: "error",
            error: account.entry.error || "Could not load subscription quota."
          });
          continue;
        }
        if (account.entry?.status !== "ok") continue;
        const bucket = account.entry.buckets.find((b) => windowIdForBucket(b) === wId);
        if (!bucket) continue;
        const pct = clampPercent(bucket.remainingPercent);
        segments.push({
          key: account.key,
          providerName: account.providerName,
          status: "ok",
          percent: pct,
          tone: quotaToneForPercent(pct),
          resetAt: bucket.resetAt
        });
      }

      const okSegments = segments.filter((seg): seg is Extract<QuotaPoolWindowSegment, { status: "ok" }> => seg.status === "ok");
      const avgPercent = okSegments.length > 0
        ? Math.round(okSegments.reduce((sum, seg) => sum + seg.percent, 0) / okSegments.length)
        : null;

      return {
        id: wId,
        shortLabel: shortWindowLabel(sample.window),
        title: poolWindowTitle(sample, segments.length > 1),
        segments,
        avgPercent,
        nextResetAt: pickEarliestReset(okSegments.map((seg) => seg.resetAt))
      };
    });

    const creditOnlyAccounts = pool.accounts.filter(
      (account) => account.entry?.status === "ok" && account.entry.buckets.length === 0 && Boolean(account.entry.balance)
    );

    const minPercents: number[] = [];
    for (const account of pool.accounts) {
      if (account.entry?.status === "ok" && account.entry.buckets.length > 0) {
        minPercents.push(clampPercent(mostConstrainedBucket(account.entry.buckets).remainingPercent));
      }
    }
    const avgMinPercent = minPercents.length > 0
      ? Math.round(minPercents.reduce((sum, n) => sum + n, 0) / minPercents.length)
      : null;

    let tone: QuotaTone = "ok";
    let alertCount = 0;
    let unfetchedCount = 0;
    for (const account of pool.accounts) {
      tone = mergeTone(tone, account.tone);
      if (account.isAlert) alertCount += 1;
      if (!account.entry || account.entry.status === "unfetched") unfetchedCount += 1;
    }

    return {
      id: pool.id,
      label: pool.label,
      accounts: pool.accounts,
      windows,
      creditOnlyAccounts,
      alertCount,
      unfetchedCount,
      tone,
      avgMinPercent,
      latestFetchedAt: pickLatestIso(
        pool.accounts.map((a) => (a.entry && a.entry.status !== "unfetched" ? a.entry.fetchedAt : null))
      )
    };
  });
}
