import { useEffect, useState } from "react";
import { api } from "@/lib/api-paths";
import { startCoalescedSseRefetch } from "@/lib/sse-refetch";
import { errorText } from "@shared/error-text";
import type { CanvasListItemDto, CanvasUpdatedPayload, WorkerCanvasesResponse } from "@shared/api-contracts";

export interface WorkerCanvasesState {
  /** The worker these canvases belong to. */
  workerId: string;
  canvases: CanvasListItemDto[] | null;
  error: string | null;
  retry(): void;
}

/** Every canvas scoped to a worker, kept current: refetched when one of them
 *  is updated (bursts coalesce) and after an SSE reconnect. */
export function useWorkerCanvases(workerId: string): WorkerCanvasesState {
  const [result, setResult] = useState<{
    workerId: string;
    canvases: CanvasListItemDto[] | null;
    error: string | null;
  } | null>(null);
  // Bumped by the Retry button; the fetch effect keys on it so a manual retry
  // re-runs the same debounced schedule the listeners use.
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => startCoalescedSseRefetch({
    events: [
      {
        name: "mandate:canvas-updated",
        matches: (event) => (event as CustomEvent<CanvasUpdatedPayload>).detail?.workerId === workerId
      },
      "mandate:sse-open"
    ],
    run: async (signal, isDirty) => {
      try {
        const res = await fetch(api.workerCanvases(workerId), { signal });
        const payload = (await res.json()) as WorkerCanvasesResponse;
        // Requests are serialized, so a slow response cannot overwrite a later
        // one. Still display progress when updates keep arriving during fetches.
        if (signal.aborted) return;
        if (!res.ok || "error" in payload) {
          setResult({ workerId, canvases: null, error: "error" in payload ? payload.error : res.statusText });
        } else {
          setResult({ workerId, canvases: payload.canvases, error: null });
        }
      } catch (err) {
        if (!signal.aborted && !isDirty()) {
          setResult({ workerId, canvases: null, error: errorText(err) });
        }
      }
    }
  }), [workerId, retryToken]);

  return {
    workerId,
    canvases: result?.workerId === workerId ? result.canvases : null,
    error: result?.workerId === workerId ? result.error : null,
    retry: () => { setResult(null); setRetryToken((t) => t + 1); }
  };
}
