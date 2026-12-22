import { afterEach, expect, test } from "bun:test";
import { mergeHistoryWords } from "../src/server/modules/agent/history-words.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";

// The chat history's words index does not merge its segments as a message is
// written (SQLite's automerge: a merge now and then made one write take
// tens of milliseconds, more on a busy disk); a timed step merges a bounded amount
// instead, so the index stays as quick to search.

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

const segments = (e: StoresEnv) => (e.store.db.prepare("select count(*) as n from agent_message_search_words_idx").get() as { n: number }).n;

test("a merge step folds the segments the writes left, and every message is still found", () => {
  env = freshStoresEnv("md-words-merge-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  for (let i = 0; i < 40; i++) {
    env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: `release checklist step ${i} zebra${i}` } });
  }
  const before = segments(env);
  mergeHistoryWords(env.store.db);
  mergeHistoryWords(env.store.db);
  expect(segments(env)).toBeLessThan(before);
  const matches = (word: string) => (env!.store.db.prepare("select count(*) as n from agent_message_search_words where agent_message_search_words match ?").get(word) as { n: number }).n;
  expect([matches("zebra7"), matches("checklist")]).toEqual([1, 40]);
});
