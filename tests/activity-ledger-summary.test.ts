import { expect, test } from "bun:test";
import { buildActivityLedger } from "../src/server/modules/activity/ledger-summary.js";
import { buildActivitySummary } from "../src/server/modules/activity/activity-summary.js";
import { freshLedgerDb, GPT, HOUR, ledgerDeps, seedCall } from "./helpers/ledger-seed.js";

const deps = ledgerDeps;
const fresh = freshLedgerDb;

test("token split adds up to the spend; a reported amount is split as the model's rates share it, unsplit only with no rates", () => {
  const { db } = fresh();
  seedCall(db, { id: "a", t: 0, input: 100_000, read: 20_000, write: 70_000, output: 2_000, micros: 434_000 });
  seedCall(db, { id: "b", scopeId: "t-worker", model: GPT, t: 0, input: 50_000, read: 40_000, output: 500, micros: 29_000 });
  // At list rates 100k input ($0.40) and 1k output ($0.02): reported at a tenth of that.
  seedCall(db, { id: "r", scopeId: "t-worker", t: HOUR, source: "reported", micros: 42_000 });
  seedCall(db, { id: "u", scopeId: "t-worker", model: "anthropic/claude-unpriced", t: HOUR, source: "reported", micros: 7_000 });
  const ledger = buildActivityLedger(db, 7, deps);
  const t = ledger.tokens;
  expect(t.uncachedInputMicros + t.cacheReadMicros + t.cacheWriteMicros + t.outputMicros + t.reportedUnsplitMicros).toBe(434_000 + 29_000 + 42_000 + 7_000);
  expect(t.reportedUnsplitMicros).toBe(7_000);
  expect(t.cacheWriteMicros).toBe(350_000);
  // r's $0.042: 40,000 for its input, 2,000 for its output, on top of a's and b's.
  const ab = { uncached: 434_000 + 29_000 - 350_000, output: 0 };
  expect(t.uncachedInputMicros + t.cacheReadMicros + t.outputMicros).toBe(ab.uncached + 42_000);
});

test("a row with unreadable metadata is counted, not fatal", () => {
  const { db } = fresh();
  seedCall(db, { id: "bad", t: 0, metadata: "{not json" });
  seedCall(db, { id: "bad2", scopeId: "t-gone", t: 0, metadata: "{also not json" });
  const ledger = buildActivityLedger(db, 7, deps);
  // No scope can be read from either: both count as plain steps.
  expect(ledger.agents.map((a) => [a.role, a.calls])).toEqual([["purpose:agent_wake_step", 2]]);
});

test("the summary and the ledger share one window cutoff", () => {
  const { db } = fresh();
  const now = Date.now();
  // A call 1 ms inside the window at `now`: counted by both, or by neither.
  const edge = new Date(now - 7 * 24 * HOUR + 1).toISOString();
  db.prepare(`insert into llm_calls (id, purpose, scope_type, scope_id, provider, model, status, started_at, created_at, updated_at, cost_source, cost_micros)
    values ('edge', 'agent_wake_step', 'agent_thread', 't-manager', 'openai-compatible', 'm', 'succeeded', ?, ?, ?, 'list', 5000)`).run(edge, edge, edge);
  const summary = buildActivitySummary(db, 7, "purpose", now);
  const ledger = buildActivityLedger(db, 7, deps, now);
  expect(summary.spend.micros).toBe(5_000);
  expect(ledger.days.reduce((sum, d) => sum + d.spendMicros, 0)).toBe(5_000);
  // A moment later the call has left both.
  expect(buildActivitySummary(db, 7, "purpose", now + 2).spend.micros).toBe(0);
  expect(buildActivityLedger(db, 7, deps, now + 2).days).toEqual([]);
});

test("with no extra to rank by (no rates), the family named is the one with the most tokens rewritten, not the first by name", () => {
  const { db } = fresh();
  // Two families of unpriced models, neither cached: alphabetically "aaa" comes first.
  seedCall(db, { id: "a0", scopeId: "t-a", model: "other/aaa-small", t: 0, input: 10_000 });
  seedCall(db, { id: "a1", scopeId: "t-a", model: "other/aaa-small", t: HOUR, input: 10_000 });
  seedCall(db, { id: "z0", scopeId: "t-z", model: "other/zeta-large", t: 0, input: 100_000 });
  seedCall(db, { id: "z1", scopeId: "t-z", model: "other/zeta-large", t: HOUR, input: 100_000 });
  const row = buildActivityLedger(db, 7, deps).cache.rows.find((r) => r.kind === "not_reused")!;
  expect([row.extraMicros, row.topFamily]).toEqual([0, "zeta"]);
});
