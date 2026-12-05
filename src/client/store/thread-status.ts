import { create } from "zustand";
import type { ThreadStatusSnapshotDto, WaitingEntryDto } from "@shared/api/thread-status";
import type { ThreadDot } from "@shared/thread-dot";

/** The server's status snapshot: each open manager thread's state and what
 *  waits on the user. The client draws it and works none of it out. */
interface ThreadStatusState {
  states: ReadonlyMap<string, ThreadDot>;
  waiting: readonly WaitingEntryDto[];
  /** A snapshot replaces the last one whole: a thread it leaves out is gone. */
  replace(snapshot: ThreadStatusSnapshotDto): void;
}

function sameStates(prev: ReadonlyMap<string, ThreadDot>, next: ReadonlyMap<string, ThreadDot>): boolean {
  if (prev.size !== next.size) return false;
  for (const [id, state] of next) {
    if (prev.get(id) !== state) return false;
  }
  return true;
}

function sameWaitingEntry(a: WaitingEntryDto, b: WaitingEntryDto): boolean {
  if (
    a.key !== b.key
    || a.kind !== b.kind
    || a.waiting !== b.waiting
    || a.threadId !== b.threadId
    || a.threadTitle !== b.threadTitle
    || a.workerId !== b.workerId
    || a.workerName !== b.workerName
    || a.text !== b.text
  ) return false;
  if (a.place === b.place) return true;
  if (!a.place || !b.place) return false;
  return (
    a.place.projectName === b.place.projectName
    && a.place.projectSlug === b.place.projectSlug
    && a.place.workerSlug === b.place.workerSlug
  );
}

function sameWaiting(prev: readonly WaitingEntryDto[], next: readonly WaitingEntryDto[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!sameWaitingEntry(prev[i]!, next[i]!)) return false;
  }
  return true;
}

export const useThreadStatusStore = create<ThreadStatusState>((set) => ({
  states: new Map(),
  waiting: [],
  replace: (snapshot) => set((prev) => {
    const nextStates = new Map(snapshot.threads.map((thread) => [thread.threadId, thread.state]));
    const statesUnchanged = sameStates(prev.states, nextStates);
    const waitingUnchanged = sameWaiting(prev.waiting, snapshot.waiting);
    if (statesUnchanged && waitingUnchanged) return prev;
    return {
      states: statesUnchanged ? prev.states : nextStates,
      waiting: waitingUnchanged ? prev.waiting : snapshot.waiting
    };
  })
}));
