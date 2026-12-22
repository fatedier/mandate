import { afterEach, expect, setSystemTime, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "../helpers/fixtures.js";
import { saidAfterNotices, startSpokenUpdateSource } from "../../src/server/modules/voice/spoken-updates.js";
import { AgentSseEmitter } from "../../src/server/modules/sse/sse-events.js";
import { SSE_EVENTS } from "../../src/shared/api-contracts.js";

let env: StoresEnv | null = null;
afterEach(() => { setSystemTime(); env?.cleanup(); env = null; });

const LONG_AGO = "2000-01-01T00:00:00.000Z";

// What a turn said is its last words once it has ended. Read while it runs,
// "I'll take a look" would stand for the result, and the result would then
// count as told.
test("a turn still running has said nothing yet; once it ends, its last words", () => {
  env = freshStoresEnv("md-spoken-said-");
  const store = env.agentStore;
  const g = store.getOrCreatePersonalThread().id;
  const wake = store.createWake({ threadId: g, reason: "thread-notice", triggerMessageId: null });
  const say = (text: string) => store.appendMessage({ threadId: g, role: "assistant", source: "self", wakeId: wake.id, content: { type: "assistant", text, toolCalls: [] } });
  say("I will take a look.");
  expect(saidAfterNotices(store, g, { since: LONG_AGO })).toEqual([]);
  say("The search timeout is fixed.");
  store.finishWake(wake.id, "finished", null);
  expect(saidAfterNotices(store, g, { since: LONG_AGO })).toEqual([{ key: `said:${wake.id}`, text: "The search timeout is fixed." }]);
});

test("a session that opens while a notice's turn runs hears that turn's last words, once, when it ends", () => {
  env = freshStoresEnv("md-spoken-said-");
  const store = env.agentStore;
  const g = store.getOrCreatePersonalThread().id;
  const sse = new AgentSseEmitter();
  const subscribe = startSpokenUpdateSource({
    sse,
    waiting: () => [],
    personalThreadId: () => g,
    saidAfter: (query) => saidAfterNotices(store, g, query)
  });
  const wake = store.createWake({ threadId: g, reason: "thread-notice", triggerMessageId: null });
  const say = (text: string) => store.appendMessage({ threadId: g, role: "assistant", source: "self", wakeId: wake.id, content: { type: "assistant", text, toolCalls: [] } });
  say("I will take a look.");
  const heard: string[] = [];
  const stop = subscribe((text) => heard.push(text), { since: LONG_AGO, heard: new Set() });
  expect(heard).toStrictEqual([]);
  say("The search timeout is fixed.");
  store.finishWake(wake.id, "finished", null);
  sse.emit(SSE_EVENTS.agentWakeFinished, { threadId: g, wakeId: wake.id, status: "finished" });
  sse.emit(SSE_EVENTS.agentWakeFinished, { threadId: g, wakeId: wake.id, status: "finished" });
  expect(heard).toStrictEqual(["The search timeout is fixed."]);
  stop();
});
