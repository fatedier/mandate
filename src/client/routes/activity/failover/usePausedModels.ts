import { create } from "zustand";
import type {
  ActivityFailoverPausesResponse,
  ActivityPausedModelNoticeDto
} from "@shared/api-contracts";
import { readJson } from "@/lib/api-json";
import { api } from "@/lib/api-paths";

interface PausedModelsState {
  paused: ActivityPausedModelNoticeDto[];
  refresh: () => Promise<void>;
  setPaused: (paused: ActivityPausedModelNoticeDto[], requestSeq?: number) => void;
  removeModel: (modelRef: string) => void;
  reset: () => void;
}

let seq = 0;
let appliedSeq = 0;

/** Reserves a monotonic sequence number before dispatching a failover read so a
 *  slower response cannot overwrite a newer live pause snapshot. */
export function nextPausedModelsSeq(): number {
  seq += 1;
  return seq;
}

/** Single live client source of truth for currently paused models, shared by
 *  the Activity Overview banner, Failover tab badge, and Failover mutations
 *  without coupling to the 5-minute historical summary cache. */
export const usePausedModelsStore = create<PausedModelsState>((set) => ({
  paused: [],
  setPaused: (paused, requestSeq) => {
    const effectiveSeq = requestSeq ?? nextPausedModelsSeq();
    if (effectiveSeq < appliedSeq) return;
    appliedSeq = effectiveSeq;
    set({ paused });
  },
  removeModel: (modelRef) => {
    appliedSeq = nextPausedModelsSeq();
    set((state) => ({
      paused: state.paused.filter((item) => item.ref !== modelRef)
    }));
  },
  refresh: async () => {
    const reqSeq = nextPausedModelsSeq();
    try {
      const res = await fetch(api.activityFailoverPauses);
      const body = await readJson<ActivityFailoverPausesResponse>(res);
      if (reqSeq < appliedSeq) return;
      appliedSeq = reqSeq;
      set({ paused: Array.isArray(body.paused) ? body.paused : [] });
    } catch {
      // Quiet failure: the Failover tab surfaces detailed load errors when open.
    }
  },
  reset: () => {
    appliedSeq = nextPausedModelsSeq();
    set({ paused: [] });
  }
}));
