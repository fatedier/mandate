import { SSE_EVENTS } from "../../../shared/api/sse.js";
import type { WorkerPlanDto } from "../../../shared/api/plans.js";
import { planForPage } from "../../../shared/plan-rounds.js";
import { oneLine } from "../../../shared/plan-text.js";
import type { PlanStore } from "../plans/plan-store.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import type { AgentStore } from "./agent-store.js";

type QuestionPlans = Pick<PlanStore, "get" | "update">;

/** The plan written without `named` of its questions (all of them when not
 *  given), or null when that changes nothing or the write was refused:
 *  nothing is announced here. */
function withoutQuestions(planStore: QuestionPlans, workerId: string, named?: readonly string[]): WorkerPlanDto | null {
  const asked = planStore.get(workerId).openQuestions;
  const left = named ? asked.filter((q) => !named.includes(q)) : [];
  if (left.length === asked.length) return null;
  const result = planStore.update(workerId, { openQuestions: left });
  return result.ok ? result.plan : null;
}

/** Clears the questions a worker's plan asks, for whoever may say they no
 *  longer need an answer: the worker's manager, or the user. Only the worker
 *  writes its plan otherwise, and a question it never cleared would keep it
 *  waiting for an answer for good. Nothing else of the plan is touched, and
 *  a plan that asks nothing is left alone. */
export function clearWorkerQuestions(
  deps: { planStore?: QuestionPlans; sse: Pick<AgentSseEmitter, "emit"> },
  workerId: string
): void {
  const plan = deps.planStore ? withoutQuestions(deps.planStore, workerId) : null;
  if (plan) deps.sse.emit(SSE_EVENTS.workerPlanUpdated, { plan: planForPage(plan) });
}

/*
 * A message someone sends a worker (its manager, the user, the personal
 * agent for the user) is taken as the answer to what its plan asks. A worker
 * that acts on an answer and never takes the question out reads as asking,
 * which outranks done: its finished work would never be reported and its
 * manager never woken. So the message carries the questions its plan asked
 * when it arrived, the worker reads which ones went right after the
 * message's words (and asks again if one still stands), and the plan drops
 * those, and only those. On the message, the note lives and goes with it:
 * kept, summarized or cut as the message is (questions-cleared.ts).
 */

/** The questions a message to this thread would clear: its worker's plan's
 *  open ones. None for a thread that is not a worker's. */
export function questionsToClear(
  deps: { agentStore: Pick<AgentStore, "getThreadById">; planStore?: Pick<PlanStore, "get"> },
  threadId: string
): { workerId: string; questions: string[] } | null {
  const thread = deps.agentStore.getThreadById(threadId);
  if (thread?.scope !== "worker" || !thread.scopeId || !deps.planStore) return null;
  const questions = deps.planStore.get(thread.scopeId).openQuestions;
  return questions.length > 0 ? { workerId: thread.scopeId, questions: [...questions] } : null;
}

/** Drops the questions a message named from its worker's plan: the plan
 *  written, or null when it no longer asked them. */
export function dropClearedQuestions(planStore: QuestionPlans, workerId: string, named: readonly string[]): WorkerPlanDto | null {
  return named.length > 0 ? withoutQuestions(planStore, workerId, named) : null;
}

/** What the worker reads right after the words of a message that cleared
 *  its questions. */
export function renderQuestionsClearedNote(questions: readonly string[]): string {
  return [
    "<plan-reminder>",
    "A message just sent to you cleared the open questions in your plan:",
    ...questions.map((q) => `- ${oneLine(q)}`),
    "If one is still unanswered, ask it again with update_plan.",
    "</plan-reminder>"
  ].join("\n");
}
