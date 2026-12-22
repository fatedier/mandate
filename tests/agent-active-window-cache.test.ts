import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { freshAgentEnv } from "./helpers/fixtures.js";
import { statementsRan } from "./helpers/sql-watch.js";

// A conversation's window is kept in memory between reads and caught up by
// what came after it. Whatever changed in between, a read gives what a fresh
// read of the database gives — that is the whole contract — and a read of a
// window held reads only the rows that are new.

type Env = ReturnType<typeof freshAgentEnv>;

/** The window as a store holding nothing reads it now. */
const fresh = (env: Env, threadId: string) => new AgentStore(env.store.db).getActiveMessages(threadId);

function say(env: Env, threadId: string, text: string) {
  return env.agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text } });
}

function toolTurn(env: Env, threadId: string, callId: string, result: string) {
  const call = env.agentStore.appendMessage({ threadId, role: "assistant", source: "self", content: { type: "assistant", text: "", toolCalls: [{ toolCallId: callId, toolName: "bash", args: { command: "ls" } }] } });
  const output = env.agentStore.appendMessage({ threadId, role: "tool", source: "self", content: { type: "tool_result", toolCallId: callId, toolName: "bash", result } });
  return { call, output };
}

/** Rows the statements reading agent_messages returned while `fn` ran. */
function messageRowsRead(db: Database, fn: () => unknown): number {
  const { ran } = statementsRan(db, /from agent_messages\b/, fn);
  return ran.reduce((rows, run) => rows + (run.method === "all" ? (run.result as unknown[]).length : run.method === "get" && run.result ? 1 : 0), 0);
}

test("a compaction's summary, with kept and shortened turns, makes the next read the new window", () => {
  const env = freshAgentEnv("md-window-summary-");
  const thread = env.agentStore.getOrCreateThread("worker", "wkr-summary");
  const kept = say(env, thread.id, "keep this ask");
  const long = say(env, thread.id, "a very long paste ".repeat(50));
  toolTurn(env, thread.id, "call_1", "output");
  env.agentStore.getActiveMessages(thread.id);
  const summary = env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "compression",
    content: { type: "summary", summary: "what came before", replacedRange: [1, 4], replacedCount: 4, compactedCount: 4, retained: [{ id: kept.id }, { id: long.id, truncatedText: "a very long paste [truncated]" }] }
  });
  const after = say(env, thread.id, "next ask");
  const held = env.agentStore.getActiveMessages(thread.id);
  expect(held).toEqual(fresh(env, thread.id));
  expect(held.map((m) => m.id)).toEqual([kept.id, long.id, summary.id, after.id]);
  expect(held[1]!.content).toMatchObject({ text: "a very long paste [truncated]" });
});

test("over the size cap the least recently used window goes", () => {
  const env = freshAgentEnv("md-window-cap-");
  const a = env.agentStore.getOrCreateThread("worker", "wkr-a");
  const b = env.agentStore.getOrCreateThread("worker", "wkr-b");
  for (let i = 0; i < 20; i++) { say(env, a.id, `a ${i}`); say(env, b.id, `b ${i}`); }
  const probe = new AgentStore(env.store.db);
  probe.getActiveMessages(a.id);
  const store = new AgentStore(env.store.db, { activeWindow: { maxBytes: probe.heldWindows().bytes + 1 } });
  store.getActiveMessages(a.id);
  store.getActiveMessages(b.id);
  expect(store.heldWindows().threads).toBe(1);
  expect(store.getActiveMessages(b.id)).toEqual(fresh(env, b.id));
  expect(messageRowsRead(env.store.db, () => store.getActiveMessages(a.id))).toBeGreaterThanOrEqual(20);
  expect(store.getActiveMessages(a.id)).toEqual(fresh(env, a.id));
});
