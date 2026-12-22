import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { closeInterruptedDreamRuns } from "../src/server/modules/memory/dream.js";
import { historyEnv } from "./helpers/history-env.js";
import { watchStatements } from "./helpers/sql-watch.js";

// A transaction that reads and then writes takes the write lock when it
// starts. Taken only at its first write, another connection's commit in
// between (a worker's, or a second process's) leaves what it read stale, and
// SQLite fails the write at once instead of waiting for the lock.

type Env = ReturnType<typeof historyEnv>;

/** Runs `operation` on `db` with a second connection trying to commit a write
 *  just before the operation's first write statement, inside its transaction:
 *  whether that write got in, and what the operation returned. */
function withWriterBetween<T>(env: Env, operation: () => T): { otherWrote: boolean; result: T } {
  const db = env.store.db;
  const other = new Database(path.join(env.dir, "mandate.db"));
  other.exec("pragma busy_timeout = 0");
  other.exec("create table if not exists elsewhere (x integer)");
  let tried = false;
  let otherWrote = false;
  const watch = watchStatements(db, undefined, (sql) => {
    if (!tried && db.inTransaction && /^\s*(insert|update|delete)\b/i.test(sql)) {
      tried = true;
      try {
        other.prepare("insert into elsewhere (x) values (1)").run();
        otherWrote = true;
      } catch {
        // Kept out: the operation holds the write lock.
      }
    }
  });
  try {
    const result = operation();
    expect(tried).toBe(true);
    return { otherWrote, result };
  } finally {
    watch.stop();
    other.close();
  }
}

test("closing the dream runs a restart interrupted holds the write lock from its start", () => {
  const env = historyEnv();
  env.store.db.prepare("insert into memory_dream_runs (id, trigger, status, phase, started_at) values ('dr_1', 'schedule', 'running', 'user', '2026-05-08T00:00:00.000Z')").run();
  const { otherWrote, result } = withWriterBetween(env, () => closeInterruptedDreamRuns(env.store.db));
  expect([otherWrote, result]).toEqual([false, 1]);
});
