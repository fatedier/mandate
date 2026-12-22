import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { deleteJson } from "./helpers/test-app.js";
import { MessageDeletion } from "../src/server/modules/agent/message-delete.js";
import { mountAgentsRoutes } from "../src/server/modules/agent/agents-api.js";
import type { AgentMessageContent } from "../src/shared/agent-message-types.js";

// The owner deletes a message of their own that the agent has not answered:
// one they typed, with nothing from the agent after it before the next
// message that came in, and no turn of it still running. It goes from the
// conversation the agent reads, from search, and from every open page.

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

const ANSWERED = "The agent has answered this message, so it can't be deleted.";
function setup(prefix: string, running: () => boolean = () => false, now?: () => number) {
  env = freshStoresEnv(prefix);
  const store = env.agentStore;
  const thread = store.createManagerThread("Billing research");
  const events: Array<[string, unknown]> = [];
  const told: string[] = [];
  const deletion = new MessageDeletion({
    db: env.store.db, agentStore: store, isRunning: running, ...(now ? { now } : {}),
    sse: { emit: (event: string, data: unknown) => { events.push([event, data]); } } as never,
    onDeleted: (threadId) => { told.push(threadId); }
  });
  const add = (role: "user" | "assistant" | "tool" | "system", source: string, content: AgentMessageContent) =>
    store.appendMessage({ threadId: thread.id, role, source: source as never, content });
  return {
    env, store, thread, deletion, events, told,
    say: (text: string, over: Record<string, unknown> = {}) => add("user", "user", { type: "text", text, ...over } as AgentMessageContent),
    context: () => add("user", "runtime-context", { type: "text", text: "[runtime_context]\nNothing new.", metadata: { runtimeContextKind: "update" } }),
    reply: (text: string) => add("assistant", "self", { type: "assistant", text } as AgentMessageContent),
    result: () => add("tool", "self", { type: "tool_result", toolCallId: "call_1", toolName: "bash", result: "ok" } as AgentMessageContent),
    failed: () => add("system", "wake-failure", { type: "wake_failure", status: "error", message: "LLM call failed", stepCount: 0 }),
    notice: (text: string) => add("user", "thread-notice", { type: "text", text }),
    /** A row the runtime writes for the model alone, or a note the model reads and the chat never draws. */
    unseen: (source: "plan-reminder" | "output-limit" | "page-input") => add("user", source, { type: "text", text: `[${source}]` }),
    texts: () => store.getMessagesPage(thread.id, { limit: 50 }).map((m) => `${m.source}:${m.content.type === "text" || m.content.type === "assistant" ? m.content.text : m.content.type}`).reverse()
  };
}

test("the line a failed turn left under it goes with it", () => {
  const t = setup("md-msgdel-failed-");
  const stray = t.say("Start the report");
  t.context();
  const failure = t.failed();
  const next = t.say("Try again");
  expect(t.deletion.delete(t.thread.id, stray.id)).toEqual({ ok: true, removed: [stray.id, failure.id] });
  expect(t.store.getMessageById(failure.id)).toBe(null);
  expect(t.store.getMessageById(next.id) !== null).toBe(true);
});

test("the route deletes it, and says why when it will not", async () => {
  const t = setup("md-msgdel-route-");
  const hono = new Hono();
  mountAgentsRoutes(hono, { agentStore: t.store, messageDeletion: t.deletion } as never);
  const answered = t.say("Start the report");
  t.reply("On it.");
  const stray = t.say("waf");
  const path = (id: string) => `/api/agents/threads/${t.thread.id}/messages/${id}`;
  const refused = await deleteJson(hono, path(answered.id));
  expect([refused.status, refused.body]).toEqual([409, { error: ANSWERED }]);
  const done = await deleteJson(hono, path(stray.id));
  expect([done.status, done.body]).toEqual([200, { ok: true, removed: [stray.id] }]);
  expect((await deleteJson(hono, path(stray.id))).status).toBe(404);
});

test("that a message was deleted is kept for 30 days", () => {
  let now = Date.parse("2026-03-01T00:00:00.000Z");
  const t = setup("md-msgdel-kept-", () => false, () => now);
  const early = t.say("waf");
  expect(t.deletion.delete(t.thread.id, early.id)).toMatchObject({ ok: true });
  now += 29 * 24 * 3_600_000;
  const later = t.say("wfa");
  expect(t.deletion.delete(t.thread.id, later.id)).toMatchObject({ ok: true });
  expect(t.deletion.deletedIn(t.thread.id)).toEqual([early.id, later.id]);
  now += 2 * 24 * 3_600_000;
  const last = t.say("awf");
  expect(t.deletion.delete(t.thread.id, last.id)).toMatchObject({ ok: true });
  expect(t.deletion.deletedIn(t.thread.id)).toEqual([later.id, last.id]);
});
