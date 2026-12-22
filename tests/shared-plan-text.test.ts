import { expect, test } from "bun:test";
import { emptyPlan, type WorkerPlanDto, type PlanStepDto } from "../src/shared/api/plans.js";
import { planBriefLine, renderPlanText } from "../src/shared/plan-text.js";

function step(id: number, status: PlanStepDto["status"], completedAt: string | null = null, note: string | null = null): PlanStepDto {
  return {
    id, title: `step ${id}`, status, note, createdAt: "2026-09-10T08:00:00.000Z",
    startedAt: status === "pending" ? null : "2026-09-10T09:00:00.000Z",
    blockedAt: status === "blocked" ? "2026-09-14T18:40:00.000Z" : null,
    completedAt, updatedAt: "2026-09-14T18:40:00.000Z"
  };
}

const PLAN: WorkerPlanDto = {
  ...emptyPlan("wkr_1"),
  goal: "Release entries on a short TTL",
  conclusion: "Waiting on upstream",
  openQuestions: ["Split the cache into its own PR?"],
  steps: [
    step(1, "done", "2026-09-10T10:00:00.000Z"),
    step(2, "done", "2026-09-11T10:00:00.000Z"),
    step(3, "done", "2026-09-12T10:00:00.000Z"),
    step(4, "done", "2026-09-13T10:00:00.000Z"),
    step(5, "done", "2026-09-13T11:00:00.000Z"),
    step(6, "done", "2026-09-14T10:00:00.000Z", "two call sites changed; tests pass"),
    step(7, "blocked", null, "waits on project-2#17"),
    step(8, "pending")
  ],
  updatedAt: "2026-09-14T18:40:00.000Z"
};

test("the plan as the model reads it", () => {
  expect(renderPlanText(PLAN)).toBe([
    "Plan: 6 of 8 done",
    "Goal: Release entries on a short TTL",
    "Conclusion: Waiting on upstream",
    "Open questions:",
    "- Split the cache into its own PR?",
    "Steps:",
    "  (1 step done earlier; read_plan with includeHistory lists it)",
    "  #2 [done 2026-09-11] step 2",
    "  #3 [done 2026-09-12] step 3",
    "  #4 [done 2026-09-13] step 4",
    "  #5 [done 2026-09-13] step 5",
    "  #6 [done 2026-09-14] step 6 — two call sites changed; tests pass",
    "  #7 [blocked since 2026-09-14] step 7 — waits on project-2#17",
    "  #8 [pending, added 2026-09-10] step 8"
  ].join("\n"));
  expect(renderPlanText(emptyPlan("wkr_1"))).toBe("No plan yet.");
  const full = renderPlanText({ ...PLAN, goalHistory: [{ goal: "Old goal", changedAt: "2026-09-12T00:00:00.000Z" }] }, { includeHistory: true }).split("\n");
  expect(full).toContain("  #1 [done 2026-09-10] step 1");
  expect(full.slice(-2)).toEqual(["Earlier goals:", "- 2026-09-12: Old goal"]);
  // A goal cleared with nothing else left still has its history to show.
  const cleared = { ...emptyPlan("wkr_1"), goal: "", goalHistory: [{ goal: "Old goal", changedAt: "2026-09-12T00:00:00.000Z" }], updatedAt: "2026-09-12T00:00:00.000Z" };
  expect(renderPlanText(cleared)).toBe("No plan yet.");
  expect(renderPlanText(cleared, { includeHistory: true }).split("\n").slice(-2)).toEqual(["Earlier goals:", "- 2026-09-12: Old goal"]);
});

test("the manager's one line", () => {
  const SETTLED = { ...PLAN, openQuestions: [] };
  expect(planBriefLine("project-2 evict", SETTLED, null, false)).toBe("[project-2 evict · Blocked · 6/8] Waiting on upstream — #7 blocked since 2026-09-14: step 7");
  // A question in the plan is what the line leads with: the worker waits for its answer.
  expect(planBriefLine("project-2 evict", PLAN, null, false)).toBe("[project-2 evict · Waiting for an answer · 6/8] Waiting on upstream — open question: Split the cache into its own PR?");
  // A wake that failed or stopped is what happened, whatever the plan says.
  expect(planBriefLine("project-2 evict", SETTLED, { at: "2026-09-27T12:00:00.000Z", kind: "error" }, false)).toBe("[project-2 evict · Failed · 6/8] Waiting on upstream");
  expect(planBriefLine("project-2 evict", PLAN, { at: "2026-09-27T12:00:00.000Z", kind: "stopped" }, false)).toBe("[project-2 evict · Stopped · 6/8] Waiting on upstream");
  // At work on its question's answer, it is in progress, not waiting.
  expect(planBriefLine("project-2 evict", { ...PLAN, steps: PLAN.steps.map((s) => ({ ...s, status: "done" as const })) }, null, true)).toContain("· In progress ·");
  expect(planBriefLine("fresh", emptyPlan("wkr_2"), null, false)).toBe("[fresh · Planning] No plan yet");
  expect(planBriefLine("seeded", { ...emptyPlan("wkr_3"), conclusion: "Old summary line", updatedAt: "2026-09-26T00:00:00.000Z" }, null, false)).toBe("[seeded · Planning] Old summary line");
  const multi = { ...PLAN, conclusion: "Waiting\non upstream", steps: PLAN.steps.map((s) => s.id === 7 ? { ...s, title: "step\n7" } : s) };
  expect(planBriefLine("project-2 evict", { ...multi, openQuestions: [] }, null, false)).toBe("[project-2 evict · Blocked · 6/8] Waiting on upstream — #7 blocked since 2026-09-14: step 7");
  expect(planBriefLine("project-2\nevict", PLAN, null, false).split("\n")).toHaveLength(1);
});
