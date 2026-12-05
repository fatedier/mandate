import { create } from "zustand";
import type { AcpProviderQuotaEntry, AcpQuotasResponseEnvelope } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";
import { readJson } from "@/lib/api-json";
import { api } from "@/lib/api-paths";

const CLIENT_CACHE_TTL_MS = 2 * 60 * 1000;
/** Minimum interval between automatic post-wake quota refreshes per provider.
 *  Manual Refresh actions bypass this cooldown. */
export const ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS = 2 * 60 * 1000;

interface AcpQuotaStoreState {
  byProvider: Record<string, AcpProviderQuotaEntry>;
  providerNames: string[];
  loaded: boolean;
  loading: boolean;
  refreshing: Record<string, boolean>;
  fetchedAtMs: number;
  providerFetchedAtMs: Record<string, number>;
  stale: boolean;
  generation: number;
  ensureLoaded: () => Promise<void>;
  refreshProvider: (providerName: string, opts?: { minAgeMs?: number }) => Promise<void>;
  refreshAll: () => Promise<void>;
  markStale: () => void;
  reset: () => void;
}

let inflightAll: Promise<void> | null = null;
const inflightByProvider = new Map<string, Promise<void>>();
let requestSeq = 0;
let providerSeq: Record<string, number> = {};

async function requestQuotas(opts: { provider?: string; refresh?: boolean }): Promise<AcpProviderQuotaEntry[]> {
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
  loaded: false,
  loading: false,
  refreshing: {},
  fetchedAtMs: 0,
  providerFetchedAtMs: {},
  stale: false,
  generation: 0,

  ensureLoaded: async () => {
    const state = get();
    if (state.loaded && !state.stale && Date.now() - state.fetchedAtMs < CLIENT_CACHE_TTL_MS) {
      return;
    }
    if (inflightAll) return inflightAll;
    const gen = state.generation;
    const seq = ++requestSeq;
    set({ loading: true });
    const run = (async () => {
      try {
        const providers = await requestQuotas({ refresh: false });
        if (get().generation !== gen) return;
        const now = Date.now();
        set((s) => {
          const byProvider: Record<string, AcpProviderQuotaEntry> = {};
          const providerNames: string[] = [];
          const nextSeq: Record<string, number> = {};
          const nextProviderFetchedAtMs: Record<string, number> = {};
          for (const entry of providers) {
            const existingSeq = providerSeq[entry.providerName] ?? 0;
            if (existingSeq > seq && s.byProvider[entry.providerName]) {
              byProvider[entry.providerName] = s.byProvider[entry.providerName]!;
              nextSeq[entry.providerName] = existingSeq;
              if (s.providerFetchedAtMs[entry.providerName] !== undefined) {
                nextProviderFetchedAtMs[entry.providerName] = s.providerFetchedAtMs[entry.providerName]!;
              }
            } else {
              byProvider[entry.providerName] = entry;
              nextSeq[entry.providerName] = seq;
              nextProviderFetchedAtMs[entry.providerName] = now;
            }
            providerNames.push(entry.providerName);
          }
          providerSeq = nextSeq;
          return {
            byProvider,
            providerNames,
            loaded: true,
            loading: false,
            fetchedAtMs: now,
            providerFetchedAtMs: nextProviderFetchedAtMs,
            stale: false
          };
        });
      } catch {
        if (get().generation !== gen) return;
        set({ loading: false });
      }
    })();
    inflightAll = run;
    try {
      await run;
    } finally {
      if (inflightAll === run) inflightAll = null;
    }
  },

  refreshAll: async () => {
    if (inflightAll) return inflightAll;
    const gen = get().generation;
    const seq = ++requestSeq;
    set({ loading: true });
    const run = (async () => {
      try {
        const providers = await requestQuotas({ refresh: true });
        if (get().generation !== gen) return;
        const now = Date.now();
        set((s) => {
          const byProvider: Record<string, AcpProviderQuotaEntry> = {};
          const providerNames: string[] = [];
          const nextSeq: Record<string, number> = {};
          const nextProviderFetchedAtMs: Record<string, number> = {};
          for (const entry of providers) {
            const existingSeq = providerSeq[entry.providerName] ?? 0;
            if (existingSeq > seq && s.byProvider[entry.providerName]) {
              byProvider[entry.providerName] = s.byProvider[entry.providerName]!;
              nextSeq[entry.providerName] = existingSeq;
              if (s.providerFetchedAtMs[entry.providerName] !== undefined) {
                nextProviderFetchedAtMs[entry.providerName] = s.providerFetchedAtMs[entry.providerName]!;
              }
            } else {
              byProvider[entry.providerName] = entry;
              nextSeq[entry.providerName] = seq;
              nextProviderFetchedAtMs[entry.providerName] = now;
            }
            providerNames.push(entry.providerName);
          }
          providerSeq = nextSeq;
          return {
            byProvider,
            providerNames,
            loaded: true,
            loading: false,
            fetchedAtMs: now,
            providerFetchedAtMs: nextProviderFetchedAtMs,
            stale: false
          };
        });
      } catch {
        if (get().generation !== gen) return;
        set({ loading: false });
      }
    })();
    inflightAll = run;
    try {
      await run;
    } finally {
      if (inflightAll === run) inflightAll = null;
    }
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
        const entry = providers.find((item) => item.providerName === trimmed);
        const now = Date.now();
        set((s) => {
          const nextRefreshing = { ...s.refreshing };
          delete nextRefreshing[trimmed];
          if ((providerSeq[trimmed] ?? 0) > seq) {
            return { refreshing: nextRefreshing };
          }
          const nextBy = { ...s.byProvider };
          const nextProviderFetchedAtMs = { ...s.providerFetchedAtMs };
          let nextNames = s.providerNames;
          if (entry) {
            nextBy[trimmed] = entry;
            nextProviderFetchedAtMs[trimmed] = now;
            providerSeq[trimmed] = seq;
            if (!nextNames.includes(trimmed)) nextNames = [...nextNames, trimmed];
          } else {
            delete nextBy[trimmed];
            delete nextProviderFetchedAtMs[trimmed];
            delete providerSeq[trimmed];
            nextNames = nextNames.filter((n) => n !== trimmed);
          }
          return {
            byProvider: nextBy,
            providerNames: nextNames,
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
                providerName: trimmed,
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
    inflightAll = null;
    inflightByProvider.clear();
    providerSeq = {};
    set((s) => ({
      stale: true,
      loading: false,
      refreshing: {},
      providerFetchedAtMs: {},
      generation: s.generation + 1
    }));
  },

  reset: () => {
    inflightAll = null;
    inflightByProvider.clear();
    requestSeq = 0;
    providerSeq = {};
    set({
      byProvider: {},
      providerNames: [],
      loaded: false,
      loading: false,
      refreshing: {},
      fetchedAtMs: 0,
      providerFetchedAtMs: {},
      stale: false,
      generation: 0
    });
  }
}));
