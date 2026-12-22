import { z } from "zod";
import { PLAN_LIMITS } from "../../../shared/api/plans.js";

export const STATUS = z.enum(["pending", "in_progress", "blocked", "done"]);

/** A step id. The plan shows steps as `#3`, and some models send ids as
 *  strings: "3" and "#3" read as 3. The schema the model sees stays an integer. */
export const STEP_ID = z.preprocess(
  (v) => (typeof v === "string" && /^\s*#?\d+\s*$/.test(v) ? Number(v.trim().replace(/^#/, "")) : v),
  z.number().int().positive()
);

export const updateParams = z.object({
  goal: z.string().optional().describe("Overall goal (change only when the aim changes; earlier goals are kept)."),
  conclusion: z.string().optional().describe(`One-sentence status (<= ${PLAN_LIMITS.conclusion} chars).`),
  openQuestions: z.array(z.string()).optional().describe(`Decisions needing manager/user (<= ${PLAN_LIMITS.openQuestions} items, <= ${PLAN_LIMITS.question} chars each; replaces list, [] clears).`),
  steps: z.array(z.object({
    id: STEP_ID.optional().describe("Existing step id (optional: without it the step is matched by exact title, else added)."),
    title: z.string().optional().describe("Short step title (required for new steps; with `id`, renames)."),
    status: STATUS.optional().describe("pending | in_progress | blocked | done."),
    note: z.string().optional().describe("Result/evidence (commit, PR, test output, report id), blocker, or pane id."),
    after: STEP_ID.optional().describe("Insert after this step id (default end).")
  }).strict()).optional().describe("Steps to add or update; unmentioned steps stay unchanged."),
  delete: z.array(STEP_ID).optional().describe("Step ids to permanently remove.")
}).strict();

/** read_plan for a worker: its own plan. */
export const workerReadParams = z.object({ includeHistory: z.boolean().optional() }).strict();
