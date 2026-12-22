import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
// The plan's narrow reads — what its state needs, which plans ask, what the
// page is sent — answer exactly what reading the whole plan and working it
// out did, without the finished work they do not use.

function env() {
  const e = freshStoresEnv("md-plan-reads-");
  const projectId = seedProject(e.projects);
  let clock = Date.parse("2026-09-14T10:00:00.000Z");
  const plans = new PlanStore(e.store.db, () => new Date(clock += 60_000).toISOString());
  let n = 0;
  const worker = () => { n += 1; return seedWorker(e.workers, projectId, { name: `w${n}`, tmuxWindowName: `w${n}` }); };
  const done = (title: string) => ({ title, status: "done" as const, note: `${title} shipped` });
  const ok = (workerId: string, input: Parameters<PlanStore["update"]>[1]) => {
    const r = plans.update(workerId, input);
    if (!r.ok) throw new Error(r.errors.join("; "));
    return r.plan;
  };
  // One plan of each shape a worker's plan takes.
  const f = {
    none: worker(),
    conclusionOnly: worker(),
    asking: worker(),
    now: worker(),
    blocked: worker(),
    paused: worker(),
    finished: worker(),
    rounds: worker(),
    long: worker()
  };
  ok(f.conclusionOnly, { conclusion: "Reading the code first" });
  ok(f.asking, { conclusion: "Two ways to go", openQuestions: ["Keep the old flag?", "Ship today?"], steps: [{ title: "decide" }] });
  ok(f.now, { steps: [done("read"), { title: "patch the parser", status: "in_progress", note: "running in %12" }, { title: "tests" }] });
  ok(f.blocked, { steps: [done("read"), { title: "wait for the API", status: "blocked", note: "upstream" }, { title: "wire it" }] });
  ok(f.paused, { conclusion: "Half way", steps: [done("one"), { title: "two" }, { title: "three" }] });
  ok(f.finished, { conclusion: "Shipped", steps: [done("a"), done("b"), done("c")] });
  ok(f.rounds, { goal: "Ship A", steps: [done("a1"), done("a2")] });
  ok(f.rounds, { goal: "Ship B", steps: [done("b1"), { title: "b2" }] });
  ok(f.rounds, { goal: "Ship C" });
  ok(f.rounds, { steps: [done("c1"), { title: "c2", status: "in_progress", note: "%3" }] });
  ok(f.long, { steps: Array.from({ length: 120 }, (_, i) => done(`s${i}`)) });
  ok(f.long, { steps: [{ title: "last", status: "in_progress", note: "go" }] });
  return { ...e, plans, f, worker, ok };
}

test("the plans that ask are the active ones with an open question", () => {
  const { plans, f, workers, worker, ok } = env();
  const archived = worker();
  ok(archived, { openQuestions: ["Still there?"] });
  workers.archive(archived);
  ok(f.blocked, { openQuestions: ["Wait or work around?"] });
  expect(plans.askingWorkerIds()).toEqual(plans.pagePlansOfActive().filter((p) => p.openQuestions.length > 0).map((p) => p.workerId));
  expect(plans.askingWorkerIds()).toEqual([f.asking, f.blocked].sort());
});
