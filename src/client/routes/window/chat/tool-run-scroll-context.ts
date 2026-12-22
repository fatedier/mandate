import { createContext } from "react";

/** Per-open-run scroll state keyed by the stable `runOpenKey` anchor so an
 *  already-open run remounted by older-history pagination restores the reader's
 *  scroll position instead of jumping back to the bottom. Scoped per transcript
 *  instance via `ToolRunScrollCacheContext` so two views of the same thread
 *  (e.g. main chat and HistoryTab) never overwrite or clear each other. */
export interface SavedRunScroll {
  scrollTop: number;
  pinnedToBottom: boolean;
  /** First visible call id and its top offset relative to the scroller's top,
   *  so prepending older calls keeps the same call aligned in view. */
  anchorCallId: string | null;
  anchorOffset: number;
}

export type ToolRunScrollCache = Map<string, SavedRunScroll>;

export const ToolRunScrollCacheContext = createContext<ToolRunScrollCache | null>(null);

export function createToolRunScrollCache(): ToolRunScrollCache {
  return new Map();
}
