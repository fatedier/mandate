import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runRetentionPass } from "./helpers/retention.js";

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    create table agent_messages (
      id text primary key,
      thread_id text not null,
      seq integer not null,
      role text not null,
      source text not null default 'user',
      source_thread_id text,
      wake_id text,
      content text not null,
      created_at text not null
    );
    create index idx_agent_messages_thread_seq on agent_messages(thread_id, seq);
    create table llm_calls (
      id text primary key,
      purpose text not null,
      metadata_json text,
      usage_json text,
      error_json text,
      created_at text not null,
      -- The price columns: retention must leave them as they are.
      cost_micros integer,
      cost_source text,
      reported_cost_micros integer,
      provider_name text
    );
    -- The tool-result unit's idle gate probes this table for a thread that has
    -- gone silent; no rows are inserted here, so that gate stays shut and these
    -- tests exercise only the two units they are about.
    create table agent_threads (
      id text primary key,
      scope text not null default 'overview',
      created_at text not null,
      updated_at text not null
    );
    -- The backlog units' tables, empty here (retention-backlogs.test.ts).
    create table agent_mailbox (id text primary key, status text not null, delivered_at text, wake_id text);
    create table agent_wakes (id text primary key, status text not null);
    create table agent_message_search_skipped (message_id text primary key, indexed_at text not null);
    create table agent_message_search_words_state (key text primary key, value text not null);
  `);
  return db;
}

let seq = 0;
function addMessage(db: Database, threadId: string, source: string, content: string) {
  seq += 1;
  db.prepare(
    `insert into agent_messages (id, thread_id, seq, role, source, content, created_at)
     values (?, ?, ?, 'user', ?, ?, '2026-07-01T00:00:00.000Z')`
  ).run(`m${seq}`, threadId, seq, source, content);
  return `m${seq}`;
}
const initial = (n: number) => `{"type":"text","metadata":{"runtimeContextKind":"initial"},"text":"[initial_context] ${n}"}`;
const update = (n: number) => `{"type":"text","text":"update ${n}"}`;

function remaining(db: Database, threadId: string): string[] {
  return (db.prepare(
    "select content from agent_messages where thread_id = ? order by seq"
  ).all(threadId) as Array<{ content: string }>).map((r) => r.content);
}

// Rows that sit after a genuine initial marker and must not count as a newer
// one: a row that counted would delete the real marker behind it. The kind
// decides, never the text.
const notMarkers: { name: string; content: string }[] = [
  { name: "text that opens with the marker but carries no kind is not a marker",
    content: `{"type":"text","text":"[initial_context] quoted"}` },
  { name: "an update kind is not a marker, whatever its text says",
    content: `{"type":"text","metadata":{"runtimeContextKind":"update"},"text":"[initial_context] quoted"}` }
];

test.each(notMarkers)("$name", ({ content }) => {
  const db = freshDb();
  addMessage(db, "t-decoy", "runtime-context", initial(1));
  addMessage(db, "t-decoy", "runtime-context", content);

  expect(runRetentionPass(db).runtimeContextDeleted).toBe(0);
  expect(remaining(db, "t-decoy")).toEqual([initial(1), content]);
});

test("content that is not readable JSON is skipped, not fatal", () => {
  const db = freshDb();
  addMessage(db, "t8", "runtime-context", update(1));
  addMessage(db, "t8", "runtime-context", initial(1));
  // Sits after the real marker, so the backwards walk reads it first: json_extract
  // raises on malformed JSON, and an unguarded predicate would abort the pass.
  addMessage(db, "t8", "runtime-context", "not json at all");

  expect(runRetentionPass(db).runtimeContextDeleted).toBe(1);
  expect(remaining(db, "t8")).toEqual([initial(1), "not json at all"]);
});

const NOW = new Date("2026-07-31T00:00:00.000Z");
const OLD = "2026-01-01T00:00:00.000Z"; // past the 60-day window
/** Shaped as a wake step's row is: `stream` is by far the largest part of its
 *  metadata and is what the window reclaims; the rest is kept, read today
 *  (`phase`, `promptMaxSeq`) or not. */
const wakeMetadata = {
  providerName: "provider-1",
  wakeId: "wake_Tg5yHn3uJm8",
  threadScope: "worker",
  wakeReason: "alarm",
  allowTools: true,
  messageCount: 18,
  phase: "delivering",
  promptMaxSeq: 8500,
  stream: {
    status: "succeeded",
    partCount: 140,
    elapsedMs: 14000,
    partTypes: { start: 1, "tool-input-delta": 121, finish: 1 }
  }
};

function insertCall(db: Database, id: string, createdAt: string, metadata: unknown, usageJson: string | null = "{usage}") {
  db.prepare(
    `insert into llm_calls (id, purpose, metadata_json, usage_json, error_json, created_at)
     values (?, 'agent_wake_step', ?, ?, '{err}', ?)`
  ).run(id, typeof metadata === "string" ? metadata : JSON.stringify(metadata), usageJson, createdAt);
}

test("retention leaves the price columns and applies the 60-day llm_calls payload window", () => {
  const db = freshDb();
  const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  insertCall(db, "old", OLD, wakeMetadata);
  insertCall(db, "d61", daysAgo(61), wakeMetadata);
  insertCall(db, "d59", daysAgo(59), wakeMetadata);
  db.prepare("update llm_calls set cost_micros = 4200, cost_source = 'reported', reported_cost_micros = 4200, provider_name = 'provider-1' where id = 'old'").run();

  const res = runRetentionPass(db, NOW);
  expect(res.llmPayloadsCleared).toBe(2);
  expect(db.prepare("select cost_micros, cost_source, reported_cost_micros, provider_name from llm_calls where id = 'old'").get())
    .toEqual({ cost_micros: 4200, cost_source: "reported", reported_cost_micros: 4200, provider_name: "provider-1" });

  const d61 = db.prepare("select metadata_json, usage_json from llm_calls where id = 'd61'").get() as { metadata_json: string; usage_json: string | null };
  expect(d61.usage_json).toBeNull();
  expect(JSON.parse(d61.metadata_json)).not.toHaveProperty("stream");
  expect(JSON.parse(d61.metadata_json)).toMatchObject({ _retention: 1, phase: "delivering", promptMaxSeq: 8500 });

  const d59 = db.prepare("select metadata_json, usage_json from llm_calls where id = 'd59'").get() as { metadata_json: string; usage_json: string | null };
  expect(d59.usage_json).toBe("{usage}");
  expect(JSON.parse(d59.metadata_json)).toHaveProperty("stream");
});
