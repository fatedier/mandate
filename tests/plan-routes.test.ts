import { expect, test } from "bun:test";
import { Hono } from "hono";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { mountPlanRoutes } from "../src/server/modules/plans/plan-routes.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { planHistoryPage } from "../src/shared/plan-rounds.js";
import { renderPlanText } from "../src/shared/plan-text.js";

test("a worker's plan is served; a missing worker is a 404", async () => {
  const { store, projects, workers } = freshStoresEnv("md-plan-routes-");
  const app = new Hono();
  mountPlanRoutes(app, { store, workers });
  const projectId = seedProject(projects);
  const workerId = seedWorker(workers, projectId);
  new PlanStore(store.db).update(workerId, { conclusion: "Waiting", steps: [{ title: "a" }] });
  const one = await (await app.request(`/api/workers/${workerId}/plan`)).json();
  expect(one.plan.conclusion).toBe("Waiting");
  expect(one.plan.steps.map((s: any) => s.title)).toEqual(["a"]);
  // Every active plan reaches the client as a connection opens, not here.
  expect((await app.request("/api/worker-plans")).status).toBe(404);
  expect((await app.request("/api/workers/wkr_missing/plan")).status).toBe(404);
});

test("the plan the page reads is the current work with earlier work counted; ?history=1 is the whole plan", async () => {
  const { store, projects, workers } = freshStoresEnv("md-plan-routes-rounds-");
  const app = new Hono();
  mountPlanRoutes(app, { store, workers });
  const workerId = seedWorker(workers, seedProject(projects));
  let tick = 0;
  const plans = new PlanStore(store.db, () => new Date(Date.UTC(2026, 9, 12, 8, 0, tick++)).toISOString());
  plans.update(workerId, { goal: "Draft the notes", steps: [{ title: "a" }] });
  plans.update(workerId, { steps: [{ id: 1, status: "done", note: "drafted" }] });
  plans.update(workerId, { goal: "Open the PR", steps: [{ title: "b" }] });
  const page = (await (await app.request(`/api/workers/${workerId}/plan`)).json()).plan;
  expect(page.steps.map((s: any) => s.title)).toEqual(["b"]);
  expect(page.goalHistory).toStrictEqual([]);
  expect(page.earlierWork).toEqual({ goals: 1, steps: 1, lastStepId: 1, updatedAt: "2026-10-12T08:00:01.000Z" });
  const whole = (await (await app.request(`/api/workers/${workerId}/plan?history=1`)).json()).plan;
  expect(whole.steps.map((s: any) => s.title)).toEqual(["a", "b"]);
  expect(whole.goalHistory.map((g: any) => g.goal)).toEqual(["Draft the notes"]);
  expect(whole.earlierWork).toBeUndefined();
  expect(renderPlanText(plans.pagePlan(workerId))).toBe(renderPlanText(whole));
});

test("plan history pages non-empty earlier goals newest first and matches planHistoryPage", async () => {
  const { store, projects, workers } = freshStoresEnv("md-plan-routes-history-");
  const app = new Hono();
  mountPlanRoutes(app, { store, workers });
  const workerId = seedWorker(workers, seedProject(projects));
  let tick = 0;
  const plans = new PlanStore(store.db, () => new Date(Date.UTC(2026, 9, 12, 8, 0, tick++)).toISOString());

  // Goal 1: 2 done steps
  plans.update(workerId, { goal: "Goal 1", steps: [{ title: "g1-a" }, { title: "g1-b" }] });
  plans.update(workerId, { steps: [{ id: 1, status: "done", note: "ok" }, { id: 2, status: "done", note: "ok" }] });
  // Goal 2: empty goal (no completed steps before changing) — must be skipped.
  plans.update(workerId, { goal: "Goal 2 empty" });
  // Goal 3: 1 done step + 1 open step carried into current work
  plans.update(workerId, { goal: "Goal 3", steps: [{ title: "g3-done" }, { title: "g3-open" }] });
  plans.update(workerId, { steps: [{ id: 3, status: "done", note: "ok" }] });
  // Goal 4: 1 done step
  plans.update(workerId, { goal: "Goal 4", steps: [{ title: "g4-done" }] });
  plans.update(workerId, { steps: [{ id: 5, status: "done", note: "ok" }] });
  // Current goal (no steps yet, only earlier work + carried open step)
  plans.update(workerId, { goal: "Goal 5 current" });

  // Page 1 (limit=2): Goal 4, Goal 3
  const r1 = await app.request(`/api/workers/${workerId}/plan/history?limit=2`);
  expect(r1.status).toBe(200);
  expect(r1.headers.get("cache-control")).toBe("no-store");
  const p1 = await r1.json();
  expect(p1.rounds.map((r: any) => [r.goal, r.steps.map((s: any) => s.title)])).toEqual([
    ["Goal 4", ["g4-done"]],
    ["Goal 3", ["g3-done"]]
  ]);
  expect(p1.hasMore).toBe(true);
  expect(p1.nextBefore).toBe(p1.rounds[1].changedAt);
  expect(p1).toEqual(planHistoryPage(plans.get(workerId), { limit: 2 }));

  // Page 2 using nextBefore: Goal 1
  const r2 = await app.request(`/api/workers/${workerId}/plan/history?limit=2&before=${encodeURIComponent(p1.nextBefore)}`);
  const p2 = await r2.json();
  expect(p2.rounds.map((r: any) => [r.goal, r.steps.map((s: any) => s.title)])).toEqual([
    ["Goal 1", ["g1-a", "g1-b"]]
  ]);
  expect(p2.hasMore).toBe(false);
  expect(p2.nextBefore).toBeNull();
  expect(p2).toEqual(planHistoryPage(plans.get(workerId), { before: p1.nextBefore, limit: 2 }));

  // Render parity even when current goal has no steps of its own.
  expect(renderPlanText(plans.pagePlan(workerId))).toBe(renderPlanText(plans.get(workerId)));

  // Unknown worker is 404.
  const missing = await app.request("/api/workers/wkr_missing/plan/history");
  expect([missing.status, await missing.json()]).toEqual([404, { error: "worker not found" }]);
});

// A worker's task record, for its Plan tab: whole, with when it was last rewritten.
test("the record route returns a worker's record, null without one, 404 for an unknown worker", async () => {
  const { store, projects, workers } = freshStoresEnv("md-plan-routes-record-");
  const app = new Hono();
  mountPlanRoutes(app, { store, workers });
  const projectId = seedProject(projects);
  const workerId = seedWorker(workers, projectId);
  const none = await app.request(`/api/workers/${workerId}/record`);
  expect([none.status, await none.json()]).toEqual([200, { record: null }]);
  const written = new WorkerRecordStore(store.db).write({ workerId, projectId, content: "Export rows\nDone: every step"}).record;
  const one = await app.request(`/api/workers/${workerId}/record`);
  expect(one.headers.get("cache-control")).toBe("no-store");
  expect(await one.json()).toEqual({ record: { id: written.id, content: "Export rows\nDone: every step", updatedAt: written.updatedAt } });
  const missing = await app.request("/api/workers/wkr_missing/record");
  expect([missing.status, await missing.json()]).toEqual([404, { error: "worker not found" }]);
});
