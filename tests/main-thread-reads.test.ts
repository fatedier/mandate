import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { annotateCalls } from "../src/server/modules/activity/call-annotations.js";
import { threadStatusSnapshot } from "../src/server/modules/personal/thread-status.js";
import { freshStoresEnv, seedProject, seedWorker } from "./helpers/fixtures.js";
import { historyEnv } from "./helpers/history-env.js";
import { plansOf, preparedBy } from "./helpers/sql-watch.js";
// Every read here runs on the server's one thread, and the tables they read
// only grow: a few rows are wanted, and an index of their own finds them
// without reading every row: a walk of a large table holds the server's
// thread for as long as it takes.

test("the canvas list walks the updated_at index on metadata rows without touching canvas_document_bodies", () => {
  const env = freshStoresEnv("md-reads-canvases-");
  const plans = plansOf(env.store.db, /from canvas_documents c/, () => new CanvasStore(env.store.db, env.dir).listAll(50));
  expect(plans).toHaveLength(1);
  expect(plans[0]).toContain("idx_canvas_documents_updated");
  expect(plans[0]).not.toContain("TEMP B-TREE");
  expect(plans[0]).not.toContain("canvas_document_bodies");
});

/** The bytecode opcodes of the statements `run` prepares whose SQL matches. */
function opcodesOf(db: Database, match: RegExp, run: () => unknown): string[][] {
  return preparedBy(db, run).filter((sql) => match.test(sql)).map((sql) => (db.prepare(`explain ${sql}`).all() as Array<{ opcode: string }>).map((r) => r.opcode));
}

// A read's "is there more before / after" asks for one row near the window.
// Walking the thread from its first row instead read every row older than the
// search's time range first, which on a long thread holds the server for a
// noticeable time.
test("a history read looks for an earlier message from its window back, and for a later one from its window on", () => {
  const env = historyEnv();
  const rows = Array.from({ length: 7 }, (_, i) => env.agentStore.appendMessage({ threadId: env.thread.id, role: "user", source: "user", content: { type: "text", text: i === 3 ? "rollout notes" : `step ${i}` } }));
  const history = new AgentHistoryStore(env.store.db);
  const found = history.search({ callerThreadId: env.caller.id, projectId: env.projectId, query: "rollout", includeOwnThread: true });
  const at = { threadId: found.threads[0]!.id, seq: found.threads[0]!.hits.find((h) => h.messageId === rows[3]!.id)!.seq };
  let read: ReturnType<AgentHistoryStore["read"]> | null = null;
  const [before, after] = opcodesOf(env.store.db, /m\.seq [<>] \?[\s\S]*limit 1/, () => { read = history.read({ callerThreadId: env.caller.id, ...at, limitBefore: 1, limitAfter: 1 }); });
  expect([read!.hasMoreBefore, read!.hasMoreAfter]).toEqual([true, true]);
  // Backward from the window for the earlier one; forward for the later one.
  expect([before!.includes("Prev"), after!.includes("Next")]).toEqual([true, true]);
});

test("CanvasStore.getMetaById skips canvas_document_bodies", () => {
  const env = freshStoresEnv("md-reads-canvas-meta-");
  const store = new CanvasStore(env.store.db, env.dir);
  const thread = env.agentStore.createManagerThread("Meta test");
  const created = store.create({ title: "Report", scope: "manager", scopeId: null, threadId: thread.id });
  const plans = plansOf(env.store.db, /from canvas_documents c/, () => {
    const meta = store.getMetaById(created.id);
    expect(meta?.id).toBe(created.id);
    expect(meta?.filePath).toBe(created.filePath);
  });
  expect(plans).toHaveLength(1);
  expect(plans[0]).not.toContain("canvas_document_bodies");
});

test("Activity q prefix search uses the llm_calls primary key index and treats wildcards literally", () => {
  const env = freshStoresEnv("md-reads-llm-q-");
  for (const id of ["llm_alpha_1", "llm_alpha_2", "llm_alpha%x", "llm_beta_1"]) {
    env.store.startLlmCall({ id, purpose: "agent_wake_step", provider: "openai", model: "m" });
  }
  const plans = plansOf(env.store.db, /from llm_calls/, () => {
    const found = env.store.listLlmCallSummaries(10, { q: "llm_alpha" });
    expect(found.map((c) => c.id).sort()).toEqual(["llm_alpha%x", "llm_alpha_1", "llm_alpha_2"]);
  });
  expect(plans).toHaveLength(1);
  expect(plans[0]).toContain("sqlite_autoindex_llm_calls_1");
  expect(plans[0]).not.toContain("SCAN llm_calls");

  // `%` and `_` are literal characters, not SQL LIKE wildcards.
  expect(env.store.listLlmCallSummaries(10, { q: "llm_alpha%" }).map((c) => c.id)).toEqual(["llm_alpha%x"]);
  expect(env.store.listLlmCallSummaries(10, { q: "llm_alpha_1" }).map((c) => c.id)).toEqual(["llm_alpha_1"]);
});

test("annotateCalls with preloaded metadata avoids re-querying llm_calls", () => {
  const env = freshStoresEnv("md-reads-annotate-");
  const thread = env.agentStore.createManagerThread("Release check");
  env.store.startLlmCall({
    id: "llm_pre_1",
    purpose: "agent_wake_step",
    scopeType: "agent_thread",
    scopeId: thread.id,
    provider: "openai",
    providerName: "openai",
    model: "gpt-test",
    metadataJson: { threadScope: "manager", wakeId: "wake_1", wakeReason: "user" }
  });
  const { calls, preloaded } = env.store.listLlmCallSummariesWithAnnotationPreload(10, {});
  const sqls = preparedBy(env.store.db, () => {
    const annotated = annotateCalls(env.store.db, calls, { catalog: null, providers: {} }, preloaded);
    expect(annotated).toHaveLength(1);
    expect(annotated[0]!.ledger?.threadTitle).toBe("Release check");
    expect(annotated[0]!.ledger?.role).toBe("managers");
  });
  expect(sqls.some((sql) => /from llm_calls\b/i.test(sql))).toBe(false);
});

test("threadStatusSnapshot scales with bounded bulk queries instead of N+1 per thread/worker", () => {
  const env = freshStoresEnv("md-reads-status-bulk-");
  const projectId = seedProject(env.projects, { name: "App" });
  const workStore = new WorkItemStore(env.store.db);
  const planStore = new PlanStore(env.store.db);
  const managerThreads = new ManagerThreadService({
    agentStore: env.agentStore,
    isRunning: () => false,
    dutySummary: () => { throw new Error("dutySummary must not be called by threadStatusSnapshot"); },
    projects: () => { throw new Error("projects must not be called by threadStatusSnapshot"); }
  });

  const makeThreadWithWorker = (idx: number) => {
    const thread = env.agentStore.createManagerThread(`Thread ${idx}`);
    env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: `Task ${idx}` } });
    const workerId = seedWorker(env.workers, projectId, { name: `Worker ${idx}`, tmuxWindowName: `w-${idx}` });
    env.workers.setOwner(workerId, thread.id);
    env.agentStore.getOrCreateThread("worker", workerId);
    return { thread, workerId };
  };

  makeThreadWithWorker(1);
  // Warm QuestionIndex once so startup scan is out of the measurement.
  const runSnapshot = () => threadStatusSnapshot({
    agentStore: env.agentStore,
    workersStore: env.workers,
    projectsStore: env.projects,
    workStore,
    planStore,
    managerThreads,
    isBusy: () => false,
    waitKind: () => null,
    waitKinds: () => new Map(),
    heldBack: () => null,
    heldBackByThread: () => new Map(),
    secretAsks: () => [],
    secretAsksByThread: () => new Map(),
    agentQuestions: () => []
  });
  runSnapshot();
  const queriesAt1 = preparedBy(env.store.db, () => { runSnapshot(); }).length;

  for (let i = 2; i <= 6; i += 1) makeThreadWithWorker(i);
  runSnapshot();
  const sqlsAt6 = preparedBy(env.store.db, () => {
    const snap = runSnapshot();
    expect(snap.threads).toHaveLength(6);
  });

  // Bulk loaders + QuestionIndex.openMany keep steady-state threadStatusSnapshot
  // strictly O(1) in query count regardless of thread/worker count.
  expect(sqlsAt6.length - queriesAt1).toBe(0);
  expect(sqlsAt6.filter((s) => /from work_items where worker_id = \?/i.test(s))).toHaveLength(0);
  expect(sqlsAt6.filter((s) => /from agent_wakes .* where thread_id = \?/i.test(s))).toHaveLength(0);
  expect(sqlsAt6.filter((s) => /from thread_labels/i.test(s))).toHaveLength(0);
  expect(sqlsAt6.filter((s) => /source in \('worker-report', 'thread-notice'\)/i.test(s))).toHaveLength(0);
});

test("QuestionIndex persists checkpoints so a fresh AgentStore skips cold historical message scans and invalidates on delete", () => {
  const env = freshStoresEnv("md-reads-qindex-");
  const thread = env.agentStore.createManagerThread("Long thread");
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Start" } });
  const asked = env.agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    content: {
      type: "tool_result",
      toolCallId: "tc_1",
      toolName: "questions",
      result: { asked: true, questionId: "q_1", question: "Ship it?", options: [] }
    }
  });
  expect(env.agentStore.openQuestions(thread.id).map((q) => q.question)).toEqual(["Ship it?"]);

  // Simulate process restart with a brand-new AgentStore on the same SQLite database.
  const restarted = new AgentStore(env.store.db);
  const restartSqls = preparedBy(env.store.db, () => {
    expect(restarted.openQuestions(thread.id).map((q) => q.question)).toEqual(["Ship it?"]);
  });
  // Must NOT scan agent_messages content blobs when checkpoint matches tip seq & version.
  expect(restartSqls.some((s) => /instr\(content/i.test(s))).toBe(false);

  // Deleting the question row bumps agent_message_versions and invalidates the checkpoint automatically.
  env.store.db.prepare("delete from agent_messages where id = ?").run(asked.id);
  expect(restarted.openQuestions(thread.id)).toEqual([]);
});

test("QuestionIndex checkpoint persistence is nonblocking under SQLite write lock contention and retries once unlocked", () => {
  const env = freshStoresEnv("md-reads-qindex-lock-");
  const thread = env.agentStore.createManagerThread("Contended thread");
  env.agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    content: {
      type: "tool_result",
      toolCallId: "tc_lock",
      toolName: "questions",
      result: { asked: true, questionId: "q_lock", question: "Proceed?", options: [] }
    }
  });

  // Hold a write lock from a second connection; MandateStore has busy_timeout = 5000.
  const locker = new Database(env.store.db.filename);
  try {
    locker.exec("begin immediate");
    const started = Date.now();
    const open = env.agentStore.openQuestions(thread.id);
    const elapsedMs = Date.now() - started;
    expect(open.map((q) => q.question)).toEqual(["Proceed?"]);
    expect(elapsedMs).toBeLessThan(1_000);
    // Checkpoint write was skipped without blocking.
    expect(env.store.db.prepare("select 1 from agent_question_state where thread_id = ?").get(thread.id)).toBeNull();
  } finally {
    locker.exec("rollback");
    locker.close();
  }

  // Once the write lock is released, the next read persists the checkpoint.
  expect(env.agentStore.openQuestions(thread.id).map((q) => q.question)).toEqual(["Proceed?"]);
  expect(env.store.db.prepare("select 1 from agent_question_state where thread_id = ?").get(thread.id)).not.toBeNull();
});

test("agent_threads partial indexes cover open side chats and archived manager lists", () => {
  const env = freshStoresEnv("md-reads-thread-idx-");
  const sideChatPlans = plansOf(env.store.db, /from agent_threads where scope = 'side_chat'/, () => {
    env.agentStore.listOpenSideChatThreads();
  });
  expect(sideChatPlans).toHaveLength(1);
  expect(sideChatPlans[0]).toContain("idx_agent_threads_open_side_chats");

  const archivedPlans = plansOf(env.store.db, /from agent_threads\s+where scope = 'manager' and archived_at is not null/, () => {
    env.agentStore.listArchivedManagerThreads();
  });
  expect(archivedPlans).toHaveLength(1);
  expect(archivedPlans[0]).toContain("idx_agent_threads_archived_managers");
});

test("lastVisibleAndSaidSeq computes both seqs in one pass and caches unchanged threads", () => {
  const env = freshStoresEnv("md-reads-visible-seq-");
  const thread = env.agentStore.getOrCreatePersonalThread();
  const reply = env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "Hello" } });
  const notice = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "thread-notice", content: { type: "text", text: "Thread finished" } });

  const firstSqls = preparedBy(env.store.db, () => {
    expect(env.agentStore.lastVisibleAndSaidSeq(thread.id)).toEqual({ lastVisibleSeq: notice.seq, lastSaidSeq: reply.seq });
  });
  expect(firstSqls.filter((s) => /json_extract\(content, '\$\.text'\)/i.test(s))).toHaveLength(1);

  // Second call on unchanged thread hits cache with zero backward scans.
  const secondSqls = preparedBy(env.store.db, () => {
    expect(env.agentStore.lastVisibleAndSaidSeq(thread.id)).toEqual({ lastVisibleSeq: notice.seq, lastSaidSeq: reply.seq });
  });
  expect(secondSqls.filter((s) => /json_extract\(content, '\$\.text'\)/i.test(s))).toHaveLength(0);
});
