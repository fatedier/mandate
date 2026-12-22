import { expect, test } from "bun:test";
import { emptyPlan, type WorkerPlanDto, type PlanStepStatus } from "../src/shared/api/plans.js";
import { workerStateLine, waitingOnYou } from "../src/shared/worker-state.js";

function planWith(...statuses: PlanStepStatus[]): WorkerPlanDto {
  return {
    ...emptyPlan("wkr_1"),
    conclusion: "Waiting on upstream",
    steps: statuses.map((status, i) => ({
      id: i + 1, title: `step ${i + 1}`, status, note: status === "blocked" ? "waits on project-2#17" : null,
      createdAt: "2026-09-14T10:00:00.000Z", startedAt: null,
      blockedAt: status === "blocked" ? "2026-09-14T18:40:00.000Z" : null,
      completedAt: status === "done" ? "2026-09-14T11:00:00.000Z" : null,
      updatedAt: "2026-09-14T18:40:00.000Z"
    })),
    updatedAt: "2026-09-14T18:40:00.000Z"
  };
}

/** The same plan with a question its worker asked. */
function asking(plan: WorkerPlanDto): WorkerPlanDto {
  return { ...plan, openQuestions: ["Split the cache into its own PR?"] };
}

test("what a worker waits on someone for: a failure or a stop, else nothing", () => {
  const failedAt = "2026-09-27T00:00:00Z";
  expect(waitingOnYou(failedAt)).toBe("failed");
  expect(waitingOnYou(failedAt, "stopped")).toBe("stopped");
  expect(waitingOnYou(null)).toBe(null);
  expect(waitingOnYou(undefined)).toBe(null);
});

test("the one-line reading leads with what matters for the state", () => {
  expect(workerStateLine(planWith("done", "in_progress"))).toEqual({ state: "in_progress", lead: "Now:", text: "step 2", pane: null });
  expect(workerStateLine(planWith("done", "blocked", "pending"))).toEqual({ state: "blocked", lead: "Blocked:", text: "step 2", pane: null });
  expect(workerStateLine(planWith("done", "pending"))).toEqual({ state: "paused", lead: "Next:", text: "step 2", pane: null });
  expect(workerStateLine(planWith("done"))).toEqual({ state: "done", lead: null, text: "Waiting on upstream", pane: null });
  // A migrated worker keeps its old line (seeded as the conclusion) until the worker writes steps.
  expect(workerStateLine(planWith())).toEqual({ state: "planning", lead: null, text: "Waiting on upstream", pane: null });
  expect(workerStateLine({ ...planWith(), conclusion: null })).toEqual({ state: "planning", lead: null, text: "No plan yet", pane: null });
  expect(workerStateLine(asking(planWith("in_progress")))).toEqual({ state: "asking", lead: "Open question:", text: "Split the cache into its own PR?", pane: null });
  // Still in its turn: the step it is on.
  expect(workerStateLine(asking(planWith("in_progress")), null, true)).toEqual({ state: "in_progress", lead: "Now:", text: "step 1", pane: null });
});
