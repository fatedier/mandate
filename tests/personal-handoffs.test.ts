import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { AgentUserMessageQueue } from "../src/server/modules/agent/user-message-queue.js";
import { HandoffService } from "../src/server/modules/personal/handoff-service.js";
import type { PersonalHandoffDto } from "../src/shared/api/personal-agent.js";
import type { StopVerdict, ThreadStop } from "../src/shared/thread-dot.js";
import { type ThreadNotice } from "../src/shared/thread-notice.js";
import type { UpwardRoute } from "../src/server/modules/agent/upward-inbox.js";
import { allMessages } from "./helpers/thread-messages.js";
let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function setup(opts: {
  recordNotice?: (personalThreadId: string, notice: ThreadNotice, lastReply: string | null, route: UpwardRoute) => () => void;
  stopVerdict?: (threadId: string) => Promise<StopVerdict | null> | null;
  later?: (who: string, step: () => void) => void;
  notify?: (personalThreadId: string, notice: ThreadNotice, lastReply: string | null, route: UpwardRoute) => void;
  tasksOf?: (threadId: string) => Array<{ id: string; title: string }>;
  ownerInThread?: (threadId: string) => boolean;
} = {}) {
  env = freshStoresEnv("md-global-handoffs-");
  const busy = new Set<string>();
  const wakes: Array<{ threadId: string; trigger: string | null }> = [];
  const events: PersonalHandoffDto[] = [];
  const stops = new Map<string, ThreadStop>();
  const notices: Array<{ personalThreadId: string; notice: ThreadNotice; lastReply: string | null; route: UpwardRoute }> = [];
  let service!: HandoffService;
  const state = { refuseWake: false };
  const queue = new AgentUserMessageQueue({
    agentStore: env.agentStore,
    wakeScheduler: {
      wake: (threadId, _reason, trigger) => {
        if (state.refuseWake) throw new Error("wake refused");
        wakes.push({ threadId, trigger });
        return `wake-${wakes.length}`;
      },
      isThreadBusy: (threadId) => busy.has(threadId)
    },
    onMessageAppended: (threadId, message) => service.noteAppended(threadId, message)
  });
  service = new HandoffService({
    db: env.store.db,
    agentStore: env.agentStore,
    workersStore: env.workers,
    queue,
    emit: (handoff) => events.push(handoff),
    stopOf: (threadId) => stops.get(threadId) ?? null,
    agentName: () => "Atlas",
    notify: opts.notify ?? ((personalThreadId, notice, lastReply, route) => notices.push({ personalThreadId, notice, lastReply, route })),
    ...(opts.recordNotice ? { recordNotice: opts.recordNotice } : {}),
    ...(opts.stopVerdict ? { stopVerdict: opts.stopVerdict } : {}),
    ...(opts.later ? { later: opts.later } : {}),
    ...(opts.tasksOf ? { tasksOf: opts.tasksOf } : {}),
    ...(opts.ownerInThread ? { ownerInThread: opts.ownerInThread } : {})
  });
  const personal = env.agentStore.getOrCreatePersonalThread();
  const projectId = seedProject(env.projects, { name: "m", workingDir: "/tmp/m", tmuxSessionName: "m" });
  const release = env.agentStore.createManagerThread("Docs overhaul");
  const workerId = seedWorker(env.workers, projectId, { name: "release", ownerThreadId: release.id });
  /** A turn of `threadId` that answered `text` (or nothing) and ended; then
   *  the thread is `stop` (null: still working) and the runtime says it settled. */
  const runWake = (threadId: string, text: string | null, stop: ThreadStop | null, trigger: string | null = null) => {
    const wake = env!.agentStore.createWake({ threadId, reason: "user", triggerMessageId: trigger });
    if (text !== null) env!.agentStore.appendMessage({ threadId, role: "assistant", source: "self", wakeId: wake.id, content: { type: "assistant", text, toolCalls: [] } });
    env!.agentStore.finishWake(wake.id, "finished", null);
    if (stop) stops.set(threadId, stop); else stops.delete(threadId);
    service.noteSettled(threadId);
    return wake.id;
  };
  return Object.assign(state, { env, busy, wakes, events, queue, service, personal, release, workerId, runWake, stops, notices });
}

/** A message sent to the release thread. */
function sendToThreadForTest(s: ReturnType<typeof setup>, text: string) {
  return [s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text, spoken: false })] as const;
}

test("a send whose message went in keeps its handoff even when marking it delivered was refused", () => {
  const s = setup();
  const prepare = s.env.store.db.prepare.bind(s.env.store.db);
  let refuse = true;
  s.env.store.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (!refuse || !/^update personal_handoffs set/.test(sql)) return statement;
    return { run: () => { throw new Error("database is locked"); } };
  }) as typeof prepare;
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text: "in", spoken: false })).toThrow("database is locked");
  s.env.agentStore.getOrCreateThread("worker", s.workerId);
  expect(() => s.service.sendToWorker({ personalThreadId: s.personal.id, workerId: s.workerId, text: "also in", spoken: false })).toThrow("database is locked");
  refuse = false;
  s.env.store.db.prepare = prepare;
  // Both messages are in their threads, and the agent still waits on both.
  expect(s.service.listOpenForContext(s.personal.id).map((w) => w.sent)).toEqual(["in", "also in"]);
});

test("a target archived while its turn ran ends the wait as archived, with what it had said", () => {
  const s = setup();
  const sent = s.service.sendToWorker({ personalThreadId: s.personal.id, workerId: s.workerId, text: "ship it", spoken: false });
  const workerThread = s.env.agentStore.getThreadByScope("worker", s.workerId)!;
  // Archived on a path with no hook, while its turn was still running.
  s.env.workers.archive(s.workerId);
  s.runWake(workerThread.id, "shipped", "stopped", allMessages(s.env.agentStore, workerThread.id)[0]!.id);
  expect(s.service.dto(sent.id)).toMatchObject({ state: "failed", stop: "archived", reason: "the worker was archived", reply: "shipped" });
  expect(s.notices.map((n) => [n.notice.stop, n.notice.reason, n.lastReply])).toStrictEqual([["archived", "the worker was archived", "shipped"]]);
});

test("a worker's turn ending is judged for the worker's own waits and for its thread's", () => {
  const s = setup();
  const [onThread] = sendToThreadForTest(s, "Fix the search timeout");
  const workerThread = s.env.agentStore.getOrCreateThread("worker", s.workerId);
  s.stops.set(s.release.id, "needs_you");
  s.service.noteSettled(workerThread.id);
  expect(s.service.dto(onThread.id)).toMatchObject({ state: "replied", stop: "needs_you" });
});

test("at start-up a wait whose target stopped while the server was down is told then; one still working stays open", () => {
  const s = setup();
  const [sent] = sendToThreadForTest(s, "Fix the search timeout");
  s.service.cleanupAtStartup();
  expect(s.service.dto(sent.id)).toMatchObject({ state: "delivered" });
  s.stops.set(s.release.id, "stopped");
  s.service.cleanupAtStartup();
  expect(s.service.dto(sent.id)).toMatchObject({ state: "replied", stop: "stopped" });
  expect(s.notices.length).toBe(1);
});

// The agent answers a question the thread's manager asked the user, for them:
// it names the question, so the manager reads the answer as one and only that
// question closes.
test("an answer the agent sends names the question it answers by its id, and closes only that one", () => {
  const s = setup();
  const ask = (id: string, question: string) => s.env.agentStore.appendMessage({
    threadId: s.release.id, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: `c_${id}`, toolName: "ask_user", result: { asked: true, questionId: id, question, options: [] } }
  });
  expect([s.service.asksNow(s.release.id), s.service.asksNow(undefined)]).toEqual([false, false]);
  ask("q_1", "Push the branch?\nIt is rebased on main.");
  ask("q_2", "Tag 3.21 too?");
  expect(s.service.asksNow(s.release.id)).toBe(true);
  // By its id, as a notice shows it.
  s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text: "\"Push it.\"", spoken: false, answers: "q_1" });
  const message = allMessages(s.env.agentStore, s.release.id).at(-1)!;
  expect(message.content).toMatchObject({ type: "text", text: "\"Push it.\"", metadata: { answers: [{ id: "q_1", question: "Push the branch?\nIt is rebased on main." }] }, relay: { by: "personal" } });
  expect(s.env.agentStore.openQuestions(s.release.id).map((q) => q.id)).toEqual(["q_2"]);
  // Without it the agent's words answer nothing.
  s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text: "Also look at the logs.", spoken: false });
  expect(s.env.agentStore.openQuestions(s.release.id).map((q) => q.id)).toEqual(["q_2"]);
  // The question's words are not its id.
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text: "Yes.", spoken: false, answers: "Tag 3.21 too?" }))
    .toThrow('Not an open question of that thread: "Tag 3.21 too?". Open there now: q_2 "Tag 3.21 too?".');
  s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text: "\"Tag it.\"", spoken: false, answers: "q_2" });
  expect(allMessages(s.env.agentStore, s.release.id).at(-1)!.content).toMatchObject({ metadata: { answers: [{ id: "q_2", question: "Tag 3.21 too?" }] } });
  expect(s.env.agentStore.openQuestions(s.release.id)).toEqual([]);
});

test("an answer to a question the thread does not have open is refused, with what is open there, and nothing is sent or opened", () => {
  const s = setup();
  const ask = (id: string, question: string) => s.env.agentStore.appendMessage({
    threadId: s.release.id, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: `c_${id}`, toolName: "ask_user", result: { asked: true, questionId: id, question, options: [] } }
  });
  ask("q_2", "Tag 3.21 too?");
  ask("q_3", "Push the branch?\nIt is rebased on main.");
  const before = s.env.agentStore.listOpenManagerThreads().length;
  // Only the first line of a longer question; the error names each open one by its id.
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text: "Yes.", spoken: false, answers: "Push the branch?" }))
    .toThrow('Not an open question of that thread: "Push the branch?". Open there now: q_2 "Tag 3.21 too?", q_3 "Push the branch? It is rebased on main.".');
  // An id that is not open there, such as one of the agent's own questions.
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text: "Yes.", spoken: false, answers: "q_9" }))
    .toThrow('Not an open question of that thread: "q_9". Open there now: q_2 "Tag 3.21 too?", q_3 "Push the branch? It is rebased on main.".');
  // A new thread has asked nothing.
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, newThreadTitle: "Search timeout", text: "Yes.", spoken: false, answers: "Push the branch?" }))
    .toThrow('Not an open question of that thread: "Push the branch?". It has no open question now.');
  expect(allMessages(s.env.agentStore, s.release.id).filter((m) => m.role === "user")).toEqual([]);
  expect(s.env.agentStore.listOpenManagerThreads().length).toBe(before);
  // No handoff was recorded either.
  expect(s.events).toStrictEqual([]);
});

// The target went away between the agent choosing it and sending.
test("a send names exactly one of a thread and a title; a thread that is gone, or a bad title, is refused with nothing made", () => {
  const s = setup();
  const before = s.env.agentStore.listOpenManagerThreads().length;
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, text: "x", spoken: false })).toThrow(/exactly one/);
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, newThreadTitle: "t", text: "x", spoken: false })).toThrow(/exactly one/);
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, newThreadTitle: "a b ".repeat(30), text: "x", spoken: false })).toThrow(/1-80 characters/);
  expect(s.env.agentStore.listOpenManagerThreads().length).toBe(before);
  s.env.agentStore.archiveThread(s.release.id);
  expect(() => s.service.sendToThread({ personalThreadId: s.personal.id, threadId: s.release.id, text: "x", spoken: false })).toThrow(/thread not found/);
  expect(s.env.agentStore.listOpenManagerThreads().length).toBe(before - 1);
  expect(s.events).toStrictEqual([]);
  expect(allMessages(s.env.agentStore, s.release.id)).toEqual([]);
});

test("a wait on a worker targets its own chat; an unknown worker, an archived one, a missing thread, or two targets at once are refused", () => {
  const s = setup();
  const workerThread = s.env.agentStore.getOrCreateThread("worker", s.workerId);
  const armed = s.service.awaitStop({ personalThreadId: s.personal.id, workerId: s.workerId });
  expect("handoff" in armed && armed.handoff).toMatchObject({ kind: "worker", state: "waiting", workerId: s.workerId, threadId: workerThread.id });
  expect(() => s.service.awaitStop({ personalThreadId: s.personal.id, threadId: s.release.id, workerId: s.workerId })).toThrow(/exactly one/);
  expect(() => s.service.awaitStop({ personalThreadId: s.personal.id })).toThrow(/exactly one/);
  expect(() => s.service.awaitStop({ personalThreadId: s.personal.id, workerId: "wkr_missing" })).toThrow(/worker not found/);
  expect(() => s.service.awaitStop({ personalThreadId: s.personal.id, threadId: "thr_missing" })).toThrow(/thread not found/);
  // A worker that has never had a turn has no chat to wait on.
  const projectId = seedProject(s.env.projects, { name: "n", workingDir: "/tmp/n", tmuxSessionName: "n" });
  const fresh = seedWorker(s.env.workers, projectId, { name: "docs", ownerThreadId: s.release.id });
  expect(() => s.service.awaitStop({ personalThreadId: s.personal.id, workerId: fresh })).toThrow(/no chat yet/);
  s.env.workers.archive(s.workerId);
  expect(() => s.service.awaitStop({ personalThreadId: s.personal.id, workerId: s.workerId })).toThrow(/archived/);
});



const settle = () => new Promise((r) => setTimeout(r, 0));

test("work that resumes during the wait sends no stopped notice; the next stop sends one", async () => {
  const first = Promise.withResolvers<StopVerdict | null>();
  let next: Promise<StopVerdict | null> = first.promise;
  const s = setup({ stopVerdict: () => next });
  const [sent] = sendToThreadForTest(s, "Pick the release date");
  s.runWake(s.release.id, "Checking the calendar.", "stopped");
  s.stops.delete(s.release.id);
  first.resolve("nothing");
  await settle();
  expect([s.notices, s.service.dto(sent.id)!.state]).toEqual([[], "delivered"]);
  next = Promise.resolve("result");
  s.runWake(s.release.id, "The 19th is booked.", "stopped");
  await settle();
  expect(s.notices.map((n) => [n.notice.stop, n.notice.verdict, n.lastReply])).toStrictEqual([["stopped", "result", "The 19th is booked."]]);
});

// What a thread says after it answered the agent's request is told quietly,
// a decision with a wake. A round the user drove with it directly is not
// told on its own: their direct chat is, once it went quiet (direct-chats).
const userSays = (s: ReturnType<typeof setup>, text: string) =>
  s.env.agentStore.appendMessage({ threadId: s.release.id, role: "user", source: "user", content: { type: "text", text } });
const latestSeq = (s: ReturnType<typeof setup>) => s.env.agentStore.latestReply(s.release.id)!.seq;
/** The quiet notices: of the user's own round, or of what came after a request was answered. */
const quiet = (s: ReturnType<typeof setup>) => s.notices.filter((n) => n.notice.direct || n.notice.after);
/** The agent's request to the release thread, answered and told of. */
function answeredRequest(s: ReturnType<typeof setup>) {
  sendToThreadForTest(s, "Draft the thinking override plan");
  s.runWake(s.release.id, "Plan drafted: [params plan](/canvas/cnv_qwertyAsdf1).", "stopped");
  expect(s.notices.map((n) => n.notice.stop)).toStrictEqual(["stopped"]);
}

test("nothing is told of a reply that leaves nothing, of a thread the agent sent nothing this week, or one archived", () => {
  const s = setup();
  // The user's round, and the agent never sent this thread a request.
  userSays(s, "Is the doc done?");
  s.runWake(s.release.id, "Done: two pages.", "stopped");
  s.service.noteVerdict(s.release.id, { replySeq: latestSeq(s), outcome: "result" });
  expect(s.notices).toStrictEqual([]);
  answeredRequest(s);
  s.runWake(s.release.id, "Also updated the index.", "stopped");
  s.service.noteVerdict(s.release.id, { replySeq: latestSeq(s), outcome: "nothing" });
  expect(quiet(s)).toEqual([]);
  // The agent's last request is over a week old.
  s.env.store.db.prepare("update personal_handoffs set created_at = ?").run(new Date(Date.now() - 8 * 86_400_000).toISOString());
  s.service.noteVerdict(s.release.id, { replySeq: latestSeq(s), outcome: "result" });
  expect(quiet(s)).toEqual([]);
  s.env.store.db.prepare("update personal_handoffs set created_at = ?").run(new Date().toISOString());
  // The conversation that sent it was put away.
  s.env.agentStore.archiveThread(s.personal.id);
  s.service.noteVerdict(s.release.id, { replySeq: latestSeq(s), outcome: "result" });
  expect(quiet(s)).toEqual([]);
  s.env.store.db.prepare("update agent_threads set archived_at = null where id = ?").run(s.personal.id);
  s.env.agentStore.archiveThread(s.release.id);
  s.service.noteVerdict(s.release.id, { replySeq: latestSeq(s), outcome: "result" });
  expect(quiet(s)).toEqual([]);
  // Back in the open, it would be told: the cases above stood alone.
  s.env.store.db.prepare("update agent_threads set archived_at = null where id = ?").run(s.release.id);
  s.service.noteVerdict(s.release.id, { replySeq: latestSeq(s), outcome: "result" });
  expect(quiet(s).length).toBe(1);
});

test("a wait without a message, still open, tells with its own notice: no quiet one", () => {
  let hold = false;
  const s = setup({ stopVerdict: () => (hold ? new Promise<StopVerdict | null>(() => {}) : null) });
  answeredRequest(s);
  hold = true;
  s.stops.delete(s.release.id);
  expect("handoff" in s.service.awaitStop({ personalThreadId: s.personal.id, threadId: s.release.id })).toBe(true);
  s.runWake(s.release.id, "One page now.", "stopped");
  s.service.noteVerdict(s.release.id, { replySeq: latestSeq(s), outcome: "result" });
  expect(quiet(s)).toEqual([]);
});


// A question notice names the task too.
test("a question on a thread linked to a task names the task", () => {
  let releaseId = "";
  const s = setup({ tasksOf: (threadId) => (threadId === releaseId ? [{ id: "tsk_docs", title: "Docs overhaul" }] : []) });
  releaseId = s.release.id;
  s.service.noteQuestion(s.release.id, { id: "q_1", question: "Which page first?", options: [] } as never);
  expect(s.notices.at(-1)!.notice).toMatchObject({ stop: "asked", tasks: [{ id: "tsk_docs", title: "Docs overhaul" }] });
});
