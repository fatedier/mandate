import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { TaskBoardStore } from "../src/server/modules/task-board/task-board-store.js";
import type { ThreadDot } from "../src/shared/thread-dot.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function setup(prefix: string) {
  env = freshStoresEnv(prefix);
  const events: Array<[string, unknown]> = [];
  let now = Date.parse("2026-11-09T09:00:00.000Z");
  const service = new TaskBoardService({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: { emit: (event: string, data: unknown) => { events.push([event, data]); } } as never,
    threadDots: () => new Map<string, ThreadDot>(),
    now: () => now
  });
  return { env, service, events, advance: (ms: number) => { now += ms; }, at: () => now };
}

// The owner may tell the agent to close a task or open one again: its tool
// and its prompt keep it to that; the board takes the move with its note.
test("the agent sets Done or Cancelled with a note, which is its comment", () => {
  const { service } = setup("md-tb-agent-done-");
  const task = service.create({ title: "x" }, "owner");
  expect(() => service.setStatus(task.id, "done", "agent")).toThrow("a note is required");
  expect(service.setStatus(task.id, "done", "agent", "You said it is finished").task.status).toBe("done");
  expect(service.detail(task.id)!.entries.at(-1)).toEqual(expect.objectContaining({ kind: "comment", by: "agent", status: "done", text: "You said it is finished" }));
  expect(service.setStatus(task.id, "cancelled", "agent", "You dropped it").task.status).toBe("cancelled");
});

test("links are many to many and written once", () => {
  const { env, service } = setup("md-tb-links-");
  const thread = env.agentStore.createManagerThread("Bakery receipts per order");
  const a = service.create({ title: "Print receipts" }, "owner");
  const b = service.create({ title: "Release 3.21" }, "owner");
  expect(service.link(a.id, thread.id, { newThread: true })).toBe(true);
  expect(service.link(a.id, thread.id)).toBe(false);
  expect(service.link(b.id, thread.id)).toBe(true);
  const lines = service.detail(a.id)!.entries;
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ kind: "link", by: "agent", threadId: thread.id, threadTitle: "Bakery receipts per order", newThread: true });
  expect(service.tasksOfThread(thread.id).map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
  expect(service.detail(a.id)!.threads.map((t) => t.threadId)).toEqual([thread.id]);
  expect(service.unlink(a.id, thread.id)).toBe(true);
  expect(service.unlink(a.id, thread.id)).toBe(false);
  expect(service.detail(a.id)!.entries.map((e) => e.kind)).toEqual(["link", "unlink"]);
});

test("batch lookup methods match single-task order and deduplicate input task ids", () => {
  const { env, service, advance } = setup("md-tb-batch-");
  const store = new TaskBoardStore(env.store.db);
  const t1 = env.agentStore.createManagerThread("Thread 1");
  const t2 = env.agentStore.createManagerThread("Thread 2");
  const a = service.create({ title: "Task A" }, "owner");
  const b = service.create({ title: "Task B" }, "owner");
  service.link(a.id, t1.id);
  advance(1_000);
  service.link(a.id, t2.id);
  service.comment(a.id, "first note", "owner");
  service.comment(a.id, "second note", "agent");
  service.addLabel(a.id, "infra", "owner");
  advance(1_000);
  service.addLabel(a.id, "urgent", "agent");
  service.link(b.id, t2.id);

  expect(store.entriesByTaskIds([])).toEqual(new Map());
  expect(store.linksByTaskIds([])).toEqual(new Map());
  expect(store.labelsByTaskIds([])).toEqual(new Map());

  const entries = store.entriesByTaskIds([a.id, b.id, a.id]);
  expect(entries.get(a.id)).toEqual(store.entries(a.id));
  expect(entries.get(b.id)).toEqual(store.entries(b.id));

  const links = store.linksByTaskIds([a.id, b.id, a.id]);
  expect(links.get(a.id)).toEqual(store.links(a.id));
  expect(links.get(b.id)).toEqual(store.links(b.id));

  const labels = store.labelsByTaskIds([a.id, b.id, a.id]);
  expect(labels.get(a.id)).toEqual(store.labels(a.id));
  expect(labels.get(b.id)).toBeUndefined();
});
