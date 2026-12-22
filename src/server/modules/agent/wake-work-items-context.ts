import type { WorkItem, WorkItemStore } from "./work-item-store.js";
import type { AgentStore } from "./agent-store.js";
import type { PlanStore } from "../plans/plan-store.js";
import { oneLine, planBriefLine } from "../../../shared/plan-text.js";
import { SWEEP_REASON } from "../../runtime/manager-sweep.js";
import { renderRuntimeContextSections, type RuntimeContextSection } from "./wake-runtime-context.js";

const ATTENTION_LIMIT = 30;
const FYI_LIMIT = 20;
/** How many stuck workers a sweep shows; the sweep counts only these as seen. */
export const STALLED_LIMIT = 30;

/** The manager's work-item wake context as independent sections: what needs
 *  attention, unanswered questions to the user, recent idle workers not already
 *  in `## Active workers`, and — on a sweep wake only — stalled workers.
 *  Empty sections (except an empty sweep, which tells the manager to call
 *  `end_sweep`) are omitted. */
export function buildWorkItemWakeSections(
  managerThreadId: string,
  workStore: WorkItemStore,
  agentStore: AgentStore,
  /** `get` may be one the caller already read plans through, so a plan is
   *  read once per context. */
  planStore?: Pick<PlanStore, "get" | "askingWorkerIds">,
  /** Whether a turn of the worker runs, as the worker index reads it. */
  workerRunning?: (workerId: string) => boolean,
  opts?: { duty?: boolean; indexedWorkerIds?: ReadonlySet<string> }
): RuntimeContextSection[] {
  const brief = (it: Pick<WorkItem, "workerId" | "title" | "failedAt" | "failedKind">) => {
    const plan = planStore?.get(it.workerId);
    const failure = it.failedAt && it.failedKind ? { at: it.failedAt, kind: it.failedKind } : null;
    return { plan, line: plan ? planBriefLine(it.title, plan, failure, workerRunning?.(it.workerId) ?? false) : it.title };
  };

  // Only this thread's workers: another thread's are not this thread's to direct.
  const owner = { ownerThreadId: managerThreadId };
  // An archived worker is out of its hands: its last failure is not one.
  const flagged = workStore.listAttention({ ...owner, unarchivedOnly: true, limit: ATTENTION_LIMIT + 1000 });
  // A plan with open questions asks for an answer even when nothing flags its
  // worker: the manager answers what it can and forwards the rest.
  const flaggedWorkers = new Set(flagged.map((it) => it.workerId));
  const asking = (planStore?.askingWorkerIds() ?? [])
    .filter((workerId) => !flaggedWorkers.has(workerId))
    .filter((workerId) => workStore.isOwnedBy(workerId, managerThreadId))
    .map((workerId) => workStore.getByWorker(workerId))
    .filter((it): it is NonNullable<typeof it> => it !== null)
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  const attentionRaw = [...flagged, ...asking];
  const attentionShown = attentionRaw.slice(0, ATTENTION_LIMIT);
  const attentionOverflow = Math.max(0, attentionRaw.length - ATTENTION_LIMIT);

  // The sweep is computed first because it also decides what FYI must not
  // repeat. A worker that stalled in the last 24h satisfies listIdle too.
  const runningWake = agentStore.getRunningWakeForThread(managerThreadId);
  const isSweep = runningWake?.reason === SWEEP_REASON
    || runningWake?.metadata?.recovery?.originalReason === SWEEP_REASON;
  const stalledAll = isSweep ? workStore.listStalled({ ...owner, limit: STALLED_LIMIT + 1000 }) : [];
  const stalledIds = new Set(stalledAll.map((it) => it.id));

  // Exclude items already under attention, sweep, or the active workers index
  // so FYI never duplicates workers already shown above.
  const attentionIds = new Set(attentionRaw.map((it) => it.id));
  const fyiRaw = workStore
    .listIdle({ ...owner, limit: FYI_LIMIT + 1000 })
    .filter((it) =>
      !stalledIds.has(it.id)
      && !attentionIds.has(it.id)
      && !opts?.indexedWorkerIds?.has(it.workerId)
    );
  const fyiShown = fyiRaw.slice(0, FYI_LIMIT);
  const fyiOverflow = Math.max(0, fyiRaw.length - FYI_LIMIT);

  const sections: RuntimeContextSection[] = [];

  if (attentionShown.length > 0) {
    const lines: string[] = [];
    for (const it of attentionShown) {
      const { plan, line } = brief(it);
      const why = it.failedAt ? (it.failedKind === "stopped" ? "stopped" : "failed") : "open questions";
      lines.push(`[${it.id} · ${it.projectId}/${it.workerId} · ${why}]`);
      lines.push(`  ${line}`);
      if (plan && plan.openQuestions.length > 0) {
        lines.push("  Open questions:", ...plan.openQuestions.map((q) => `  - ${oneLine(q)}`));
      }
    }
    if (attentionOverflow > 0) {
      lines.push(`... and ${attentionOverflow} more attention items not shown`);
    }
    sections.push({ key: "attention", heading: "## Attention", body: lines.join("\n") });
  }

  const questions = agentStore.openQuestions(managerThreadId);
  if (questions.length > 0) {
    sections.push({
      key: "open-questions",
      heading: "## Your open questions",
      body: questions.map((q) => `[${q.id}] ${oneLine(q.question)}`).join("\n")
    });
  }

  if (fyiShown.length > 0) {
    const lines = fyiShown.map((it) => `[${it.id} · ${it.projectId}/${it.workerId}] ${brief(it).line}`);
    if (fyiOverflow > 0) {
      lines.push(`... and ${fyiOverflow} more passive items not shown`);
    }
    sections.push({ key: "passive-updates", heading: "## Passive updates (FYI)", body: lines.join("\n") });
  }

  if (isSweep) {
    const stalledShown = stalledAll.slice(0, STALLED_LIMIT);
    const stalledOverflow = Math.max(0, stalledAll.length - STALLED_LIMIT);
    const lines: string[] = [];
    if (stalledShown.length === 0) {
      lines.push("(none)");
      lines.push(
        "Nothing is stalled. If nothing else is outstanding, call end_sweep — " +
        "you will be woken again when new work arrives."
      );
    } else {
      for (const it of stalledShown) {
        lines.push(`[${it.id} · ${it.projectId}/${it.workerId}] ${brief(it).line} — last activity ${it.lastActivityAt}`);
        lines.push("  no running wake · no pending alarm · no undelivered event · no pane monitor · no command monitor");
      }
      if (stalledOverflow > 0) {
        lines.push(`... and ${stalledOverflow} more stalled items not shown`);
      }
      lines.push(opts?.duty
        ? "  Action guidance: for each — push it forward with message_worker, " +
          "include it in your report if you cannot, or schedule an alarm (alarms schedule) " +
          "to check back later. An unchanged stalled item will NOT trigger another sweep wake. " +
          "When every one is handled and nothing is outstanding, call end_sweep."
        : "  Action guidance: for each — push it forward with message_worker, " +
          "put it to the user with questions (ask) if you cannot, or schedule an alarm (alarms schedule) " +
          "to check back later. An unchanged stalled item will NOT trigger another sweep wake. " +
          "When every one is handled and nothing is outstanding, call end_sweep."
      );
    }
    sections.push({ key: "sweep", heading: "## Sweep (stalled)", body: lines.join("\n") });
  }

  return sections;
}

/** Plain Markdown rendering of `buildWorkItemWakeSections` for callers/tests. */
export function buildWorkItemWakeSection(
  managerThreadId: string,
  workStore: WorkItemStore,
  agentStore: AgentStore,
  planStore?: Pick<PlanStore, "get" | "askingWorkerIds">,
  workerRunning?: (workerId: string) => boolean,
  opts?: { duty?: boolean; indexedWorkerIds?: ReadonlySet<string> }
): string {
  return renderRuntimeContextSections(
    buildWorkItemWakeSections(managerThreadId, workStore, agentStore, planStore, workerRunning, opts)
  );
}
