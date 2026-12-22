import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { deleteJson, postJson } from "./helpers/test-app.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { taskBoardModule } from "../src/server/modules/task-board/module.js";
import type { AppDeps } from "../src/server/app/deps.js";

// A task's labels: free names the owner and the agent add, compared without
// regard to case, at most 40 characters; and the automatic ones, the
// projects its linked threads' workers ran in, first and not removable.

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

/** Where each thread's workers ran, by thread id: filled once the threads exist. */
function setup(prefix: string, ranIn: Map<string, string[]> = new Map()) {
  env = freshStoresEnv(prefix);
  const events: string[] = [];
  let now = Date.parse("2026-11-09T09:00:00.000Z");
  const service = new TaskBoardService({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: { emit: (event: string) => { events.push(event); } } as never,
    threadDots: () => new Map(),
    now: () => now,
    workRanIn: (threadIds) => threadIds.flatMap((id) => ranIn.get(id) ?? [])
  });
  return { env, service, events, advance: (ms: number) => { now += ms; } };
}

const labels = (service: TaskBoardService, id: string) => service.detail(id)!.labels.map((l) => `${l.name}:${l.by}`);

test("labels are added by name, each once whatever its case, and told like any change", () => {
  const { service, events } = setup("md-tbl-add-");
  const task = service.create({ title: "Scale recipes per serving" }, "owner");
  const before = events.length;
  service.addLabel(task.id, "  billing ", "owner");
  service.addLabel(task.id, "BILLING", "owner");
  service.addLabel(task.id, "3.21", "agent");
  expect(labels(service, task.id)).toEqual(["billing:owner", "3.21:agent"]);
  expect(events.length - before).toBe(3);
  // No line in the task's stream for a label.
  expect(service.detail(task.id)!.entries).toEqual([]);
});

test("the owner's routes add and remove a label, answering with the task", async () => {
  env = freshStoresEnv("md-tbl-routes-");
  const taskBoard = new TaskBoardService({ db: env.store.db, agentStore: env.agentStore, sse: { emit: () => {} } as never, threadDots: () => new Map() });
  const hono = new Hono();
  taskBoardModule.mountRoutes!(hono, { deps: { taskBoard } as unknown as AppDeps, upgradeWebSocket: (() => {}) as never });
  const id = taskBoard.create({ title: "x" }, "owner").id;
  const added = await postJson(hono, `/api/task-board/tasks/${id}/labels`, { name: "billing" });
  expect(added.status).toBe(200);
  expect(added.body.task.labels).toEqual([{ name: "billing", by: "owner" }]);
  const removed = await deleteJson(hono, `/api/task-board/tasks/${id}/labels/${encodeURIComponent("billing")}`);
  expect([removed.status, removed.body.task.labels]).toEqual([200, []]);
  expect((await postJson(hono, `/api/task-board/tasks/${id}/labels`, { name: "x".repeat(41) })).status).toBe(400);
  expect((await deleteJson(hono, `/api/task-board/tasks/${id}/labels/nothing`)).status).toBe(400);
});
