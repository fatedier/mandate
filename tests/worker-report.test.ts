import { expect, test } from "bun:test";
import {
  workerReportLine
} from "../src/shared/worker-report.js";
import type { WorkerPlanDto, PlanStepDto } from "../src/shared/api/plans.js";

function step(id: number, status: PlanStepDto["status"], note: string | null = null): PlanStepDto {
  return { id, title: `Step ${id}`, status, note, createdAt: "t", startedAt: null, blockedAt: null, completedAt: null, updatedAt: "t" };
}
function plan(steps: PlanStepDto[], extra: Partial<WorkerPlanDto> = {}): WorkerPlanDto {
  return { workerId: "wkr_1", goal: "g", conclusion: "Upstream landed; tests pass.", openQuestions: [], steps, goalHistory: [], updatedAt: "t", ...extra };
}

test("workerReportLine: each key says the one thing the reader needs", () => {
  expect(workerReportLine("input", plan([], { openQuestions: ["Accept the write-behind risk?", "b"] }), null)).toBe("Accept the write-behind risk?");
  expect(workerReportLine("done", plan([step(1, "done")]), null)).toBe("Upstream landed; tests pass.");
  expect(workerReportLine("done", plan([step(1, "done")], { conclusion: null }), null)).toBe("Finished its plan.");
  expect(workerReportLine("blocked", plan([step(3, "blocked", "waits on upstream/project-2#17")]), null)).toBe("#3 Step 3 — waits on upstream/project-2#17");
  expect(workerReportLine("blocked", plan([step(3, "blocked")]), null)).toBe("#3 Step 3");
  expect(workerReportLine("failed", null, "provider returned 500")).toBe("provider returned 500");
  expect(workerReportLine("failed", null, null)).toBe("The wake ended in an error.");
  expect(workerReportLine("stopped", plan([step(1, "done"), step(2, "in_progress")]), null)).toBe("Stopped on #2 Step 2.");
  expect(workerReportLine("stopped", null, null)).toBe("Stopped.");
  expect(workerReportLine("input", plan([]), null)).toBe("Waiting for your input.");
});
