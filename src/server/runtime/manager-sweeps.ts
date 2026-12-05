import type { WorkersStore } from "../modules/workers/workers-store.js";
import type { WorkItem, WorkItemStore } from "../modules/agent/work-item-store.js";
import { STALLED_LIMIT } from "../modules/agent/wake-work-items-context.js";
import {
  ManagerSweep,
  type ManagerSweepDeps,
  type ManagerSweepTimers
} from "./manager-sweep.js";

/**
 * One stall sweep per manager thread. Each thread
 * sweeps only the workers it owns: its sweep wake lists its own stalled
 * workers, its `end_sweep` ends only its loop, a change to one of its workers
 * re-arms only it, and only its own wakes defer it. The design rules of the
 * single sweep hold per thread — see manager-sweep.ts.
 */
export class ManagerSweeps {
  private readonly byThread = new Map<string, ManagerSweep>();
  private disposed = false;

  constructor(private readonly deps: {
    workersStore: Pick<WorkersStore, "getById">;
    /** An open manager thread: only one can be swept. */
    isOpenThread: (threadId: string) => boolean;
    /** Where a due sweep looks for its manager's stuck workers first. */
    workStore: Pick<WorkItemStore, "listStalled">;
    wakeScheduler: ManagerSweepDeps["wakeScheduler"];
    delayMs?: number;
    timers?: ManagerSweepTimers;
  }) {}

  notifyWorkerChanged(workerId: string): void {
    if (this.disposed) return;
    const owner = this.deps.workersStore.getById(workerId)?.ownerThreadId;
    // An owner already archived (a restore announces its change before the
    // new owner is set) would keep a sweep that can never wake it.
    if (!owner || !this.deps.isOpenThread(owner)) return;
    this.forThread(owner).notifyWorkItemChanged();
  }

  noteWakeStarted(threadId: string, isSweep: boolean): void {
    // A recovered sweep wake must still re-arm after it releases, so it
    // creates the thread's sweep if the process has not seen one yet.
    const sweep = isSweep ? this.forThread(threadId) : this.byThread.get(threadId);
    sweep?.noteManagerWakeStarted(isSweep);
  }

  noteSweepWakeEnded(threadId: string, finished: boolean): void {
    this.byThread.get(threadId)?.noteSweepWakeEnded(finished);
  }

  flushAfterRelease(threadId: string): void {
    this.byThread.get(threadId)?.flushDueAfterManagerRelease();
  }

  endSweep(threadId: string): void {
    this.forThread(threadId).endSweep();
  }

  isEnded(threadId: string): boolean {
    return this.byThread.get(threadId)?.isEnded() ?? false;
  }

  disposeThread(threadId: string): void {
    this.byThread.get(threadId)?.dispose();
    this.byThread.delete(threadId);
  }

  dispose(): void {
    this.disposed = true;
    for (const sweep of this.byThread.values()) sweep.dispose();
    this.byThread.clear();
  }

  private forThread(threadId: string): ManagerSweep {
    let sweep = this.byThread.get(threadId);
    if (!sweep) {
      sweep = new ManagerSweep({
        threadId,
        // The same list the sweep wake shows, owned by this thread: in its
        // order and no further, so one past it is not taken as seen.
        stalled: () => this.deps.workStore.listStalled({ ownerThreadId: threadId, limit: STALLED_LIMIT }).map(stalledKey),
        wakeScheduler: this.deps.wakeScheduler,
        delayMs: this.deps.delayMs,
        timers: this.deps.timers
      });
      this.byThread.set(threadId, sweep);
    }
    return sweep;
  }
}

/** A stuck worker as its sweep shows it: the item, its title, when it last
 *  moved (its plan changing moves that too) and how its last wake ended. A
 *  change to any of them is news to the manager; a turn that changed none of
 *  them shows the same line. */
function stalledKey(item: WorkItem): string {
  return JSON.stringify([item.id, item.title, item.lastActivityAt, item.failedAt, item.failedKind]);
}
