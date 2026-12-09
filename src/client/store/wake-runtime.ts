import { create } from "zustand";
import type { AgentActiveWakeDto, ModelRefDto } from "@shared/api-contracts";

/** Bounded LRU size across per-wake ephemeral state so wakes whose finish
 *  event was missed cannot accumulate. */
const KEEP = 20;

/** Minimum interval between reply-activity updates for the same wake:
 *  REPLY_QUIET_MS is 1.5 s and the working line checks on a 1 s clock, so
 *  throttling avoids cloning the map on every token delta while keeping the
 *  first delta immediate. */
const TOUCH_THROTTLE_MS = 250;

/** Where the wake-model counters stood as a thread read began. */
export interface WakeModelReadMark {
  told: number;
  read: number;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit = KEEP): Map<K, V> {
  const next = new Map(map);
  next.delete(key);
  next.set(key, value);
  while (next.size > limit) next.delete(next.keys().next().value!);
  return next;
}

function deleteKey<K, V>(map: Map<K, V>, key: K): Map<K, V> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

/**
 * Ephemeral per-wake runtime state heard over SSE (or hydrated from an active
 * wake read): each running wake's latest reasoning heading, last streaming
 * reply movement timestamp, and active model ref. Stored in separate top-level
 * maps so selectors on one slice never re-render when another slice updates.
 */
interface WakeRuntimeState {
  headingByWake: Map<string, string>;
  replyActivityByWake: Map<string, number>;
  modelByWake: Map<string, ModelRefDto>;
  /** How many models the stream has told: a read begun at a lower count
   *  does not overwrite what the stream told since. */
  modelTold: number;
  modelToldAt: Map<string, number>;
  /** How many reads have begun: of two reads, the later begun wins. */
  modelReads: number;
  modelReadAt: Map<string, number>;
  setHeading(wakeId: string, heading: string): void;
  clearHeading(wakeId: string): void;
  touchReplyActivity(wakeId: string): void;
  clearReplyActivity(wakeId: string): void;
  setModel(wakeId: string, model: ModelRefDto): void;
  hydrateModel(wakeId: string, model: ModelRefDto, at: WakeModelReadMark): void;
  beginModelRead(): WakeModelReadMark;
  clearWake(wakeId: string): void;
  /** On a reconnect: a wake that finished while the stream was down never said so. */
  clearAll(): void;
  /** Full reset including read/told counters (for tests). */
  reset(): void;
}

export const useWakeRuntimeStore = create<WakeRuntimeState>((set, get) => ({
  headingByWake: new Map(),
  replyActivityByWake: new Map(),
  modelByWake: new Map(),
  modelTold: 0,
  modelToldAt: new Map(),
  modelReads: 0,
  modelReadAt: new Map(),

  setHeading: (wakeId, heading) => set((state) => {
    if (state.headingByWake.get(wakeId) === heading) return state;
    return { headingByWake: lruSet(state.headingByWake, wakeId, heading) };
  }),

  clearHeading: (wakeId) => set((state) => {
    const headingByWake = deleteKey(state.headingByWake, wakeId);
    return headingByWake === state.headingByWake ? state : { headingByWake };
  }),

  touchReplyActivity: (wakeId) => set((state) => {
    const now = Date.now();
    const prev = state.replyActivityByWake.get(wakeId);
    if (prev !== undefined && now >= prev && now - prev < TOUCH_THROTTLE_MS) return state;
    return { replyActivityByWake: lruSet(state.replyActivityByWake, wakeId, now) };
  }),

  clearReplyActivity: (wakeId) => set((state) => {
    const replyActivityByWake = deleteKey(state.replyActivityByWake, wakeId);
    return replyActivityByWake === state.replyActivityByWake ? state : { replyActivityByWake };
  }),

  beginModelRead: () => {
    const read = get().modelReads + 1;
    set({ modelReads: read });
    return { told: get().modelTold, read };
  },

  setModel: (wakeId, model) => set((state) => {
    const modelTold = state.modelTold + 1;
    const modelToldAt = lruSet(state.modelToldAt, wakeId, modelTold);
    if (state.modelByWake.get(wakeId)?.ref === model.ref) return { modelTold, modelToldAt };
    return { modelTold, modelToldAt, modelByWake: lruSet(state.modelByWake, wakeId, model) };
  }),

  hydrateModel: (wakeId, model, at) => set((state) => {
    // The stream told this wake's model after the read began, or a read
    // begun later already answered: what this one found is older.
    if ((state.modelToldAt.get(wakeId) ?? 0) > at.told || (state.modelReadAt.get(wakeId) ?? 0) > at.read) return state;
    const modelReadAt = lruSet(state.modelReadAt, wakeId, at.read);
    if (state.modelByWake.get(wakeId)?.ref === model.ref) return { modelReadAt };
    return { modelReadAt, modelByWake: lruSet(state.modelByWake, wakeId, model) };
  }),

  clearWake: (wakeId) => set((state) => {
    const headingByWake = deleteKey(state.headingByWake, wakeId);
    const replyActivityByWake = deleteKey(state.replyActivityByWake, wakeId);
    const modelByWake = deleteKey(state.modelByWake, wakeId);
    if (
      headingByWake === state.headingByWake &&
      replyActivityByWake === state.replyActivityByWake &&
      modelByWake === state.modelByWake
    ) {
      return state;
    }
    return { headingByWake, replyActivityByWake, modelByWake };
  }),

  clearAll: () => set((state) => {
    if (
      state.headingByWake.size === 0 &&
      state.replyActivityByWake.size === 0 &&
      state.modelByWake.size === 0
    ) {
      return state;
    }
    return {
      ...(state.headingByWake.size > 0 ? { headingByWake: new Map() } : {}),
      ...(state.replyActivityByWake.size > 0 ? { replyActivityByWake: new Map() } : {}),
      ...(state.modelByWake.size > 0 ? { modelByWake: new Map() } : {})
    };
  }),

  reset: () => set({
    headingByWake: new Map(),
    replyActivityByWake: new Map(),
    modelByWake: new Map(),
    modelTold: 0,
    modelToldAt: new Map(),
    modelReads: 0,
    modelReadAt: new Map()
  })
}));

/** A thread read about to begin: its mark, which it hands back with what it found. */
export function beginWakeModelRead(): WakeModelReadMark {
  return useWakeRuntimeStore.getState().beginModelRead();
}

/** A thread read's running wake: its model, when it says one, unless the
 *  stream told that wake's model after the read began or a later read
 *  already answered. */
export function noteActiveWakeModel(activeWake: AgentActiveWakeDto | null | undefined, at: WakeModelReadMark): void {
  if (activeWake?.model) useWakeRuntimeStore.getState().hydrateModel(activeWake.wakeId, activeWake.model, at);
}
