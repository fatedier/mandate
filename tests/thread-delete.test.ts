import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import * as fsModule from "node:fs";
import path from "node:path";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { archivedProjectsByThread, ThreadDeletion } from "../src/server/modules/agent/thread-delete.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { workRanIn } from "../src/server/modules/task-board/work-ran-in.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { newId } from "../src/server/platform/ids.js";
import { SSE_EVENTS } from "../src/shared/api/sse.js";
import { freshStoresEnv, seedWorker, seedProject, withTempDataDir } from "./helpers/fixtures.js";
import { threadNotesDir, threadResourcesDir } from "../src/server/platform/fs/resources.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
// Deleting an archived thread for good: the thread, its workers' threads and
// workers, their canvases and everything kept per thread go; usage numbers,
// memories and the personal agent's records stay; nothing of another thread moves.

function setup(prefix: string) {
  const env = freshStoresEnv(prefix);
  const db = env.store.db;
  const agent = env.agentStore;
  const canvases = new CanvasStore(db, env.dir);
  const plans = new PlanStore(db);
  const records = new WorkerRecordStore(db);
  const events: Array<{ event: string; data: unknown }> = [];
  const busy = new Set<string>();
  // Schedules still there when asked, gone when told.
  const deleting: Array<[string, number, number]> = [];
  const schedulesOf = (threadId: string) => (db.prepare("select count(*) as n from agent_schedules where thread_id = ?").get(threadId) as { n: number }).n;
  const deletion = new ThreadDeletion({
    db, agentStore: agent, canvases, isBusy: (threadId) => busy.has(threadId), sse: { emit: (event, data) => { events.push({ event, data }); } },
    onDelete: (threadId) => { const before = schedulesOf(threadId); return () => { deleting.push([threadId, before, schedulesOf(threadId)]); }; }
  });
  const projectId = seedProject(env.projects, { name: "project-1" });
  const say = (threadId: string, text: string) => agent.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text } }).id;
  const now = new Date().toISOString();
  const tasks = new BackgroundTaskStore(db);
  /** A subagent of a thread as the service leaves one: its hidden thread,
   *  made for the task's id, with its brief, a finished turn and that turn's
   *  model call; and its task naming that thread. */
  const seedChild = (parentThreadId: string, title: string) => {
    const taskId = newId("task");
    const child = agent.createSubagentThread(taskId).id;
    const task = tasks.create({ id: taskId, parentThreadId, childThreadId: child, type: "general", title, task: `${title}: find it in the notes` });
    say(child, `${title}: the brief`);
    const wake = agent.createWake({ threadId: child, reason: "subagent-task", triggerMessageId: null });
    agent.finishWake(wake.id, "finished");
    const call = env.store.startLlmCall({ purpose: "subagent_step", scopeType: "agent_thread", scopeId: child, provider: "openai", model: "gpt-5.5" });
    env.store.finishLlmCall(call.id, { status: "succeeded", inputTokens: 120, outputTokens: 30 });
    return { taskId: task.id, child };
  };

  /** A thread with one worker and everything a thread can leave behind. */
  const seedThread = (title: string) => {
    const thread = agent.createManagerThread(title).id;
    const messageId = say(thread, `${title}: fix the cache expiry`);
    const workerId = seedWorker(env.workers, projectId, { name: `${title}-worker`, tmuxWindowName: `w-${thread}`, ownerThreadId: thread });
    const worker = agent.getOrCreateThread("worker", workerId).id;
    say(worker, "Read the TTL per request.");
    plans.update(workerId, { goal: "Read the TTL per request" });
    records.write({ workerId, projectId, content: "Read the TTL per request: done"});
    const recordRowid = (db.prepare("select rowid as r from worker_records where worker_id = ?").get(workerId) as { r: number }).r;
    db.prepare("insert into pane_metadata (pane_id, worker_id, session_name, window_name, name, description, created_at, updated_at) values (?, ?, 's', 'w', 'n', 'd', ?, ?)").run(`%${workerId}`, workerId, now, now);
    const wake = agent.createWake({ threadId: thread, reason: "user", triggerMessageId: messageId });
    agent.finishWake(wake.id, "finished");
    agent.enqueueMailboxMessage({ threadId: worker, role: "user", source: "worker-message", content: { type: "text", text: "note" }, triggerTurn: false });
    db.prepare("insert into agent_alarms (id, thread_id, fire_at, note, status, created_at) values (?, ?, ?, 'n', 'pending', ?)").run(`alm_${thread}`, thread, now, now);
    db.prepare("insert into agent_monitors (id, thread_id, command, cwd, every_ms, wake_when, note, timeout_ms, created_at, timeout_at, next_run_at) values (?, ?, 'true', '/tmp', 1000, 'changed', 'n', 60000, ?, ?, ?)").run(`mon_${worker}`, worker, now, now, now);
    db.prepare("insert into agent_monitor_runs (monitor_id, thread_id, at, exit_code, line) values (?, ?, ?, 0, 'ok')").run(`mon_${worker}`, worker, now);
    db.prepare("insert into agent_pane_monitors (id, thread_id, window_key, pane_id, note, created_at, timeout_at) values (?, ?, 'k', '%1', 'n', ?, ?)").run(`mon_pane_${worker}`, worker, now, now);
    db.prepare("insert into manager_stop_checks (thread_id, reply_seq, outcome, judged_at) values (?, 2, 'decision', ?)").run(thread, now);
    // A duty thread's schedule, its runs, its own row and a report mark.
    db.prepare("insert into agent_schedules (id, thread_id, name, cron, timezone, check_script, check_timeout_ms, brief, status, created_at, updated_at) values (?, ?, 'n', '0 9 * * *', 'UTC', 'c', 60000, 'b', 'active', ?, ?)").run(`sch_${thread}`, thread, now, now);
    db.prepare("insert into agent_schedule_runs (schedule_id, thread_id, due_at, started_at, finished_at, outcome) values (?, ?, ?, ?, ?, 'quiet')").run(`sch_${thread}`, thread, now, now, now);
    db.prepare("insert into agent_duty_threads (thread_id, level, notes_dir, created_at) values (?, 'investigate', '/tmp/notes', ?)").run(thread, now);
    db.prepare("insert into agent_duty_reports (message_id, thread_id, outcome, at) values (?, ?, 'sent', ?)").run(`msg_dr_${thread}`, thread, now);
    db.prepare("insert into agent_duty_sidebar (thread_id, added_at) values (?, ?)").run(thread, now);
    db.prepare("insert into agent_message_deletions (message_id, thread_id, deleted_at) values (?, ?, ?)").run(`msg_gone_${thread}`, thread, now);
    db.prepare("insert into agent_message_seq_floors (thread_id, seq) values (?, 9)").run(thread);
    db.prepare("insert into agent_queued_user_messages (thread_id, client_request_id, payload_json, created_at) values (?, ?, ?, ?)").run(
      thread,
      `req_${thread}`,
      JSON.stringify({ content: "queued note", source: "user", sourceThreadId: null, attachments: [], answers: [], control: null, mentions: [], pageQuotes: [], arrivedAt: now }),
      now
    );
    db.prepare("insert into agent_unwoken_user_messages (thread_id, message_id, latest_wake_id, created_at) values (?, ?, ?, ?)").run(
      thread,
      messageId,
      wake.id,
      now
    );
    const threadCanvas = canvases.create({ title: "Expiry report", scope: "manager", scopeId: thread, threadId: thread });
    const workerCanvas = canvases.create({ title: "Design", scope: "worker", scopeId: workerId, threadId: worker, kind: "design" });
    // A worker's memory extraction is recorded under the project scope with the worker's id.
    for (const [scopeType, scopeId] of [["agent_thread", thread], ["agent_thread", worker], ["worker", workerId], ["project", workerId]] as const) {
      const call = env.store.startLlmCall({ purpose: "agent_wake_step", scopeType, scopeId, provider: "openai", model: "gpt-5.5" });
      env.store.finishLlmCall(call.id, { status: "succeeded", inputTokens: 120, outputTokens: 30 });
    }
    db.prepare("insert into memory_entries (id, scope, project_id, type, source, user_quote, content, status, source_thread_id, created_at, updated_at) values (?, 'project', ?, 'preference', 'user', 'keep it short', 'Prefers short answers', 'available', ?, ?, ?)").run(`mem_${thread}`, projectId, thread, now, now);
    db.prepare("insert into personal_handoffs (id, personal_thread_id, kind, state, text, spoken, target_thread_id, created_at, updated_at) values (?, ?, 'thread', 'delivered', 't', 0, ?, ?, ?)").run(`hof_${thread}`, agent.getOrCreatePersonalThread().id, thread, now, now);
    return { thread, worker, workerId, recordRowid, canvases: [threadCanvas, workerCanvas] };
  };

  const count = (table: string, where: string, ...args: string[]) =>
    (db.prepare(`select count(*) as n from ${table} where ${where}`).get(...args) as { n: number }).n;
  /** Every row kept for a thread or worker set, by table. */
  const leftOf = (s: ReturnType<typeof seedThread>) => {
    const threads = [s.thread, s.worker];
    const q = threads.map(() => "?").join(",");
    return {
      agent_threads: count("agent_threads", `id in (${q})`, ...threads),
      agent_messages: count("agent_messages", `thread_id in (${q})`, ...threads),
      agent_wakes: count("agent_wakes", `thread_id in (${q})`, ...threads),
      agent_mailbox: count("agent_mailbox", `thread_id in (${q})`, ...threads),
      agent_alarms: count("agent_alarms", `thread_id in (${q})`, ...threads),
      agent_monitors: count("agent_monitors", `thread_id in (${q})`, ...threads),
      agent_monitor_runs: count("agent_monitor_runs", `thread_id in (${q})`, ...threads),
      agent_pane_monitors: count("agent_pane_monitors", `thread_id in (${q})`, ...threads),
      manager_stop_checks: count("manager_stop_checks", `thread_id in (${q})`, ...threads),
      agent_schedules: count("agent_schedules", `thread_id in (${q})`, ...threads),
      agent_schedule_runs: count("agent_schedule_runs", `thread_id in (${q})`, ...threads),
      agent_duty_threads: count("agent_duty_threads", `thread_id in (${q})`, ...threads),
      agent_duty_reports: count("agent_duty_reports", `thread_id in (${q})`, ...threads),
      agent_duty_sidebar: count("agent_duty_sidebar", `thread_id in (${q})`, ...threads),
      agent_message_deletions: count("agent_message_deletions", `thread_id in (${q})`, ...threads),
      agent_message_seq_floors: count("agent_message_seq_floors", `thread_id in (${q})`, ...threads),
      agent_queued_user_messages: count("agent_queued_user_messages", `thread_id in (${q})`, ...threads),
      agent_unwoken_user_messages: count("agent_unwoken_user_messages", `thread_id in (${q})`, ...threads),
      agent_message_search_entries: count("agent_message_search_entries", `thread_id in (${q})`, ...threads),
      canvas_documents: count("canvas_documents", `id in (?, ?)`, s.canvases[0]!.id, s.canvases[1]!.id),
      canvas_document_bodies: count("canvas_document_bodies", `document_id in (?, ?)`, s.canvases[0]!.id, s.canvases[1]!.id),
      workers: count("workers", "id = ?", s.workerId),
      worker_plans: count("worker_plans", "worker_id = ?", s.workerId),
      worker_records: count("worker_records", "worker_id = ?", s.workerId),
      worker_record_words: count("worker_record_words", "rowid = ?", String(s.recordRowid)),
      pane_metadata: count("pane_metadata", "worker_id = ?", s.workerId)
    };
  };
  const llmCalls = (s: ReturnType<typeof seedThread>) => db.prepare(
    "select scope_id, input_tokens, output_tokens, model from llm_calls where scope_id in (?, ?, ?) order by scope_id, scope_type"
  ).all(s.thread, s.worker, s.workerId) as Array<Record<string, unknown>>;
  return { env, db, agent, deletion, events, busy, seedThread, seedChild, leftOf, llmCalls, count, say, deleting };
}

test("an archived thread says when it was last active, not when it was archived: its last message, else when it began", () => {
  const s = setup("md-del-activity-");
  const talked = s.seedThread("project-1 cache expiry");
  s.agent.appendMessage({ threadId: talked.thread, role: "user", source: "user", content: { type: "text", text: "Look at the cache." } });
  s.db.prepare("update agent_messages set created_at = '2026-10-09T08:00:00.000Z' where thread_id = ?").run(talked.thread);
  const quiet = s.agent.createManagerThread("project-2 never started").id;
  s.db.prepare("update agent_threads set created_at = '2026-10-08T08:00:00.000Z' where id = ?").run(quiet);
  for (const id of [talked.thread, quiet]) s.agent.archiveThread(id);
  const at = new Map(s.deletion.archivedThreads().map((t) => [t.id, t.lastActivityAt]));
  expect([at.get(talked.thread), at.get(quiet)]).toEqual(["2026-10-09T08:00:00.000Z", "2026-10-08T08:00:00.000Z"]);
});

// A folder that cannot go (a permission, a file held open) does not stop the
// delete: the thread and its rows go, the folder stays for the retention
// pass, and the log says which one.
test("a notes folder that cannot be removed: the thread is still deleted, and the log names the folder", () => {
  const data = withTempDataDir();
  const s = setup("md-del-notes-stuck-");
  const stuck = (dir: string) => dir.includes(path.join("resources", "threads"));
  const realRm = fs.rmSync;
  // The module's own export: thread-delete imports node:fs as a namespace.
  const rm = spyOn(fsModule, "rmSync").mockImplementation(((dir: fs.PathLike, options?: fs.RmOptions) => {
    if (stuck(String(dir))) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return realRm(dir, options);
  }) as typeof fs.rmSync);
  const said = spyOn(console, "error").mockImplementation(() => {});
  try {
    const gone = s.seedThread("project-1 cache expiry").thread;
    fs.mkdirSync(threadNotesDir(gone), { recursive: true });
    fs.writeFileSync(path.join(threadNotesDir(gone), "index.md"), "- cache expiry: waits on the user\n");
    s.agent.archiveThread(gone);
    expect(s.deletion.delete(gone).ok).toBe(true);
    expect(s.env.agentStore.getThreadById(gone)).toBe(null);
    expect(fs.existsSync(path.join(threadNotesDir(gone), "index.md"))).toBe(true);
    expect(said.mock.calls.map((call) => call.map(String).join(" ")).some((line) => line.includes(threadResourcesDir(gone)))).toBe(true);
  } finally {
    rm.mockRestore();
    said.mockRestore();
    data.restore();
  }
});

test("archivedProjectsByThread matches workRanIn order and deduplication across archived threads", () => {
  const s = setup("md-del-bulk-proj-");
  const projA = seedProject(s.env.projects, { name: "alpha", tmuxSessionName: "proj-alpha" });
  const projB = seedProject(s.env.projects, { name: "beta", tmuxSessionName: "proj-beta" });
  const archived1 = s.agent.createManagerThread("first archived").id;
  const archived2 = s.agent.createManagerThread("second archived").id;
  const openThread = s.agent.createManagerThread("still open").id;

  const w1 = seedWorker(s.env.workers, projB, { name: "w-b-first", tmuxWindowName: "win-b-1", ownerThreadId: archived1 });
  const w2 = seedWorker(s.env.workers, projA, { name: "w-a-second", tmuxWindowName: "win-a-2", ownerThreadId: archived1 });
  const w3 = seedWorker(s.env.workers, projB, { name: "w-b-dup", tmuxWindowName: "win-b-3", ownerThreadId: archived1 });
  const w4 = seedWorker(s.env.workers, projA, { name: "w-a-open", tmuxWindowName: "win-a-4", ownerThreadId: openThread });
  s.db.prepare("update workers set created_at = ? where id = ?").run("2026-10-01T00:00:00.000Z", w1);
  s.db.prepare("update workers set created_at = ?, archived_at = ? where id = ?").run("2026-10-02T00:00:00.000Z", "2026-10-03T00:00:00.000Z", w2);
  s.db.prepare("update workers set created_at = ? where id = ?").run("2026-10-04T00:00:00.000Z", w3);
  s.db.prepare("update workers set created_at = ? where id = ?").run("2026-10-05T00:00:00.000Z", w4);
  s.agent.archiveThread(archived1);
  s.agent.archiveThread(archived2);

  const bulk = archivedProjectsByThread(s.db, [archived1, archived2]);
  const perThread = workRanIn({ workersStore: s.env.workers, projectsStore: s.env.projects });
  expect(bulk.get(archived1)).toEqual(["beta", "alpha"]);
  expect(bulk.get(archived1)).toEqual(perThread([archived1]));
  expect(bulk.has(archived2)).toBe(false);
  expect(bulk.has(openThread)).toBe(false);

  const deletionWithBulk = new ThreadDeletion({
    db: s.db,
    agentStore: s.agent,
    canvases: new CanvasStore(s.db, s.env.dir),
    archivedProjectsByThread: (ids) => archivedProjectsByThread(s.db, ids)
  });
  const byId = new Map(deletionWithBulk.archivedThreads().map((t) => [t.id, t]));
  expect(byId.get(archived1)!.projects).toEqual(["beta", "alpha"]);
  expect(byId.get(archived2)!.projects).toEqual([]);
});

test("archivedProjectsByThread matches workRanIn on identical created_at timestamps", () => {
  const s = setup("md-del-bulk-tie-");
  const projA = seedProject(s.env.projects, { name: "older-archive", tmuxSessionName: "tie-a" });
  const projB = seedProject(s.env.projects, { name: "newer-archive-1", tmuxSessionName: "tie-b" });
  const projD = seedProject(s.env.projects, { name: "newer-archive-2", tmuxSessionName: "tie-d" });
  const projC = seedProject(s.env.projects, { name: "still-active", tmuxSessionName: "tie-c" });
  const archived = s.agent.createManagerThread("tie test").id;
  const sameMs = "2026-10-01T12:00:00.000Z";
  const sameArchMs = "2026-10-05T00:00:00.000Z";

  const wOlderArch = seedWorker(s.env.workers, projA, { name: "w-old", tmuxWindowName: "win-old", ownerThreadId: archived });
  const wNewerArch1 = seedWorker(s.env.workers, projB, { name: "w-new-1", tmuxWindowName: "win-new-1", ownerThreadId: archived });
  const wNewerArch2 = seedWorker(s.env.workers, projD, { name: "w-new-2", tmuxWindowName: "win-new-2", ownerThreadId: archived });
  const wActive = seedWorker(s.env.workers, projC, { name: "w-act", tmuxWindowName: "win-act", ownerThreadId: archived });
  s.db.prepare("update workers set created_at = ?, archived_at = ? where id = ?").run(sameMs, "2026-10-02T00:00:00.000Z", wOlderArch);
  s.db.prepare("update workers set created_at = ?, archived_at = ? where id = ?").run(sameMs, sameArchMs, wNewerArch1);
  s.db.prepare("update workers set created_at = ?, archived_at = ? where id = ?").run(sameMs, sameArchMs, wNewerArch2);
  s.db.prepare("update workers set created_at = ?, archived_at = null where id = ?").run(sameMs, wActive);
  s.agent.archiveThread(archived);

  const perThread = workRanIn({ workersStore: s.env.workers, projectsStore: s.env.projects });
  expect(archivedProjectsByThread(s.db, [archived]).get(archived)).toEqual(perThread([archived]));
  expect(archivedProjectsByThread(s.db, [archived]).get(archived)).toEqual(["still-active", "newer-archive-1", "newer-archive-2", "older-archive"]);
});

test("untitled archived threads fall back to the first non-empty user line in bulk", () => {
  const s = setup("md-del-untitled-");
  const withText = s.agent.createManagerThread("").id;
  const empty = s.agent.createManagerThread("").id;
  s.agent.appendMessage({ threadId: withText, role: "user", source: "user", content: { type: "text", text: "\n  First real line\nSecond line" } });
  s.agent.archiveThread(withText);
  s.agent.archiveThread(empty);
  const byId = new Map(s.deletion.archivedThreads().map((t) => [t.id, t.title]));
  expect(byId.get(withText)).toBe("First real line");
  expect(byId.get(empty)).toBe("New thread");
});

test("deleting an archived thread linked to a task removes the link and publishes the updated task DTO", () => {
  const s = setup("md-del-task-notify-");
  const gone = s.seedThread("linked task thread");
  const events: Array<{ event: string; data: unknown }> = [];
  const sse = { emit: (event: string, data: unknown) => { events.push({ event, data }); } };
  const taskBoard = new TaskBoardService({
    db: s.db,
    agentStore: s.agent,
    sse: sse as never,
    threadDots: () => new Map(),
    workRanIn: workRanIn({ workersStore: s.env.workers, projectsStore: s.env.projects })
  });
  const created = taskBoard.create({ title: "Track cache work" }, "owner");
  expect(taskBoard.link(created.id, gone.thread)).toBe(true);
  const linked = taskBoard.detail(created.id)!;
  expect(linked.threads.map((t) => t.threadId)).toEqual([gone.thread]);
  expect(linked.labels.some((l) => l.name === "project-1")).toBe(true);

  const deletion = new ThreadDeletion({
    db: s.db,
    agentStore: s.agent,
    canvases: new CanvasStore(s.db, s.env.dir),
    sse,
    onDelete: (_threadId, deletedThreadIds) => taskBoard.threadsDeleting(deletedThreadIds)
  });
  events.length = 0;
  s.agent.archiveThread(gone.thread);
  expect(deletion.delete(gone.thread).ok).toBe(true);
  expect(s.count("task_board_threads", "thread_id = ?", gone.thread)).toBe(0);

  const taskUpdates = events.filter((e) => e.event === SSE_EVENTS.taskBoardTaskUpdated);
  expect(taskUpdates).toHaveLength(1);
  const updated = (taskUpdates[0]!.data as { task: { id: string; threads: Array<{ threadId: string }>; labels: Array<{ name: string }> } }).task;
  expect(updated.id).toBe(created.id);
  expect(updated.threads).toEqual([]);
  expect(updated.labels.some((l) => l.name === "project-1")).toBe(false);
});
