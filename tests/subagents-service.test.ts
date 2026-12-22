import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { createSubagentService } from "../src/server/runtime/subagents.js";
import type { PostWakeInfo } from "../src/server/modules/agent/wake-loop.js";
import type { BackgroundTaskDto } from "../src/shared/api-contracts.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { onCleanup } from "./helpers/cleanup.js";
import { waitUntil } from "./helpers/wait.js";
/** Its retry timers end with the test. */
const onCleanupService = (service: { dispose(): void }) => onCleanup(() => service.dispose());

// The service alone, its scheduler a fake: what a run's end records and who
// is told, for each way a child's wake ends. The real wakes are in
// tests/subagents-runtime.test.ts.

function scene(prefix: string, { childWakes = true, now }: { childWakes?: boolean; now?: () => Date } = {}) {
  const env = freshStoresEnv(prefix);
  const tasks = new BackgroundTaskStore(env.store.db);
  const woken: Array<[string, string]> = [];
  const canceled: string[] = [];
  // The wake the fake scheduler says runs a child, by its thread.
  const running = new Map<string, string>();
  const service = createSubagentService({
    db: env.store.db, tasks, agentStore: env.agentStore, workersStore: env.workers,
    sse: { emit: () => {} },
    wake: (threadId, reason) => {
      woken.push([threadId, reason]);
      return reason === "subagent-task" && !childWakes ? null : `wake_${woken.length}`;
    },
    cancelWake: (wakeId) => { canceled.push(wakeId); return { status: "running" }; },
    runningWakeOf: (threadId) => { const id = running.get(threadId); return id ? { id } : null; },
    ...(now ? { now } : {})
  });
  const start = (parentThreadId: string, title = "Find the retry call sites") =>
    service.start({ parentThreadId, title, task: `Do this: ${title}.` });
  /** The child's one wake as the scheduler leaves it, then its end step. */
  const childWake = (task: BackgroundTaskDto, status: PostWakeInfo["status"], write: (wakeId: string) => void = () => {}, errorMessage: string | null = null) => {
    const wake = env.agentStore.createWake({ threadId: task.childThreadId!, reason: "subagent-task", triggerMessageId: null });
    write(wake.id);
    env.agentStore.finishWake(wake.id, status, errorMessage);
    service.onChildWakeEnded(task.childThreadId!, { wakeId: wake.id, status });
    return wake.id;
  };
  const say = (task: BackgroundTaskDto, wakeId: string, text: string) =>
    env.agentStore.appendMessage({ threadId: task.childThreadId!, role: "assistant", source: "self", wakeId, content: { type: "assistant", text } });
  const mail = (threadId: string) =>
    (env.store.db.prepare("select content from agent_mailbox where thread_id = ? and source = 'subagent-result' order by rowid").all(threadId) as Array<{ content: string }>)
      .map((row) => JSON.parse(row.content) as { text: string; metadata: Record<string, unknown> });
  return { env, tasks, service, woken, canceled, running, start, childWake, say, mail };
}

test("after a restart each running subagent ends interrupted and its open conversation is told, then the queued start; an archived conversation hears nothing and starts nothing", () => {
  const s = scene("md-subagents-recover-");
  const parent = s.env.agentStore.createManagerThread("Release 0.72");
  const runs = Array.from({ length: 7 }, (_, i) => s.start(parent.id, `Job ${i + 1}`).task);
  const archived = s.env.agentStore.createManagerThread("Old release");
  const old = s.start(archived.id, "Old survey").task;
  s.env.agentStore.archiveThread(archived.id);
  const wokenBefore = s.woken.length;
  s.service.recoverAtStartup();
  expect(runs.map((t) => s.tasks.get(t.id)!.status)).toEqual([...Array<"interrupted">(6).fill("interrupted"), "running"]);
  expect(s.mail(parent.id).map((m) => [m.metadata.taskId, m.metadata.outcome])).toEqual(runs.slice(0, 6).map((t) => [t.id, "interrupted"]));
  expect(s.mail(parent.id)[0]!.text).toBe("[Subagent result] “Job 1”: was interrupted when Mandate restarted, before it finished. Start it again if you still need it.");
  // Every parent told first, then the queued one started in a slot that left.
  expect(s.woken.slice(wokenBefore)).toStrictEqual([
    ...Array.from({ length: 6 }, (): [string, string] => [parent.id, "subagent-result"]),
    [runs[6]!.childThreadId!, "subagent-task"]
  ]);
  expect(s.tasks.get(old.id)!.status).toBe("interrupted");
  expect(s.mail(archived.id)).toEqual([]);
});

test("an archive while a stop is on its way silences it: the run ends stopped by the archive, and nobody is told", () => {
  const s = scene("md-subagents-stop-then-archive-");
  const parent = s.env.agentStore.createManagerThread("Release 0.72");
  const task = s.start(parent.id, "Map the cache layer").task;
  s.running.set(task.childThreadId!, "wake_user");
  // The user's Stop, then the archive, before the wake has ended.
  expect(s.service.stop(task.id, "user")?.status).toBe("running");
  s.service.stopAllFor(parent.id);
  expect(s.canceled).toStrictEqual(["wake_user"]);
  s.childWake(task, "canceled");
  expect(s.tasks.get(task.id)).toMatchObject({ status: "stopped", stoppedBy: "archive" });
  expect(s.mail(parent.id)).toEqual([]);
  expect(s.woken.filter(([, reason]) => reason === "subagent-result")).toStrictEqual([]);
});

// An agent writing Mandate's database directly is normal: a write the
// database refuses past its busy timeout must not leave a run "running" for
// good, its parent never told. Here the scheduler is a fake that makes real
// wake rows, and the database is held by a second connection.
function busyScene(prefix: string, fail: { wakes?: Partial<Record<string, number>>; cancels?: number } = {}) {
  const env = freshStoresEnv(prefix);
  const tasks = new BackgroundTaskStore(env.store.db);
  const woken: Array<[string, string]> = [];
  const wakesToFail: Partial<Record<string, number>> = { ...fail.wakes };
  let cancelsToFail = fail.cancels ?? 0;
  // Threads the scheduler still holds (a wake being ended, its end retried).
  const busy = new Set<string>();
  const service = createSubagentService({
    db: env.store.db, tasks, agentStore: env.agentStore, workersStore: env.workers,
    sse: { emit: () => {} },
    wake: (threadId, reason) => {
      if ((wakesToFail[reason] ?? 0) > 0) {
        wakesToFail[reason]! -= 1;
        throw new Error("database is locked");
      }
      woken.push([threadId, reason]);
      return env.agentStore.createWake({ threadId, reason, triggerMessageId: null }).id;
    },
    cancelWake: () => {
      if (cancelsToFail > 0) { cancelsToFail -= 1; throw new Error("database is locked"); }
      return { status: "running" };
    },
    runningWakeOf: (threadId) => env.agentStore.getRunningWakeForThread(threadId),
    isThreadBusy: (threadId) => busy.has(threadId),
    retryDelaysMs: []
  });
  const mail = (threadId: string) =>
    (env.store.db.prepare("select content from agent_mailbox where thread_id = ? and source = 'subagent-result' order by rowid").all(threadId) as Array<{ content: string }>)
      .map((row) => JSON.parse(row.content) as { text: string; metadata: Record<string, unknown> });
  /** Another connection holds the database while `fn` runs, past a short busy timeout. */
  const whileHeld = (fn: () => void) => {
    env.store.db.exec("pragma busy_timeout = 50");
    const other = new Database(path.join(env.dir, "mandate.db"));
    other.exec("begin immediate");
    try { fn(); } finally {
      other.exec("rollback");
      other.close();
      env.store.db.exec("pragma busy_timeout = 5000");
    }
  };
  /** The child's wake ends as the scheduler leaves it, with a reply. */
  const finishChild = (task: BackgroundTaskDto, text = "Two call sites.") => {
    const wake = env.agentStore.getRunningWakeForThread(task.childThreadId!)!;
    env.agentStore.appendMessage({ threadId: task.childThreadId!, role: "assistant", source: "self", wakeId: wake.id, content: { type: "assistant", text } });
    env.agentStore.finishWake(wake.id, "finished", null);
    return wake.id;
  };
  const start = (parentThreadId: string) => service.start({ parentThreadId, title: "Find the retry call sites", task: "List them." }).task;
  return { env, tasks, service, woken, busy, mail, whileHeld, finishChild, start };
}

test("a run whose child wake could not be made is started again by a reconcile", () => {
  const s = busyScene("md-subagents-busy-start-", { wakes: { "subagent-task": 1 } });
  const parent = s.env.agentStore.createManagerThread("Release 0.72");
  const task = s.start(parent.id);
  expect([s.tasks.get(task.id)!.status, s.env.agentStore.getLatestWakeForThread(task.childThreadId!) === null]).toEqual(["running", true]);
  s.service.reconcile();
  expect(s.woken).toStrictEqual([[task.childThreadId!, "subagent-task"]]);
  expect(s.env.agentStore.getRunningWakeForThread(task.childThreadId!) !== null).toBe(true);
});

/** A run whose child's wake has finished, on a service that retries a
 *  refused end step after 5 ms and 5 ms; `refusedEnd` reports that end while
 *  another connection holds the database, so its end step is refused. */
function retryScene(prefix: string) {
  const env = freshStoresEnv(prefix);
  const tasks = new BackgroundTaskStore(env.store.db);
  const service = createSubagentService({
    db: env.store.db, tasks, agentStore: env.agentStore, workersStore: env.workers,
    sse: { emit: () => {} },
    wake: (threadId, reason) => env.agentStore.createWake({ threadId, reason, triggerMessageId: null }).id,
    cancelWake: () => ({ status: "running" }),
    runningWakeOf: (threadId) => env.agentStore.getRunningWakeForThread(threadId),
    retryDelaysMs: [5, 5]
  });
  const parent = env.agentStore.createManagerThread("Release 0.72");
  const { task } = service.start({ parentThreadId: parent.id, title: "Find the retry call sites", task: "List them." });
  const wake = env.agentStore.getRunningWakeForThread(task.childThreadId!)!;
  env.agentStore.finishWake(wake.id, "finished", null);
  const refusedEnd = () => {
    env.store.db.exec("pragma busy_timeout = 20");
    const other = new Database(path.join(env.dir, "mandate.db"));
    other.exec("begin immediate");
    service.onChildWakeEnded(task.childThreadId!, { wakeId: wake.id, status: "finished" });
    other.exec("rollback");
    other.close();
    env.store.db.exec("pragma busy_timeout = 5000");
  };
  return { service, status: () => tasks.get(task.id)!.status, refusedEnd };
}

test("a refused end step is tried again by itself after the delays it is given", async () => {
  const s = retryScene("md-subagents-busy-retry-");
  onCleanupService(s.service);
  s.refusedEnd();
  await waitUntil(() => s.status() === "finished", { label: "the end step tried again" });
});

test("a parent whose result another turn has read already is not woken again for it", () => {
  const s = busyScene("md-subagents-busy-read-", { wakes: { "subagent-result": 1 } });
  const parent = s.env.agentStore.createManagerThread("Release 0.72");
  const task = s.start(parent.id);
  const wakeId = s.finishChild(task);
  s.service.onChildWakeEnded(task.childThreadId!, { wakeId, status: "finished" });
  // A turn the user started read it meanwhile.
  const turn = s.env.agentStore.createWake({ threadId: parent.id, reason: "user", triggerMessageId: null });
  s.env.agentStore.drainMailboxToMessages(parent.id, turn.id);
  s.env.agentStore.finishWake(turn.id, "finished", null);
  s.service.reconcile();
  expect(s.woken.filter(([, reason]) => reason === "subagent-result")).toStrictEqual([]);
});
