import { expect, test } from "bun:test";
import { ManagerSweeps } from "../src/server/runtime/manager-sweeps.js";
import { STALLED_LIMIT } from "../src/server/modules/agent/wake-work-items-context.js";
import type { WorkerRow } from "../src/server/modules/workers/workers-store.js";
import type { WorkItem } from "../src/server/modules/agent/work-item-store.js";
import { stub } from "./helpers/typed.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { freshStoresEnv, seedProject, seedWorker } from "./helpers/fixtures.js";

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

test("a worker change arms its owner's sweep only, one delay out", () => {
  const { clock, sweeps, wakes } = setup();
  sweeps.notifyWorkerChanged("wkr_a");
  expect(clock.live().map((t) => t.ms)).toEqual([1800_000]);
  clock.live()[0]!.cb();
  expect(wakes).toStrictEqual(["thr_a"]);
});

test("end_sweep in thread A leaves thread B armed", () => {
  const { clock, sweeps, wakes } = setup();
  sweeps.notifyWorkerChanged("wkr_a");
  sweeps.notifyWorkerChanged("wkr_b");
  sweeps.endSweep("thr_a");
  expect(sweeps.isEnded("thr_a")).toBe(true);
  expect(sweeps.isEnded("thr_b")).toBe(false);
  for (const t of clock.live()) t.cb();
  expect(wakes).toStrictEqual(["thr_b"]);
});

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

test("an unowned worker arms nothing; disposeThread stops that thread's timer", () => {
  const { clock, sweeps } = setup();
  sweeps.notifyWorkerChanged("wkr_nobody");
  expect(clock.live()).toStrictEqual([]);
  sweeps.notifyWorkerChanged("wkr_a");
  sweeps.disposeThread("thr_a");
  expect(clock.live()).toStrictEqual([]);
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

test("a worker whose owner is no longer an open thread arms no sweep (a restore announces before the new owner is set)", () => {
  const clock = fakeTimers();
  const wakes: string[] = [];
  const sweeps = new ManagerSweeps({
    workersStore: { getById: (id: string) => stub<WorkerRow>({ id, ownerThreadId: "thr_archived", archivedAt: null }) },
    isOpenThread: (threadId: string) => threadId !== "thr_archived",
    workStore: { listStalled: () => [stub<WorkItem>({ id: "wi_stuck" })] },
    wakeScheduler: {
      wake: (threadId: string) => { wakes.push(threadId); return "wk"; },
      isThreadBusy: () => false,
      getRunningWakeForThread: () => null
    },
    delayMs: 1800_000,
    timers: clock.api as never
  });
  sweeps.notifyWorkerChanged("wkr_a");
  expect(clock.live()).toStrictEqual([]);
});

test("a due sweep asks the work store whether its manager has a stuck worker, and wakes it only then", () => {
  const clock = fakeTimers();
  const wakes: string[] = [];
  const asked: unknown[] = [];
  let stuck = false;
  const sweeps = new ManagerSweeps({
    workersStore: { getById: (id: string) => stub<WorkerRow>({ id, ownerThreadId: "thr_a", archivedAt: null }) },
    isOpenThread: () => true,
    workStore: { listStalled: (opts) => { asked.push(opts); return stuck ? [stub<WorkItem>({ id: "wi_1" })] : []; } },
    wakeScheduler: {
      wake: (threadId: string) => { wakes.push(threadId); return "wk"; },
      isThreadBusy: () => false,
      getRunningWakeForThread: () => null
    },
    delayMs: 1800_000,
    timers: clock.api as never
  });
  sweeps.notifyWorkerChanged("wkr_a");
  clock.timers.at(-1)!.cb();
  expect([wakes, asked, sweeps.isEnded("thr_a")]).toEqual([[], [{ ownerThreadId: "thr_a", limit: STALLED_LIMIT }], true]);
  stuck = true;
  sweeps.notifyWorkerChanged("wkr_a");
  clock.timers.at(-1)!.cb();
  expect(wakes).toStrictEqual(["thr_a"]);
});


test("a stuck worker comes back to its manager when its activity or its failure moves, and not before", () => {
  const clock = fakeTimers();
  const wakes: string[] = [];
  let item = stub<WorkItem>({ id: "wi_1", title: "Port the reader", lastActivityAt: "2026-01-01T00:00:00.000Z", failedAt: null, failedKind: null });
  const sweeps = new ManagerSweeps({
    workersStore: { getById: (id: string) => stub<WorkerRow>({ id, ownerThreadId: "thr_a", archivedAt: null }) },
    isOpenThread: () => true,
    workStore: { listStalled: () => [item] },
    wakeScheduler: {
      wake: (threadId: string) => { wakes.push(threadId); return "wk"; },
      isThreadBusy: () => false,
      getRunningWakeForThread: () => null
    },
    delayMs: 1800_000,
    timers: clock.api as never
  });
  const sweepOnce = () => { sweeps.notifyWorkerChanged("wkr_a"); clock.live().at(-1)!.cb(); sweeps.endSweep("thr_a"); };
  sweepOnce();
  expect(wakes).toHaveLength(1);
  sweepOnce();
  expect(wakes).toHaveLength(1);
  item = { ...item, lastActivityAt: "2026-01-01T00:10:00.000Z" };
  sweepOnce();
  expect(wakes).toHaveLength(2);
  item = { ...item, failedAt: "2026-01-01T00:20:00.000Z", failedKind: "stopped" };
  sweepOnce();
  expect(wakes).toHaveLength(3);
});

test("with the real store: another worker moving leaves a stuck worker alone; its plan moving brings it back", () => {
  const env = freshStoresEnv("md-manager-sweeps-");
  try {
    const projectId = seedProject(env.projects);
    const stuck = seedWorker(env.workers, projectId, { name: "importer" });
    const busy = seedWorker(env.workers, projectId, { name: "exporter", tmuxWindowName: "e" });
    const owner = env.agentStore.createManagerThread("Importer rewrite");
    env.workers.setOwner(stuck, owner.id);
    env.workers.setOwner(busy, owner.id);
    env.agentStore.getOrCreateThread("worker", stuck);
    new PlanStore(env.store.db).update(stuck, { steps: [{ title: "Port the CSV reader" }] });
    // Its last activity well before the plan moves below, whatever the clock.
    env.store.db.prepare("update work_items set last_activity_at = ? where worker_id = ?").run("2026-01-01T00:00:00.000Z", stuck);
    const workStore = new WorkItemStore(env.store.db);
    const clock = fakeTimers();
    const wakes: string[] = [];
    const sweeps = new ManagerSweeps({
      workersStore: env.workers,
      isOpenThread: () => true,
      workStore,
      wakeScheduler: {
        wake: (threadId: string) => { wakes.push(threadId); return "wk"; },
        isThreadBusy: () => false,
        getRunningWakeForThread: () => null
      },
      delayMs: 1800_000,
      timers: clock.api as never
    });
    sweeps.notifyWorkerChanged(stuck);
    clock.live().at(-1)!.cb();
    sweeps.endSweep(owner.id);
    expect(wakes).toStrictEqual([owner.id]);

    sweeps.notifyWorkerChanged(busy);
    clock.live().at(-1)!.cb();
    expect(wakes).toStrictEqual([owner.id]);

    // What the plan tool does when the plan changes.
    workStore.touch(workStore.getByWorker(stuck)!.id);
    sweeps.notifyWorkerChanged(stuck);
    clock.live().at(-1)!.cb();
    expect(wakes).toStrictEqual([owner.id, owner.id]);
  } finally {
    env.cleanup();
  }
});

test("a stuck worker past what the sweep shows is not taken as seen: it comes when it moves up into the list", () => {
  const clock = fakeTimers();
  const wakes: string[] = [];
  let items = Array.from({ length: STALLED_LIMIT + 1 }, (_, i) => stub<WorkItem>({ id: `wi_${i}`, title: `Worker ${i}`, lastActivityAt: "2026-01-01T00:00:00.000Z", failedAt: null, failedKind: null }));
  const sweeps = new ManagerSweeps({
    workersStore: { getById: (id: string) => stub<WorkerRow>({ id, ownerThreadId: "thr_a", archivedAt: null }) },
    isOpenThread: () => true,
    // In the store's order, as many as asked for: the sweep section shows the first STALLED_LIMIT.
    workStore: { listStalled: (opts) => items.slice(0, opts?.limit) },
    wakeScheduler: {
      wake: (threadId: string) => { wakes.push(threadId); return "wk"; },
      isThreadBusy: () => false,
      getRunningWakeForThread: () => null
    },
    delayMs: 1800_000,
    timers: clock.api as never
  });
  sweeps.notifyWorkerChanged("wkr_a");
  clock.live().at(-1)!.cb();
  sweeps.endSweep("thr_a");
  expect(wakes).toHaveLength(1);

  // The first is under way again: the last one moves up into what is shown.
  items = items.slice(1);
  sweeps.notifyWorkerChanged("wkr_a");
  clock.live().at(-1)!.cb();
  expect(wakes).toHaveLength(2);
});
