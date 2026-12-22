import { create } from "zustand";

interface QuickSwitcherState {
  open: boolean;
  /** Bumped each time the switcher opens so the search field resets and refocuses reliably. */
  openSeq: number;
  /** Element to restore keyboard focus to when dismissed without navigating. */
  returnFocusTo: HTMLElement | null;
  openDialog(trigger?: HTMLElement | null): void;
  closeDialog(): void;
  toggleDialog(trigger?: HTMLElement | null): void;
  setOpen(open: boolean): void;
}

function activeTrigger(trigger?: HTMLElement | null): HTMLElement | null {
  if (trigger) return trigger;
  return typeof document !== "undefined" && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
}

export const useQuickSwitcherStore = create<QuickSwitcherState>((set) => ({
  open: false,
  openSeq: 0,
  returnFocusTo: null,
  openDialog: (trigger) => set((s) => ({
    open: true,
    openSeq: s.openSeq + 1,
    returnFocusTo: activeTrigger(trigger)
  })),
  closeDialog: () => set({ open: false }),
  toggleDialog: (trigger) => set((s) => (
    s.open
      ? { open: false }
      : { open: true, openSeq: s.openSeq + 1, returnFocusTo: activeTrigger(trigger) }
  )),
  setOpen: (open) => set((s) => (
    open
      ? { open: true, openSeq: s.openSeq + 1, returnFocusTo: activeTrigger() }
      : { open: false }
  ))
}));
