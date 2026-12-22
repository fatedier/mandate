import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { truncateChatToolResults } from "../src/server/platform/db/retention.js";
import { runRetentionPass } from "./helpers/retention.js";
import { truncateToolResultContent } from "../src/server/platform/db/tool-result-truncate.js";
import { onCleanup } from "./helpers/cleanup.js";
import { preparedBy } from "./helpers/sql-watch.js";

/** A database for one test, closed after it. */
function memoryDb(): Database {
  const db = new Database(":memory:");
  onCleanup(() => db.close());
  return db;
}

function seed(db: Database): void {
  db.exec(`
    create table agent_messages (
      id text primary key, thread_id text not null, seq integer not null,
      role text not null, source text not null default 'user',
      content text not null, created_at text not null
    )
  `);
}

function addRow(
  db: Database,
  id: string, threadId: string, createdAt: string, result: unknown
): void {
  db.prepare(
    "insert into agent_messages (id, thread_id, seq, role, source, content, created_at) values (?,?,?,?,?,?,?)"
  ).run(id, threadId, 1, "tool", "tool",
    JSON.stringify({ type: "tool_result", toolCallId: `c_${id}`, toolName: "bash", result }),
    createdAt);
}

function resultOf(db: Database, id: string): unknown {
  const row = db.prepare("select content from agent_messages where id = ?").get(id) as { content: string };
  return JSON.parse(row.content).result;
}

/** How many rows the pass still has work on, answered by the JS guard itself
 *  rather than by a restatement of its rules -- truncateToolResultContent() is
 *  what actually decides whether a row changes, so it is the only honest oracle
 *  for "the backlog is drained". */
function backlog(db: Database, headChars = 2000): number {
  const rows = db.prepare("select content from agent_messages").all() as Array<{ content: string }>;
  return rows.filter((r) => truncateToolResultContent(r.content, headChars) !== null).length;
}

const SILENT_THREAD = {
  headChars: 2000, cutoffIso: "2100-01-01T00:00:00.000Z", maxRows: 200, overCeiling: false
};

test("content that is not readable JSON is skipped rather than aborting the pass", () => {
  const db = memoryDb();
  seed(db);
  db.prepare(
    "insert into agent_messages (id, thread_id, seq, role, source, content, created_at) values (?,?,?,?,?,?,?)"
  ).run("bad", "t-old", 1, "tool", "tool", `{not json at all${"!".repeat(3000)}`, "2020-01-01T00:00:00.000Z");
  addRow(db, "good", "t-old", "2020-01-01T00:00:00.000Z", "s".repeat(5000));

  // json_extract() raises "malformed JSON" rather than returning null, so an
  // unguarded predicate would take the whole pass down on this row.
  expect(truncateChatToolResults(db, SILENT_THREAD)).toBe(1);
  expect(String(resultOf(db, "good"))).toContain("[truncated, original 5000 chars]");
  expect(backlog(db)).toBe(0);
});

// runRetentionPass() also touches runtime-context and llm_calls, so this needs
// the fuller schema rather than the two-column `seed()` above.
function seedFullSchema(db: Database): void {
  db.exec(`
    create table agent_messages (
      id text primary key, thread_id text not null, seq integer not null,
      role text not null, source text not null default 'user',
      source_thread_id text, wake_id text,
      content text not null, created_at text not null
    );
    create index idx_agent_messages_thread_seq on agent_messages(thread_id, seq);
    create table llm_calls (
      id text primary key, purpose text not null,
      metadata_json text, usage_json text, error_json text,
      created_at text not null
    );
    create table agent_threads (
      id text primary key, scope text not null default 'overview',
      created_at text not null, updated_at text not null
    );
    -- The backlog units' tables, empty here (retention-backlogs.test.ts).
    create table agent_mailbox (id text primary key, status text not null, delivered_at text, wake_id text);
    create table agent_wakes (id text primary key, status text not null);
    create table agent_message_search_skipped (message_id text primary key, indexed_at text not null);
    create table agent_message_search_words_state (key text primary key, value text not null);
  `);
}

// The table is measured once a day (a full scan); the limit can change any
// time in Settings. The day's measure is kept, and each pass weighs it
// against the limit it is given.
test("a limit changed in the settings counts from the next pass, without measuring the table again", () => {
  const now = new Date("2026-06-01T00:00:00.000Z");
  const db = memoryDb();
  seedFullSchema(db);
  addRow(db, "big", "t-active", now.toISOString(), "y".repeat(600));
  const retention = { chatRetentionDays: 90, chatMaxTableBytes: 10_000, chatToolResultHeadChars: 50 };
  expect(runRetentionPass(db, now, retention).toolResultsTruncated).toBe(0);
  const anHourLater = new Date(now.getTime() + 60 * 60 * 1000);
  const sql = preparedBy(db, () => expect(runRetentionPass(db, anHourLater, { ...retention, chatMaxTableBytes: 500 }).toolResultsTruncated).toBe(1));
  expect(sql.some((s) => s.includes("sum(length(content))"))).toBe(false);
});
