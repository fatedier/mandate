import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { createTaskNotices } from "../src/server/modules/task-board/task-notices.js";
import { threadNoticeOf } from "../src/shared/thread-notice.js";
import type { StopVerdict, ThreadStop } from "../src/shared/thread-dot.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

interface Posted { to: string; key: string; kind: string; source: string; content: { text: string; metadata?: Record<string, unknown> } }

function setup(prefix: string) {
  env = freshStoresEnv(prefix);
  // Set up before the wake the reminder tests say started (09:00).
  let now = Date.parse("2026-11-09T08:00:00.000Z");
  const board = new TaskBoardService({ db: env.store.db, agentStore: env.agentStore, sse: { emit: () => {} } as never, threadDots: () => new Map(), now: () => now });
  const posts: Posted[] = [];
  let woken = 0;
  const stops = new Map<string, ThreadStop>();
  const waiting = new Set<string>();
  const asking = new Set<string>();
  const present = new Set<string>();
  // The stop check's answer for a thread that stopped: a judgement under way
  // (never answered unless a test says), or none to wait for (the check off).
  let verdict: () => Promise<StopVerdict | null> | null = () => new Promise(() => {});
  let refuse = 0;
  const db = env.store.db;
  const notices = createTaskNotices({
    taskBoard: board,
    agentStore: env.agentStore,
    workersStore: env.workers,
    inbox: { post: (m) => {
      if (refuse > 0) { refuse--; throw new Error("database is locked"); }
      posts.push(m as never);
      return { wake: () => { if (m.kind !== "note") woken++; } } as never;
    } },
    stopOf: (id) => stops.get(id) ?? null,
    hasOpenWait: (id) => waiting.has(id),
    isDutyThread: () => false,
    asksUser: (id) => asking.has(id),
    ownerInThread: (id) => present.has(id),
    stopVerdict: () => verdict(),
    transaction: (work) => db.transaction(work).immediate(),
  });
  const thread = env.agentStore.createManagerThread("Catalogue search source");
  const task = board.create({ title: "Book data from one source" }, "owner");
  board.link(task.id, thread.id);
  // A verdict comes for a thread that stopped.
  stops.set(thread.id, "stopped");
  const reply = (text: string) => env!.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text } });
  const ownerSays = (text: string) => env!.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text } });
  return {
    env, board, notices, posts, woken: () => woken, stops, waiting, asking, present, thread, task, reply, ownerSays,
    setNow: (iso: string) => { now = Date.parse(iso); },
    setVerdict: (next: () => Promise<StopVerdict | null> | null) => { verdict = next; },
    refuseNext: () => { refuse++; }
  };
}

test("a decision or needs-you stop is a note", () => {
  const s = setup("md-tn-quiet-");
  const r = s.reply("Two options: keep or drop.");
  s.notices.noteVerdict(s.thread.id, { replySeq: r.seq, outcome: "decision" });
  s.reply("Which one?");
  s.stops.set(s.thread.id, "needs_you");
  s.notices.noteSettled(s.thread.id);
  expect(s.posts.map((p) => p.kind)).toEqual(["note", "note"]);
  expect(s.woken()).toBe(0);
});

// What the hand-off told is not told again (a wait that just ended with this
// stop); what it did not tell is (a failure after a request it already
// answered).
test("a stop the hand-off told is not told again; a later one is", () => {
  const s = setup("md-tn-told-");
  s.reply("Trying the provider.");
  s.stops.set(s.thread.id, "failed");
  s.notices.toldByHandoff(s.thread.id);
  s.notices.noteSettled(s.thread.id);
  expect(s.posts).toEqual([]);
  s.ownerSays("Try again.");
  s.reply("Failed again.");
  s.notices.noteSettled(s.thread.id);
  expect(s.posts.map((p) => p.kind)).toEqual(["lifecycle"]);
});

test("a deleted task is not named", () => {
  const s = setup("md-tn-deleted-");
  const second = s.board.create({ title: "Gone task" }, "owner");
  s.board.link(second.id, s.thread.id);
  s.board.remove(second.id);
  const r = s.reply("Done.");
  s.notices.noteVerdict(s.thread.id, { replySeq: r.seq, outcome: "result" });
  expect(threadNoticeOf(s.posts[0]!.content as never)?.tasks).toEqual([{ id: s.task.id, title: "Book data from one source" }]);
});
