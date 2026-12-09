import type { AgentWakeReason } from "../modules/agent/agent-store.js";
import { logError } from "../platform/logger.js";

/** Under 30 minutes on purpose: several providers keep a prompt cache for 30
 *  minutes after its last read, and this clock starts when the manager's turn
 *  ends, a little after its last request. At 30 the sweep lands just past the
 *  cache and pays to write the whole prompt again. */
export const DEFAULT_MANAGER_SWEEP_MS = 25 * 60 * 1000;
/** A due sweep whose wake was refused on an idle thread is asked for again
 *  after this: no release comes to ask. */
export const SWEEP_RETRY_MS = 60 * 1000;

interface TimerHandle {
  unref?: () => void;
}

export interface ManagerSweepTimers<
  Timer extends TimerHandle = ReturnType<typeof setTimeout>
> {
  setTimeout(callback: () => void, ms: number): Timer;
  clearTimeout(timer: Timer): void;
}

interface ManagerSweepWakeScheduler {
  wake(threadId: string, reason: AgentWakeReason, triggerMessageId: string | null): string | null;
  isThreadBusy(threadId: string): boolean;
  getRunningWakeForThread(threadId: string): { id: string } | null;
}

export interface ManagerSweepDeps<
  Timer extends TimerHandle = ReturnType<typeof setTimeout>
> {
  /** The manager thread this sweeps for (one per thread, see
   *  manager-sweeps.ts). */
  threadId: string;
  /** This manager's stuck workers (plan steps left and nothing that will
   *  wake them), one key each that changes whenever what the sweep shows of
   *  that worker changes. A due sweep wakes the manager only for a key it has
   *  not been shown. */
  stalled: () => readonly string[];
  wakeScheduler: ManagerSweepWakeScheduler;
  delayMs?: number;
  timers?: ManagerSweepTimers<Timer>;
}

/**
 * The sweep a manager runs on this timer, and the flag it sets to stop
 * being woken by it.
 *
 * Ending is the deliberate act and continuing is the default, chosen for the
 * failure mode: forgetting to end costs one wake, forgetting to continue loses
 * a stalled worker with nothing left to notice. The inverse — the agent must
 * schedule each next sweep — is the one that fails unnoticed.
 *
 * Continuing means looking again, not waking again: a due sweep wakes the
 * manager only for a stuck worker it has not seen as it now stands. One it
 * was shown, or ended the sweep on, comes back once something about that
 * worker changes, not when another worker moves. The same list again would
 * hand the manager nothing new to answer (and a prompt ending on its own last
 * reply, which some providers refuse).
 */

/** The wake reason of a manager's sweep. */
export const SWEEP_REASON: AgentWakeReason = "sweep";

export class ManagerSweep<Timer extends TimerHandle = ReturnType<typeof setTimeout>> {
  private readonly delayMs: number;
  private readonly timers: ManagerSweepTimers<Timer>;
  private timer: Timer | null = null;
  private dueWhileBusy = false;
  private disposed = false;
  /** Set by `end_sweep`. While true nothing arms the timer. In memory like the
   *  timer itself: a restart resumes sweeping, which is right — nothing carried
   *  the agent's conclusion across the restart either. */
  private ended = false;
  /** True between issuing a sweep wake and that wake releasing. */
  private sweepInFlight = false;
  /** The stuck workers' keys the manager has seen: the last sweep wake's
   *  list, or what was stuck when it ended the sweep. In memory: after a
   *  restart the first sweep shows everything again. */
  private shown = new Set<string>();
  /**
   * A wake started while a sweep timer was still counting down.
   *
   * Kept apart from `dueWhileBusy`, which means the timer actually elapsed and
   * found the thread busy — that one is due and fires the moment the thread
   * frees up. This one was never due, so firing it on release turns every
   * manager wake into a sweep: every sweep then starts the moment the
   * previous wake ends, whatever the interval.
   */
  private rearmAfterRelease = false;

  constructor(private readonly deps: ManagerSweepDeps<Timer>) {
    this.delayMs = Math.max(0, deps.delayMs ?? DEFAULT_MANAGER_SWEEP_MS);
    this.timers = deps.timers ?? defaultTimers<Timer>();
  }

  notifyWorkItemChanged(): void {
    if (this.disposed) return;
    // New work reopens the question the agent closed. Clearing `ended` here is
    // the only way the sweep comes back to life, and it needs no one to
    // remember to restart it.
    this.ended = false;
    // The thread is busy (often creating or restoring this very worker in its
    // own wake): nothing can arm now, so arm once it releases — a fresh
    // window, not a wake. Dropped, the change would leave no sweep behind it.
    if (!this.isIdle(this.managerThreadId()) && !this.timer && !this.dueWhileBusy) this.rearmAfterRelease = true;
    this.arm();
  }

  /**
   * The agent has looked and found nothing outstanding. Stop waking it until
   * `notifyWorkItemChanged` says otherwise, and then only for a worker stuck
   * otherwise than now: end_sweep vouches for every worker, whichever wake
   * calls it.
   */
  endSweep(): void {
    const stalled = this.stalledNow();
    if (stalled) this.shown = new Set(stalled);
    this.rest();
  }

  private rest(): void {
    this.ended = true;
    this.clearTimer();
    this.dueWhileBusy = false;
    this.rearmAfterRelease = false;
    // `sweepInFlight` is deliberately untouched: it means "a sweep wake is out
    // there", which is still true, and the release path must stay free to ask
    // `arm()` for another one. `ended` is the single authority on the answer —
    // clearing the flag here too would make that check unreachable.
  }

  /** For the tool's return value, so the agent is told what it just did. */
  isEnded(): boolean {
    return this.ended;
  }

  noteManagerWakeStarted(isSweep = false): void {
    // A recovered sweep was started by the durable mailbox, not requestWake().
    // It must still re-arm the sweep timer after releasing the manager thread,
    // and what it shows is seen like any sweep's.
    if (isSweep) {
      this.sweepInFlight = true;
      const stalled = this.stalledNow();
      if (stalled) this.shown = new Set(stalled);
    }
    // Defer, do not drop, and do not promote. A pending sweep must survive the
    // manager waking for an unrelated reason — that wake does not carry the
    // sweep section, so it answers a different question and cannot stand in —
    // but it is not thereby due. It goes back on the clock.
    if (this.timer === null) return;
    this.clearTimer();
    this.rearmAfterRelease = true;
  }

  /** A sweep wake ended. One that did not finish (an error before the
   *  manager read its list, a cancel, a stop) counts as showing nothing: the
   *  next sweep shows every stuck worker again. */
  noteSweepWakeEnded(finished: boolean): void {
    if (!finished) this.shown.clear();
  }

  flushDueAfterManagerRelease(): string | null {
    if (this.disposed) return null;
    const threadId = this.managerThreadId();
    if (!this.isIdle(threadId)) return null;

    if (this.dueWhileBusy) {
      this.dueWhileBusy = false;
      this.rearmAfterRelease = false;
      return this.requestWake(threadId);
    }

    // Either the sweep we asked for has just released — default to another one,
    // since only `end_sweep` stops the loop — or an unrelated wake interrupted
    // a timer that had not elapsed. Both want a fresh window, not a wake now.
    if (this.sweepInFlight || this.rearmAfterRelease) {
      this.sweepInFlight = false;
      this.rearmAfterRelease = false;
      this.arm();
    }
    return null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.dueWhileBusy = false;
    this.sweepInFlight = false;
    this.rearmAfterRelease = false;
  }

  private arm(): void {
    if (this.disposed || this.ended) return;
    const threadId = this.managerThreadId();
    if (!this.isIdle(threadId)) return;
    if (this.timer || this.dueWhileBusy) return;
    this.timer = this.timers.setTimeout(() => this.fire(), this.delayMs);
    this.timer.unref?.();
  }

  private fire(): void {
    this.timer = null;
    if (this.disposed) return;
    const threadId = this.managerThreadId();
    if (!this.isIdle(threadId)) {
      this.dueWhileBusy = true;
      return;
    }
    // Due now; a retry's timer may have fired with the flag still set.
    this.dueWhileBusy = false;
    try {
      this.requestWake(threadId);
    } catch (err) {
      // Still due, and nothing releases an idle thread to ask again: a short
      // timer does. A wake meanwhile clears it and the release asks.
      logError("manager sweep: its wake was refused; tried again shortly", err);
      this.timer = this.timers.setTimeout(() => this.fire(), SWEEP_RETRY_MS);
      this.timer.unref?.();
    }
  }

  private requestWake(threadId: string): string | null {
    const stalled = this.stalledNow();
    if (stalled) {
      // Seen stays seen only while it stays stuck: one that moved on and is
      // stuck again, even as it was, is news.
      this.shown = new Set(stalled.filter((key) => this.shown.has(key)));
      // Nothing for the sweep to show, or nothing the manager has not seen:
      // no wake, and the sweep rests as end_sweep leaves it, until a work
      // item changes.
      if (stalled.every((key) => this.shown.has(key))) {
        this.rest();
        return null;
      }
    }
    let wakeId: string | null;
    try {
      wakeId = this.deps.wakeScheduler.wake(threadId, SWEEP_REASON, null);
    } catch (err) {
      // Its row was refused (another writer held the database): still due,
      // for whoever asks again.
      this.dueWhileBusy = true;
      throw err;
    }
    if (!wakeId) this.dueWhileBusy = true;
    else {
      // Remembered so the release path can tell "the sweep I asked for just
      // finished" from "some other wake finished" without being handed a reason.
      this.sweepInFlight = true;
      if (stalled) this.shown = new Set(stalled);
    }
    return wakeId;
  }

  /** The stuck workers' keys, or null when the check fails: that sweeps as
   *  before, since a wake too many beats a stuck worker missed. */
  private stalledNow(): readonly string[] | null {
    try {
      return this.deps.stalled();
    } catch (err) {
      logError("manager sweep: could not check for stuck workers; sweeping anyway", err);
      return null;
    }
  }

  private managerThreadId(): string {
    return this.deps.threadId;
  }

  private isIdle(threadId: string): boolean {
    return (
      !this.deps.wakeScheduler.isThreadBusy(threadId) &&
      !this.deps.wakeScheduler.getRunningWakeForThread(threadId)
    );
  }

  private clearTimer(): void {
    if (!this.timer) return;
    this.timers.clearTimeout(this.timer);
    this.timer = null;
  }
}

function defaultTimers<Timer extends TimerHandle>(): ManagerSweepTimers<Timer> {
  return {
    setTimeout: (callback, ms) => setTimeout(callback, ms) as unknown as Timer,
    clearTimeout: (timer) => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>)
  };
}
