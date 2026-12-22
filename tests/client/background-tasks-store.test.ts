import { afterEach, beforeEach, expect, test } from "bun:test";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { refetchBackgroundTasks, useBackgroundTasksStore } from "@/store/background-tasks";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { backgroundTask, resetBackgroundTasksStore, taskDetail } from "../helpers/subagent-client.js";

// A conversation's background tasks, read as its messages are: once, kept
// current by events, brought up to date after the stream was down by what
// changed after the last read. Each change of a task takes the next number
// of all tasks, so of two copies the one with the greater is the later: a
// read taken before an event, or Stop's answer arriving after the end's
// event, never puts a task back. Each test names its own thread: reads on
// their way are module state.

const state = () => useBackgroundTasksStore.getState();
const held = (threadId: string) => state().byThread.get(threadId)?.map((t) => `${t.id}:${t.status}`) ?? null;
const task = (id: string, parentThreadId: string, over: Partial<BackgroundTaskDto> = {}) =>
  backgroundTask({ id, parentThreadId, childThreadId: `thr_child_${id}`, title: `Job ${id}`, ...over });
/** A done task that ended at 09:MM. */
const ended = (id: string, threadId: string, minute: number, over: Partial<BackgroundTaskDto> = {}) =>
  task(id, threadId, { status: "finished", finishedAt: `2026-10-18T09:${String(minute).padStart(2, "0")}:00.000Z`, ...over });
beforeEach(async () => {
  // A read another file left failed is read again by a reconnect: read them
  // now, so a test here sees its own conversations alone. A task's own read
  // (one older than its conversation's pages) is answered as a task, or it
  // stays unread and joins the next reconnect.
  const drain = mockFetch(({ url }) => {
    const detail = /\/api\/agents\/tasks\/([^/]+)$/.exec(new URL(url, "http://x").pathname);
    return jsonResponse(detail ? taskDetail(task(decodeURIComponent(detail[1]!), "thr_drained")) : { tasks: [] });
  });
  await refetchBackgroundTasks();
  drain.length = 0;
  resetBackgroundTasksStore();
});
afterEach(resetBackgroundTasksStore);

test("a read keeps a task's later copy: an event heard while the first read was on its way that the read already passes changes nothing", async () => {
  const answer = Promise.withResolvers<Response>();
  mockFetch(() => answer.promise);
  const loading = state().load("thr_b2");
  state().apply(task("t1", "thr_b2", { seq: 2 }));
  answer.resolve(jsonResponse({ tasks: [ended("t1", "thr_b2", 3, { seq: 6 })], olderDone: null, seq: 6 }));
  await loading;
  expect(held("thr_b2")).toEqual(["t1:finished"]);
});

test("backgroundTaskChanged lands in the store", async () => {
  const { attachSnapshotSseListeners } = await import("@/lib/snapshot-sse-listeners");
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  useBackgroundTasksStore.setState({ byThread: new Map([["thr_g", []]]) });
  source.dispatchEvent(new MessageEvent("backgroundTaskChanged", { data: JSON.stringify({ task: task("t1", "thr_g") }) }));
  expect(held("thr_g")).toEqual(["t1:running"]);
});

test("a reconnect during a conversation's first read reads what changed after it once it has answered", async () => {
  const first = Promise.withResolvers<Response>();
  const calls = mockFetch((_, index) => (index === 0 ? first.promise : jsonResponse({ tasks: [ended("t1", "thr_l", 5, { seq: 9 })], seq: 9 })));
  const loading = state().load("thr_l");
  const refetched = refetchBackgroundTasks();
  // Taken before the end the outage hid.
  first.resolve(jsonResponse({ tasks: [task("t1", "thr_l", { seq: 5 })], olderDone: null, seq: 5 }));
  await Promise.all([loading, refetched]);
  expect(calls.map((c) => c.url)).toStrictEqual(["/api/agents/threads/thr_l/tasks", "/api/agents/threads/thr_l/tasks?since=5"]);
  expect(held("thr_l")).toEqual(["t1:finished"]);
});

test("older done ones come a page at a time after those held; a failed page says why; a page leaves the number the first read reflects", async () => {
  const calls = mockFetch(({ url }, index) => {
    if (!url.includes("before=")) return jsonResponse({ tasks: [ended("t3", "thr_o", 3)], olderDone: "c3", seq: 20 });
    if (index === 1) return jsonResponse({ error: "Server restarting." }, 503);
    return jsonResponse({ tasks: [ended("t2", "thr_o", 2), ended("t1", "thr_o", 1, { status: "stopped" })], olderDone: null, seq: 30 });
  });
  await state().load("thr_o");
  expect(await state().loadOlder("thr_o")).toBe("Server restarting.");
  expect([held("thr_o"), state().pages.get("thr_o")]).toEqual([["t3:finished"], { olderDone: "c3", loadingOlder: false, seq: 20 }]);
  expect(await state().loadOlder("thr_o")).toBeNull();
  // Its number says nothing of the newer tasks: what changed after the first read is still read from 20.
  expect([held("thr_o"), state().pages.get("thr_o")]).toEqual([["t3:finished", "t2:finished", "t1:stopped"], { olderDone: null, loadingOlder: false, seq: 20 }]);
  expect(calls.map((c) => c.url)).toStrictEqual([
    "/api/agents/threads/thr_o/tasks",
    "/api/agents/threads/thr_o/tasks?before=c3",
    "/api/agents/threads/thr_o/tasks?before=c3"
  ]);
});

test("a running command's last line is kept as it comes, and goes when the command ends", () => {
  const cmd = task("task_cmd", "thr_live", { kind: "command", childThreadId: null, command: "make e2e", outputPath: "/out/x.log" });
  useBackgroundTasksStore.setState({ byThread: new Map([["thr_live", [cmd]]]) });
  state().applyOutput({ taskId: "task_cmd", parentThreadId: "thr_live", lastLine: "ok 12 - retries", bytes: 2048, lines: 40 });
  expect(state().liveLines.get("task_cmd")).toEqual({ lastLine: "ok 12 - retries", bytes: 2048, lines: 40 });
  state().apply({ ...cmd, status: "finished", exitCode: 0, seq: 9, finishedAt: "2026-10-18T09:05:00.000Z" });
  expect(state().liveLines.has("task_cmd")).toBe(false);
});
