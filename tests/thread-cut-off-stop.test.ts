import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { reportWorkerWakeEnd } from "../src/server/runtime/worker-report.js";
import { workerReportOf } from "../src/shared/worker-report.js";
import { recordingInbox } from "./helpers/upward-inbox.js";

test("a worker wake stopped by cut-offs is recorded as stopped and reported to its manager", () => {
  const e = freshStoresEnv("md-cutoff-worker-");
  const projectId = seedProject(e.projects, { name: "project-1" });
  const workerId = seedWorker(e.workers, projectId, { name: "docs pass" });
  const workStore = new WorkItemStore(e.store.db);
  const planStore = new PlanStore(e.store.db);
  const workerThread = e.agentStore.getOrCreateThread("worker", workerId);
  const manager = e.agentStore.createManagerThread("General");
  e.workers.setOwner(workerId, manager.id);
  planStore.update(workerId, { steps: [{ title: "Write", status: "in_progress" }] });
  const deps = {
    agentStore: e.agentStore, workersStore: e.workers, projectsStore: e.projects, workStore, planStore,
    inbox: recordingInbox(e.agentStore).inbox, now: () => "2026-09-27T12:00:00.000Z"
  };
  const report = reportWorkerWakeEnd(deps, { threadId: workerThread.id, status: "cut_off", errorMessage: null });
  const item = workStore.getByWorker(workerId)!;
  expect(item.failedKind).toBe("stopped");
  expect(item.failedMessage).toBe("Cut off at the output token limit.");
  expect(report?.key).toBe("stopped");
  const row = e.store.db.prepare("select content from agent_mailbox where source = 'worker-report'").get() as { content: string };
  expect(workerReportOf(JSON.parse(row.content))?.line).toBe("Cut off at the output token limit.");
});
