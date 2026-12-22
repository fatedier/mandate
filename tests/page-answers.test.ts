import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import type { buildAgentRuntime } from "../src/server/runtime/agent-runtime.js";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { PageStore } from "../src/server/modules/page/page-store.js";
import { PageAnswers } from "../src/server/modules/page/page-answers.js";
import { mountPageRoutes } from "../src/server/modules/page/page-routes.js";
import { API_ROUTES, type SseEvent } from "../src/shared/api-contracts.js";
import { allMessages } from "./helpers/thread-messages.js";

let env: StoresEnv | null = null;
let runtime: ReturnType<typeof buildAgentRuntime> | null = null;
afterEach(() => { runtime?.dispose(); runtime = null; });

function setup() {
  env = freshStoresEnv("md-page-answers-");
  const events: SseEvent[] = [];
  const sse = { emit: (event: string, data: unknown) => { events.push({ event, data } as SseEvent); } };
  const store = new PageStore(env.store.db);
  const answers = new PageAnswers({ store, agentStore: env.agentStore, sse });
  const app = new Hono();
  mountPageRoutes(app, { pageStore: store, answers });
  const post = (body: string) => app.request(API_ROUTES.agentPageAnswers, { method: "POST", headers: { "content-type": "application/json" }, body });
  return { store, answers, app, post, events, sse };
}

test("an answer over 8 KB or not JSON is refused", async () => {
  const s = setup();
  expect((await s.post(JSON.stringify({ value: "x".repeat(8_200) }))).status).toBe(413);
  // Counted in bytes: 4,096 two-byte characters plus the quotes are over.
  expect((await s.post(JSON.stringify({ value: "é".repeat(4_096) }))).status).toBe(413);
  expect((await s.post(JSON.stringify({ value: "é".repeat(4_000) }))).status).toBe(200);
  expect((await s.post("{ not json"))).toMatchObject({ status: 400 });
  expect((await s.post(JSON.stringify({ other: 1 }))).status).toBe(400);
  expect((await s.post("x".repeat(100_000))).status).toBe(413);
  expect(env!.store.db.prepare("select count(*) as n from agent_page_answers").get()).toEqual({ n: 1 });
});

// Its note was taken in by one write and the answer marked read by the next:
// a refused second write left an answer that reached the personal agent unread for
// good, counting toward the cap until the page could answer no more.
test("an answer's note and its read mark go in together: a refused mark leaves both for the next drain", async () => {
  const s = setup();
  const res = await s.post(JSON.stringify({ value: { pick: "c" } }));
  const { answer } = await res.json() as { answer: { id: string } };
  const personal = env!.agentStore.getOrCreatePersonalThread();
  runtime = testAgentRuntime(env!, { page: { dir: "/nonexistent/page", publisher: { afterAgentTurn: () => {}, afterSubagent: () => false, writeStarted: () => {} }, answers: s.answers } });
  const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  const real = s.store.markDelivered.bind(s.store);
  let refuse = true;
  s.store.markDelivered = (ids) => {
    if (refuse) { refuse = false; throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); }
    return real(ids);
  };
  const drain = async () => {
    const wake = env!.agentStore.createWake({ threadId: personal.id, reason: "user", triggerMessageId: null });
    await deps.preWakeHook!(personal.id, stub<Parameters<NonNullable<typeof deps.preWakeHook>>[1]>({ wakeId: wake.id, reason: "user" }));
  };
  await expect(drain()).rejects.toThrow("database is locked");
  expect(allMessages(env!.agentStore, personal.id)).toStrictEqual([]);
  expect(s.answers.list(50).map((a) => [a.id, a.read])).toEqual([[answer.id, false]]);
  expect(s.events.filter((e) => e.event === "agentPageAnswer")).toHaveLength(1);
  await drain();
  expect(allMessages(env!.agentStore, personal.id).map((m) => m.source)).toEqual(["page-input"]);
  expect(s.answers.list(50).map((a) => [a.id, a.read])).toEqual([[answer.id, true]]);
  expect(s.events.filter((e) => e.event === "agentPageAnswer").map((e) => (e.data as { answer: { read: boolean } }).answer.read)).toStrictEqual([false, true]);
});
