import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { agentRoleOf, agentRoleWhere } from "../src/server/modules/activity/ledger-roles.js";
import { freshStoresEnv } from "./helpers/fixtures.js";

function seed(db: Database) {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const thread = db.prepare("insert into agent_threads (id, scope, created_at, updated_at) values (?, ?, ?, ?)");
  thread.run("t-global", "personal", at, at);
  thread.run("t-manager", "manager", at, at);
  const call = db.prepare(`insert into llm_calls (id, purpose, scope_type, scope_id, provider, model, status, started_at, created_at, updated_at, metadata_json)
    values (?, ?, ?, ?, 'openai-compatible', 'm', 'succeeded', ?, ?, ?, ?)`);
  call.run("c-global", "agent_wake_step", "agent_thread", "t-global", at, at, at, JSON.stringify({ wakeId: "w1", threadScope: "personal" }));
  call.run("c-manager", "agent_wake_step", "agent_thread", "t-manager", at, at, at, JSON.stringify({ threadScope: "manager" }));
  // A deleted thread: its call recorded its scope.
  call.run("c-gone-manager", "agent_wake_step", "agent_thread", "t-gone-1", at, at, at, JSON.stringify({ threadScope: "manager" }));
  // Metadata no writer leaves, read without taking the statement down: no scope.
  call.run("c-bad", "agent_wake_step", "agent_thread", "t-gone-3", at, at, at, "{not json");
  call.run("c-dream", "memory_dream", "memory", "global", at, at, at, null);
  call.run("c-page", "page_subagent_step", "agent_thread", "t-page", at, at, at, JSON.stringify({ threadScope: "subagent" }));
  call.run("c-odd", "odd_purpose", "agent_thread", "t-global", at, at, at, null);
  call.run("c-raw-dream", "dream", "memory", "x", at, at, at, null);
  thread.run("t-project", "project", at, at);
  call.run("c-project", "agent_wake_step", "agent_thread", "t-project", at, at, at, JSON.stringify({ threadScope: "project" }));
  // A recorded scope that is empty or not text: no scope at all.
  call.run("c-empty-scope", "agent_wake_step", "agent_thread", "t-gone-4", at, at, at, JSON.stringify({ threadScope: "" }));
  call.run("c-number-scope", "agent_wake_step", "agent_thread", "t-gone-5", at, at, at, JSON.stringify({ threadScope: 5 }));
}

function idsFor(db: Database, role: string): string[] {
  const where = agentRoleWhere(role);
  return (db.prepare(`select id from llm_calls where ${where.sql} order by id`).all(...where.params) as Array<{ id: string }>).map((r) => r.id);
}

test("agentRoleWhere selects the role's rows, deleted threads included", () => {
  const env = freshStoresEnv();
  const db = env.store.db;
  seed(db);
  expect(idsFor(db, "personal_agent")).toEqual(["c-global"]);
  expect(idsFor(db, "managers")).toEqual(["c-gone-manager", "c-manager"]);
  expect(idsFor(db, "dream")).toEqual(["c-dream"]);
  expect(idsFor(db, "personal_agent_page")).toEqual(["c-page"]);
  expect(idsFor(db, "workers")).toEqual([]);
  // A bare purpose's role, and roles no call can have.
  expect(idsFor(db, "purpose:odd_purpose")).toEqual(["c-odd"]);
  expect(idsFor(db, "purpose:dream")).toEqual(["c-raw-dream"]);
  expect(idsFor(db, "purpose:memory_dream")).toEqual([]);
  expect(idsFor(db, "memory_dream")).toEqual([]);
  expect(idsFor(db, "purpose:agent_wake_step")).toEqual(["c-bad", "c-empty-scope", "c-number-scope", "c-project"]);
  expect(idsFor(db, "deleted_thread")).toEqual([]);
});

// The call after a finished piece of work counts with the skill reviews,
// and the role's log lists both kinds.
test("the Skill review role holds the reviews and the calls that may ask for one", () => {
  expect(agentRoleOf("skill_review_nudge", "manager")).toBe("skill_review");
  const env = freshStoresEnv();
  const db = env.store.db;
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const call = db.prepare(`insert into llm_calls (id, purpose, scope_type, scope_id, provider, model, status, started_at, created_at, updated_at)
    values (?, ?, ?, ?, 'openai-compatible', 'm', 'succeeded', ?, ?, ?)`);
  call.run("c-review", "skill_review", "agent_thread", "t-w", at, at, at);
  call.run("c-nudge", "skill_review_nudge", "agent_thread", "t-m", at, at, at);
  expect(idsFor(db, "skill_review")).toEqual(["c-nudge", "c-review"]);
});
