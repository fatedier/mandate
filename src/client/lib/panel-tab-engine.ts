import { tabAfterClose, withShown, withTabBack } from "./panel-tabs";

/** Target lines a file tab scrolls to; `opened` increments on each reopen/jump
 *  so navigating to the same file & line still re-triggers scroll. */
export interface PanelFileLineState {
  line?: number;
  end?: number;
  opened?: number;
}

/** Shared tab-state slice owned by both the personal-agent panel and each
 *  thread's worker panel. */
export interface PanelTabSlice {
  tabs: string[];
  active: string;
  recent?: string[];
  fileLines?: Record<string, PanelFileLineState>;
  order?: string[];
  orderAt?: number;
}

/** Records a change of active tab so closing the new tab can return to the old one. */
export function trackRecentActive(
  recent: readonly string[] | undefined,
  prevActive: string,
  nextActive: string
): string[] {
  return withShown(withShown(recent, prevActive), nextActive);
}

/** Appends `tabId` to `tabs` when absent, preserving reference equality when present. */
export function appendTab(tabs: string[], tabId: string): string[] {
  return tabs.includes(tabId) ? tabs : [...tabs, tabId];
}

/** Updates a file tab's target line range and increments its `opened` counter. */
export function recordFileLines(
  fileLines: Record<string, PanelFileLineState> | undefined,
  tabId: string,
  target: { line?: number; end?: number }
): Record<string, PanelFileLineState> {
  return {
    ...fileLines,
    [tabId]: {
      ...(target.line !== undefined ? { line: target.line } : {}),
      ...(target.end !== undefined ? { end: target.end } : {}),
      opened: (fileLines?.[tabId]?.opened ?? 0) + 1
    }
  };
}

/** Returns a shallow clone of `record` with `key` removed (or `{}` when absent). */
export function omitKey<T>(record: Record<string, T> | undefined, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

/** Extracts reopenable line details for `usePanelClosedTabs` from a `fileLines` map. */
export function fileLineDetails(
  fileLines: Record<string, PanelFileLineState> | undefined,
  id: string
): { lines?: { line?: number; end?: number } } {
  const lines = fileLines?.[id];
  return lines ? { lines: { line: lines.line, end: lines.end } } : {};
}

/** Core state patch for closing a panel-owned tab: drops it from `tabs`,
 *  `fileLines`, and any saved `order`, and picks the next active tab when it
 *  was in sight. */
export function closeTabPatch(
  state: PanelTabSlice,
  tabId: string,
  nextInRow: (id: string) => boolean,
  fallback: string
): {
  tabs: string[];
  fileLines: Record<string, PanelFileLineState>;
  active: string;
  order?: string[];
} {
  const tabs = state.tabs.filter((t) => t !== tabId);
  const fileLines = omitKey(state.fileLines, tabId);
  return {
    tabs,
    fileLines,
    // Out of the order too: opened again later it comes last (Reopen puts it
    // back where it stood).
    ...(state.order ? { order: state.order.filter((t) => t !== tabId) } : {}),
    active: state.active !== tabId ? state.active : tabAfterClose(state.recent, tabId, nextInRow, fallback)
  };
}

/** Next active tab when a server-owned tab disappears while in sight, or `null`
 *  when another tab was already active. */
export function activeAfterTabGone(
  state: Pick<PanelTabSlice, "active" | "recent">,
  tabId: string,
  before: string,
  inRow: (id: string) => boolean
): string | null {
  return state.active !== tabId ? null : tabAfterClose(state.recent, tabId, inRow, before);
}

/** Core state patch for reopening a closed panel-owned tab at its prior place. */
export function reopenTabPatch(
  state: Pick<PanelTabSlice, "tabs" | "fileLines">,
  tabId: string,
  after: string | null,
  options?: { lead?: readonly string[]; lines?: { line?: number; end?: number } }
): {
  open: true;
  tabs: string[];
  active: string;
  fileLines?: Record<string, PanelFileLineState>;
} {
  return {
    open: true,
    tabs: withTabBack(state.tabs, tabId, after, options?.lead),
    active: tabId,
    ...(options?.lines ? { fileLines: recordFileLines(state.fileLines, tabId, options.lines) } : {})
  };
}

/** Validates a persisted drag-order array from localStorage. */
export function isValidTabOrder(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string");
}

/** True when another browser window wrote a strictly newer tab drag order. */
export function hasNewerTabOrder<T extends { order?: string[]; orderAt?: number }>(
  saving: { orderAt?: number } | null | undefined,
  saved: T | null | undefined
): saved is T & { order: string[]; orderAt: number } {
  return Boolean(saved?.order && (saved.orderAt ?? 0) > (saving?.orderAt ?? 0));
}
