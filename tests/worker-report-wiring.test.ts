import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { reportWorkerQuestion, reportWorkerWakeEnd } from "../src/server/runtime/worker-report.js";
import { recordingInbox } from "./helpers/upward-inbox.js";
function setup(prefix: string) {
  const e = freshStoresEnv(prefix);
  const projectId = seedProject(e.projects, { name: "project-1" });
  const workerId = seedWorker(e.workers, projectId, { name: "project-2 cache expiry" });
  const workStore = new WorkItemStore(e.store.db);
  const planStore = new PlanStore(e.store.db);
  const workerThread = e.agentStore.getOrCreateThread("worker", workerId);
  const manager = e.agentStore.createManagerThread("General");
  e.workers.setOwner(workerId, manager.id);
  const changed: string[] = [];
  let busy = false;
  const { inbox, wakes } = recordingInbox(e.agentStore, { busy: () => busy });
  const deps = {
    agentStore: e.agentStore,
    workersStore: e.workers,
    projectsStore: e.projects,
    workStore,
    planStore,
    inbox,
    onWorkItemChanged: (item: { workerId: string }) => changed.push(item.workerId),
    now: () => "2026-09-27T12:00:00.000Z"
  };
  const reports = () => e.store.db
    .prepare("select thread_id, source, content from agent_mailbox where source = 'worker-report' order by created_at, id")
    .all() as Array<{ thread_id: string; source: string; content: string }>;
  return { ...e, projectId, workerId, workStore, planStore, workerThread, manager, wakes, changed, deps, reports, setBusy: (b: boolean) => { busy = b; } };
}

test("a stop after an error with the same text turns Failed into Stopped", () => {
  // Same instant, same message: only the kind differs, and it still counts as a change.
  const s = setup("md-wr-kind-");
  const reason = "read failed 5 times in a row: ENOENT";
  reportWorkerWakeEnd(s.deps, { threadId: s.workerThread.id, status: "error", errorMessage: reason });
  const r = reportWorkerWakeEnd(s.deps, { threadId: s.workerThread.id, status: "stuck", errorMessage: reason });
  expect(r).toMatchObject({ key: "stopped", line: reason });
  expect(s.workStore.getByWorker(s.workerId)).toMatchObject({ failedKind: "stopped", failedMessage: reason });
  expect(s.changed).toStrictEqual([s.workerId, s.workerId]);
});

test("nothing is reported for a plan that asks nothing, an archived worker, or one with no work item", () => {
  const s = setup("md-wr-question-skip-");
  expect(reportWorkerQuestion(s.deps, { workerId: s.workerId })).toBe(null);
  expect(reportWorkerQuestion(s.deps, { workerId: "wkr_missing" })).toBe(null);
  s.planStore.update(s.workerId, { openQuestions: ["Accept the write-behind risk?"] });
  s.workers.archive(s.workerId);
  expect(reportWorkerQuestion(s.deps, { workerId: s.workerId })).toBe(null);
  expect(s.reports()).toEqual([]);
  expect(s.wakes).toStrictEqual([]);
});

test("a manager thread, a worker whose work item is gone and an archived worker report nothing", () => {
  const s = setup("md-wr-skip-");
  expect(reportWorkerWakeEnd(s.deps, { threadId: s.manager.id, status: "error", errorMessage: "x" })).toBe(null);
  const bare = seedWorker(s.workers, s.projectId, { name: "no work item", tmuxWindowName: "bare" });
  s.store.db.prepare("delete from work_items where worker_id = ?").run(bare);
  expect(reportWorkerWakeEnd(s.deps, { threadId: s.agentStore.getOrCreateThread("worker", bare).id, status: "error", errorMessage: "x" })).toBe(null);
  s.workers.archive(s.workerId);
  expect(reportWorkerWakeEnd(s.deps, { threadId: s.workerThread.id, status: "error", errorMessage: "x" })).toBe(null);
  expect(s.reports().length).toBe(0);
});

test("a question written mid-turn goes up as a request keyed on its worker", () => {
  const s = setup("md-wr-question-kind-");
  s.planStore.update(s.workerId, { openQuestions: ["Accept the write-behind risk?"] });
  reportWorkerQuestion(s.deps, { workerId: s.workerId });
  expect(JSON.parse(s.reports()[0]!.content).metadata.inbox).toStrictEqual({ kind: "request", key: `worker:${s.workerId}` });
});

// A report at a turn's end carries what the worker last said, so its manager
// need not read the worker's thread for it.
function endedTurn(s: ReturnType<typeof setup>, reply: string | null) {
  const wake = s.agentStore.createWake({ threadId: s.workerThread.id, reason: "user", triggerMessageId: null });
  if (reply !== null) s.agentStore.appendMessage({ threadId: s.workerThread.id, role: "assistant", source: "self", wakeId: wake.id, content: { type: "assistant", text: reply } });
  s.agentStore.finishWake(wake.id, "finished");
  return wake.id;
}
const reportText = (s: ReturnType<typeof setup>) => JSON.parse(s.reports().at(-1)!.content) as { text: string; metadata: unknown };

test("a question written mid-turn carries no reply: the turn has not ended", () => {
  const s = setup("md-wr-question-no-reply-");
  endedTurn(s, "Earlier words.");
  s.planStore.update(s.workerId, { openQuestions: ["Ship behind a flag?"] });
  reportWorkerQuestion(s.deps, { workerId: s.workerId });
  expect(reportText(s).text).not.toContain("Last reply:");
});
