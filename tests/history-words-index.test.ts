import { expect, test } from "bun:test";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { fillHistoryWords, runHistoryWordsFill } from "../src/server/modules/agent/history-words.js";
import { historyEnv } from "./helpers/history-env.js";

// The words index: every write keeps it; a background fill reads in what it
// lacks (a first fill, a new ICU's split, rows a data script rewrote before it
// started a pass). The old index is kept only where an SQLite too old for the
// words index runs.

type Env = ReturnType<typeof historyEnv>;
/** The entries a words-index query finds. */
const matches = (env: Env, fts: string) => (env.store.db.prepare(`
  select k.entry_id from agent_message_search_words w join agent_message_search_word_keys k on k.word_rowid = w.rowid
  where agent_message_search_words match ?`).all(fts) as Array<{ entry_id: string }>).map((r) => r.entry_id);
/** A new pass from the first entry, as a data script that changed entries
 *  without their words starts one. */
const startPass = (env: Env) =>
  env.store.db.exec("update agent_message_search_words_state set value = '0' where key in ('ready', 'cursor', 'keyCursor')");
const say = (env: Env, text: string) =>
  env.agentStore.appendMessage({ threadId: env.thread.id, role: "user", source: "user", content: { type: "text", text } });

/** Runs fill steps until the index is ready: the steps taken and rows filled. */
function fillAll(env: Env, opts: { batch: number; version: string; reset?: boolean }) {
  let steps = 0, filled = 0;
  for (;;) {
    const r = fillHistoryWords(env.store.db, opts);
    steps += 1; filled += r.filled;
    if (r.ready) return { steps, filled };
    if (steps > 1000) throw new Error("no end");
  }
}
/** Watches which entries each fill step reads, by the entries query's shape. */
function watchReads(env: Env): string[] {
  const read: string[] = [];
  const db = env.store.db;
  const prepare = db.prepare.bind(db);
  (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes("e.content_text, e.tool_names_json")) return statement;
    const all = statement.all.bind(statement);
    return Object.assign(statement, { all: (...args: unknown[]) => { const rows = all(...(args as [])) as Array<{ id: string }>; read.push(...rows.map((r) => r.id)); return rows; } });
  }) as typeof db.prepare;
  return read;
}

// Without brackets the cursor would bound only the stale rows, and every step
// would read missing ones from the first entry on.
test("a step reads only the entries in its window, missing and stale alike", () => {
  const env = historyEnv();
  const messages = Array.from({ length: 5 }, (_, k) => say(env, `note ${k}`));
  fillAll(env, { batch: 10, version: "icu-test" });
  const db = env.store.db;
  // The first entry lost its words, the last one's are stale.
  db.prepare("delete from agent_message_search_words where rowid = (select word_rowid from agent_message_search_word_keys where entry_id = ?)").run(`hidx_${messages[0]!.id}`);
  db.prepare("delete from agent_message_search_word_keys where entry_id = ?").run(`hidx_${messages[0]!.id}`);
  db.prepare("update agent_message_search_word_keys set indexed_at = 'older' where entry_id = ?").run(`hidx_${messages[4]!.id}`);
  startPass(env);
  const read = watchReads(env);
  const queue: Array<() => void> = [];
  runHistoryWordsFill(db, { schedule: (step) => queue.push(step), batch: 2, version: "icu-test" });
  queue.shift()!();
  expect(read).toEqual([`hidx_${messages[0]!.id}`]);
  while (queue.length > 0) queue.shift()!();
  expect(read).toEqual([`hidx_${messages[0]!.id}`, `hidx_${messages[4]!.id}`]);
});

/** Makes the next statements matching `sql` fail as SQLite does when the
 *  database is full or locked, `times` times. */
function failing(env: Env, sql: string, code: string, times: number): void {
  const db = env.store.db;
  const prepare = db.prepare.bind(db);
  let left = times;
  (db as { prepare: typeof db.prepare }).prepare = ((text: string) => {
    if (left > 0 && text.includes(sql)) {
      left -= 1;
      throw Object.assign(new Error(`${code}: injected`), { code });
    }
    return prepare(text);
  }) as typeof db.prepare;
}

// A backfill that fails on a full or locked database does not mark the
// message skipped, which nothing would index again.
test("a message the backfill could not index for a full or locked database is tried again, not skipped", () => {
  const env = historyEnv();
  const db = env.store.db;
  const message = say(env, "我们讨论了数据库迁移的方案");
  // As if its indexing had failed when it was written: no entry yet.
  db.prepare("delete from agent_message_search_words where rowid = (select word_rowid from agent_message_search_word_keys where entry_id = ?)").run(`hidx_${message.id}`);
  db.prepare("delete from agent_message_search_word_keys where entry_id = ?").run(`hidx_${message.id}`);
  db.prepare("delete from agent_message_search_entries where message_id = ?").run(message.id);
  failing(env, "insert into agent_message_search_words (", "SQLITE_FULL", 1);
  new AgentHistoryStore(db).backfill();
  expect(db.prepare("select count(*) as n from agent_message_search_skipped where message_id = ?").get(message.id)).toEqual({ n: 0 });
  new AgentHistoryStore(db).backfill();
  expect(matches(env, '"数据 库"')).toEqual([`hidx_${message.id}`]);
});
