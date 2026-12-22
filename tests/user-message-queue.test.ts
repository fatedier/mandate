import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { mountAgentsRoutes } from "../src/server/modules/agent/agents-api.js";
import { AgentUserMessageQueue } from "../src/server/modules/agent/user-message-queue.js";
import { SqliteQueuedUserMessageStore } from "../src/server/modules/agent/queued-user-message-store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import type { ScopeRuntime } from "../src/server/runtime/scope.js";
import { freshAgentEnv, freshStoresEnv, seedProject, seedWorker, withTempDataDir } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";
import { waitUntil } from "./helpers/wait.js";
import { onCleanup } from "./helpers/cleanup.js";
import { contentOf, stub } from "./helpers/typed.js";

test("agents API: DELETE queued message cancels a busy queued user message", async () => {
  const { agentStore } = freshAgentEnv("md-user-queue-route-");
  let busy = true;
  const queue = new AgentUserMessageQueue({
    agentStore,
    wakeScheduler: {
      wake: () => "wake-1",
      isThreadBusy: () => busy
    }
  });
  const app = new Hono();
  mountAgentsRoutes(app, {
    agentStore,
    wakeScheduler: { wake: () => "wake-1" },
    userMessageQueue: queue,
    scopes: { worker: stub<ScopeRuntime>({ verifyScopeId: () => "worker not found" }) }
  });

  const thread = agentStore.createManagerThread("Release");
  const post = await app.request(`/api/agents/threads/${thread.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "cancel me", clientRequestId: "local-route" })
  });
  expect(post.status).toBe(202);
  expect(await post.json()).toMatchObject({ queued: true, messageId: null });
  expect(queue.pendingCount(thread.id)).toBe(1);

  const del = await app.request(`/api/agents/threads/${thread.id}/queued-messages/local-route`, { method: "DELETE" });
  expect(del.status).toBe(200);
  expect(await del.json()).toEqual({ ok: true, removed: true });
  expect(queue.pendingCount(thread.id)).toBe(0);

  busy = false;
  expect(queue.flushIfIdle(thread.id)).toBe(null);
  expect(agentStore.getActiveMessages(thread.id)).toEqual([]);
});

function managerQueue(prefix: string, busy: () => boolean) {
  const env = freshAgentEnv(prefix);
  const changed: string[] = [];
  const settled: unknown[] = [];
  const queue = new AgentUserMessageQueue({
    agentStore: env.agentStore,
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: busy },
    onQueueChanged: (threadId) => changed.push(threadId),
    onQuestionSettled: (threadId, question, how) => settled.push([threadId, question, how])
  });
  const thread = env.agentStore.createManagerThread("Release");
  return { ...env, queue, thread, changed, settled };
}

test("what the user answered behind a running turn is reported until it lands, and the queue says when it changed", () => {
  let busy = true;
  const { agentStore, queue, thread, changed } = managerQueue("md-user-queue-answers-", () => busy);
  expect(queue.queuedAnswers(thread.id)).toEqual([]);
  queue.submitThreadUserMessage({ threadId: thread.id, content: "Push now", source: "user", clientRequestId: "local-1", answers: [{ id: "q_1", question: "Push?" }] });
  queue.submitThreadUserMessage({ threadId: thread.id, content: "And tag it.", source: "user", clientRequestId: "local-2" });
  // A typed one answers nothing.
  expect(queue.queuedAnswers(thread.id)).toEqual([{ answers: [{ id: "q_1", question: "Push?" }] }, { answers: [] }]);
  expect(changed).toStrictEqual([thread.id, thread.id]);
  // Taken back before it landed: no longer an answer.
  expect(queue.removeQueuedMessage(thread.id, "local-2")).toBe(true);
  expect(queue.queuedAnswers(thread.id)).toEqual([{ answers: [{ id: "q_1", question: "Push?" }] }]);
  expect(changed.length).toBe(3);
  // Removing nothing changes nothing.
  expect(queue.removeQueuedMessage(thread.id, "local-9")).toBe(false);
  expect(changed.length).toBe(3);
  busy = false;
  queue.flushIfIdle(thread.id);
  expect(queue.queuedAnswers(thread.id)).toEqual([]);
  expect(contentOf(agentStore.getActiveMessages(thread.id)[0]!, "text").metadata).toEqual({ answers: [{ id: "q_1", question: "Push?" }] });
  // Dropped with the queue: said so once more, and only when something was held.
  busy = true;
  queue.submitThreadUserMessage({ threadId: thread.id, content: "One more", source: "user" });
  expect(queue.clearThread(thread.id)).toBe(1);
  expect(changed.length).toBe(5);
  expect(queue.clearThread(thread.id)).toBe(0);
  expect(changed.length).toBe(5);
});

test("a message that waited behind a turn lands with the questions that stood when it was written; one taken in at once carries no such mark", () => {
  let busy = true;
  const { agentStore, queue, thread } = managerQueue("md-user-queue-waited-", () => busy);
  agentStore.setQueuedAnswers((id) => queue.queuedAnswers(id));
  const ask = (id: string, question: string) => agentStore.appendMessage({
    threadId: thread.id, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: `call_${id}`, toolName: "ask_user", result: { asked: true, questionId: id, question, options: [] } }
  });
  ask("q_1", "Rename the flag?");
  queue.submitThreadUserMessage({ threadId: thread.id, content: "Yes, rename it.", source: "user" });
  // A worker's reply held the same way is nobody's answer and carries nothing.
  queue.submitThreadUserMessage({ threadId: thread.id, content: "Reply from a worker", source: "worker-message" });
  ask("q_2", "Push to main now?");
  expect(queue.queuedAnswers(thread.id)).toEqual([{ answers: [] }]);
  const landed = queue.flushQueuedIntoThread(thread.id).map((m) => contentOf(m, "text"));
  // It lands after the second question, answering neither, and says which was asked since.
  expect(landed).toEqual([
    { type: "text", text: "Yes, rename it.", clientRequestId: expect.any(String), metadata: { openWhenWritten: ["q_1"], writtenBefore: [{ id: "q_2", question: "Push to main now?" }] }, arrivedAt: expect.any(String) },
    { type: "text", text: "Reply from a worker", arrivedAt: expect.any(String) }
  ]);
  expect(agentStore.openQuestions(thread.id).map((q) => q.id)).toEqual(["q_1", "q_2"]);
  busy = false;
  const now = queue.submitThreadUserMessage({ threadId: thread.id, content: "Not yet.", source: "user" });
  expect(contentOf(agentStore.getActiveMessages(thread.id).find((m) => m.id === now.messageId)!, "text")).toEqual({ type: "text", text: "Not yet." });
  expect(agentStore.openQuestions(thread.id).map((q) => q.id)).toEqual(["q_1", "q_2"]);
});

// Skipping a question: the user closes it without answering. Nobody is
// woken; the asker reads that it was skipped when it next looks.

function ask(store: AgentStore, threadId: string, id: string, question: string) {
  store.appendMessage({
    threadId, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: `call_${id}`, toolName: "ask_user", result: { asked: true, questionId: id, question, options: [] } }
  });
}

function skipScene(prefix: string, busy: boolean) {
  const env = freshAgentEnv(prefix);
  const store = env.agentStore;
  const events: string[] = [];
  const wakes: string[] = [];
  const changed: string[] = [];
  const settled: unknown[] = [];
  const queue = new AgentUserMessageQueue({
    agentStore: store,
    sse: { emit: (event) => { events.push(event); } },
    wakeScheduler: { wake: (threadId) => { wakes.push(threadId); return null; }, isThreadBusy: () => busy },
    onQueueChanged: (threadId) => { changed.push(threadId); },
    onQuestionSettled: (threadId, q, how) => { settled.push([threadId, q.id, how]); }
  });
  store.setQueuedAnswers((threadId) => queue.queuedAnswers(threadId));
  const t = store.createManagerThread("Release");
  ask(store, t.id, "q_1", "Push the branch?");
  ask(store, t.id, "q_2", "Tag the docs site\nwith the same version?");
  const open = (s: AgentStore = store) => s.openQuestions(t.id).map((q) => q.id);
  const question = (id: string) => store.openQuestions(t.id).find((q) => q.id === id)!;
  return { env, store, queue, t, events, wakes, changed, settled, open, question };
}

// The row waits for the turn's next step in the mailbox, which the runtime
// drains before each step (as it does a worker's note).
test("a question skipped while its asker's turn runs closes now: its row waits in the mailbox, starts no turn, and lands when the mailbox is drained", () => {
  const { env, store, queue, t, events, wakes, changed, settled, open, question } = skipScene("md-skip-busy-", true);
  const before = store.getActiveMessages(t.id).length;
  queue.skipQuestion(t.id, question("q_2"));
  expect(open()).toEqual(["q_1"]);
  expect(settled).toStrictEqual([[t.id, "q_2", { how: "skipped" }]]);
  expect(open(new AgentStore(env.store.db))).toEqual(["q_1"]);
  // Not a row yet, nothing appended, and the page is told what is open.
  expect(store.getActiveMessages(t.id).length).toBe(before);
  expect(events).toStrictEqual([]);
  expect(changed).toStrictEqual([t.id]);
  // It starts no turn of its own.
  expect(wakes).toStrictEqual([]);
  expect(store.queuedMailboxSources(t.id)).toEqual([]);
  const wake = store.createWake({ threadId: t.id, reason: "user", triggerMessageId: null });
  const [landed] = store.drainMailboxToMessages(t.id, wake.id);
  expect([landed!.source, (landed!.content as { text: string }).text]).toEqual(["question-skip", 'The user skipped your question "Tag the docs site with the same version?".']);
  expect(open()).toEqual(["q_1"]);
  expect(open(new AgentStore(env.store.db))).toEqual(["q_1"]);
});

// Sent to an idle thread: written, then its wake's row refused (another
// writer holding the database). The sender heard an error for a message that
// was in, and a resend wrote it twice; the thread was not woken for it. Now
// the sender hears it was sent, and the thread's follow-up, tried again,
// wakes on it.
function refusingQueue(agentStore: ReturnType<typeof freshAgentEnv>["agentStore"], opts: { retry: boolean; refuse: () => boolean }) {
  const wakes: Array<string | null> = [];
  const retried: string[] = [];
  const queue = new AgentUserMessageQueue({
    agentStore,
    sse: { emit: () => {} },
    wakeScheduler: {
      wake: (_t, _r, triggerMessageId) => {
        if (opts.refuse()) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        wakes.push(triggerMessageId);
        return "wake-1";
      },
      isThreadBusy: () => false,
      ...(opts.retry ? { retryFollowUp: (threadId: string) => { retried.push(threadId); } } : {})
    }
  });
  return { queue, wakes, retried };
}

test("AgentUserMessageQueue: with nobody to try its follow-up again, a send whose wake is refused fails as before", () => {
  const { agentStore } = freshAgentEnv("md-user-queue-send-refused-bare-");
  const thread = agentStore.createManagerThread("Release");
  const q = refusingQueue(agentStore, { retry: false, refuse: () => true });
  expect(() => q.queue.submitThreadUserMessage({ threadId: thread.id, content: "Push now", source: "user" })).toThrow("database is locked");
});

function persistedRowCount(db: ReturnType<typeof freshAgentEnv>["store"]["db"], threadId?: string): number {
  if (threadId) {
    return (db.prepare("select count(*) as n from agent_queued_user_messages where thread_id = ?").get(threadId) as { n: number }).n;
  }
  return (db.prepare("select count(*) as n from agent_queued_user_messages").get() as { n: number }).n;
}

test("AgentUserMessageQueue persistence: survives restart in FIFO order with metadata and attachments, then deletes atomically on flush", () => {
  const env = freshAgentEnv("md-user-queue-persist-");
  const { agentStore, store } = env;
  const thread = agentStore.createManagerThread("Release");
  ask(agentStore, thread.id, "q_1", "Ship today?");

  const queueBefore = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => true }
  });
  const first = queueBefore.submitThreadUserMessage({
    threadId: thread.id,
    content: "First queued",
    source: "user",
    clientRequestId: "req-1",
    attachments: [{ type: "image", id: "img-1", name: "shot.png", mediaType: "image/png", data: "iVBORw0KGgo=", sizeBytes: 8 }],
    mentions: [{ label: "Worker A", kind: "worker", id: "wk_1" }],
    pageQuotes: [{ path: "notes/release.md", text: "Remember tag" }]
  });
  const second = queueBefore.submitThreadUserMessage({
    threadId: thread.id,
    content: "Second answer",
    source: "user",
    clientRequestId: "req-2",
    answers: [{ id: "q_1", question: "Ship today?" }]
  });
  expect([first.queued, second.queued]).toEqual([true, true]);
  expect(persistedRowCount(store.db, thread.id)).toBe(2);

  // Simulate process restart: new queue instance hydrated from the same DB.
  const wakes: Array<{ threadId: string; reason: string; triggerMessageId: string | null }> = [];
  const queueAfter = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: {
      wake: (threadId, reason, triggerMessageId) => {
        wakes.push({ threadId, reason, triggerMessageId });
        return "wake-recovered";
      },
      isThreadBusy: () => false
    }
  });
  expect(queueAfter.pendingCount(thread.id)).toBe(2);
  expect(queueAfter.queuedAnswers(thread.id)).toEqual([
    { answers: [] },
    { answers: [{ id: "q_1", question: "Ship today?" }] }
  ]);

  queueAfter.recoverAtStartup();
  expect(queueAfter.pendingCount(thread.id)).toBe(0);
  expect(persistedRowCount(store.db, thread.id)).toBe(0);

  const landed = agentStore.getActiveMessages(thread.id).filter((m) => m.role === "user");
  expect(landed.length).toBe(2);
  const c1 = contentOf(landed[0]!, "text");
  const c2 = contentOf(landed[1]!, "text");
  expect(c1.text).toBe("First queued");
  expect(c1.clientRequestId).toBe("req-1");
  expect(c1.arrivedAt).toEqual(expect.any(String));
  expect(c1.attachments?.[0]?.id).toBe("img-1");
  expect(c1.metadata).toMatchObject({
    openWhenWritten: ["q_1"],
    mentions: [{ label: "Worker A", kind: "worker", id: "wk_1" }],
    pageQuotes: [{ path: "notes/release.md", text: "Remember tag" }]
  });
  expect(c2.text).toBe("Second answer");
  expect(c2.clientRequestId).toBe("req-2");
  expect(c2.metadata).toEqual({ answers: [{ id: "q_1", question: "Ship today?" }] });
  expect(wakes).toEqual([{ threadId: thread.id, reason: "user", triggerMessageId: landed[1]!.id }]);

  // A second restart sees nothing left and writes no duplicates.
  const queueSecondRestart = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-dup", isThreadBusy: () => false }
  });
  expect(queueSecondRestart.pendingCount(thread.id)).toBe(0);
  queueSecondRestart.recoverAtStartup();
  expect(agentStore.getActiveMessages(thread.id).filter((m) => m.role === "user").length).toBe(2);
});

test("AgentUserMessageQueue persistence: removeQueuedMessage and clearThread delete rows from SQLite", () => {
  const { agentStore, store } = freshAgentEnv("md-user-queue-persist-del-");
  const thread = agentStore.createManagerThread("Release");
  const queue = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => true }
  });
  queue.submitThreadUserMessage({ threadId: thread.id, content: "keep", source: "user", clientRequestId: "req-keep" });
  queue.submitThreadUserMessage({ threadId: thread.id, content: "cancel", source: "user", clientRequestId: "req-cancel" });
  expect(persistedRowCount(store.db, thread.id)).toBe(2);

  expect(queue.removeQueuedMessage(thread.id, "req-cancel")).toBe(true);
  expect(persistedRowCount(store.db, thread.id)).toBe(1);

  const hydrated = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => true }
  });
  expect(hydrated.pendingCount(thread.id)).toBe(1);

  expect(hydrated.clearThread(thread.id)).toBe(1);
  expect(persistedRowCount(store.db, thread.id)).toBe(0);

  const hydratedAfterClear = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => false }
  });
  expect(hydratedAfterClear.pendingCount(thread.id)).toBe(0);
});

test("AgentUserMessageQueue persistence: sideChat messages are not persisted so SideChatSendStore stays sole owner", () => {
  const { agentStore, store } = freshAgentEnv("md-user-queue-persist-sidechat-");
  const personal = agentStore.getOrCreatePersonalThread();
  const queue = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => true }
  });
  queue.submitThreadUserMessage({
    threadId: personal.id,
    content: "Summary from side chat",
    source: "user",
    clientRequestId: "side-req-1",
    sideChat: { note: "Quick check", summary: "Summary from side chat", file: "/tmp/side-chat.md" }
  });
  expect(queue.pendingCount(personal.id)).toBe(1);
  expect(persistedRowCount(store.db, personal.id)).toBe(0);
});

test("AgentUserMessageQueue persistence: rolls back row deletion when appendMessage fails inside transaction", () => {
  const { agentStore, store } = freshAgentEnv("md-user-queue-persist-rollback-");
  const thread = agentStore.createManagerThread("Release");
  const sqliteStore = new SqliteQueuedUserMessageStore(store.db);
  let busy = true;
  const queue = new AgentUserMessageQueue({
    agentStore,
    store: sqliteStore,
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => busy }
  });
  queue.submitThreadUserMessage({ threadId: thread.id, content: "Atomic note", source: "user", clientRequestId: "req-atomic" });
  expect(persistedRowCount(store.db, thread.id)).toBe(1);

  busy = false;
  const removeSpy = spyOn(sqliteStore, "removeById").mockImplementationOnce(() => {
    throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  });
  expect(() => queue.flushIfIdle(thread.id)).toThrow("database is locked");
  removeSpy.mockRestore();

  // Both appendMessage and removeById rolled back: zero messages written, row still persisted and queued.
  expect(agentStore.getActiveMessages(thread.id)).toEqual([]);
  expect(persistedRowCount(store.db, thread.id)).toBe(1);
  expect(queue.pendingCount(thread.id)).toBe(1);

  // Subsequent retry succeeds once and clears the row cleanly.
  expect(queue.flushIfIdle(thread.id)).toBe("wake-1");
  expect(agentStore.getActiveMessages(thread.id).length).toBe(1);
  expect(persistedRowCount(store.db, thread.id)).toBe(0);
  expect(queue.pendingCount(thread.id)).toBe(0);
});

test("AgentUserMessageQueue persistence: recoverAtStartup prunes archived/unrecoverable threads, skips busy threads, tolerates corrupt rows, and retries wake failures", () => {
  const { agentStore, store } = freshAgentEnv("md-user-queue-persist-recover-");
  const archived = agentStore.createManagerThread("Archived");
  const blocked = agentStore.createManagerThread("Blocked");
  const busyThread = agentStore.createManagerThread("Busy");
  const retryThread = agentStore.createManagerThread("RetryWake");

  const initial = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => true }
  });
  initial.submitThreadUserMessage({ threadId: archived.id, content: "drop archived", source: "user" });
  initial.submitThreadUserMessage({ threadId: blocked.id, content: "drop blocked", source: "user" });
  initial.submitThreadUserMessage({ threadId: busyThread.id, content: "wait for running wake", source: "user" });
  initial.submitThreadUserMessage({ threadId: retryThread.id, content: "retry my wake", source: "user" });

  // Inject a corrupt JSON row and an orphan thread row directly in SQLite.
  store.db.prepare(
    "insert into agent_queued_user_messages (thread_id, client_request_id, payload_json, created_at) values (?, null, ?, ?)"
  ).run("thr_missing", JSON.stringify({ content: "orphan", source: "user" }), new Date().toISOString());
  store.db.prepare(
    "insert into agent_queued_user_messages (thread_id, client_request_id, payload_json, created_at) values (?, null, ?, ?)"
  ).run(busyThread.id, "{not-valid-json", new Date().toISOString());

  agentStore.archiveThread(archived.id);

  const retried: string[] = [];
  const woken: string[] = [];
  const recovered = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: {
      wake: (threadId) => {
        if (threadId === retryThread.id) {
          throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        }
        woken.push(threadId);
        return "wake-ok";
      },
      isThreadBusy: (threadId) => threadId === busyThread.id,
      retryFollowUp: (threadId) => { retried.push(threadId); }
    }
  });

  recovered.recoverAtStartup((thread) => thread.id !== blocked.id);

  // Archived, blocked, and missing threads were pruned from memory and SQLite.
  expect(persistedRowCount(store.db, archived.id)).toBe(0);
  expect(persistedRowCount(store.db, blocked.id)).toBe(0);
  expect(persistedRowCount(store.db, "thr_missing")).toBe(0);
  expect(recovered.pendingCount(archived.id)).toBe(0);
  expect(recovered.pendingCount(blocked.id)).toBe(0);

  // Busy thread kept its valid queued message until its turn flushes it.
  expect(recovered.pendingCount(busyThread.id)).toBe(1);
  expect(agentStore.getActiveMessages(busyThread.id)).toEqual([]);

  // Retry thread landed its message, deleted its queued row, and scheduled retryFollowUp.
  expect(agentStore.getActiveMessages(retryThread.id).length).toBe(1);
  expect(persistedRowCount(store.db, retryThread.id)).toBe(0);
  expect(retried).toEqual([retryThread.id]);
  expect(woken).toEqual([]);
});

function persistedUnwokenCount(db: ReturnType<typeof freshAgentEnv>["store"]["db"], threadId?: string): number {
  if (threadId) {
    return (db.prepare("select count(*) as n from agent_unwoken_user_messages where thread_id = ?").get(threadId) as { n: number }).n;
  }
  return (db.prepare("select count(*) as n from agent_unwoken_user_messages").get() as { n: number }).n;
}

test("AgentUserMessageQueue persistence: crash after SQLITE_BUSY wake refusal still wakes on next restart without duplicating the message", () => {
  const { agentStore, store } = freshAgentEnv("md-user-queue-unwoken-crash-");
  const thread = agentStore.createManagerThread("Release");

  // 1. Message is queued while the thread is busy.
  const queue0 = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-0", isThreadBusy: () => true }
  });
  queue0.submitThreadUserMessage({ threadId: thread.id, content: "Do not drop me", source: "user", clientRequestId: "req-u1" });
  expect(persistedRowCount(store.db, thread.id)).toBe(1);
  expect(persistedUnwokenCount(store.db, thread.id)).toBe(0);

  // 2. Restart #1: dequeue + append commits, then wake() throws SQLITE_BUSY and process dies before retry runs.
  const retried: string[] = [];
  const queue1 = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: {
      wake: () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); },
      isThreadBusy: () => false,
      retryFollowUp: (threadId) => { retried.push(threadId); }
    }
  });
  queue1.recoverAtStartup();
  const landedAfterFirst = agentStore.getActiveMessages(thread.id);
  expect(landedAfterFirst.length).toBe(1);
  expect(persistedRowCount(store.db, thread.id)).toBe(0);
  expect(persistedUnwokenCount(store.db, thread.id)).toBe(1);
  expect(retried).toEqual([thread.id]);

  // 3. Restart #2: hydrates persisted wake intent, wakes ONCE on the exact already-written message without duplicating it.
  const wakes: Array<{ threadId: string; reason: string; triggerMessageId: string | null }> = [];
  const queue2 = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: {
      wake: (threadId, reason, triggerMessageId) => {
        wakes.push({ threadId, reason, triggerMessageId });
        return "wake-recovered-2";
      },
      isThreadBusy: () => false
    }
  });
  queue2.recoverAtStartup();
  expect(agentStore.getActiveMessages(thread.id).length).toBe(1);
  expect(wakes).toEqual([{ threadId: thread.id, reason: "user", triggerMessageId: landedAfterFirst[0]!.id }]);
  expect(persistedUnwokenCount(store.db, thread.id)).toBe(0);

  // 4. Stale unwoken guard: if a wake already started before crash (changing latestWakeId), restart clears it without duplicate wake.
  const sqliteStore = new SqliteQueuedUserMessageStore(store.db);
  sqliteStore.setUnwoken(thread.id, landedAfterFirst[0]!.id, null);
  const newWake = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: landedAfterFirst[0]!.id });
  agentStore.finishWake(newWake.id, "finished");
  const wakesAfterStale: string[] = [];
  const queue3 = new AgentUserMessageQueue({
    agentStore,
    store: sqliteStore,
    wakeScheduler: {
      wake: (threadId) => { wakesAfterStale.push(threadId); return "wake-dup"; },
      isThreadBusy: () => false
    }
  });
  queue3.recoverAtStartup();
  expect(wakesAfterStale).toEqual([]);
  expect(persistedUnwokenCount(store.db, thread.id)).toBe(0);
});

test("createAgentRuntime startup: flushes persisted queued user messages for idle threads and prunes archived workers", async () => {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-runtime-queue-recover-");
  const projectId = seedProject(env.projects, { name: "proj-q" });
  const archivedWorkerId = seedWorker(env.workers, projectId, { name: "archived-w", tmuxWindowName: "w-arch" });
  const archivedWorkerThread = env.agentStore.getOrCreateThread("worker", archivedWorkerId);
  const managerThread = env.agentStore.createManagerThread("Live manager");
  env.agentStore.ensureSystemMessage(managerThread.id, "You are a manager.");

  // Seed persisted queued rows as if left behind right before a server crash.
  const sqliteStore = new SqliteQueuedUserMessageStore(env.store.db);
  sqliteStore.enqueue(managerThread.id, {
    content: "Please continue after restart",
    attachments: [],
    source: "user",
    sourceThreadId: null,
    clientRequestId: "req-after-crash",
    relay: null,
    answers: [],
    control: null,
    mentions: [],
    pageQuotes: [],
    arrivedAt: new Date().toISOString()
  });
  sqliteStore.enqueue(archivedWorkerThread.id, {
    content: "Should be pruned",
    attachments: [],
    source: "user",
    sourceThreadId: null,
    clientRequestId: "req-archived-worker",
    relay: null,
    answers: [],
    control: null,
    mentions: [],
    pageQuotes: [],
    arrivedAt: new Date().toISOString()
  });
  env.workers.archive(archivedWorkerId);

  const mockModel = createMockLLM([{ text: "Recovered and handled." }]);
  const runtime = testAgentRuntime(env, { ready: Promise.resolve() });
  const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  deps.llmForThread = () => ({ model: mockModel as never });
  deps.beforeModelCallHook = undefined;
  onCleanup(() => { runtime.dispose(); data.restore(); });

  await waitUntil(() =>
    env.agentStore.getActiveMessages(managerThread.id).some((m) => m.role === "assistant")
  );

  // Manager thread received its persisted message and woke automatically.
  const managerTexts = env.agentStore.getActiveMessages(managerThread.id)
    .filter((m) => m.role === "user" && m.source === "user")
    .map((m) => contentOf(m, "text").text);
  expect(managerTexts).toEqual(["Please continue after restart"]);
  expect(persistedRowCount(env.store.db, managerThread.id)).toBe(0);

  // Archived worker's persisted row was pruned without writing or waking.
  expect(persistedRowCount(env.store.db, archivedWorkerThread.id)).toBe(0);
  expect(env.agentStore.getActiveMessages(archivedWorkerThread.id)).toEqual([]);
});

test("createAgentRuntime startup: preserves queued handoff behind an interrupted turn until preStepHook delivers it", async () => {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-runtime-handoff-recover-");
  const personal = env.agentStore.getOrCreatePersonalThread();
  const target = env.agentStore.createManagerThread("Target work");
  env.agentStore.ensureSystemMessage(personal.id, "You are personal.");
  env.agentStore.ensureSystemMessage(target.id, "You are target.");

  let releaseFirstTurn!: () => void;
  let firstTurnStarted!: () => void;
  const firstTurnGate = new Promise<void>((resolve) => { releaseFirstTurn = resolve; });
  const firstTurnEntered = new Promise<void>((resolve) => { firstTurnStarted = resolve; });
  const mockFirst = createMockLLM([{ text: "Original turn done." }]);

  const runtime1 = testAgentRuntime(env, { ready: Promise.resolve(), commandRunner: testShellRunner(tempDir("shell-h1-")) });
  const deps1 = (runtime1.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  deps1.llmForThread = () => ({
    model: {
      ...mockFirst,
      doStream: async (opts: Parameters<typeof mockFirst.doStream>[0]) => {
        firstTurnStarted();
        await new Promise<void>((resolve, reject) => {
          firstTurnGate.then(resolve);
          opts.abortSignal?.addEventListener("abort", () => reject(opts.abortSignal?.reason ?? new Error("aborted")), { once: true });
        });
        return mockFirst.doStream(opts);
      }
    } as never
  });
  deps1.beforeModelCallHook = undefined;

  // Start a turn on target so it is busy.
  runtime1.userMessageQueue.submitThreadUserMessage({ threadId: target.id, content: "Start long work", source: "user" });
  await firstTurnEntered;

  // Queue a personal handoff behind the running turn.
  const handoff = runtime1.handoffs.sendToThread({
    personalThreadId: personal.id,
    threadId: target.id,
    text: "Also check the cache TTL",
    spoken: false
  });
  expect(handoff.state).toBe("queued");
  expect(persistedRowCount(env.store.db, target.id)).toBe(1);

  // Simulate abrupt server restart while the turn is still running in SQLite.
  runtime1.dispose();
  releaseFirstTurn();
  const latestWake = env.agentStore.getLatestWakeForThread(target.id)!;
  env.store.db.prepare("update agent_wakes set status = 'running', finished_at = null, error_message = null where id = ?").run(latestWake.id);

  // Boot fresh runtime: recovery wake starts for target, handoff stays queued until preStepHook delivers it.
  let startSecond!: () => void;
  const mockSecond = createMockLLM([{ text: "Checked cache TTL and finished." }, { text: "Acknowledged." }]);
  const runtime2 = testAgentRuntime(env, {
    ready: new Promise<void>((resolve) => { startSecond = resolve; }),
    commandRunner: testShellRunner(tempDir("shell-h2-"))
  });
  const deps2 = (runtime2.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  deps2.llmForThread = () => ({ model: mockSecond as never });
  deps2.beforeModelCallHook = undefined;
  onCleanup(() => { runtime2.dispose(); data.restore(); });

  // Immediately after startup (before the recovery turn executes its step), handoff must NOT be failed.
  expect(runtime2.handoffs.dto(handoff.id)?.state).toBe("queued");

  startSecond();
  await waitUntil(() => runtime2.handoffs.dto(handoff.id)?.state === "replied", { label: "handoff completes after recovery" });
  const finished = runtime2.handoffs.dto(handoff.id)!;
  expect(finished.state).toBe("replied");
  expect(finished.reply).toContain("Checked cache TTL");
  expect(persistedRowCount(env.store.db, target.id)).toBe(0);
});

test("createAgentRuntime startup: preserves FIFO order across interleaved side-chat Sends and ordinary queued messages", async () => {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-runtime-sidechat-fifo-");
  const personal = env.agentStore.getOrCreatePersonalThread();
  env.agentStore.ensureSystemMessage(personal.id, "You are personal.");

  // Create two side chats via runtime1 while personal is busy.
  let firstTurnStarted!: () => void;
  const firstTurnEntered = new Promise<void>((resolve) => { firstTurnStarted = resolve; });
  const mockBlock = createMockLLM([{ text: "never reached" }]);
  const runtime1 = testAgentRuntime(env, { ready: Promise.resolve(), commandRunner: testShellRunner(tempDir("shell-sc1-")) });
  const deps1 = (runtime1.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  deps1.llmForThread = () => ({
    model: {
      ...mockBlock,
      doStream: async (opts: Parameters<typeof mockBlock.doStream>[0]) => {
        firstTurnStarted();
        await new Promise<void>((_resolve, reject) => {
          opts.abortSignal?.addEventListener("abort", () => reject(opts.abortSignal?.reason ?? new Error("aborted")), { once: true });
        });
        return mockBlock.doStream(opts);
      }
    } as never
  });
  deps1.beforeModelCallHook = undefined;

  const sc1 = runtime1.sideChats.open();
  const sc2 = runtime1.sideChats.open();
  runtime1.userMessageQueue.submitThreadUserMessage({ threadId: personal.id, content: "Initial busy request", source: "user" });
  await firstTurnEntered;

  // Queue in order: side-chat 1 -> ordinary correction 1 -> side-chat 2 -> ordinary correction 2.
  const r1 = await runtime1.sideChats.send(sc1.id, { summary: "Side chat 1", note: "Original side request" });
  expect("ok" in r1 && r1.ok).toBe(true);
  runtime1.userMessageQueue.submitThreadUserMessage({ threadId: personal.id, content: "Correction 1: skip step A", source: "user", clientRequestId: "corr-1" });
  const r2 = await runtime1.sideChats.send(sc2.id, { summary: "Side chat 2", note: "Second side request" });
  expect("ok" in r2 && r2.ok).toBe(true);
  runtime1.userMessageQueue.submitThreadUserMessage({ threadId: personal.id, content: "Correction 2: use branch B", source: "user", clientRequestId: "corr-2" });

  // Simulate restart with personal now idle (prior turn ended before flush).
  runtime1.dispose();
  const latestWake = env.agentStore.getLatestWakeForThread(personal.id)!;
  env.agentStore.finishWake(latestWake.id, "canceled", "Stopped by user.");

  const mockRecovered = createMockLLM([{ text: "Handled all four in order." }]);
  const runtime2 = testAgentRuntime(env, { ready: Promise.resolve(), commandRunner: testShellRunner(tempDir("shell-sc2-")) });
  const deps2 = (runtime2.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  deps2.llmForThread = () => ({ model: mockRecovered as never });
  deps2.beforeModelCallHook = undefined;
  onCleanup(() => { runtime2.dispose(); data.restore(); });

  await waitUntil(() => env.agentStore.getActiveMessages(personal.id).some((m) => m.role === "assistant"), { label: "recovered turn finishes" });
  const userMsgs = env.agentStore.getActiveMessages(personal.id)
    .filter((m) => m.role === "user" && m.source === "user")
    .slice(1); // skip "Initial busy request"
  expect(userMsgs.length).toBe(4);
  expect(contentOf(userMsgs[0]!, "text").sideChat?.summary).toBe("Side chat 1");
  expect(contentOf(userMsgs[1]!, "text").text).toBe("Correction 1: skip step A");
  expect(contentOf(userMsgs[2]!, "text").sideChat?.summary).toBe("Side chat 2");
  expect(contentOf(userMsgs[3]!, "text").text).toBe("Correction 2: use branch B");
  expect(persistedRowCount(env.store.db, personal.id)).toBe(0);
  await waitUntil(() => env.agentStore.getThreadById(sc1.id) === null && env.agentStore.getThreadById(sc2.id) === null, { label: "side chats cleaned up" });
});

test("AgentUserMessageQueue steer claim/release/commit: previews with side-effect-free landing metadata, locks against cancel, and preserves locks on partial persistence failure", () => {
  const { agentStore, store } = freshAgentEnv("md-user-queue-steer-");
  const thread = agentStore.createManagerThread("Release");
  const landingCalls: Array<{ source: string; control: string | null; previewed?: Record<string, unknown> | null }> = [];
  const emitted: Array<{ event: string; id?: string; queuedMessages?: Array<{ id: string; cancellable: boolean }> }> = [];
  let liveQuestions = ["Ship v2?"];
  const queue = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    sse: {
      emit: (event, payload) => {
        const record = payload as { message?: { id?: string }; queuedMessages?: Array<{ id: string; cancellable: boolean }> };
        emitted.push({ event, id: record?.message?.id, queuedMessages: record?.queuedMessages });
      }
    },
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => true },
    previewMetadataOnLanding: (_threadId, msg) =>
      msg.source === "user" && msg.control === null ? { questionsCleared: [...liveQuestions] } : null,
    metadataOnLanding: (_threadId, msg, previewed) => {
      landingCalls.push({ ...msg, previewed });
      if (previewed !== undefined) {
        return previewed;
      }
      return { questionsCleared: [...liveQuestions] };
    }
  });

  queue.submitThreadUserMessage({
    threadId: thread.id,
    content: "First steer",
    source: "user",
    clientRequestId: "steer-1"
  });
  queue.submitThreadUserMessage({
    threadId: thread.id,
    content: "Second steer",
    source: "user",
    clientRequestId: "steer-2"
  });
  expect(persistedRowCount(store.db, thread.id)).toBe(2);

  // 1. Claim creates synthetic previews with side-effect-free landing metadata (once per batch)
  //    without writing to SQLite or calling mutating metadataOnLanding.
  const claimed = queue.claimQueuedForSteer(thread.id);
  expect(claimed).not.toBeNull();
  expect(claimed!.items).toHaveLength(2);
  expect(claimed!.previews.map((m) => contentOf(m, "text").text)).toEqual(["First steer", "Second steer"]);
  expect(contentOf(claimed!.previews[0]!, "text").metadata).toMatchObject({ questionsCleared: ["Ship v2?"] });
  expect(contentOf(claimed!.previews[1]!, "text").metadata?.questionsCleared).toBeUndefined();
  expect(landingCalls).toEqual([]);
  expect(agentStore.getActiveMessages(thread.id)).toEqual([]);
  expect(persistedRowCount(store.db, thread.id)).toBe(2);

  // 2. While claimed, concurrent removeQueuedMessage cannot drop locked items, and a second claim sees nothing unlocked.
  expect(queue.removeQueuedMessage(thread.id, "steer-1")).toBe(false);
  expect(queue.claimQueuedForSteer(thread.id)).toBeNull();

  // 3. Releasing restores cancelability without writing anything.
  queue.releaseSteeredQueued(claimed!.items);
  expect(queue.removeQueuedMessage(thread.id, "steer-2")).toBe(true);
  expect(queue.pendingCount(thread.id)).toBe(1);
  expect(persistedRowCount(store.db, thread.id)).toBe(1);

  // 4. Transient persistence failure keeps remaining items locked until retry succeeds.
  const reclaimed = queue.claimQueuedForSteer(thread.id)!;
  expect(reclaimed.items).toHaveLength(1);
  // Stable per-item preview ID across re-claims, distinct from every other queued item.
  expect(reclaimed.previews[0]!.id).toBe(claimed!.previews[0]!.id);
  expect(claimed!.previews[0]!.id).not.toBe(claimed!.previews[1]!.id);
  queue.submitThreadUserMessage({
    threadId: thread.id,
    content: "Arrived during RPC",
    source: "user",
    clientRequestId: "steer-3"
  });
  const claimedThird = queue.claimQueuedForSteer(thread.id)!;
  expect(claimedThird.previews[0]!.id).not.toBe(reclaimed.previews[0]!.id);
  queue.releaseSteeredQueued(claimedThird.items);
  // Mutate liveQuestions after preview: commit must honor only the previewed question list.
  liveQuestions = ["Ship v2?", "New question added during RPC?"];
  const failOnce = spyOn(agentStore, "appendMessage").mockImplementationOnce(() => {
    throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  });
  const failedCommit = queue.commitSteeredQueued(thread.id, reclaimed.items);
  failOnce.mockRestore();
  expect(failedCommit.written).toEqual([]);
  expect(failedCommit.remaining).toEqual(reclaimed.items);
  // Locked item cannot be canceled or re-claimed while awaiting persistence retry.
  expect(queue.removeQueuedMessage(thread.id, "steer-1")).toBe(false);

  // 5. Retrying commit persists only the claimed item, honors exact previewed metadata, and leaves newer items untouched.
  const committed = queue.commitSteeredQueued(thread.id, failedCommit.remaining);
  expect(committed.remaining).toEqual([]);
  expect(committed.written).toHaveLength(1);
  expect(contentOf(committed.written[0]!, "text")).toMatchObject({
    text: "First steer",
    clientRequestId: "steer-1",
    metadata: { questionsCleared: ["Ship v2?"] }
  });
  expect(landingCalls).toHaveLength(2);
  expect(landingCalls[1]!.previewed).toEqual({ questionsCleared: ["Ship v2?"] });
  expect(emitted.filter((e) => e.event === "agentMessageAppended")).toEqual([
    { event: "agentMessageAppended", id: committed.written[0]!.id, queuedMessages: undefined }
  ]);
  const queueEvents = emitted.filter((e) => e.event === "agentQueuedMessagesChanged").map((e) => e.queuedMessages);
  // Enqueue, steer-claim lock (cancellable: false), steer-release unlock (cancellable: true), and cancel all broadcast.
  expect(queueEvents).toContainEqual([
    expect.objectContaining({ id: "steer-1", cancellable: false }),
    expect.objectContaining({ id: "steer-2", cancellable: false })
  ]);
  expect(queueEvents).toContainEqual([
    expect.objectContaining({ id: "steer-1", cancellable: true }),
    expect.objectContaining({ id: "steer-2", cancellable: true })
  ]);

  // Newer item stays queued and persisted in SQLite, untouched by committing the earlier batch.
  expect(queue.pendingCount(thread.id)).toBe(1);
  expect(persistedRowCount(store.db, thread.id)).toBe(1);
  expect(queue.removeQueuedMessage(thread.id, "steer-3")).toBe(true);
  expect(persistedRowCount(store.db, thread.id)).toBe(0);
  expect(emitted.at(-1)).toMatchObject({ event: "agentQueuedMessagesChanged", queuedMessages: [] });
});

test("AgentUserMessageQueue.listQueued & GET thread API expose user and side-chat queued items for reload hydration", async () => {
  const { agentStore, store } = freshAgentEnv("md-user-queue-list-");
  const personal = agentStore.getOrCreatePersonalThread();
  const queue = new AgentUserMessageQueue({
    agentStore,
    store: new SqliteQueuedUserMessageStore(store.db),
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: () => true }
  });
  queue.submitThreadUserMessage({
    threadId: personal.id,
    content: "[Side chat] full prompt wrapper",
    source: "user",
    clientRequestId: "side-chat-thr_s1",
    sideChat: { summary: "Summary text", note: "User note for Nova", file: "/tmp/side.md" }
  });
  queue.submitThreadUserMessage({
    threadId: personal.id,
    content: "Normal queued follow-up",
    source: "user",
    clientRequestId: "req-normal-1"
  });
  // Internal worker/relay messages are not exposed as user queued rows.
  queue.submitThreadUserMessage({
    threadId: personal.id,
    content: "Internal relay",
    source: "user",
    relay: { by: "personal", spoken: false, handoffId: "ho_1" }
  });

  const listed = queue.listQueued(personal.id);
  expect(listed).toEqual([
    {
      id: "side-chat-thr_s1",
      content: "User note for Nova",
      createdAt: expect.any(String),
      sideChat: true,
      cancellable: false
    },
    {
      id: "req-normal-1",
      content: "Normal queued follow-up",
      createdAt: expect.any(String),
      cancellable: true
    }
  ]);

  const app = new Hono();
  mountAgentsRoutes(app, {
    agentStore,
    wakeScheduler: { wake: () => "wake-1" },
    userMessageQueue: queue,
    scopes: { worker: stub<ScopeRuntime>({ verifyScopeId: () => "worker not found" }) }
  });
  const res = await app.request(`/api/agents/threads/${personal.id}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { queuedMessages?: unknown[] };
  expect(body.queuedMessages).toEqual(listed);

  // Side chat sends are already archived on the server and cannot be removed via DELETE.
  expect(queue.removeQueuedMessage(personal.id, "side-chat-thr_s1")).toBe(false);
  expect(queue.removeQueuedMessage(personal.id, "req-normal-1")).toBe(true);
  expect(queue.listQueued(personal.id).map((m) => m.id)).toEqual(["side-chat-thr_s1"]);

  // A user message submitted without clientRequestId still gets a stable correlation id
  // that survives landing so hydrated queued rows clear cleanly on SSE append.
  queue.submitThreadUserMessage({
    threadId: personal.id,
    content: "No client id",
    source: "user"
  });
  const afterNoId = queue.listQueued(personal.id);
  const generated = afterNoId.find((item) => item.content === "No client id");
  expect(generated).toBeDefined();
  expect(generated!.id).toMatch(/^queued_/);
  expect(generated!.cancellable).toBe(true);
  const landed = queue.flushQueuedIntoThread(personal.id);
  const landedNoId = landed.find((m) => contentOf(m, "text").text === "No client id");
  expect(landedNoId).toBeDefined();
  expect(contentOf(landedNoId!, "text").clientRequestId).toBe(generated!.id);
});
