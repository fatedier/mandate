import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { applyRetentionWork, drainDatabaseRetention, drainDatabaseRetentionAsync } from "../src/server/platform/db/retention.js";
import { assistantMessagesForModel } from "../src/server/modules/agent/wake-message-adapter.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { findDefaultRetentionWork, runRetentionPass } from "./helpers/retention.js";
import { freshStoresEnv, seedProject, seedWorker, type StoresEnv } from "./helpers/fixtures.js";
// The hourly retention pass: what it finds and what it drops.
//
// Rows nothing reads again go, a bounded number at a time: read handles past
// their expiry, mail delivered a week ago (its message is in the conversation),
// and the search index's skip markers below the backfill's mark (a backfill
// looks only above it) or for messages gone.

const NOW = new Date("2026-11-02T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const pass = (db: Database) => applyRetentionWork(db, findDefaultRetentionWork(db, NOW), NOW);

function mail(db: Database, id: string, status: "queued" | "delivered", at: string | null, wakeId: string | null = null) {
  db.prepare(`insert into agent_mailbox (id, thread_id, role, source, content, status, created_at, delivered_at, wake_id)
    values (?, 'thr_m', 'user', 'thread-notice', '{"type":"text","text":"x"}', ?, ?, ?, ?)`).run(id, status, at ?? hoursAgo(1), at, wakeId);
}
/** A turn that ended as `status`, for mail delivered to it. */
function turn(e: StoresEnv, status: "finished" | "error" | "canceled" | "stuck"): string {
  const thread = e.agentStore.getOrCreateThread("manager", null);
  const wake = e.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  e.agentStore.finishWake(wake.id, status, status === "finished" ? undefined : "ended");
  return wake.id;
}

test("mail delivered to a turn that failed or got stuck stays, however old: a retry, or the turn resumed after a restart, forwards its reply from it", () => {
  const env = freshStoresEnv("md-retention-mail-failed-");
  const db = env.store.db;
  mail(db, "mb_failed", "delivered", hoursAgo(24 * 30), turn(env, "error"));
  mail(db, "mb_stuck", "delivered", hoursAgo(24 * 30), turn(env, "stuck"));
  expect(pass(db).mailboxDeleted).toBe(0);
  expect((db.prepare("select count(*) as n from agent_mailbox").get() as { n: number }).n).toBe(2);
});

test("skip markers at or below the backfill's mark, or for a message gone, go; those above it stay; with no mark, all stay", () => {
  const env = freshStoresEnv("md-retention-skips-");
  const db = env.store.db;
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const ids = Array.from({ length: 4 }, (_, i) => env.agentStore.appendMessage({
    threadId: thread.id, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: `c${i}`, toolName: "bash", result: "ok" }
  }).id);
  // Each passed over by the index, and one for a message since deleted.
  for (const id of [...ids, "msg_gone"]) {
    db.prepare("insert or ignore into agent_message_search_skipped (message_id, indexed_at) values (?, ?)").run(id, hoursAgo(5));
  }
  db.prepare("delete from agent_message_search_skipped where message_id not in (select value from json_each(?))").run(JSON.stringify([...ids, "msg_gone"]));
  const markers = () => (db.prepare("select message_id from agent_message_search_skipped order by message_id").all() as Array<{ message_id: string }>).map((r) => r.message_id);
  expect(markers().length).toBe(5);
  // No mark yet: a backfill would look at every message, markers and all.
  expect(pass(db).skipMarkersDeleted).toBe(0);
  const rowid = (id: string) => (db.prepare("select rowid as r from agent_messages where id = ?").get(id) as { r: number }).r;
  db.prepare("insert into agent_message_search_words_state (key, value) values ('backfill_checked_rowid', ?) on conflict(key) do update set value = excluded.value")
    .run(String(rowid(ids[1]!)));
  expect(pass(db).skipMarkersDeleted).toBe(3);
  expect(markers()).toEqual([ids[2]!, ids[3]!].sort());
});

// The hourly pass first asks which threads hold runtime context: a few
// thousand rows among hundreds of thousands of messages. Found through an
// index of its own, not by reading every message.

// A reply keeps a copy of what the model sent (its reasoning, encrypted, and
// its calls) to send back to that model on the next step, and the reasoning
// as text. Once a compaction has passed the reply, no model reads it again
// (a compaction keeps only user turns by id) and the chat never showed
// either, and both are large. The hourly pass drops both.

function seeded() {
  const env = freshStoresEnv("md-retention-replay-");
  const thread = env.agentStore.createManagerThread("Release");
  const reply = (text: string) => env.agentStore.appendMessage({
    threadId: thread.id, role: "assistant", source: "self",
    content: {
      type: "assistant", text,
      // A call whose own arguments name "reasoning": not the reply's reasoning.
      toolCalls: [{ toolCallId: `c-${text}`, toolName: "note", args: { reasoning: "an argument" } }],
      sdkAssistantMessages: [{ role: "assistant", content: [{ type: "reasoning", text: "thinking", providerOptions: { openai: { reasoningEncryptedContent: "sealed" } } }, { type: "text", text }] }],
      reasoning: { text: "thinking", ms: 12 }
    } as never
  });
  const before = reply("before");
  env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "compression",
    content: { type: "summary", summary: "what came before", replacedRange: [1, 1], replacedCount: 1, compactedCount: 1, retained: [] }
  });
  const after = reply("after");
  const content = (id: string) => JSON.parse((env.store.db.prepare("select content from agent_messages where id = ?").get(id) as { content: string }).content) as Record<string, unknown>;
  return { env, before, after, content };
}

test("a reply a compaction has passed loses its replay copy and its hidden reasoning; what the chat shows stays; a reply after it keeps both", () => {
  const s = seeded();
  expect(runRetentionPass(s.env.store.db).replayStateCleared).toBe(1);
  expect(s.content(s.before.id)).toEqual({
    type: "assistant", text: "before",
    toolCalls: [{ toolCallId: "c-before", toolName: "note", args: { reasoning: "an argument" } }]
  });
  expect(Object.keys(s.content(s.after.id))).toEqual(expect.arrayContaining(["sdkAssistantMessages", "reasoning"]));
  // Nothing left to drop: a call's own "reasoning" argument is not taken for the reply's.
  expect(runRetentionPass(s.env.store.db).replayStateCleared).toBe(0);
});

test("dead threads (archived manager, archived worker, finished subagent) drop replay state and model-only context while live and running threads stay untouched", () => {
  const env = freshStoresEnv("md-retention-dead-threads-");
  const db = env.store.db;
  const tasks = new BackgroundTaskStore(db);

  const projectId = seedProject(env.projects, { name: "proj", workingDir: "/tmp/proj", tmuxSessionName: "proj" });
  const archivedWorkerId = seedWorker(env.workers, projectId, { name: "w-archived", tmuxWindowName: "w1" });
  const liveWorkerId = seedWorker(env.workers, projectId, { name: "w-live", tmuxWindowName: "w2" });

  const archivedManagerThread = env.agentStore.createManagerThread("Archived Mgr");
  const liveManagerThread = env.agentStore.createManagerThread("Live Mgr");
  const runningArchivedThread = env.agentStore.createManagerThread("Archived With Running Wake");
  const archivedWorkerThread = env.agentStore.getOrCreateThread("worker", archivedWorkerId);
  const liveWorkerThread = env.agentStore.getOrCreateThread("worker", liveWorkerId);
  const finishedSubThread = env.agentStore.createSubagentThread("task_sub_done");
  const runningSubThread = env.agentStore.createSubagentThread("task_sub_run");

  tasks.create({
    id: "task_sub_done", parentThreadId: liveManagerThread.id, childThreadId: finishedSubThread.id,
    type: "general", title: "Done sub", task: "do work"
  });
  tasks.finish("task_sub_done", { status: "finished", reply: "done", error: null, at: NOW.toISOString() });

  tasks.create({
    id: "task_sub_run", parentThreadId: liveManagerThread.id, childThreadId: runningSubThread.id,
    type: "general", title: "Running sub", task: "still working"
  });
  tasks.markRunning("task_sub_run", NOW.toISOString());

  const seedThread = (threadId: string) => {
    const ctxMsg = env.agentStore.appendMessage({
      threadId, role: "user", source: "runtime-context",
      content: { type: "text", text: "[initial_context] seed", metadata: { runtimeContextKind: "initial" } }
    });
    const reminder = env.agentStore.appendMessage({
      threadId, role: "user", source: "plan-reminder",
      content: { type: "text", text: "remember plan" }
    });
    const reply = env.agentStore.appendMessage({
      threadId, role: "assistant", source: "self",
      content: {
        type: "assistant", text: "visible reply",
        toolCalls: [{ toolCallId: `tc_${threadId}`, toolName: "read", args: { path: "/tmp/a" } }],
        sdkAssistantMessages: [{ role: "assistant", content: [{ type: "text", text: "visible reply" }] }],
        reasoning: { text: "hidden thoughts", ms: 42 }
      } as never
    });
    return { ctxMsg, reminder, reply };
  };

  const sArchMgr = seedThread(archivedManagerThread.id);
  const sLiveMgr = seedThread(liveManagerThread.id);
  const sRunArch = seedThread(runningArchivedThread.id);
  const sArchWkr = seedThread(archivedWorkerThread.id);
  const sLiveWkr = seedThread(liveWorkerThread.id);
  const sDoneSub = seedThread(finishedSubThread.id);
  const sRunSub = seedThread(runningSubThread.id);

  // Archive manager threads and worker (note: worker's agent_threads.archived_at stays NULL, matching production).
  env.agentStore.archiveThread(archivedManagerThread.id);
  env.agentStore.archiveThread(runningArchivedThread.id);
  env.agentStore.createWake({ threadId: runningArchivedThread.id, reason: "user", triggerMessageId: null });
  env.workers.archive(archivedWorkerId);

  const res = runRetentionPass(db, NOW);
  // 3 dead threads x 2 model-only rows (runtime-context + plan-reminder) = 6 deleted; 3 dead replies cleared.
  expect(res.runtimeContextDeleted).toBe(6);
  expect(res.replayStateCleared).toBe(3);

  const readContent = (id: string) => {
    const row = db.prepare("select content from agent_messages where id = ?").get(id) as { content: string } | null;
    return row ? (JSON.parse(row.content) as Record<string, unknown>) : null;
  };

  // Dead threads lose model-only rows and hidden replay/reasoning, keeping visible reply + toolCalls.
  for (const s of [sArchMgr, sArchWkr, sDoneSub]) {
    expect(readContent(s.ctxMsg.id)).toBeNull();
    expect(readContent(s.reminder.id)).toBeNull();
    expect(readContent(s.reply.id)).toEqual({
      type: "assistant", text: "visible reply",
      toolCalls: [{ toolCallId: expect.any(String), toolName: "read", args: { path: "/tmp/a" } }]
    });
  }

  // Live threads and archived thread with an active running wake keep everything intact.
  for (const s of [sLiveMgr, sLiveWkr, sRunSub, sRunArch]) {
    expect(readContent(s.ctxMsg.id)).not.toBeNull();
    expect(readContent(s.reminder.id)).not.toBeNull();
    expect(Object.keys(readContent(s.reply.id)!)).toEqual(expect.arrayContaining(["sdkAssistantMessages", "reasoning"]));
  }

  // Second pass finds nothing left to do.
  expect(runRetentionPass(db, NOW)).toMatchObject({ runtimeContextDeleted: 0, replayStateCleared: 0 });
});

test("restoring an archived worker between findRetentionWork and applyRetentionWork protects its messages", () => {
  const env = freshStoresEnv("md-retention-restore-race-");
  const db = env.store.db;
  const projectId = seedProject(env.projects, { name: "proj", workingDir: "/tmp/proj", tmuxSessionName: "proj" });
  const workerId = seedWorker(env.workers, projectId, { name: "w-restored", tmuxWindowName: "w1" });
  const thread = env.agentStore.getOrCreateThread("worker", workerId);
  const ctxMsg = env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "runtime-context",
    content: { type: "text", text: "[initial_context] seed", metadata: { runtimeContextKind: "initial" } }
  });
  const reply = env.agentStore.appendMessage({
    threadId: thread.id, role: "assistant", source: "self",
    content: {
      type: "assistant", text: "ok",
      sdkAssistantMessages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
      reasoning: { text: "thoughts", ms: 5 }
    } as never
  });

  env.workers.archive(workerId);
  const work = findDefaultRetentionWork(db, NOW);
  expect(work.deadRuntimeContextIds).toEqual([ctxMsg.id]);
  expect(work.deadReplayStateIds).toEqual([reply.id]);

  // Worker is restored before applyRetentionWork runs on the main thread.
  env.workers.restore({ id: workerId, mode: "shared-cwd", branch: null, baseRef: null, worktreePath: null, tmuxWindowName: "w1" });

  const applied = applyRetentionWork(db, work, NOW);
  expect(applied.runtimeContextDeleted).toBe(0);
  expect(applied.replayStateCleared).toBe(0);
  const keptReply = JSON.parse(
    (db.prepare("select content from agent_messages where id = ?").get(reply.id) as { content: string }).content
  ) as Record<string, unknown>;
  expect(Object.keys(keptReply)).toEqual(expect.arrayContaining(["sdkAssistantMessages", "reasoning"]));
});

test("drainDatabaseRetention drains dead-thread replay/context and expired llm_calls across multiple small chunks", () => {
  const env = freshStoresEnv("md-retention-drain-");
  const db = env.store.db;
  const thread = env.agentStore.createManagerThread("Old Mgr");
  env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "runtime-context",
    content: { type: "text", text: "[initial_context] 1", metadata: { runtimeContextKind: "initial" } }
  });
  for (let i = 0; i < 5; i++) {
    env.agentStore.appendMessage({
      threadId: thread.id, role: "user", source: "plan-reminder",
      content: { type: "text", text: `reminder ${i}` }
    });
    env.agentStore.appendMessage({
      threadId: thread.id, role: "assistant", source: "self",
      content: {
        type: "assistant", text: `reply ${i}`,
        sdkAssistantMessages: [{ role: "assistant", content: [{ type: "text", text: `reply ${i}` }] }],
        reasoning: { text: `thought ${i}`, ms: 10 }
      } as never
    });
  }
  env.agentStore.archiveThread(thread.id);

  const expiredAt = new Date(NOW.getTime() - 65 * 24 * 60 * 60 * 1000).toISOString();
  for (let i = 0; i < 4; i++) {
    db.prepare(
      `insert into llm_calls (id, purpose, provider_name, model, status, metadata_json, usage_json, started_at, created_at, updated_at)
       values (?, 'agent_wake_step', 'p1', 'm1', 'succeeded', ?, '{"inputTokens":1}', ?, ?, ?)`
    ).run(`call_${i}`, JSON.stringify({ phase: "delivering", stream: { partCount: 10 } }), expiredAt, expiredAt, expiredAt);
  }

  // Drain with chunk size 2 to exercise multi-chunk iteration and convergence.
  const drained = drainDatabaseRetention(db, NOW, 2);
  expect(drained).toEqual({
    runtimeContextDeleted: 6,
    replayStateCleared: 5,
    llmPayloadsCleared: 4
  });
  expect(drainDatabaseRetention(db, NOW, 2)).toEqual({
    runtimeContextDeleted: 0,
    replayStateCleared: 0,
    llmPayloadsCleared: 0
  });
});

test("drainDatabaseRetentionAsync drains across chunks in a single pass, yields to the event loop, and respects mid-drain worker restore", async () => {
  const env = freshStoresEnv("md-retention-drain-async-");
  const db = env.store.db;
  const projectId = seedProject(env.projects, { name: "proj", workingDir: "/tmp/proj", tmuxSessionName: "proj" });
  const workerA = seedWorker(env.workers, projectId, { name: "w-dead", tmuxWindowName: "w1" });
  const workerB = seedWorker(env.workers, projectId, { name: "w-restored", tmuxWindowName: "w2" });
  const threadA = env.agentStore.getOrCreateThread("worker", workerA);
  const threadB = env.agentStore.getOrCreateThread("worker", workerB);

  for (const tid of [threadA.id, threadB.id]) {
    env.agentStore.appendMessage({
      threadId: tid, role: "user", source: "runtime-context",
      content: { type: "text", text: "[initial_context]", metadata: { runtimeContextKind: "initial" } }
    });
    for (let i = 0; i < 4; i++) {
      env.agentStore.appendMessage({
        threadId: tid, role: "assistant", source: "self",
        content: {
          type: "assistant", text: `r${i}`,
          sdkAssistantMessages: [{ role: "assistant", content: [{ type: "text", text: `r${i}` }] }],
          reasoning: { text: `t${i}`, ms: 5 }
        } as never
      });
    }
  }
  env.workers.archive(workerA);
  env.workers.archive(workerB);

  let ticksWhileDraining = 0;
  let restoredDuringYield = false;
  let done = false;
  const ticker = () => {
    if (done) return;
    ticksWhileDraining += 1;
    if (!restoredDuringYield) {
      restoredDuringYield = true;
      env.workers.restore({ id: workerB, mode: "shared-cwd", branch: null, baseRef: null, worktreePath: null, tmuxWindowName: "w2" });
    }
    setImmediate(ticker);
  };
  setImmediate(ticker);

  let drained;
  try {
    drained = await drainDatabaseRetentionAsync(db, NOW, 1, 0);
  } finally {
    done = true;
  }

  expect(ticksWhileDraining).toBeGreaterThan(0);
  // workerA stayed archived and was fully drained; workerB was restored on the
  // first yield, so its remaining replay state was preserved.
  expect(drained.runtimeContextDeleted).toBeGreaterThanOrEqual(1);
  expect(drained.replayStateCleared).toBe(4);
  const remainingB = db.prepare(
    "select count(*) as n from agent_messages where thread_id = ? and role = 'assistant' and instr(content, 'sdkAssistantMessages') > 0"
  ).get(threadB.id) as { n: number };
  expect(remainingB.n).toBe(4);
});

test("restoring an archived worker after dead-thread retention keeps same-model DeepSeek replay valid and never reuses deleted trailing seq", () => {
  const env = freshStoresEnv("md-retention-restored-worker-");
  const db = env.store.db;
  const projectId = seedProject(env.projects, { name: "proj", workingDir: "/tmp/proj", tmuxSessionName: "proj" });
  const workerId = seedWorker(env.workers, projectId, { name: "w-deepseek", tmuxWindowName: "w1" });
  const thread = env.agentStore.getOrCreateThread("worker", workerId);

  const DS = "deepseek/deepseek-flash";
  const u1 = env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "check status" }
  });
  const a2 = env.agentStore.appendMessage({
    threadId: thread.id, role: "assistant", source: "self",
    content: {
      type: "assistant", text: "",
      toolCalls: [{ toolCallId: "tc_1", toolName: "bash", args: { command: "pwd" } }],
      writtenBy: { provider: "prov-ds", model: DS },
      sdkAssistantMessages: [{
        role: "assistant",
        content: [
          { type: "reasoning", text: "checking cwd" },
          { type: "tool-call", toolCallId: "tc_1", toolName: "bash", input: { command: "pwd" } }
        ]
      }],
      reasoning: { text: "checking cwd", ms: 20 }
    } as never
  });
  // Trailing model-only row holding the thread's highest seq (seq 3).
  const tailCtx = env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "runtime-context",
    content: { type: "text", text: "[initial_context] tail", metadata: { runtimeContextKind: "initial" } }
  });
  expect([u1.seq, a2.seq, tailCtx.seq]).toEqual([1, 2, 3]);

  env.workers.archive(workerId);
  expect(runRetentionPass(db, NOW)).toMatchObject({ runtimeContextDeleted: 1, replayStateCleared: 1 });

  // Restore worker and verify:
  // 1) Replaying to the exact same DeepSeek model inserts the reasoning placeholder cleanly.
  env.workers.restore({ id: workerId, mode: "shared-cwd", branch: null, baseRef: null, worktreePath: null, tmuxWindowName: "w1" });
  const cleanedAssistant = JSON.parse(
    (db.prepare("select content from agent_messages where id = ?").get(a2.id) as { content: string }).content
  );
  expect(cleanedAssistant.writtenBy).toBeUndefined();
  const replayed = assistantMessagesForModel(cleanedAssistant, { replayTo: DS, reasoningPlaceholderFor: DS });
  const parts = replayed[0]?.content as Array<{ type: string; text?: string }>;
  expect(parts[0]).toEqual({ type: "reasoning", text: " " });
  expect(parts[1]?.type).toBe("tool-call");

  // 2) Appending a new message after restore gets seq 4 (not reused seq 3), so clients at cursor 3 see it.
  const nextMsg = env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "resume work" }
  });
  expect(nextMsg.seq).toBe(4);
  expect(env.agentStore.getMessagesSince(thread.id, 3).map((m) => m.id)).toEqual([nextMsg.id]);
});

test("bounded dead-thread retention preserves initial runtime-context and earliest update prefix between ticks", () => {
  const env = freshStoresEnv("md-retention-chunk-order-");
  const db = env.store.db;
  const projectId = seedProject(env.projects, { name: "proj", workingDir: "/tmp/proj", tmuxSessionName: "proj" });
  const workerId = seedWorker(env.workers, projectId, { name: "w-many-ctx", tmuxWindowName: "w1" });
  const thread = env.agentStore.getOrCreateThread("worker", workerId);

  const initial = env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "runtime-context",
    content: { type: "text", text: "[initial_context] base", metadata: { runtimeContextKind: "initial" } }
  });
  const updates = Array.from({ length: 205 }, (_, i) => env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "runtime-context",
    content: { type: "text", text: `[runtime_state_update] #${i + 1}`, metadata: { runtimeContextKind: "update" } }
  }));
  const reminder = env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "plan-reminder",
    content: { type: "text", text: "remember plan" }
  });

  env.workers.archive(workerId);

  // Tick 1 hits the 200-row cap: deletes plan-reminder (1) + newest 199 updates (#7..#205),
  // leaving an unbroken [initial, update #1 .. update #6] prefix if the worker is restored now.
  const tick1 = runRetentionPass(db, NOW);
  expect(tick1.runtimeContextDeleted).toBe(200);
  const remainingAfterTick1 = (db.prepare(
    "select id from agent_messages where thread_id = ? order by seq asc"
  ).all(thread.id) as Array<{ id: string }>).map((r) => r.id);
  expect(remainingAfterTick1).toEqual([initial.id, ...updates.slice(0, 6).map((u) => u.id)]);
  expect(remainingAfterTick1).not.toContain(reminder.id);

  // Tick 2 drains the remaining 6 updates + initial cleanly.
  const tick2 = runRetentionPass(db, NOW);
  expect(tick2.runtimeContextDeleted).toBe(7);
  expect(db.prepare("select count(*) as n from agent_messages where thread_id = ?").get(thread.id)).toEqual({ n: 0 });
});

test("temporarily archived side chats are never stripped by dead-thread retention or manual drain", () => {
  const env = freshStoresEnv("md-retention-side-chat-");
  const db = env.store.db;
  const sideChat = env.agentStore.createSideChatThread();
  const inheritedCtx = env.agentStore.appendMessage({
    threadId: sideChat.id, role: "user", source: "runtime-context",
    content: { type: "text", text: "[initial_context] fork snapshot", metadata: { runtimeContextKind: "initial" } }
  });
  const reply = env.agentStore.appendMessage({
    threadId: sideChat.id, role: "assistant", source: "self",
    content: {
      type: "assistant", text: "side chat reply",
      sdkAssistantMessages: [{ role: "assistant", content: [{ type: "text", text: "side chat reply" }] }],
      reasoning: { text: "side thoughts", ms: 15 }
    } as never
  });

  // SideChatService.stop() / send() temporarily sets archived_at while waiting to stop or deliver.
  env.agentStore.archiveThread(sideChat.id);

  expect(runRetentionPass(db, NOW)).toMatchObject({ runtimeContextDeleted: 0, replayStateCleared: 0 });
  expect(drainDatabaseRetention(db, NOW, 10)).toMatchObject({ runtimeContextDeleted: 0, replayStateCleared: 0 });

  // Reopening the side chat still has its inherited fork-time runtime-context and replay state intact.
  env.agentStore.unarchiveThread(sideChat.id);
  expect(db.prepare("select id from agent_messages where id = ?").get(inheritedCtx.id)).not.toBeNull();
  const keptReply = JSON.parse(
    (db.prepare("select content from agent_messages where id = ?").get(reply.id) as { content: string }).content
  ) as Record<string, unknown>;
  expect(Object.keys(keptReply)).toEqual(expect.arrayContaining(["sdkAssistantMessages", "reasoning"]));
});
