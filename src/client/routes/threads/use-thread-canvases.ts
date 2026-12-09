import { useEffect, useState } from "react";
import { api } from "@/lib/api-paths";
import { startCoalescedSseRefetch } from "@/lib/sse-refetch";
import type { CanvasListItemDto, ThreadCanvasesResponse } from "@shared/api-contracts";

/** A manager thread's canvases (its manager's and its workers'), newest
 *  first, kept current: read again when any canvas is published or deleted
 *  (bursts coalesce; which thread it belongs to is not in the event), when
 *  the thread's workers change (one restored here or moved away brings or
 *  takes its canvases; `workers` names them, and a restore or move anywhere
 *  says so too: an archived worker leaving was never among them) and after
 *  an SSE reconnect. */
export function useThreadCanvases(threadId: string, workers: string): { canvases: CanvasListItemDto[] | null } {
  const [result, setResult] = useState<{ threadId: string; canvases: CanvasListItemDto[] | null } | null>(null);

  useEffect(() => startCoalescedSseRefetch({
    events: ["mandate:canvas-updated", "mandate:thread-workers-changed", "mandate:sse-open"],
    run: async (signal, isDirty) => {
      try {
        const res = await fetch(api.threadCanvases(threadId), { signal });
        const payload = (await res.json()) as ThreadCanvasesResponse;
        if (signal.aborted) return;
        setResult({ threadId, canvases: !res.ok || "error" in payload ? null : payload.canvases });
      } catch {
        if (!signal.aborted && !isDirty()) setResult({ threadId, canvases: null });
      }
    }
  }), [threadId, workers]);

  return { canvases: result?.threadId === threadId ? result.canvases : null };
}
