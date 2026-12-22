import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";

function env() {
  const e = freshStoresEnv("md-plan-store-");
  const projectId = seedProject(e.projects);
  const workerId = seedWorker(e.workers, projectId);
  let clock = Date.parse("2026-09-14T10:00:00.000Z");
  const plans = new PlanStore(e.store.db, () => new Date(clock += 60_000).toISOString());
  return { ...e, workerId, plans };
}

test("a done or blocked step cannot lose its note, whatever the call sends", () => {
  const { plans, workerId } = env();
  plans.update(workerId, { steps: [{ title: "a", status: "done", note: "ok" }, { title: "b", status: "blocked", note: "waits" }] });
  expect(plans.update(workerId, { steps: [{ id: 1, note: "" }, { id: 2, note: "  " }] })).toEqual({ ok: false, errors: [
    "step #1: done needs a note with the result and evidence",
    "step #2: blocked needs a note saying what it waits on"
  ] });
  // Leaving the status in the same call frees the note.
  expect(plans.update(workerId, { steps: [{ id: 1, status: "pending", note: "" }] }).ok).toBe(true);
});

test("a step appears at most once in a call", () => {
  const { plans, workerId } = env();
  plans.update(workerId, { steps: [{ title: "a" }] });
  const before = plans.get(workerId);
  expect(plans.update(workerId, { steps: [{ id: 1, status: "in_progress" }, { id: 1, status: "pending" }] }))
    .toEqual({ ok: false, errors: ["step #1 appears more than once; send each step once"] });
  // A repeat is still checked for its own problems.
  expect(plans.update(workerId, { steps: [{ id: 1, status: "in_progress" }, { id: 1, title: " ", after: 9 }] })).toEqual({ ok: false, errors: [
    "step #1 appears more than once; send each step once",
    "step #1: title cannot be empty",
    "step #1: after #9, which does not exist"
  ] });
  expect(plans.get(workerId)).toEqual(before);
});

test("the summary names a step's status change and its other edits together", () => {
  const { plans, workerId } = env();
  plans.update(workerId, { steps: [{ title: "a" }, { title: "b" }] });
  const both = plans.update(workerId, { steps: [{ id: 1, title: "a, renamed", status: "done", note: "ok" }] });
  expect(both.ok && both.summary).toBe("Plan updated: #1 done, edited (1 of 2 done)");
  const moved = plans.update(workerId, { steps: [{ id: 1, after: 2 }] });
  expect(moved.ok && moved.summary).toBe("Plan updated: #1 edited (1 of 2 done)");
  const status = plans.update(workerId, { steps: [{ id: 2, status: "in_progress" }] });
  expect(status.ok && status.summary).toBe("Plan updated: #2 in progress (1 of 2 done)");
});

test("any error rejects the whole call, and nothing of it is written", () => {
  const { plans, workerId } = env();
  plans.update(workerId, { steps: [{ title: "a" }] });
  const before = plans.get(workerId);
  const refused = plans.update(workerId, { conclusion: "changed", steps: [{ id: 1, title: "renamed" }, { id: 9, status: "pending" }, { note: "no title" }], delete: [5] });
  expect(refused).toEqual({ ok: false, errors: ["step #9 does not exist", "a new step needs a title", "delete: step #5 does not exist"] });
  expect(plans.get(workerId)).toEqual(before);
});

test("limits count characters, so a CJK conclusion is measured as written", () => {
  const { plans, workerId } = env();
  expect(plans.update(workerId, { conclusion: "等".repeat(300) }).ok).toBe(true);
  // An emoji is two UTF-16 units; a limit in units would refuse this.
  expect(plans.update(workerId, { conclusion: "😀".repeat(300) }).ok).toBe(true);
  expect(plans.update(workerId, { conclusion: "等".repeat(331) })).toEqual({ ok: false, errors: ["conclusion is 331 characters; the limit is 300"] });
  expect(plans.update(workerId, { openQuestions: ["1", "2", "3", "4", "5", "6"] })).toEqual({ ok: false, errors: ["openQuestions has 6 items; the limit is 5"] });
});

test("a whole step list re-sent without ids updates the matching steps instead of adding them", () => {
  const { plans, workerId } = env();
  plans.update(workerId, { steps: [{ title: "inspect" }, { title: "implement" }, { title: "verify" }] });
  const resent = plans.update(workerId, { steps: [
    { title: "inspect", status: "done", note: "baseline ok" },
    { title: "implement", status: "in_progress" },
    { title: "verify" },
    { title: "report" }
  ] });
  expect(resent.ok && resent.summary).toBe("Plan updated: added #4; #1 done, edited; #2 in progress (1 of 4 done) [matched by title: #1, #2, #3]");
  expect(plans.get(workerId).steps.map((s) => [s.id, s.title, s.status])).toEqual([
    [1, "inspect", "done"], [2, "implement", "in_progress"], [3, "verify", "pending"], [4, "report", "pending"]
  ]);
  // The done step re-sent as done, with its note or none, is the same step.
  const once = plans.update(workerId, { steps: [{ title: "inspect", status: "done" }, { title: "implement", status: "done", note: "commit abc" }] });
  expect(once.ok && once.summary).toBe("Plan updated: #2 done, edited (2 of 4 done) [matched by title: #1, #2]");
  const same = plans.update(workerId, { steps: [{ title: "inspect", status: "done", note: "baseline ok" }] });
  expect(same.ok && same.summary).toBe("Plan unchanged (2 of 4 done) [matched by title: #1]");
  expect(plans.get(workerId).steps).toHaveLength(4);
});

test("ids not in the plan sent with a title are new steps; without a title they are still refused", () => {
  const { plans, workerId } = env();
  plans.update(workerId, { steps: [{ title: "a" }, { title: "b" }] });
  const guessed = plans.update(workerId, { steps: [{ id: 3, title: "c" }, { id: 4, title: "d", status: "in_progress" }, { id: 9, title: "a", status: "in_progress" }] });
  expect(guessed.ok && guessed.summary).toBe("Plan updated: added #3, #4; #1 in progress (0 of 4 done) [matched by title: #1; ids not in the plan, added as new steps: 3, 4]");
  expect(plans.update(workerId, { steps: [{ id: 12, status: "done", note: "x" }] })).toEqual({ ok: false, errors: ["step #12 does not exist"] });
});

test("a title shared by two open steps, a rerun with new evidence, or a new goal is not matched", () => {
  const { plans, workerId } = env();
  expect(plans.update(workerId, { goal: "first", steps: [{ title: "gates" }, { title: "gates" }, { title: "ship", status: "done", note: "v1" }] }).ok).toBe(true);
  // Two open steps share the title: which one is meant is unclear.
  const ambiguous = plans.update(workerId, { steps: [{ title: "gates", status: "done", note: "ok" }] });
  expect(ambiguous.ok).toBe(false);
  // A done step sent again with different evidence is a rerun of it.
  const rerun = plans.update(workerId, { steps: [{ title: "ship", status: "done", note: "v2" }] });
  expect(rerun.ok && rerun.summary).toBe("Plan updated: added #4 (2 of 4 done)");
  // A new goal starts new work: its done step is new even with the same note.
  const next = plans.update(workerId, { goal: "second", steps: [{ title: "ship", status: "done", note: "v2" }] });
  expect(next.ok && next.summary).toBe("Plan updated: goal; added #5 (1 of 3 done)");
});

test("a re-sent list with a finished step and a newer open step of the same title keeps both as they are", () => {
  const { plans, workerId } = env();
  plans.update(workerId, { goal: "verify", steps: [{ title: "run tests", status: "done", note: "baseline passed" }] });
  plans.update(workerId, { steps: [{ title: "run tests", status: "in_progress", note: "testing new changes" }] });
  const before = plans.get(workerId).steps;
  const resent = plans.update(workerId, { steps: [
    { title: "run tests", status: "done", note: "baseline passed" },
    { title: "run tests", status: "in_progress", note: "testing new changes" }
  ] });
  expect(resent.ok && resent.summary).toBe("Plan unchanged (1 of 2 done) [matched by title: #1, #2]");
  expect(plans.get(workerId).steps).toEqual(before);
  // Finishing it with new evidence completes the open step, not a third one.
  const finished = plans.update(workerId, { steps: [{ title: "run tests", status: "done", note: "all green" }] });
  expect(finished.ok && finished.summary).toBe("Plan updated: #2 done, edited (2 of 2 done) [matched by title: #2]");
});

test("a done step sent with after is new, an open one is moved, and a done step that could be either of two is read as before", () => {
  const { plans, workerId } = env();
  plans.update(workerId, { steps: [{ title: "run tests", status: "done", note: "passed" }] });
  // Placed on purpose, even with the title and note of the step it follows.
  const placed = plans.update(workerId, { steps: [{ title: "run tests", status: "done", note: "passed", after: 1 }] });
  expect(placed.ok && placed.summary).toBe("Plan updated: added #2 (2 of 2 done)");
  // An open step re-sent with its title and an anchor is that step, moved.
  plans.update(workerId, { steps: [{ title: "ship" }, { title: "review" }] });
  const moved = plans.update(workerId, { steps: [{ title: "review", after: 2 }] });
  expect(moved.ok && moved.summary).toBe("Plan updated: #4 edited (2 of 4 done) [matched by title: #4]");
  expect(plans.get(workerId).steps.map((step) => step.id)).toEqual([1, 2, 4, 3]);
  // Two done steps could be meant: not guessed, so it is read as a new step,
  // as before titles were matched, and refused for having no note.
  expect(plans.update(workerId, { steps: [{ title: "run tests", status: "done" }] }))
    .toEqual({ ok: false, errors: ["a new step: done needs a note with the result and evidence"] });
});

test("a replay of one of several finished steps never finishes an open step of the same title", () => {
  const { plans, workerId } = env();
  const done = { title: "run tests", status: "done" as const, note: "baseline passed" };
  plans.update(workerId, { steps: [done, done, { title: "run tests", status: "in_progress", note: "new run" }] });
  const before = plans.get(workerId).steps;
  // Read as a new step, as before titles were matched, and so refused for
  // sharing the open step's title: the open run stays as it was.
  const replay = plans.update(workerId, { steps: [done] });
  expect(replay.ok).toBe(false);
  expect(plans.get(workerId).steps).toEqual(before);
});
