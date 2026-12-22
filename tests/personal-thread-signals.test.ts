import { afterEach, expect, test } from "bun:test";
import type { WaitKind } from "../src/shared/thread-dot.js";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { stopOfTarget } from "../src/server/modules/personal/thread-signals.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function setup() {
  env = freshStoresEnv("md-thread-signals-");
  const workStore = new WorkItemStore(env.store.db);
  const busy = new Set<string>();
  const watching = new Map<string, WaitKind>();
  const thread = env.agentStore.createManagerThread("Search timeout");
  const projectId = seedProject(env.projects, { name: "m", workingDir: "/tmp/m", tmuxSessionName: "m" });
  const workerId = seedWorker(env.workers, projectId, { name: "login", ownerThreadId: thread.id });
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
  const planStore = new PlanStore(env.store.db);
  const deps = {
    agentStore: env.agentStore, workersStore: env.workers, workStore, planStore,
    isBusy: (id: string) => busy.has(id), waitKind: (id: string) => watching.get(id) ?? null
  };
  return { env, workStore, planStore, busy, watching, thread, workerId, workerThread, deps };
}

test("a worker's own chat is judged by that worker alone", () => {
  const s = setup();
  s.busy.add(s.thread.id);
  expect(stopOfTarget(s.deps, s.workerThread.id)).toBe("stopped");
  s.busy.add(s.workerThread.id);
  expect(stopOfTarget(s.deps, s.workerThread.id)).toBeNull();
  s.busy.delete(s.workerThread.id);
  s.planStore.update(s.workerId, { openQuestions: ["Keep the old flag as an alias?"] });
  expect(stopOfTarget(s.deps, s.workerThread.id)).toBe("needs_you");
  // Still in its turn, it has not stopped, question or not.
  s.busy.add(s.workerThread.id);
  expect(stopOfTarget(s.deps, s.workerThread.id)).toBeNull();
});
