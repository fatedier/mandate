import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import type { ThreadDot } from "../src/shared/thread-dot.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function setup(prefix: string) {
  env = freshStoresEnv(prefix);
  const dots = new Map<string, ThreadDot>();
  const events: Array<[string, unknown]> = [];
  let now = Date.parse("2026-11-09T09:00:00.000Z");
  const service = new TaskBoardService({
    db: env.store.db, agentStore: env.agentStore,
    sse: { emit: (event: string, data: unknown) => { events.push([event, data]); } } as never,
    threadDots: () => dots, now: () => now
  });
  return { env, service, dots, events, advance: (ms: number) => { now += ms; } };
}

function reply(env: StoresEnv, threadId: string, text: string) {
  env.agentStore.appendMessage({ threadId, role: "assistant", source: "self", content: { type: "assistant", text } });
}

test("a thread row is its dot and its latest reply's first line; a thread gone is left out", () => {
  const { env, service, dots } = setup("md-tbv-rows-");
  const live = env.agentStore.createManagerThread("Pantry page data source");
  const old = env.agentStore.createManagerThread("Old thread");
  const task = service.create({ title: "Prices from one source" }, "owner");
  service.link(task.id, live.id);
  service.link(task.id, old.id);
  reply(env, live.id, "## Comparing **three** grocery lists\n\nFoodList covers 90%.");
  dots.set(live.id, "working");
  env.agentStore.archiveThread?.(old.id);
  // A link to a thread id that no longer exists.
  env.store.db.prepare("insert into task_board_threads (task_id, thread_id, linked_at) values (?, 'thr_gone', '2026-11-01T00:00:00.000Z')").run(task.id);
  const rows = service.detail(task.id)!.threads;
  expect(rows.map((r) => r.threadId)).toEqual([live.id, old.id]);
  expect(rows[0]).toMatchObject({ title: "Pantry page data source", dot: "working", archived: false, lastReply: "Comparing three grocery lists" });
  expect(rows[0]!.lastReplyAt).not.toBe(null);
  expect(rows[1]).toMatchObject({ dot: "idle", lastReply: null });
});

test("a linked thread's turn end sends its tasks again", () => {
  const { env, service, events } = setup("md-tbv-changed-");
  const thread = env.agentStore.createManagerThread("t");
  const task = service.create({ title: "x" }, "owner");
  service.link(task.id, thread.id);
  events.length = 0;
  reply(env, thread.id, "Done for now.");
  service.threadChanged(thread.id);
  expect(events.map(([event]) => event)).toEqual(["taskBoardTaskUpdated"]);
  expect((events[0]![1] as { task: { threads: Array<{ lastReply: string }> } }).task.threads[0]!.lastReply).toBe("Done for now.");
  events.length = 0;
  service.threadChanged("thr_unlinked");
  expect(events).toEqual([]);
});

test("list memoizes workRanIn per linked thread set and skips tasks with no linked threads", () => {
  env = freshStoresEnv("md-tbv-workran-");
  const calls: string[][] = [];
  const service = new TaskBoardService({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: { emit: () => {} } as never,
    threadDots: () => new Map<string, ThreadDot>(),
    workRanIn: (threadIds) => {
      calls.push([...threadIds]);
      return ["mandate"];
    }
  });
  const t1 = env.agentStore.createManagerThread("Shared thread 1");
  const t2 = env.agentStore.createManagerThread("Shared thread 2");
  const unlinked = service.create({ title: "No thread" }, "owner");
  const first = service.create({ title: "Uses t1 + t2" }, "owner");
  const second = service.create({ title: "Uses t2 + t1" }, "owner");
  service.link(first.id, t1.id);
  service.link(first.id, t2.id);
  service.link(second.id, t2.id);
  service.link(second.id, t1.id);

  calls.length = 0;
  const listed = service.list();
  expect(listed).toHaveLength(3);
  expect(listed.find((t) => t.id === unlinked.id)?.labels).toEqual([]);
  expect(listed.find((t) => t.id === first.id)?.labels).toEqual([{ name: "mandate", by: "auto" }]);
  expect(listed.find((t) => t.id === second.id)?.labels).toEqual([{ name: "mandate", by: "auto" }]);
  expect(calls).toHaveLength(1);
});
