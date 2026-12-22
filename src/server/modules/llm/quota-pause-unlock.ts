import type { Config } from "../../config/types.js";
import type { AcpProviderConfig } from "../../../shared/settings.js";
import { supportsAcpQuota } from "../../../shared/settings.js";
import type { AcpProviderQuotaEntry, CindyBalanceDto } from "../../../shared/api/settings.js";
import { fetchAcpQuota, type AcpQuotaSnapshot } from "../acp/acp-quota.js";
import { fetchOpenCodeGoQuota } from "../opencode/opencode-api.js";
import type { ModelPauses } from "./model-pauses.js";

/**
 * Zero-token read-only quota/balance prober that unlocks `ModelPauses` early
 * when a quota-paused provider (`agy`, `codex`, `grok`, or `cindy`) resets or
 * receives a top-up before its cooldown expires.
 *
 * Key invariants:
 * - Zero background CLI/HTTP calls while no provider has a `kind: "quota"` pause.
 * - Non-quota pauses (503 outages, auth errors) are never unlocked by quota probes.
 * - Requires an observed recovery transition (`depleted -> available` or a
 *   positive quota/balance increase over the baseline captured at pause time)
 *   so an RPM burst while buckets remain flat at 99% never causes a false-unlock loop.
 * - Stale probes started before a newer pause on the same provider never unlock it.
 */

export const DEFAULT_QUOTA_PROBE_INTERVAL_MS = 3 * 60_000;

export interface QuotaReading {
  /** True when at least one active bucket/budget is exhausted (`<= 0`). */
  depleted: boolean;
  /** Comparable remaining quota/balance scalar for detecting positive top-ups or resets. */
  metric: number;
}

export interface QuotaPauseUnlockerDeps {
  modelPauses: ModelPauses;
  config: () => Config;
  /** Optional unified single-flight quota fetcher (e.g. `SettingsService.listAcpQuotas`)
   *  so pause/unlock probes share in-flight coalescing, SQLite persistence, and SSE pushes. */
  fetchQuotaEntry?: (providerId: string) => Promise<AcpProviderQuotaEntry | null>;
  fetchAcpQuota?: (acp: AcpProviderConfig) => Promise<AcpQuotaSnapshot>;
  fetchCindyBalance?: (providerId: string, proxy?: string) => Promise<CindyBalanceDto>;
  fetchOpenCodeGoQuota?: (cfg: { baseURL?: string; apiKey: string; organizationId?: string; proxy?: string }) => Promise<AcpQuotaSnapshot>;
  intervalMs?: number;
  log?: (line: string) => void;
}

/** Summarizes an ACP subscription quota snapshot (`agy`, `codex`, `grok`).
 *  Every bucket must have `remainingFraction > 0` for the account to be available
 *  (e.g. `agy` is blocked if weekly is 0% even when 5-hour is 99%). */
export function summarizeAcpQuota(snapshot: AcpQuotaSnapshot): QuotaReading | null {
  if (!Array.isArray(snapshot.buckets) || snapshot.buckets.length === 0) return null;
  let depleted = false;
  let sumFraction = 0;
  for (const bucket of snapshot.buckets) {
    if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) {
      return null;
    }
    if (bucket.remainingFraction <= 0) depleted = true;
    sumFraction += Math.max(0, bucket.remainingFraction);
  }
  return { depleted, metric: sumFraction };
}

/** Summarizes a Cindy personal balance or org budget snapshot. Returns null when
 *  availability cannot be determined safely (e.g. `unavailable` or org daily cap). */
export function summarizeCindyBalance(balance: CindyBalanceDto): QuotaReading | null {
  if (balance.kind === "personal") {
    const avail = Number.parseFloat(balance.available);
    if (!Number.isFinite(avail)) return null;
    const clamped = Math.max(0, avail);
    return { depleted: clamped <= 0, metric: clamped };
  }
  if (balance.kind === "org") {
    // Org daily cap limits are not returned numerically; avoid premature unlocks.
    if (balance.dailyLimitEnabled) return null;
    if (balance.unlimited) return { depleted: false, metric: Number.POSITIVE_INFINITY };
    if (balance.maxBudget !== null && Number.isFinite(balance.maxBudget)) {
      const remaining = Math.max(0, balance.maxBudget - balance.spend);
      return { depleted: remaining <= 0, metric: remaining };
    }
    return null;
  }
  return null;
}

/** True when `current` proves quota/credits recovered relative to `baseline`. */
export function hasQuotaRecovered(baseline: QuotaReading, current: QuotaReading): boolean {
  if (current.depleted) return false;
  if (baseline.depleted) return true;
  return Number.isFinite(baseline.metric) && current.metric > baseline.metric + 1e-6;
}

function providerIdOf(ref: string): string | null {
  const slash = ref.indexOf("/");
  return slash > 0 ? ref.slice(0, slash) : null;
}

export function createQuotaPauseUnlocker(deps: QuotaPauseUnlockerDeps) {
  const acpFetcher = deps.fetchAcpQuota ?? fetchAcpQuota;
  const intervalMs = deps.intervalMs ?? DEFAULT_QUOTA_PROBE_INTERVAL_MS;
  const log = deps.log ?? (() => {});

  const baselines = new Map<string, QuotaReading>();
  const inFlight = new Map<string, { seq: number; promise: Promise<void> }>();
  const pendingReprobe = new Map<string, Promise<void>>();
  const pauseSeq = new Map<string, number>();
  let seqCounter = 0;

  let timer: ReturnType<typeof setInterval> | null = null;
  let unsubPaused: (() => void) | null = null;
  let unsubCleared: (() => void) | null = null;
  let stopped = false;

  const supportsQuotaProbe = (providerId: string): boolean => {
    const provider = deps.config().models.providers[providerId];
    if (!provider) return false;
    if (provider.type === "acp" && supportsAcpQuota(provider.acp) && provider.acp?.command.trim()) {
      return true;
    }
    if (provider.type === "opencode-go") {
      return Boolean(provider.apiKey?.trim());
    }
    return provider.type === "cindy" && Boolean(deps.fetchQuotaEntry || deps.fetchCindyBalance);
  };

  const pausedQuotaProviders = (): Set<string> => {
    const out = new Set<string>();
    for (const entry of deps.modelPauses.pausedEntries()) {
      if (entry.kind !== "quota") continue;
      const providerId = providerIdOf(entry.ref);
      if (providerId && supportsQuotaProbe(providerId)) out.add(providerId);
    }
    return out;
  };

  const fetchReading = async (providerId: string): Promise<QuotaReading | null> => {
    const provider = deps.config().models.providers[providerId];
    if (!provider) return null;
    if (deps.fetchQuotaEntry) {
      const entry = await deps.fetchQuotaEntry(providerId);
      if (!entry || entry.status !== "ok") return null;
      if (entry.balance) return summarizeCindyBalance(entry.balance);
      return summarizeAcpQuota({ groupName: entry.groupName, buckets: entry.buckets });
    }
    if (provider.type === "acp" && supportsAcpQuota(provider.acp) && provider.acp?.command.trim()) {
      const snapshot = await acpFetcher(provider.acp);
      return summarizeAcpQuota(snapshot);
    }
    if (provider.type === "cindy" && deps.fetchCindyBalance) {
      const balance = await deps.fetchCindyBalance(providerId, provider.proxy);
      return summarizeCindyBalance(balance);
    }
    if (provider.type === "opencode-go" && provider.apiKey?.trim()) {
      const snapshot = deps.fetchOpenCodeGoQuota
        ? await deps.fetchOpenCodeGoQuota({
            baseURL: provider.baseURL,
            apiKey: provider.apiKey,
            organizationId: provider.organizationId,
            proxy: provider.proxy
          })
        : await fetchOpenCodeGoQuota({
            baseURL: provider.baseURL,
            apiKey: provider.apiKey,
            organizationId: provider.organizationId
          });
      return summarizeAcpQuota(snapshot);
    }
    return null;
  };

  const probeProvider = (providerId: string): Promise<void> => {
    if (stopped || !supportsQuotaProbe(providerId)) return Promise.resolve();
    const currentSeq = pauseSeq.get(providerId) ?? 0;
    const existing = inFlight.get(providerId);
    if (existing) {
      if (existing.seq === currentSeq) return existing.promise;
      const queued = pendingReprobe.get(providerId);
      if (queued) return queued;
      // A newer quota pause started while an older probe was in flight: wait
      // for the stale probe to finish, then capture a fresh baseline for the
      // newer pause without spawning concurrent CLI/HTTP probes.
      const followUp = existing.promise.then(() => {
        if (pendingReprobe.get(providerId) === followUp) {
          pendingReprobe.delete(providerId);
        }
        if (stopped || !pausedQuotaProviders().has(providerId)) return;
        return probeProvider(providerId);
      });
      pendingReprobe.set(providerId, followUp);
      return followUp;
    }

    const seqAtStart = currentSeq;
    const work = (async () => {
      let reading: QuotaReading | null;
      try {
        reading = await fetchReading(providerId);
      } catch {
        return;
      }
      if (stopped || !reading) return;
      // Discard probe if a newer quota pause began while this read was in flight.
      if ((pauseSeq.get(providerId) ?? 0) !== seqAtStart) return;
      if (!pausedQuotaProviders().has(providerId)) {
        baselines.delete(providerId);
        return;
      }

      const baseline = baselines.get(providerId);
      if (!baseline) {
        baselines.set(providerId, reading);
        return;
      }
      if (hasQuotaRecovered(baseline, reading)) {
        const unlocked = deps.modelPauses.clearProvider(providerId, {
          kind: "quota",
          source: "quota_probe",
          reason: "quota restored"
        });
        baselines.delete(providerId);
        if (unlocked.length > 0) {
          log(`quota probe unlocked ${providerId}: ${unlocked.join(", ")}`);
        }
        return;
      }
      // Track a deeper depletion (e.g. 5% -> 0%) so a subsequent reset still registers.
      if (reading.depleted || (Number.isFinite(reading.metric) && reading.metric < baseline.metric)) {
        baselines.set(providerId, reading);
      }
    })().finally(() => {
      if (inFlight.get(providerId)?.promise === work) {
        inFlight.delete(providerId);
      }
    });

    inFlight.set(providerId, { seq: seqAtStart, promise: work });
    return work;
  };

  const probeNow = async (): Promise<void> => {
    if (stopped) return;
    const active = pausedQuotaProviders();
    for (const providerId of baselines.keys()) {
      if (!active.has(providerId)) baselines.delete(providerId);
    }
    if (active.size === 0) return;
    await Promise.all([...active].map((providerId) => probeProvider(providerId)));
  };

  const start = (): void => {
    if (timer || unsubPaused) return;
    stopped = false;
    unsubPaused = deps.modelPauses.onPaused((ref, kind) => {
      if (stopped) return;
      const providerId = providerIdOf(ref);
      if (!providerId) return;
      if (kind !== "quota") {
        if (!pausedQuotaProviders().has(providerId)) {
          baselines.delete(providerId);
        }
        return;
      }
      if (!supportsQuotaProbe(providerId)) return;
      pauseSeq.set(providerId, ++seqCounter);
      // Drop any stale baseline from an earlier pause episode and capture a
      // fresh baseline so subsequent ticks detect real resets/top-ups only.
      baselines.delete(providerId);
      void probeProvider(providerId);
    });
    unsubCleared = deps.modelPauses.onCleared(() => {
      baselines.clear();
      pendingReprobe.clear();
      for (const providerId of pauseSeq.keys()) {
        pauseSeq.set(providerId, ++seqCounter);
      }
    });
    timer = setInterval(() => {
      void probeNow();
    }, intervalMs);
    timer.unref?.();
  };

  const stop = (): void => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    unsubPaused?.();
    unsubPaused = null;
    unsubCleared?.();
    unsubCleared = null;
    baselines.clear();
    pendingReprobe.clear();
    for (const providerId of pauseSeq.keys()) {
      pauseSeq.set(providerId, ++seqCounter);
    }
  };

  return { start, stop, probeNow };
}

export type QuotaPauseUnlocker = ReturnType<typeof createQuotaPauseUnlocker>;
