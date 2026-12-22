import type { Config, ProviderConfig } from "../../config/types.js";
import type { AcpProviderQuotaEntry, AcpQuotaBucketDto } from "../../../shared/api/settings.js";
import { effectiveQuotaPauseBelowPercent, providerSupportsQuota } from "../../../shared/settings.js";
import type { ModelPauses } from "./model-pauses.js";

export interface QuotaGuardDeps {
  modelPauses: ModelPauses;
  config: () => Config;
  /** Pure read-only lookup of cached/persisted quota snapshots (zero upstream calls). */
  getCachedQuotas: () => Promise<AcpProviderQuotaEntry[]>;
  /** Optional non-blocking stale refresh kicked off when a threshold is saved
   *  on a provider whose quota has not been fetched yet. */
  refreshProviderIfStale?: (providerId: string) => void;
}

interface QuotaBucketViolation {
  lowest: AcpQuotaBucketDto;
  /** Latest future resetAt among all violating buckets, or null when unknown. */
  resetUntilMs: number | null;
}

function parseFutureResetMs(resetAt: string | null | undefined, nowMs: number): number | null {
  if (!resetAt) return null;
  const parsed = Date.parse(resetAt);
  return Number.isFinite(parsed) && parsed > nowMs ? parsed : null;
}

function validBucketsOf(entry: AcpProviderQuotaEntry | null | undefined): AcpQuotaBucketDto[] {
  if (!entry || entry.status !== "ok" || !Array.isArray(entry.buckets)) return [];
  return entry.buckets.filter(
    (bucket) => typeof bucket.remainingPercent === "number" && Number.isFinite(bucket.remainingPercent)
  );
}

/** Evaluates whether any quota bucket is strictly below `threshold` (rule 2A). */
export function evaluateQuotaViolation(
  buckets: readonly AcpQuotaBucketDto[],
  threshold: number,
  nowMs = Date.now()
): QuotaBucketViolation | null {
  if (buckets.length === 0) return null;
  let lowest: AcpQuotaBucketDto | null = null;
  let latestResetMs: number | null = null;
  let hasUnknownReset = false;

  for (const bucket of buckets) {
    if (bucket.remainingPercent >= threshold) continue;
    if (!lowest || bucket.remainingPercent < lowest.remainingPercent) {
      lowest = bucket;
    }
    const resetMs = parseFutureResetMs(bucket.resetAt, nowMs);
    if (resetMs === null) {
      hasUnknownReset = true;
    } else if (latestResetMs === null || resetMs > latestResetMs) {
      latestResetMs = resetMs;
    }
  }

  if (!lowest) return null;
  return {
    lowest,
    resetUntilMs: hasUnknownReset ? null : latestResetMs
  };
}

function lowestBucketOf(buckets: readonly AcpQuotaBucketDto[]): AcpQuotaBucketDto | null {
  let lowest: AcpQuotaBucketDto | null = null;
  for (const bucket of buckets) {
    if (!lowest || bucket.remainingPercent < lowest.remainingPercent) {
      lowest = bucket;
    }
  }
  return lowest;
}

function providerHasAnyQuotaThreshold(provider: ProviderConfig): boolean {
  if (!providerSupportsQuota(provider)) return false;
  return provider.models.some(
    (model) => effectiveQuotaPauseBelowPercent(provider.quotaPauseBelowPercent, model.quotaPauseBelowPercent).threshold !== null
  );
}

/**
 * Declarative low-quota auto-pause reconciler (rules 1B + 2A + 3A):
 * - Resolves each model's effective threshold (provider default + per-model
 *   custom or explicit `0`/off override).
 * - Triggers whenever ANY quota window on the account is `< threshold%` and
 *   automatically recovers once all windows reach `>= threshold%`.
 * - Never mutates config (`enabled` stays on) and never triggers on missing,
 *   errored, or non-bucket (e.g. Cindy personal credit) snapshots.
 */
export function createQuotaGuard(deps: QuotaGuardDeps) {
  const reconcileProvider = (
    providerId: string,
    entry: AcpProviderQuotaEntry | null | undefined,
    opts: { source?: "quota_guard" | "settings_saved"; nowMs?: number } = {}
  ): void => {
    const clearSource = opts.source ?? "quota_guard";
    const nowMs = opts.nowMs ?? Date.now();
    const provider = deps.config().models.providers[providerId];
    const prefix = `${providerId}/`;
    const activeRefs = new Set<string>();

    if (!provider || !providerSupportsQuota(provider)) {
      for (const ref of deps.modelPauses.quotaGuardedRefs()) {
        if (ref.startsWith(prefix)) {
          deps.modelPauses.clearQuotaGuard(ref, {
            source: clearSource,
            reason: "provider no longer supports quota guard"
          });
        }
      }
      return;
    }

    const buckets = validBucketsOf(entry);
    const lowestAll = lowestBucketOf(buckets);

    for (const model of provider.models) {
      const ref = `${providerId}/${model.id}`;
      activeRefs.add(ref);
      const eff = effectiveQuotaPauseBelowPercent(
        provider.quotaPauseBelowPercent,
        model.quotaPauseBelowPercent
      );
      if (eff.threshold === null) {
        deps.modelPauses.clearQuotaGuard(ref, {
          source: clearSource,
          reason: eff.source === "off" ? "model quota guard disabled" : "quota guard disabled"
        });
        continue;
      }
      if (buckets.length === 0) {
        // Fail open when quota is unfetched, errored, or has no percentage buckets.
        if (entry?.status === "ok") {
          deps.modelPauses.clearQuotaGuard(ref, {
            source: clearSource,
            reason: "no percentage quota window"
          });
        }
        continue;
      }
      const violation = evaluateQuotaViolation(buckets, eff.threshold, nowMs);
      if (violation) {
        const sourceLabel = eff.source === "model" ? "model override" : "account default";
        const reason = `${violation.lowest.name} ${violation.lowest.remainingPercent}% < ${eff.threshold}% (${sourceLabel})`;
        deps.modelPauses.setQuotaGuard(ref, {
          until: violation.resetUntilMs,
          reason
        });
      } else {
        const recoveredReason = lowestAll
          ? `${lowestAll.name} ${lowestAll.remainingPercent}% >= ${eff.threshold}%`
          : `quota >= ${eff.threshold}%`;
        deps.modelPauses.clearQuotaGuard(ref, {
          source: clearSource,
          reason: recoveredReason
        });
      }
    }

    // Clear any removed models on this provider.
    for (const ref of deps.modelPauses.quotaGuardedRefs()) {
      if (ref.startsWith(prefix) && !activeRefs.has(ref)) {
        deps.modelPauses.clearQuotaGuard(ref, {
          source: clearSource,
          reason: "model removed"
        });
      }
    }
  };

  const reconcileAll = async (
    opts: { source?: "quota_guard" | "settings_saved"; fetchMissing?: boolean; nowMs?: number } = {}
  ): Promise<void> => {
    const clearSource = opts.source ?? "settings_saved";
    const nowMs = opts.nowMs ?? Date.now();
    const providers = deps.config().models.providers;
    const snapshots = await deps.getCachedQuotas();
    const byId = new Map<string, AcpProviderQuotaEntry>();
    for (const entry of snapshots) {
      if (entry.providerId) byId.set(entry.providerId, entry);
    }

    for (const [providerId, provider] of Object.entries(providers)) {
      const entry = byId.get(providerId) ?? null;
      reconcileProvider(providerId, entry, { source: clearSource, nowMs });
      if (
        opts.fetchMissing &&
        deps.refreshProviderIfStale &&
        providerHasAnyQuotaThreshold(provider) &&
        (!entry || entry.status === "unfetched")
      ) {
        deps.refreshProviderIfStale(providerId);
      }
    }

    // Clear guards for any provider that was deleted from config.
    for (const ref of deps.modelPauses.quotaGuardedRefs()) {
      const slash = ref.indexOf("/");
      const providerId = slash > 0 ? ref.slice(0, slash) : null;
      if (!providerId || !Object.hasOwn(providers, providerId)) {
        deps.modelPauses.clearQuotaGuard(ref, {
          source: clearSource,
          reason: "provider removed"
        });
      }
    }
  };

  return {
    reconcileProvider,
    reconcileAll
  };
}

export type QuotaGuard = ReturnType<typeof createQuotaGuard>;
