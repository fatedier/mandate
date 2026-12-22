import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { buildWorkItemTools } from "../src/server/modules/agent/tools/work-item-tools.js";
import { buildWorkersTool, type WorkerSummary } from "../src/server/modules/workers/tools/workers-tools.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { toolContext } from "./helpers/typed.js";

function setup(prefix: string) {
  const e = freshStoresEnv(prefix);
  const projectId = seedProject(e.projects, { name: "project-1" });
  const a = e.agentStore.createManagerThread("project-1 3.21 release");
  const b = e.agentStore.createManagerThread("Sidebar");
  const workerId = seedWorker(e.workers, projectId, { name: "pr-33" });
  e.workers.setOwner(workerId, a.id);
  const ctx = (threadId: string) => toolContext({ threadId, wakeId: "wk" });
  return { ...e, projectId, a, b, workerId, ctx };
}

test("dismiss_work_item refuses another thread's worker and clears its own's questions", async () => {
  const s = setup("md-own-wi-");
  const workStore = new WorkItemStore(s.store.db);
  const planStore = new PlanStore(s.store.db);
  planStore.update(s.workerId, { openQuestions: ["Tag the release?"], steps: [{ title: "Tag" }] });
  const [dismiss] = buildWorkItemTools({ workStore, sse: new AgentSseEmitter(), workersStore: s.workers, agentStore: s.agentStore, planStore });
  const id = workStore.getByWorker(s.workerId)!.id;
  const refusal = { error: 'Worker "pr-33" belongs to the thread "project-1 3.21 release". Ask the user to continue there.' };
  expect(await dismiss!.handler({ id }, s.ctx(s.b.id))).toEqual(refusal);
  expect(planStore.get(s.workerId).openQuestions).toEqual(["Tag the release?"]);
  expect(await dismiss!.handler({ id }, s.ctx(s.a.id))).toEqual({ ok: true });
  expect(planStore.get(s.workerId).openQuestions).toEqual([]);
});

test("workers (list) names each worker's thread and marks the caller's own", async () => {
  const s = setup("md-own-list-");
  const tool = buildWorkersTool({ workersStore: s.workers, projectsStore: s.projects, agentStore: s.agentStore });
  const other = await tool.handler({ action: "list" }, s.ctx(s.b.id)) as { workers: WorkerSummary[] };
  expect(other.workers[0]).toMatchObject({ id: s.workerId, ownerThreadId: s.a.id, ownerThreadTitle: "project-1 3.21 release", yours: false });
  const mine = await tool.handler({ action: "list" }, s.ctx(s.a.id)) as { workers: WorkerSummary[] };
  expect(mine.workers[0]!.yours).toBe(true);
});
