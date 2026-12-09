import { create } from "zustand";
import type { Mention } from "@shared/mentions";

/** A resource menu's Mention, addressed to one conversation's draft. The
 *  composer consumes it when it is drawn; one already mounted consumes it
 *  now. Keeping it here also covers a standalone canvas: the request waits
 *  while the app returns to that conversation. */
export interface ComposerMentionRequest {
  id: number;
  mention: Mention;
}

interface ComposerMentionRequestsState {
  byDraft: Readonly<Record<string, ComposerMentionRequest>>;
  /** The conversation's own composerShown, by draft: true or false while
   *  mounted, absent when unmounted. A standalone destination treats false
   *  as unavailable but may queue for a conversation not mounted yet. */
  available: Readonly<Record<string, boolean>>;
  setAvailable(draftKey: string, available: boolean | null): void;
  request(draftKey: string, mention: Mention): void;
  /** Consume only the request the composer just wrote: a newer one for the
   *  same draft must not be cleared by an older render. */
  consume(draftKey: string, id: number): void;
}

let nextId = 0;

export const useComposerMentionRequests = create<ComposerMentionRequestsState>((set) => ({
  byDraft: {},
  available: {},
  setAvailable: (draftKey, available) => set((state) => {
    const next = { ...state.available };
    if (available === null) delete next[draftKey];
    else next[draftKey] = available;
    return { available: next };
  }),
  request: (draftKey, mention) => set((state) => ({ byDraft: { ...state.byDraft, [draftKey]: { id: ++nextId, mention } } })),
  consume: (draftKey, id) => set((state) => {
    if (state.byDraft[draftKey]?.id !== id) return state;
    const byDraft = { ...state.byDraft };
    delete byDraft[draftKey];
    return { byDraft };
  })
}));

export function requestComposerMention(draftKey: string, mention: Mention): void {
  useComposerMentionRequests.getState().request(draftKey, mention);
}

export function setComposerMentionAvailability(draftKey: string, available: boolean | null): void {
  useComposerMentionRequests.getState().setAvailable(draftKey, available);
}

const focusers = new Map<string, () => void>();

/** Registers the mounted composer's focus callback so modal chrome (such as
 *  the mobile nav drawer) can focus it once its own focus trap releases. */
export function registerComposerFocus(draftKey: string, focus: () => void): () => void {
  focusers.set(draftKey, focus);
  return () => {
    if (focusers.get(draftKey) === focus) focusers.delete(draftKey);
  };
}

export function focusComposer(draftKey: string): void {
  focusers.get(draftKey)?.();
}
