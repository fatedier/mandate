import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";

// Where a plan's steps land as they are added and moved: the order readers
// see. Adding a step writes that step, not the position of every other one.

function env() {
  const e = freshStoresEnv("md-plan-positions-");
  const projectId = seedProject(e.projects);
  const workerId = seedWorker(e.workers, projectId);
  let clock = Date.parse("2026-09-14T10:00:00.000Z");
  const plans = new PlanStore(e.store.db, () => new Date(clock += 60_000).toISOString());
  const update = (input: Parameters<PlanStore["update"]>[1]) => {
    const r = plans.update(workerId, input);
    if (!r.ok) throw new Error(r.errors.join("; "));
    return r.plan.steps.map((s) => s.id);
  };
  return { ...e, workerId, plans, update };
}

test("many steps placed after the same one, call after call, each go right after it", () => {
  const { update } = env();
  update({ steps: [{ title: "first" }, { title: "last" }] });
  let order: number[] = [];
  for (let i = 0; i < 20; i++) order = update({ steps: [{ title: `n${i}`, after: 1 }] });
  expect(order).toEqual([1, ...Array.from({ length: 20 }, (_, i) => 22 - i), 2]);
  // And moved back and forth between neighbours.
  for (let i = 0; i < 12; i++) order = update({ steps: [{ id: 2, after: i % 2 === 0 ? 1 : 22 }] });
  expect(order.slice(0, 3)).toEqual([1, 22, 2]);
});
