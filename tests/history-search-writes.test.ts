import { expect, test } from "bun:test";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { historyEnv } from "./helpers/history-env.js";

// What a search costs the server's thread besides its reads: the look for
// unindexed messages; it writes nothing else.

test("a search writes nothing once the index is whole", () => {
  const env = historyEnv();
  for (const text of ["rollout notes", "rollout plan", "rollout checklist"]) {
    env.agentStore.appendMessage({ threadId: env.thread.id, role: "user", source: "user", content: { type: "text", text } });
  }
  const db = env.store.db;
  const store = new AgentHistoryStore(db);
  const search = () => store.search({ callerThreadId: env.caller.id, projectId: env.projectId, query: "rollout", includeOwnThread: true });
  // The first search may still finish the index's backfill.
  search();
  const original = db.prepare.bind(db);
  const writes: string[] = [];
  (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
    if (/^\s*(insert|update|delete|replace)\b/i.test(sql)) writes.push(sql.trim().split("\n")[0]!);
    return original(sql);
  };
  try {
    expect(search().threads.map((thread) => thread.id)).toEqual([env.thread.id]);
  } finally {
    (db as unknown as { prepare: unknown }).prepare = original;
  }
  expect(writes).toEqual([]);
});
