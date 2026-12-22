import { create } from "zustand";
import type { AcpProviderQuotaEntry, AcpQuotasResponseEnvelope } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import { readJson } from "@/lib/api-json";
import { api } from "@/lib/api-paths";

const CLIENT_CACHE_TTL_MS = 2 * 60 * 1000;
/** Minimum interval between automatic post-wake quota refreshes per provider.
 *  Manual Refresh actions bypass this cooldown. */
export const ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS = 2 * 60 * 1000;
/** Max snapshot age before foreground checks silently refresh an idle provider (1h). */
export const ACP_QUOTA_STALE_REFRESH_MS = 60 * 60 * 1000;
/** Client backoff before automatically re-checking an errored provider snapshot (15m). */
export const ACP_QUOTA_STALE_ERROR_BACKOFF_MS = 15 * 60 * 1000;
/** Minimum interval between consecutive silent `refreshStale` requests (1m). */
export const ACP_QUOTA_STALE_CHECK_COOLDOWN_MS = 60 * 1000;
/** How often the foreground shell scans local quota timestamps while visible (5m). */
export const ACP_QUOTA_FOREGROUND_CHECK_INTERVAL_MS = 5 * 60 * 1000;

export interface LastKnownQuotaGroup {
  groupName: string;
  isCindy: boolean;
}

interface AcpQuotaStoreState {
  byProvider: Record<string, AcpProviderQuotaEntry>;
  providerNames: string[];
  lastKnownGroup: Record<string, LastKnownQuotaGroup>;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  refreshing: Record<string, boolean>;
  fetchedAtMs: number;
  providerFetchedAtMs: Record<string, number>;
  stale: boolean;
  generation: number;
  ensureLoaded: (opts?: { silent?: boolean }) => Promise<void>;
  refreshStale: (opts?: { forceCheck?: boolean; staleMs?: number; silent?: boolean }) => Promise<void>;
  refreshProvider: (providerName: string, opts?: { minAgeMs?: number }) => Promise<void>;
  refreshAll: () => Promise<void>;
  /** Applies a single-provider SSE quota update progressively without waiting
   *  for a full multi-provider refresh to finish. */
  applyEntry: (entry: AcpProviderQuotaEntry) => void;
  markStale: () => void;
  reset: () => void;
}

let inflightLoad: Promise<void> | null = null;
let inflightLoadSilent = false;
let inflightRefreshAll: Promise<void> | null = null;
let inflightStale: Promise<void> | null = null;
const inflightByProvider = new Map<string, Promise<void>>();
let requestSeq = 0;
let providerSeq: Record<string, number> = {};
let lastStaleCheckAtMs = 0;

/** True when an entry should be silently refreshed while the app is in use:
 *  never fetched, older than `staleMs` (default 1h), past a bucket's `resetAt`
 *  that crossed after `fetchedAt`, or an errored snapshot past its 15m backoff. */
export function needsStaleQuotaRefresh(
  entry: AcpProviderQuotaEntry,
  nowMs = Date.now(),
  staleMs = ACP_QUOTA_STALE_REFRESH_MS
): boolean {
  if (entry.status === "unfetched") return true;
  if (entry.status === "error") {
    const errMs = Date.parse(entry.fetchedAt);
    return !Number.isFinite(errMs) || nowMs - errMs >= ACP_QUOTA_STALE_ERROR_BACKOFF_MS;
  }
  const fetchedMs = Date.parse(entry.fetchedAt);
  if (!Number.isFinite(fetchedMs) || nowMs - fetchedMs >= staleMs) return true;
  for (const bucket of entry.buckets) {
    if (typeof bucket.resetAt !== "string" || !bucket.resetAt) continue;
    const resetMs = Date.parse(bucket.resetAt);
    if (Number.isFinite(resetMs) && resetMs > fetchedMs && resetMs <= nowMs) {
      return true;
    }
  }
  return false;
}

function quotaKey(entry: Pick<AcpProviderQuotaEntry, "providerId" | "providerName">): string {
  return entry.providerId || entry.providerName;
}

function knownGroupOf(entry: AcpProviderQuotaEntry): LastKnownQuotaGroup | null {
  if (entry.status === "ok") {
    return { groupName: entry.groupName, isCindy: Boolean(entry.balance) };
  }
  if (entry.status === "unfetched" && entry.groupName?.trim()) {
    return { groupName: entry.groupName.trim(), isCindy: Boolean(entry.isCindy) };
  }
  return null;
}

function entryFetchedAtMs(entry: AcpProviderQuotaEntry, fallbackNow: number): number | undefined {
  if (entry.status === "unfetched") return undefined;
  const parsed = Date.parse(entry.fetchedAt);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackNow;
}

async function requestQuotas(opts: { provider?: string; refresh?: boolean; cachedOnly?: boolean; refreshStale?: boolean }): Promise<AcpProviderQuotaEntry[]> {
  const response = await fetch(api.settingsAcpQuotas(opts), { method: "GET" });
  const payload = await readJson<AcpQuotasResponseEnvelope>(response);
  if (!payload.ok) {
    throw new Error(payload.error || "Could not load ACP quota.");
  }
  return payload.providers;
}

export const useAcpQuotaStore = create<AcpQuotaStoreState>((set, get) => ({
  byProvider: {},
  providerNames: [],
  lastKnownGroup: {},
  loaded: false,
  loading: false,
  error: null,
  refreshing: {},
  fetchedAtMs: 0,
  providerFetchedAtMs: {},
  stale: false,
  generation: 0,

  ensureLoaded: async (opts?: { silent?: boolean }) => {
    const state = get();
    if (state.loaded && !state.stale && Date.now() - state.fetchedAtMs < CLIENT_CACHE_TTL_MS) {
      return;
    }
    const silent = Boolean(opts?.silent);
    if (inflightRefreshAll) return inflightRefreshAll;
    if (inflightLoad) {
      // If a visible view joins an in-flight silent discovery, promote it so
      // loading/error UI tracks the pending request instead of flashing an error.
      if (!silent && inflightLoadSilent) {
        inflightLoadSilent = false;
        set({ loading: true, error: null });
      }
      return inflightLoad;
    }
    inflightLoadSilent = silent;
    const gen = state.generation;
    const seq = ++requestSeq;
    if (!silent) {
      set({ loading: true, error: null });
    }
    const run = (async () => {
      try {
        // Read-only cached/persisted snapshots: opening a popover or switching
        // tabs must never trigger a concurrent live fan-out across all accounts.
        const providers = await requestQuotas({ cachedOnly: true });
        if (get().generation !== gen) return;
        const now = Date.now();
        const settledSilent = inflightLoadSilent;
        set((s) => {
          const byProvider: Record<string, AcpProviderQuotaEntry> = {};
          const providerNames: string[] = [];
          const nextLastKnownGroup: Record<string, LastKnownQuotaGroup> = {};
          const nextSeq: Record<string, number> = {};
          const nextProviderFetchedAtMs: Record<string, number> = {};
          for (const entry of providers) {
            const key = quotaKey(entry);
            const existingSeq = providerSeq[key] ?? 0;
            const chosen = existingSeq > seq && s.byProvider[key] ? s.byProvider[key]! : entry;
            if (existingSeq > seq && s.byProvider[key]) {
              byProvider[key] = chosen;
              nextSeq[key] = existingSeq;
              if (s.providerFetchedAtMs[key] !== undefined) {
                nextProviderFetchedAtMs[key] = s.providerFetchedAtMs[key]!;
              }
            } else {
              byProvider[key] = chosen;
              nextSeq[key] = seq;
              const fetchedMs = entryFetchedAtMs(chosen, now);
              if (fetchedMs !== undefined) {
                nextProviderFetchedAtMs[key] = fetchedMs;
              }
            }
            const known = knownGroupOf(chosen) ?? s.lastKnownGroup[key];
            if (known) nextLastKnownGroup[key] = known;
            providerNames.push(key);
          }
          providerSeq = nextSeq;
          return {
            byProvider,
            providerNames,
            lastKnownGroup: nextLastKnownGroup,
            loaded: true,
            error: null,
            ...(settledSilent ? {} : { loading: false }),
            fetchedAtMs: now,
            providerFetchedAtMs: nextProviderFetchedAtMs,
            stale: false
          };
        });
      } catch (err) {
        if (get().generation !== gen) return;
        if (!inflightLoadSilent) {
          set({ loading: false, error: errorText(err) });
        }
      }
    })();
    inflightLoad = run;
    try {
      await run;
    } finally {
      if (inflightLoad === run) {
        inflightLoad = null;
        inflightLoadSilent = false;
      }
    }
  },

  refreshStale: async (opts?: { forceCheck?: boolean; staleMs?: number; silent?: boolean }) => {
    // Keep background TTL rediscovery silent whenever data is already loaded or
    // the caller opted into silent checks, so transient disconnects never flash
    // loading states or error banners over valid snapshots.
    const silentDiscovery = Boolean(opts?.silent) || get().loaded;
    await get().ensureLoaded({ silent: silentDiscovery });
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const state = get();
    if (!state.loaded || state.providerNames.length === 0) return;

    const now = Date.now();
    const staleMs = opts?.staleMs ?? ACP_QUOTA_STALE_REFRESH_MS;
    const hasStale = state.providerNames.some((key) => {
      const entry = state.byProvider[key];
      return entry !== undefined && needsStaleQuotaRefresh(entry, now, staleMs);
    });
    if (!hasStale) return;

    if (inflightStale) return inflightStale;
    if (!opts?.forceCheck && lastStaleCheckAtMs > 0 && now - lastStaleCheckAtMs < ACP_QUOTA_STALE_CHECK_COOLDOWN_MS) {
      return;
    }

    lastStaleCheckAtMs = now;
    const gen = state.generation;
    const seq = ++requestSeq;
    const run = (async () => {
      try {
        const providers = await requestQuotas({ refreshStale: true });
        if (get().generation !== gen) return;
        const settledAt = Date.now();
        set((s) => {
          const byProvider: Record<string, AcpProviderQuotaEntry> = {};
          const providerNames: string[] = [];
          const nextLastKnownGroup: Record<string, LastKnownQuotaGroup> = {};
          const nextSeq: Record<string, number> = {};
          const nextProviderFetchedAtMs: Record<string, number> = {};
          for (const entry of providers) {
            const key = quotaKey(entry);
            const existingSeq = providerSeq[key] ?? 0;
            const prev = s.byProvider[key];
            const keepExisting =
              (existingSeq > seq && prev !== undefined) ||
              (entry.status === "error" && prev?.status === "ok");
            const chosen = keepExisting && prev ? prev : entry;
            if (keepExisting && prev) {
              byProvider[key] = chosen;
              nextSeq[key] = existingSeq;
              if (s.providerFetchedAtMs[key] !== undefined) {
                nextProviderFetchedAtMs[key] = s.providerFetchedAtMs[key]!;
              }
            } else {
              byProvider[key] = chosen;
              nextSeq[key] = seq;
              const fetchedMs = entryFetchedAtMs(chosen, settledAt);
              if (fetchedMs !== undefined) {
                nextProviderFetchedAtMs[key] = fetchedMs;
              }
            }
            const known = knownGroupOf(chosen) ?? s.lastKnownGroup[key];
            if (known) nextLastKnownGroup[key] = known;
            providerNames.push(key);
          }
          providerSeq = nextSeq;
          return {
            byProvider,
            providerNames,
            lastKnownGroup: nextLastKnownGroup,
            providerFetchedAtMs: nextProviderFetchedAtMs,
            loaded: true,
            stale: false
          };
        });
      } catch {
        // Silent background check: keep existing snapshots and never surface error banners.
      }
    })();
    inflightStale = run;
    try {
      await run;
    } finally {
      if (inflightStale === run) inflightStale = null;
    }
  },

  refreshAll: async () => {
    if (inflightRefreshAll) return inflightRefreshAll;
    const gen = get().generation;
    const seq = ++requestSeq;
    set({ loading: true, error: null });
    const run = (async () => {
      try {
        const providers = await requestQuotas({ refresh: true });
        if (get().generation !== gen) return;
        const now = Date.now();
        set((s) => {
          const byProvider: Record<string, AcpProviderQuotaEntry> = {};
          const providerNames: string[] = [];
          const nextLastKnownGroup: Record<string, LastKnownQuotaGroup> = {};
          const nextSeq: Record<string, number> = {};
          const nextProviderFetchedAtMs: Record<string, number> = {};
          for (const entry of providers) {
            const key = quotaKey(entry);
            const existingSeq = providerSeq[key] ?? 0;
            const chosen = existingSeq > seq && s.byProvider[key] ? s.byProvider[key]! : entry;
            if (existingSeq > seq && s.byProvider[key]) {
              byProvider[key] = chosen;
              nextSeq[key] = existingSeq;
              if (s.providerFetchedAtMs[key] !== undefined) {
                nextProviderFetchedAtMs[key] = s.providerFetchedAtMs[key]!;
              }
            } else {
              byProvider[key] = chosen;
              nextSeq[key] = seq;
              const fetchedMs = entryFetchedAtMs(chosen, now);
              if (fetchedMs !== undefined) {
                nextProviderFetchedAtMs[key] = fetchedMs;
              }
            }
            const known = knownGroupOf(chosen) ?? s.lastKnownGroup[key];
            if (known) nextLastKnownGroup[key] = known;
            providerNames.push(key);
          }
          providerSeq = nextSeq;
          return {
            byProvider,
            providerNames,
            lastKnownGroup: nextLastKnownGroup,
            loaded: true,
            loading: false,
            error: null,
            fetchedAtMs: now,
            providerFetchedAtMs: nextProviderFetchedAtMs,
            stale: false
          };
        });
      } catch (err) {
        if (get().generation !== gen) return;
        set({ loading: false, error: errorText(err) });
      }
    })();
    inflightRefreshAll = run;
    try {
      await run;
    } finally {
      if (inflightRefreshAll === run) inflightRefreshAll = null;
    }
  },

  applyEntry: (entry: AcpProviderQuotaEntry) => {
    const key = quotaKey(entry);
    if (!key) return;
    const seq = ++requestSeq;
    const now = Date.now();
    set((s) => {
      const nextBy = { ...s.byProvider, [key]: entry };
      const nextLastKnownGroup = { ...s.lastKnownGroup };
      const known = knownGroupOf(entry);
      if (known) nextLastKnownGroup[key] = known;
      const nextProviderFetchedAtMs = { ...s.providerFetchedAtMs };
      const fetchedMs = entryFetchedAtMs(entry, now);
      if (fetchedMs !== undefined) {
        nextProviderFetchedAtMs[key] = fetchedMs;
      }
      const nextRefreshing = { ...s.refreshing };
      delete nextRefreshing[key];
      const nextNames = s.providerNames.includes(key) ? s.providerNames : [...s.providerNames, key];
      providerSeq[key] = seq;
      return {
        byProvider: nextBy,
        providerNames: nextNames,
        lastKnownGroup: nextLastKnownGroup,
        providerFetchedAtMs: nextProviderFetchedAtMs,
        refreshing: nextRefreshing,
        loaded: true,
        error: entry.status === "ok" ? null : s.error
      };
    });
  },

  refreshProvider: async (providerName: string, opts?: { minAgeMs?: number }) => {
    const trimmed = providerName.trim();
    if (!trimmed) return;
    const minAgeMs = opts?.minAgeMs ?? 0;
    if (minAgeMs > 0) {
      const lastFetched = get().providerFetchedAtMs[trimmed];
      if (lastFetched !== undefined && Date.now() - lastFetched < minAgeMs) {
        return;
      }
    }
    const existing = inflightByProvider.get(trimmed);
    if (existing) return existing;
    const gen = get().generation;
    const seq = ++requestSeq;
    set((s) => ({ refreshing: { ...s.refreshing, [trimmed]: true } }));
    const run = (async () => {
      try {
        const providers = await requestQuotas({ provider: trimmed, refresh: true });
        if (get().generation !== gen) return;
        const entry = providers.find((item) => (item.providerId ? item.providerId === trimmed : item.providerName === trimmed));
        const now = Date.now();
        set((s) => {
          const nextRefreshing = { ...s.refreshing };
          delete nextRefreshing[trimmed];
          if ((providerSeq[trimmed] ?? 0) > seq) {
            return { refreshing: nextRefreshing };
          }
          const nextBy = { ...s.byProvider };
          const nextLastKnownGroup = { ...s.lastKnownGroup };
          const nextProviderFetchedAtMs = { ...s.providerFetchedAtMs };
          let nextNames = s.providerNames;
          if (entry) {
            nextBy[trimmed] = entry;
            const known = knownGroupOf(entry);
            if (known) nextLastKnownGroup[trimmed] = known;
            nextProviderFetchedAtMs[trimmed] = now;
            providerSeq[trimmed] = seq;
            if (!nextNames.includes(trimmed)) nextNames = [...nextNames, trimmed];
          } else {
            delete nextBy[trimmed];
            delete nextLastKnownGroup[trimmed];
            delete nextProviderFetchedAtMs[trimmed];
            delete providerSeq[trimmed];
            nextNames = nextNames.filter((n) => n !== trimmed);
          }
          return {
            byProvider: nextBy,
            providerNames: nextNames,
            lastKnownGroup: nextLastKnownGroup,
            providerFetchedAtMs: nextProviderFetchedAtMs,
            refreshing: nextRefreshing
          };
        });
      } catch (err) {
        if (get().generation !== gen) return;
        const now = Date.now();
        set((s) => {
          const nextRefreshing = { ...s.refreshing };
          delete nextRefreshing[trimmed];
          if ((providerSeq[trimmed] ?? 0) > seq) {
            return { refreshing: nextRefreshing };
          }
          providerSeq[trimmed] = seq;
          return {
            byProvider: {
              ...s.byProvider,
              [trimmed]: {
                providerId: trimmed,
                providerName: s.byProvider[trimmed]?.providerName ?? trimmed,
                status: "error",
                error: errorText(err),
                fetchedAt: new Date(now).toISOString()
              }
            },
            providerFetchedAtMs: {
              ...s.providerFetchedAtMs,
              [trimmed]: now
            },
            refreshing: nextRefreshing
          };
        });
      }
    })();
    inflightByProvider.set(trimmed, run);
    try {
      await run;
    } finally {
      if (inflightByProvider.get(trimmed) === run) inflightByProvider.delete(trimmed);
    }
  },

  markStale: () => {
    inflightLoad = null;
    inflightLoadSilent = false;
    inflightRefreshAll = null;
    inflightStale = null;
    inflightByProvider.clear();
    providerSeq = {};
    lastStaleCheckAtMs = 0;
    set((s) => ({
      stale: true,
      loading: false,
      error: null,
      refreshing: {},
      providerFetchedAtMs: {},
      generation: s.generation + 1
    }));
  },

  reset: () => {
    inflightLoad = null;
    inflightLoadSilent = false;
    inflightRefreshAll = null;
    inflightStale = null;
    inflightByProvider.clear();
    requestSeq = 0;
    providerSeq = {};
    lastStaleCheckAtMs = 0;
    set({
      byProvider: {},
      providerNames: [],
      lastKnownGroup: {},
      loaded: false,
      loading: false,
      error: null,
      refreshing: {},
      fetchedAtMs: 0,
      providerFetchedAtMs: {},
      stale: false,
      generation: 0
    });
  }
}));
