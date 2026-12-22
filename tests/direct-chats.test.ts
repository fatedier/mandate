import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createDirectChats, DIRECT_CHAT_QUIET_MS } from "../src/server/modules/personal/direct-chats.js";
import type { StopVerdict, ThreadStop } from "../src/shared/thread-dot.js";
import type { ThreadNotice } from "../src/shared/thread-notice.js";
import { parseCut } from "./helpers/cut-line.js";
let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

const T0 = Date.parse("2026-11-17T10:00:00.000Z");
const MIN = 60_000;

function setup(opts: { tasksOf?: (threadId: string) => Array<{ id: string; title: string }> } = {}) {
  env = freshStoresEnv("md-direct-chats-");
  const stops = new Map<string, ThreadStop>();
  const duty = new Set<string>();
  const posts: Array<{ personalThreadId: string; notice: ThreadNotice; lastReply: string | null }> = [];
  let woken = 0;
  let refuse = 0;
  let verdict: () => Promise<StopVerdict | null> | null = () => null;
  const state = { now: T0 };
  const personal = env.agentStore.getOrCreatePersonalThread();
  const thread = env.agentStore.createManagerThread("Video migration");
  const build = () => createDirectChats({
    db: env!.store.db,
    agentStore: env!.agentStore,
    isDutyThread: (id) => duty.has(id),
    stopOf: (id) => stops.get(id) ?? null,
    verdictOf: () => verdict(),
    ...(opts.tasksOf ? { tasksOf: opts.tasksOf } : {}),
    post: (personalThreadId, notice, lastReply) => {
      if (refuse > 0) { refuse--; throw new Error("database is locked"); }
      posts.push({ personalThreadId, notice, lastReply });
      return () => { woken++; };
    },
    now: () => state.now
  });
  const at = (id: string, ms: number) => env!.store.db.prepare("update agent_messages set created_at = ? where id = ?").run(new Date(ms).toISOString(), id);
  /** The user's own words in `threadId`, written at `ms`. */
  const ownerSays = (text: string, ms: number, threadId = thread.id) => {
    const m = env!.agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text } });
    at(m.id, ms);
    return { ...m, createdAt: new Date(ms).toISOString() };
  };
  const reply = (text: string, ms: number, threadId = thread.id) => {
    const m = env!.agentStore.appendMessage({ threadId, role: "assistant", source: "self", content: { type: "assistant", text, toolCalls: [] } });
    at(m.id, ms);
    return m;
  };
  return Object.assign(state, {
    env, personal, thread, stops, duty, posts, build, ownerSays, reply,
    woken: () => woken,
    refuseNext: () => { refuse++; },
    setVerdict: (next: () => Promise<StopVerdict | null> | null) => { verdict = next; }
  });
}

test("told once across a restart, and a post refused is told on the next round", async () => {
  const s = setup();
  s.stops.set(s.thread.id, "stopped");
  s.ownerSays("Ship it.", T0);
  s.now = T0 + DIRECT_CHAT_QUIET_MS;
  s.refuseNext();
  await s.build().tick();
  expect(s.posts).toEqual([]);
  await s.build().tick();
  expect(s.posts).toHaveLength(1);
  await s.build().tick();
  expect(s.posts).toHaveLength(1);
});

test("what the user said and the reply are cut at 1,500 characters, the whole saved; the thread's tasks are named", async () => {
  let threadId = "";
  const s = setup({ tasksOf: (id) => (id === threadId ? [{ id: "tsk_video", title: "Video migration" }] : []) });
  threadId = s.thread.id;
  const jobs = s.build();
  s.stops.set(s.thread.id, "stopped");
  const said = `Long brief. ${"x".repeat(2000)}`;
  const answer = `Long answer. ${"y".repeat(2000)}`;
  s.ownerSays(said, T0);
  s.reply(answer, T0 + MIN);
  s.now = T0 + DIRECT_CHAT_QUIET_MS;
  await jobs.tick();
  const [post] = s.posts;
  expect(parseCut(post!.notice.words!)).toEqual({ kept: said.slice(0, 1500), first: 1500, of: said.length, whole: said });
  expect(parseCut(post!.lastReply!)).toEqual({ kept: answer.slice(0, 1500), first: 1500, of: answer.length, whole: answer });
  expect(post!.notice.tasks).toEqual([{ id: "tsk_video", title: "Video migration" }]);
});

// A word sent while the thread worked waits in its queue; it was
// said when it was sent, not when the thread took it in.
test("a word queued while the thread worked counts from when the user sent it", async () => {
  const s = setup();
  const jobs = s.build();
  s.stops.set(s.thread.id, "stopped");
  const sentAt = new Date(T0).toISOString();
  const queued = s.env.agentStore.appendMessage({ threadId: s.thread.id, role: "user", source: "user", content: { type: "text", text: "Also the docs.", arrivedAt: sentAt } });
  s.env.store.db.prepare("update agent_messages set created_at = ? where id = ?").run(new Date(T0 + 10 * MIN).toISOString(), queued.id);
  s.now = T0 + DIRECT_CHAT_QUIET_MS;
  await jobs.tick();
  expect(s.posts.map((p) => p.notice.chat)).toStrictEqual([{ from: sentAt, to: sentAt, messages: 1 }]);
});
