import type { Database } from "bun:sqlite";
import { z } from "zod";
import { SSE_EVENTS, type AgentScope } from "../../../shared/api-contracts.js";
import { renderPlanText } from "../../../shared/plan-text.js";
import { planForPage } from "../../../shared/plan-rounds.js";
import { toolPack, type ToolPack } from "../../runtime/tool-packs.js";
import type { AgentStore } from "../agent/agent-store.js";
import type { ToolContext, ToolDefinition } from "../agent/tool-registry.js";
import type { WorkersStore } from "../workers/workers-store.js";
import type { WorkItemStore } from "../agent/work-item-store.js";
import { toWorkItemDto } from "../agent/work-item-dto.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import { PlanStore } from "./plan-store.js";
import { updateParams, workerReadParams } from "./plan-tools-schema.js";

interface PlanToolDeps {
  scope: AgentScope;
  store?: { db: Database };
  planStore?: PlanStore;
  agentStore?: AgentStore;
  workersStore?: WorkersStore;
  workStore?: WorkItemStore;
  sse?: AgentSseEmitter;
  /** The worker wrote questions that were not in its plan before: its
   *  manager is told of them now, not at the end of the worker's turn. */
  onQuestionAsked?: (workerId: string, questions: string[]) => void;
}

const UPDATE_DESCRIPTION = [
  "Update this worker's plan atomically (all-or-nothing; returns one line — call `read_plan` to view the full plan).",
  "Steps: send only the steps to add or change (re-sending the whole list is fine); unmentioned steps stay unchanged and are never deleted implicitly. A step is matched by `id` when given, otherwise by its exact `title` among steps not done; anything unmatched is added as a new step (server assigns `#N`). To rename a step, pass its `id` with the new `title`; use `delete` to remove one.",
  "Statuses: `pending` (default), `in_progress`, `blocked` (note what/who), `done` (note result/evidence; never mark `done` with failing tests or partial work). Writing `openQuestions` notifies the manager immediately; incoming user/manager messages auto-clear `openQuestions` (with a `<plan-reminder>` of what cleared)."
].join("\n");

const READ_DESCRIPTION_WORKER = "Read this worker's plan (goal, conclusion, open questions, steps and notes). Pass `includeHistory: true` for older completed steps and earlier goals.";

function workerWorkerId(ctx: ToolContext, deps: PlanToolDeps): string {
  if (ctx.worker?.id) return ctx.worker.id;
  const thread = deps.agentStore?.getThreadById(ctx.threadId);
  if (thread?.scope === "worker" && thread.scopeId) return thread.scopeId;
  throw new Error("this thread is not a worker's");
}

export function buildPlanToolPacks(deps: PlanToolDeps): ToolPack[] {
  const plans = deps.planStore ?? (deps.store ? new PlanStore(deps.store.db) : null);
  if (!plans) return [];

  if (deps.scope === "manager") {
    // Managers and the personal agent read worker plans via `workers` (`plan`).
    return [];
  }

  const update: ToolDefinition<z.infer<typeof updateParams>, string> = {
    name: "update_plan",
    description: UPDATE_DESCRIPTION,
    parameters: updateParams,
    handler: async (input, ctx) => {
      const workerId = workerWorkerId(ctx, deps);
      const before = plans.get(workerId);
      const result = plans.update(workerId, input, before);
      if (!result.ok) throw new Error(result.errors.join("; "));
      deps.sse?.emit(SSE_EVENTS.workerPlanUpdated, { plan: planForPage(result.plan) });
      if (result.changed) {
        // The plan is the worker's activity: the work item's activity time
        // moves with it. Finishing it asks nothing of the user: the manager
        // hears it in the worker's report and decides what the user hears.
        const item = deps.workStore?.getByWorker(workerId);
        const touched = item ? deps.workStore!.touch(item.id) : null;
        if (touched) deps.sse?.emit(SSE_EVENTS.workItemUpdated, { item: toWorkItemDto(touched) });
        // A question that was not there before goes to the manager now: the
        // worker may work on for minutes before its turn ends.
        const known = new Set(before.openQuestions);
        const asked = result.plan.openQuestions.filter((question) => !known.has(question));
        if (asked.length > 0) deps.onQuestionAsked?.(workerId, asked);
      }
      return result.summary;
    }
  };
  const read: ToolDefinition<z.infer<typeof workerReadParams>, string> = {
    name: "read_plan",
    description: READ_DESCRIPTION_WORKER,
    parameters: workerReadParams,
    handler: async ({ includeHistory }, ctx) => {
      const workerId = workerWorkerId(ctx, deps);
      const plan = includeHistory ? plans.get(workerId) : plans.pagePlan(workerId);
      return renderPlanText(plan, { includeHistory });
    }
  };
  return [toolPack("plans.worker", ["worker"], [update, read])];
}
