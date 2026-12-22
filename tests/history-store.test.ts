import { expect, test } from "bun:test";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { seedWorker, seedProject } from "./helpers/fixtures.js";
import { historyEnv } from "./helpers/history-env.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";

test("search: the LIKE fallback is decided per scope, not once for both", () => {
  const env = historyEnv();
  const history = new AgentHistoryStore(env.store.db);
  // The worker rows carry `aturationtoken` as a whole token, so the FTS
  // prefix query `aturationtoken*` matches them. The manager's rows carry it
  // only inside `saturationtoken`, which no prefix query can reach -- but LIKE
  // can. So the project answers from FTS while the threads outside the
  // projects have to fall back on their own.
  for (let i = 0; i < 3; i += 1) {
    env.agentStore.appendMessage({
      threadId: env.thread.id, role: "user", source: "user",
      content: { type: "text", text: `aturationtoken in a worker thread ${i}` }
    });
    env.agentStore.appendMessage({
      threadId: env.caller.id, role: "user", source: "user",
      content: { type: "text", text: `saturationtoken in the manager's thread ${i}` }
    });
  }

  const result = history.search({
    callerThreadId: env.caller.id,
    projectId: env.projectId,
    query: "aturationtoken"
  });

  const scopes = result.threads.map((r) => r.kind).sort();
  expect(scopes).toEqual(["manager", "worker"]);
});

test("scope isolation: a worker cannot name a manager's thread", () => {
  const env = historyEnv();
  const history = new AgentHistoryStore(env.store.db);
  env.agentStore.appendMessage({
    threadId: env.caller.id, role: "user", source: "user",
    content: { type: "text", text: "manager thread filter probe" }
  });

  expect(() => history.search({
    callerThreadId: env.thread.id,
    query: "manager thread filter probe",
    threadId: env.caller.id
  })).toThrow(/thread_out_of_scope/);
});

// ---- The records lane: workers' task records, found by their words ----

/** Alpha (the env's project, its worker "Login" the caller's thread) plus
 *  workers with task records; records written a day apart, oldest first. */
function recordsEnv() {
  const env = historyEnv();
  let day = 0;
  const base = Date.now() - 30 * 86_400_000;
  const records = new WorkerRecordStore(env.store.db, () => new Date(base + 86_400_000 * day++).toISOString());
  const worker = (projectId: string, name: string, content: string) => {
    const workerId = seedWorker(env.workers, projectId, { name, tmuxWindowName: name });
    return { workerId, record: records.write({ workerId, projectId, content}).record };
  };
  const history = new AgentHistoryStore(env.store.db);
  const ids = (result: { records: Array<{ id: string }> }) => result.records.map((r) => r.id).sort();
  return { ...env, records, worker, history, ids };
}

test("a worker's search returns its project's records, archived workers' included, not its own", () => {
  const env = recordsEnv();
  const own = env.records.write({ workerId: env.workerId, projectId: env.projectId, content: "Login retry needle work"}).record;
  const done = env.worker(env.projectId, "export", "Export retry needle: shipped\nkept the retry needle in the queue");
  env.workers.archive(done.workerId);
  const beta = seedProject(env.projects, { name: "Beta", workingDir: "/beta", tmuxSessionName: "beta" });
  env.worker(beta, "billing", "Billing retry needle");
  const result = env.history.search({ callerThreadId: env.thread.id, query: "retry needle" });
  expect(result.records).toEqual([{
    id: done.record.id, worker: "export", project: "Alpha", updated: done.record.updatedAt.slice(0, 10),
    firstLine: "Export retry needle: shipped", lines: ["Export retry needle: shipped", "kept the retry needle in the queue"]
  }]);
  const withOwn = env.history.search({ callerThreadId: env.thread.id, query: "retry needle", includeOwnThread: true });
  expect(env.ids(withOwn)).toEqual([done.record.id, own.id].sort());
});

test("workerId narrows records to that worker; threadId skips the lane", () => {
  const env = recordsEnv();
  const a = env.worker(env.projectId, "export", "Export retry needle");
  env.worker(env.projectId, "import", "Import retry needle");
  expect(env.ids(env.history.search({ callerThreadId: env.caller.id, projectId: env.projectId, workerId: a.workerId, query: "retry needle" }))).toEqual([a.record.id]);
  expect(env.history.search({ callerThreadId: env.caller.id, projectId: env.projectId, threadId: env.thread.id, query: "retry needle" }).records).toEqual([]);
});

// The records lane is not held to the chats' rules.
test("an until older than the default window still finds records; the chats come back empty", () => {
  const env = recordsEnv();
  const at = new Date(Date.now() - 200 * 86_400_000).toISOString();
  const workerId = seedWorker(env.workers, env.projectId, { name: "old-work", tmuxWindowName: "old-work" });
  const record = new WorkerRecordStore(env.store.db, () => at).write({ workerId, projectId: env.projectId, content: "Migration needle from long ago"}).record;
  env.agentStore.appendMessage({ threadId: env.thread.id, role: "user", source: "user", content: { type: "text", text: "migration needle today" } });
  const until = new Date(Date.now() - 150 * 86_400_000).toISOString();
  const result = env.history.search({ callerThreadId: env.caller.id, projectId: env.projectId, query: "migration needle", timeRange: { until } });
  expect(env.ids(result)).toEqual([record.id]);
  expect(result.threads).toEqual([]);
  // Said, not left to read as "nothing was said".
  expect(result.chatsNotSearched).toBe("The until is before this time range's start, so no chats were searched: for older chats, pass preset \"projectLifetime\" or \"all\".");
  expect(env.history.search({ callerThreadId: env.caller.id, projectId: env.projectId, query: "migration needle" }).chatsNotSearched).toBeUndefined();
  // A range the caller set backwards is still refused.
  expect(() => env.history.search({ callerThreadId: env.caller.id, projectId: env.projectId, query: "migration needle", timeRange: { since: until, until: at } })).toThrow(/time_range_invalid/);
});

test("a manager naming a worker without a project searches that worker's project, chats and record", () => {
  const env = recordsEnv();
  const beta = seedProject(env.projects, { name: "Beta", workingDir: "/beta", tmuxSessionName: "beta" });
  const billing = env.worker(beta, "billing", "Billing retry needle");
  env.worker(beta, "invoices", "Invoices retry needle");
  const billingThread = env.agentStore.getOrCreateThread("worker", billing.workerId);
  env.agentStore.appendMessage({ threadId: billingThread.id, role: "user", source: "user", content: { type: "text", text: "retry needle in billing's chat" } });
  const result = env.history.search({ callerThreadId: env.caller.id, workerId: billing.workerId, query: "retry needle" });
  expect(result.project?.id).toBe(beta);
  expect(env.ids(result)).toEqual([billing.record.id]);
  expect(result.threads.map((r) => r.id)).toEqual([billingThread.id]);
  expect(result.chatsNotSearched).toBeUndefined();
  expect(() => env.history.search({ callerThreadId: env.caller.id, workerId: "wkr_missing", query: "retry needle" })).toThrow(/worker_not_found/);
});

test("narrowing to an archived worker finds its record without includeArchived; its chats stay out", () => {
  const env = recordsEnv();
  const done = env.worker(env.projectId, "export", "Export retry needle");
  const thread = env.agentStore.getOrCreateThread("worker", done.workerId);
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "retry needle in export's chat" } });
  env.workers.archive(done.workerId);
  const result = env.history.search({ callerThreadId: env.caller.id, projectId: env.projectId, workerId: done.workerId, query: "retry needle" });
  expect(env.ids(result)).toEqual([done.record.id]);
  expect(result.threads).toEqual([]);
  expect(result.chatsNotSearched).toBe("This worker is archived: its chats are searched with includeArchived: true.");
  const withArchived = env.history.search({ callerThreadId: env.caller.id, projectId: env.projectId, workerId: done.workerId, query: "retry needle", includeArchived: true });
  expect(withArchived.threads.map((r) => r.id)).toEqual([thread.id]);
  expect(withArchived.chatsNotSearched).toBeUndefined();
});
