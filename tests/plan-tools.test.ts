import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { buildPlanToolPacks } from "../src/server/modules/plans/plan-tools.js";
import { buildWorkersTool } from "../src/server/modules/workers/tools/workers-tools.js";
import type { ToolContext, ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { PLAN_LIMITS } from "../src/shared/api/plans.js";
class CapturingSse { events: Array<{ name: string; data: any }> = []; emit(name: string, data: unknown) { this.events.push({ name, data }); } }

function setup() {
  const e = freshStoresEnv("md-plan-tools-");
  const projectId = seedProject(e.projects);
  const workerId = seedWorker(e.workers, projectId);
  const worker = e.workers.getById(workerId)!;
  const thread = e.agentStore.getOrCreateThread("worker", workerId);
  const sse = new CapturingSse();
  const workStore = new WorkItemStore(e.store.db);
  const asked: Array<[string, string[]]> = [];
  const tools = (scope: "worker" | "manager") =>
    buildPlanToolPacks({ scope, store: e.store, agentStore: e.agentStore, workersStore: e.workers, workStore, sse: sse as unknown as AgentSseEmitter, onQuestionAsked: (id, questions) => asked.push([id, questions]) })
      .flatMap((p) => p.tools) as ToolDefinition<any, any>[];
  const workerCtx = { threadId: thread.id, wakeId: "w", scope: { kind: "worker" }, worker } as unknown as ToolContext;
  const managerCtx = { threadId: "thr_manager", wakeId: "w", scope: { kind: "manager" } } as unknown as ToolContext;
  const tool = (scope: "worker" | "manager", name: string) => tools(scope).find((t) => t.name === name)!;
  return { ...e, workerId, sse, tools, tool, workerCtx, managerCtx, workStore, asked, plans: new PlanStore(e.store.db) };
}

test("read_plan reads the worker's own plan, and workers (plan) reads a named worker's plan", async () => {
  const { tool, workerCtx, managerCtx, workerId, workers, projects, plans } = setup();
  const workersTool = buildWorkersTool({ workersStore: workers, projectsStore: projects, planStore: plans });
  const readOnlyWorkersTool = buildWorkersTool({ workersStore: workers, projectsStore: projects, planStore: plans, readOnly: true });
  await tool("worker", "update_plan").handler({ conclusion: "Waiting", steps: [{ title: "a" }] }, workerCtx);
  const added = new Date().toISOString().slice(0, 10);
  const text = `Plan: 0 of 1 done\nConclusion: Waiting\nSteps:\n  #1 [pending, added ${added}] a`;
  expect(await tool("worker", "read_plan").handler({}, workerCtx)).toBe(text);
  expect(await workersTool.handler({ action: "plan", workerId }, managerCtx)).toBe(text);
  expect(await readOnlyWorkersTool.handler({ action: "plan", workerId }, managerCtx)).toBe(text);
  // Folded history hints point workers at read_plan and managers/personal at workers (action: "plan").
  await tool("worker", "update_plan").handler({
    goal: "Goal 1",
    steps: [
      { id: 1, status: "done", note: "ok" },
      ...Array.from({ length: PLAN_LIMITS.recentDone }, (_, i) => ({ title: `done-${i + 2}`, status: "done", note: "ok" })),
      { title: "open-next", status: "in_progress" }
    ]
  }, workerCtx);
  expect(await tool("worker", "read_plan").handler({}, workerCtx)).toContain("read_plan with includeHistory");
  expect(await workersTool.handler({ action: "plan", workerId }, managerCtx)).toContain('workers (action: "plan") with includeHistory');
  expect(await workersTool.handler({ action: "plan", workerId, includeHistory: true }, managerCtx)).toContain("#1 [done");
  expect(await workersTool.handler({ action: "plan", workerId: "wkr_missing" }, managerCtx)).toEqual({ error: "worker not found: wkr_missing" });
  workers.archive(workerId);
  expect(await workersTool.handler({ action: "plan", workerId }, managerCtx)).toEqual({ error: `worker is archived: ${workerId}` });
});

test("a plan that moves marks the worker active; a call that changes nothing does not", async () => {
  const { tool, workerCtx, sse, workerId, workStore, store } = setup();
  const item = workStore.getByWorker(workerId)!;
  store.db.prepare(`update work_items set last_activity_at = '2026-01-01T00:00:00.000Z' where id = ?`).run(item.id);
  await tool("worker", "update_plan").handler({ steps: [{ title: "a" }] }, workerCtx);
  expect(workStore.getByWorker(workerId)!.lastActivityAt > "2026-01-01T00:00:00.000Z").toBe(true);
  expect(sse.events.find((e) => e.name === "workItemUpdated")!.data.item.id).toBe(item.id);
  store.db.prepare(`update work_items set last_activity_at = '2026-01-01T00:00:00.000Z' where id = ?`).run(item.id);
  sse.events.length = 0;
  await tool("worker", "update_plan").handler({ steps: [{ id: 1, title: "a" }] }, workerCtx);
  expect(workStore.getByWorker(workerId)!.lastActivityAt).toBe("2026-01-01T00:00:00.000Z");
  expect(sse.events.map((e) => e.name)).toEqual(["workerPlanUpdated"]);
});
