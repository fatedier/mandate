import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { initializeWorkersSchema } from "../src/server/modules/workers/schema.js";
import { initializeProjectsSchema } from "../src/server/modules/projects/schema.js";
import { initializePlansSchema } from "../src/server/modules/plans/schema.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";

/** A work item is made with its worker (workers.insert), as in production. */
function newStore() {
  const env = freshStoresEnv("md-wi-");
  const projectId = seedProject(env.projects);
  const store = new WorkItemStore(env.store.db);
  const itemFor = (name: string) => store.getByWorker(seedWorker(env.workers, projectId, { name, tmuxWindowName: name }))!;
  return { store, itemFor, db: env.store.db };
}

test("store: listAttention returns the items whose last wake failed or stopped, the most recent failure first", () => {
  const { store, itemFor } = newStore();
  itemFor("Idle one");
  const older = itemFor("Failed first");
  const newer = itemFor("Stopped since");
  store.setFailure(older.workerId, { at: "2026-09-27T12:00:00.000Z", message: "boom", kind: "error" });
  store.setFailure(newer.workerId, { at: "2026-09-27T13:00:00.000Z", message: "kept failing", kind: "stopped" });
  expect(store.listAttention().map((i) => [i.id, i.failedKind])).toEqual([[newer.id, "stopped"], [older.id, "error"]]);
});

test("store: listIdle returns recent items; a failure is not idle", () => {
  const { store, itemFor } = newStore();
  const item = itemFor("Idle item");
  expect(store.listIdle().map((i) => i.id)).toEqual([item.id]);
  store.setFailure(item.workerId, { at: "2026-09-27T12:00:00.000Z", message: "boom", kind: "error" });
  expect(store.listIdle()).toEqual([]);
});

/**
 * Stalled means: not finished (a plan step still pending or in progress),
 * nobody waiting on it, and nothing that will make it move. The four "nothing will move it" clauses are the complete set of wake
 * sources other than the user, so each one gets a test that it alone is enough
 * to keep an item out.
 */

function setup() {
  const db = new Database(":memory:");
  initializeProjectsSchema(db);
  initializeWorkersSchema(db);
  initializePlansSchema(db);
  initializeAgentSchema(db);
  const plans = new PlanStore(db);
  const projects = new ProjectsStore(db);
  const workers = new WorkersStore(db);
  const workItems = new WorkItemStore(db);
  const agentStore = new AgentStore(db);
  const projectId = seedProject(projects, { name: "p", workingDir: "/tmp/p", tmuxSessionName: "p" });
  return { db, projects, workers, workItems, agentStore, plans, projectId };
}

/** A worker with a live thread and an unfinished plan (one pending step) —
 *  stalled unless the caller gives it something that will wake it. */
function makeWorker(
  s: ReturnType<typeof setup>,
  name: string
): { workerId: string; threadId: string; itemId: string } {
  const workerId = s.workers.insert({
    projectId: s.projectId,
    name,
    mode: "shared-cwd",
    branch: null,
    baseRef: null,
    worktreePath: null,
    tmuxWindowName: name,
    ownership: "app"
  });
  const threadId = s.agentStore.getOrCreateThread("worker", workerId).id;
  s.plans.update(workerId, { steps: [{ title: "next thing" }] });
  return { workerId, threadId, itemId: s.workItems.getByWorker(workerId)!.id };
}

describe("listStalled", () => {
  // What the plan's steps make of a worker that has nothing else to wake it;
  // makeWorker's plan starts with one pending step.
  const planShapes: { name: string; patch: Parameters<PlanStore["update"]>[1]; stalled: boolean }[] = [
    { name: "a plan with every step done is not stalled", patch: { steps: [{ id: 1, status: "done", note: "shipped" }] }, stalled: false },
    { name: "a plan whose only open step is blocked is waiting, not stalled", patch: { steps: [{ id: 1, status: "blocked", note: "waits on project-2#17" }] }, stalled: false },
    { name: "a worker with no steps yet (Planning) is not stalled", patch: { delete: [1] }, stalled: false },
    { name: "a step left in progress with nothing to wake the worker is stalled", patch: { steps: [{ id: 1, status: "in_progress" }] }, stalled: true }
  ];

  test.each(planShapes)("$name", ({ patch, stalled }) => {
    const s = setup();
    const f = makeWorker(s, "stuck");
    s.plans.update(f.workerId, patch);
    expect(s.workItems.listStalled().map((it) => it.workerId)).toEqual(stalled ? [f.workerId] : []);
  });

});

describe("isStalled", () => {
  test("answers for one worker what listStalled lists", () => {
    const s = setup();
    const stuck = makeWorker(s, "stuck");
    const waiting = makeWorker(s, "waiting");
    s.db
      .prepare(
        `insert into agent_alarms (id, thread_id, fire_at, note, status, created_at)
         values ('al2', ?, '2099-01-01T00:00:00.000Z', 'later', 'pending', '2026-08-06T00:00:00.000Z')`
      )
      .run(waiting.threadId);
    expect(s.workItems.isStalled(stuck.workerId)).toBe(true);
    // Another worker's stall is not this one's.
    expect(s.workItems.isStalled(waiting.workerId)).toBe(false);
    expect(s.workItems.listStalled().map((i) => i.workerId)).toEqual([stuck.workerId]);
  });
});
