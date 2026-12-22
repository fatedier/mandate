import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MANAGER_SWEEP_MS,
  ManagerSweep,
  SWEEP_RETRY_MS
} from "../src/server/runtime/manager-sweep.js";
import type { AgentWakeReason } from "../src/server/modules/agent/agent-store.js";

/**
 * The sweep loop: the timer keeps waking the manager agent until the agent
 * says to stop. Continuing is the default and ending is the deliberate act,
 * because forgetting to end costs one wake while forgetting to continue loses a
 * stalled worker with nothing left to notice it. A sweep shows only what the
 * manager has not seen: a stuck worker it was shown, or ended the sweep on,
 * comes back only once something about that worker changes.
 */

interface FakeTimerHandle {
  ms: number;
  callback: () => void;
  cleared: boolean;
  /** A real timer is spent once it fires. Without this a fired handle still
   *  counts as pending and `live` reports a sweep that is not scheduled. */
  fired: boolean;
  unref(): void;
}

class FakeTimers {
  readonly handles: FakeTimerHandle[] = [];

  setTimeout(callback: () => void, ms: number): FakeTimerHandle {
    const handle = { ms, callback, cleared: false, fired: false, unref() {} };
    this.handles.push(handle);
    return handle;
  }

  clearTimeout(handle: FakeTimerHandle): void {
    handle.cleared = true;
  }

  fire(index: number): void {
    const handle = this.handles[index]!;
    if (handle.cleared || handle.fired) return;
    handle.fired = true;
    handle.callback();
  }

  /** Timers still able to fire — what "is a sweep scheduled?" means. */
  get live(): FakeTimerHandle[] {
    return this.handles.filter((h) => !h.cleared && !h.fired);
  }
}

/** A stuck worker as the sweep keys it: the item and the state it is shown in. */
const STUCK = "wi_1@1";

function build(opts: { busy?: () => boolean; stalled?: () => readonly string[] } = {}) {
  const timers = new FakeTimers();
  const wakes: AgentWakeReason[] = [];
  const sweep = new ManagerSweep({
    threadId: "thr-manager",
    stalled: opts.stalled ?? (() => [STUCK]),
    wakeScheduler: {
      wake(_threadId, reason) {
        wakes.push(reason);
        return `wake-${wakes.length}`;
      },
      isThreadBusy: () => opts.busy?.() ?? false,
      getRunningWakeForThread: () => null
    },
    delayMs: 100,
    timers
  });
  return { timers, wakes, sweep };
}

describe("the sweep continues by default", () => {
  test("a wake with no sweep pending neither fires nor arms one", () => {
    const h = build();
    h.sweep.noteManagerWakeStarted();
    h.sweep.flushDueAfterManagerRelease();
    expect(h.wakes).toHaveLength(0);
    expect(h.timers.live).toHaveLength(0);
  });
});

describe("only end_sweep stops it", () => {
  test("new work reopens the question the agent closed", () => {
    const h = build();
    h.sweep.endSweep();
    expect(h.sweep.isEnded()).toBe(true);

    h.sweep.notifyWorkItemChanged();

    // This is the only path back. Nothing has to remember to restart the sweep:
    // starting work is what restarts it.
    expect(h.sweep.isEnded()).toBe(false);
    expect(h.timers.live).toHaveLength(1);
  });
});

// Scheduling, a sweep recovered from the mailbox, and wakes the database refused.

test("a sweep whose timer fires on an idle thread and whose wake is refused is tried again shortly, not lost", () => {
  const timers = new FakeTimers();
  let refuse = true;
  const wakes: AgentWakeReason[] = [];
  const originalError = console.error;
  console.error = () => {};
  const sweep = new ManagerSweep({
    stalled: () => [STUCK],
    threadId: "thr-manager", timers,
    wakeScheduler: {
      wake(_threadId, reason) {
        if (refuse) { refuse = false; throw new Error("database is locked"); }
        wakes.push(reason);
        return "sweep";
      },
      isThreadBusy: () => false, getRunningWakeForThread: () => null
    }
  });
  try {
    sweep.notifyWorkItemChanged();
    expect(() => timers.fire(0)).not.toThrow();
    expect(timers.handles.map((h) => h.ms)).toStrictEqual([DEFAULT_MANAGER_SWEEP_MS, SWEEP_RETRY_MS]);
    timers.fire(1);
    expect(wakes).toStrictEqual(["sweep"]);
    // Asked for: its release opens a fresh window, not a second sweep at once.
    expect(sweep.flushDueAfterManagerRelease()).toBe(null);
    expect(timers.handles.map((h) => h.ms)).toStrictEqual([DEFAULT_MANAGER_SWEEP_MS, SWEEP_RETRY_MS, DEFAULT_MANAGER_SWEEP_MS]);
  } finally {
    console.error = originalError;
    sweep.dispose();
  }
});

describe("a due sweep wakes the manager only when one of its workers is stuck", () => {
  test("a sweep that fell due while the thread was busy checks when the thread is released", () => {
    let busy = false;
    const h = build({ busy: () => busy, stalled: () => [] });
    h.sweep.notifyWorkItemChanged();
    busy = true;
    h.timers.fire(0);
    busy = false;
    h.sweep.flushDueAfterManagerRelease();
    expect([h.wakes, h.sweep.isEnded()]).toEqual([[], true]);
  });
});

describe("a sweep shows the manager only what it has not seen", () => {
  test("a sweep recovered after a restart counts as shown", () => {
    const h = build();
    h.sweep.noteManagerWakeStarted(true);
    h.sweep.flushDueAfterManagerRelease();
    h.timers.fire(0);
    expect(h.wakes).toStrictEqual([]);
  });
});
