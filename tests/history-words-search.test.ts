import { expect, test } from "bun:test";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { historyEnv } from "./helpers/history-env.js";

// chat_history_search reads the words index: a Chinese word inside a clause
// is found, a time range bounds the index itself, and when no word matches,
// each term is looked for as text.

type Env = ReturnType<typeof historyEnv>;
const say = (env: Env, threadId: string, text: string) =>
  env.agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text } });
const hitsOf = (result: ReturnType<AgentHistoryStore["search"]>) => result.threads.flatMap((r) => r.hits.map((h) => h.messageId)).sort();
const search = (env: Env, query: string, extra: Partial<Parameters<AgentHistoryStore["search"]>[0]> = {}) =>
  new AgentHistoryStore(env.store.db).search({ callerThreadId: env.caller.id, projectId: env.projectId, query, includeOwnThread: true, ...extra });

// A search's fill does not wipe the whole index when the ICU changes.
test("search: an index another segmenter wrote is left for the background, and the old index answers", () => {
  const env = historyEnv();
  const clause = say(env, env.thread.id, "数据库 迁移");
  search(env, "数据库");
  env.store.db.prepare("update agent_message_search_words_state set value = 'icu-older' where key = 'version'").run();
  const rows = () => (env.store.db.prepare("select count(*) as n from agent_message_search_word_keys").get() as { n: number }).n;
  expect(rows()).toBe(1);
  expect(hitsOf(search(env, "数据库"))).toEqual([clause.id]);
  expect(rows()).toBe(1);
  expect(env.store.db.prepare("select value from agent_message_search_words_state where key = 'version'").get()).toEqual({ value: "icu-older" });
});
