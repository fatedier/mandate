import { create } from "zustand";

interface SettingsSearchState {
  query: string;
  targetAnchor: { anchor: string; seq: number } | null;
  setQuery: (query: string) => void;
  requestAnchor: (anchor: string | null) => void;
  clear: () => void;
}

/**
 * Settings' search query, shared so the sidebar can mark no section while the
 * matches, which span sections, are what the page shows. SettingsPage clears
 * it on every navigation and when it unmounts. `targetAnchor` lets panes with
 * nested collapsible groups (such as Routing) expand the group holding a
 * jumped-to setting before SettingsPage scrolls and flashes it.
 *
 * Not in the URL: the router applies a URL in a transition, so a box fed from
 * ?q= put its old value back after each key, and a write built on the URL
 * undid one still pending.
 */
export const useSettingsSearchStore = create<SettingsSearchState>((set) => ({
  query: "",
  targetAnchor: null,
  setQuery: (query) => set({ query }),
  requestAnchor: (anchor) =>
    set((state) => ({
      targetAnchor: anchor ? { anchor, seq: (state.targetAnchor?.seq ?? 0) + 1 } : null
    })),
  clear: () => set({ query: "" })
}));
