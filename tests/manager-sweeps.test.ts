import { expect, test } from "bun:test";
import { ManagerSweeps } from "../src/server/runtime/manager-sweeps.js";
import type { WorkerRow } from "../src/server/modules/workers/workers-store.js";
import type { WorkItem } from "../src/server/modules/agent/work-item-store.js";
import { stub } from "./helpers/typed.js";
function fakeTimers() {
  const timers: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
  return {
    timers,
    api: {
      setTimeout: (cb: () => void, ms: number) => { const t = { cb, ms, cleared: false }; timers.push(t); return t; },
      clearTimeout: (t: { cleared: boolean }) => { t.cleared = true; }
    },
    live: () => timers.filter((t) => !t.cleared)
  };
}

function setup({ busy = new Set<string>(), closed = new Set<string>() }: { busy?: Set<string>; closed?: Set<string> } = {}) {
  const clock = fakeTimers();
  const owners: Record<string, string> = { wkr_a: "thr_a", wkr_b: "thr_b", wkr_a2: "thr_a" };
  const wakes: string[] = [];
  const sweeps = new ManagerSweeps({
    workersStore: { getById: (id: string) => (owners[id] ? stub<WorkerRow>({ id, ownerThreadId: owners[id]!, archivedAt: null }) : null) },
    isOpenThread: (threadId: string) => !closed.has(threadId),
    workStore: { listStalled: () => [stub<WorkItem>({ id: "wi_stuck" })] },
    wakeScheduler: {
      wake: (threadId: string) => { wakes.push(threadId); return "wk"; },
      isThreadBusy: (threadId: string) => busy.has(threadId),
      getRunningWakeForThread: () => null
    },
    delayMs: 1800_000,
    timers: clock.api as never
  });
  return { clock, sweeps, wakes };
}

test("a change to one of A's workers revives A's ended sweep; a change in B does not", () => {
  const { clock, sweeps } = setup();
  sweeps.notifyWorkerChanged("wkr_a");
  sweeps.endSweep("thr_a");
  sweeps.notifyWorkerChanged("wkr_b");
  expect(sweeps.isEnded("thr_a")).toBe(true);
  sweeps.notifyWorkerChanged("wkr_a2");
  expect(sweeps.isEnded("thr_a")).toBe(false);
  expect(clock.live().length).toBe(2);
});

test("a wake of thread A defers A's pending sweep to a fresh window, not B's", () => {
  const { clock, sweeps } = setup();
  sweeps.notifyWorkerChanged("wkr_a");
  sweeps.notifyWorkerChanged("wkr_b");
  sweeps.noteWakeStarted("thr_a", false);
  expect(clock.live().length).toBe(1);
  sweeps.flushAfterRelease("thr_a");
  expect(clock.live().map((t) => t.ms)).toEqual([1800_000, 1800_000]);
});
