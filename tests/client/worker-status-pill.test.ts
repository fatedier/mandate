import { expect, test } from "bun:test";
import { workerStatePill } from "@/lib/worker-status";
import { emptyPlan, type WorkerPlanDto, type PlanStepStatus } from "@shared/api/plans";

function plan(...statuses: PlanStepStatus[]): WorkerPlanDto {
  return {
    ...emptyPlan("f"),
    steps: statuses.map((status, i) => ({
      id: i + 1, title: `s${i + 1}`, status, note: "n", createdAt: "2026-09-14T12:00:00.000Z",
      startedAt: null, blockedAt: null, completedAt: null, updatedAt: "2026-09-14T12:00:00.000Z"
    })),
    updatedAt: "2026-09-14T12:00:00.000Z"
  };
}

test("a worker with a question in its plan waits for an answer, in amber, once it rests; in its turn it is still at work", () => {
  const asks = { ...plan("in_progress"), openQuestions: ["Keep the old flag as an alias?"] };
  expect(workerStatePill(asks)).toEqual({ label: "Waiting for an answer", tone: "amber", state: "asking" });
  expect(workerStatePill(asks, null, null, true)).toEqual({ label: "In progress", tone: "blue", state: "in_progress" });
});
