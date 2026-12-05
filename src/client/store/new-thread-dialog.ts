import { create } from "zustand";

/** Draft key shared by NewThreadComposer so closing and reopening the dialog keeps typed text, images, and @ mentions. */
export const NEW_THREAD_DRAFT_KEY = "new-thread";

interface NewThreadDialogState {
  open: boolean;
  /** Bumped each time the dialog opens so the composer refocuses reliably. */
  openSeq: number;
  /** Shared across close/reopen so a pending thread creation cannot be submitted twice. */
  creating: boolean;
  /** Trigger element to restore keyboard focus to when dismissed without navigating. */
  returnFocusTo: HTMLElement | null;
  openDialog(trigger?: HTMLElement | null): void;
  closeDialog(): void;
  setOpen(open: boolean): void;
  setCreating(creating: boolean): void;
}

function activeTrigger(trigger?: HTMLElement | null): HTMLElement | null {
  if (trigger) return trigger;
  return typeof document !== "undefined" && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
}

export const useNewThreadDialogStore = create<NewThreadDialogState>((set) => ({
  open: false,
  openSeq: 0,
  creating: false,
  returnFocusTo: null,
  openDialog: (trigger) => set((s) => ({
    open: true,
    openSeq: s.openSeq + 1,
    returnFocusTo: activeTrigger(trigger)
  })),
  closeDialog: () => set({ open: false }),
  setOpen: (open) => set((s) => (
    open
      ? { open: true, openSeq: s.openSeq + 1, returnFocusTo: activeTrigger() }
      : { open: false }
  )),
  setCreating: (creating) => set({ creating })
}));
