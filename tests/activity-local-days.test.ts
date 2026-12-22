import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { ActivitySummaryResponse, LlmCallsResponse } from "../src/shared/api-contracts.js";
import { dayClock } from "../src/server/modules/activity/local-days.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { buildActivityTestApp } from "./helpers/activity-app.js";

// Days on the Activity page are the reader's: a call at 01:30 in Singapore
// belongs to that date there, though UTC still calls it the day before.

const SINGAPORE = "Asia/Singapore";
/** 2026-10-25 01:30 in Singapore, 2026-10-24 in UTC. */
const LATE = "2026-10-24T17:30:00.000Z";
/** 2026-10-24 23:00 in Singapore: the same date in both. */
const EVENING = "2026-10-24T15:00:00.000Z";
function insertCall(db: Database, id: string, createdAt: string, opts: { status?: string; error?: string } = {}) {
  db.prepare(`
    insert into llm_calls
      (id, purpose, provider, model, scope_type, status, error_json,
       input_tokens, output_tokens, cache_read_tokens, started_at, finished_at, latency_ms, created_at, updated_at)
    values (?, 'agent_wake_step', 'openai-compatible', 'gpt-test', 'agent_thread', ?, ?, 100, 10, 0, ?, ?, 1000, ?, ?)
  `).run(id, opts.status ?? "succeeded", opts.error ?? null, createdAt, createdAt, createdAt, createdAt);
}

test("the log's day filter is the reader's day when it names their zone", () => {
  const env = freshStoresEnv("md-activity-local-day-filter-");
  insertCall(env.store.db, "call_late", LATE);
  insertCall(env.store.db, "call_evening", EVENING);
  const ids = (filters: { day: string; zone?: string | null }) => env.store.listLlmCallSummaries(20, filters).map((c) => c.id).sort();
  expect(ids({ day: "2026-10-25", zone: SINGAPORE })).toEqual(["call_late"]);
  expect(ids({ day: "2026-10-24", zone: SINGAPORE })).toEqual(["call_evening"]);
  expect(ids({ day: "2026-10-24" })).toEqual(["call_evening", "call_late"]);
  expect(env.store.matchingLlmCallIds({ day: "2026-10-25", zone: SINGAPORE })).toEqual(["call_late"]);
  // A date that does not exist names no day at all, and the last one that
  // does is a day like any other.
  expect(ids({ day: "2026-02-31", zone: SINGAPORE })).toEqual([]);
  // The last day: its end is past year 9999, where ISO strings stop
  // sorting as text.
  insertCall(env.store.db, "call_last_day", "9999-12-31T12:00:00.000Z");
  expect(ids({ day: "9999-12-31" })).toEqual(["call_last_day"]);
  expect(ids({ day: "9999-12-31", zone: "UTC" })).toEqual(["call_last_day"]);
  expect(ids({ day: "9999-12-31", zone: "Mars/Olympus" })).toEqual(["call_last_day"]);
});

test("the summary and the log read the zone the page sends", async () => {
  const env = freshStoresEnv("md-activity-local-day-routes-");
  const recent = new Date(Date.now() - 3 * 86_400_000);
  // 23:30 UTC on a recent date: the next date in Singapore.
  const lateIso = `${recent.toISOString().slice(0, 10)}T23:30:00.000Z`;
  insertCall(env.store.db, "call_late", lateIso);
  const singaporeDate = dayClock(SINGAPORE).dayOf(lateIso);
  const app = buildActivityTestApp({ store: env.store });

  const summary = await (await app.request(`/api/activity/summary?days=30&tz=${encodeURIComponent(SINGAPORE)}`)).json() as ActivitySummaryResponse;
  expect(summary.daily.map((d) => d.date)).toEqual([singaporeDate]);
  expect(summary.ledger.days.map((d) => d.date)).toEqual([singaporeDate]);

  expect(summary.dates.at(-1)).toBe(dayClock(SINGAPORE).dayOf(new Date().toISOString()));
  expect(summary.dates[0]).toBe(singaporeDate);

  const calls = await (await app.request(`/api/activity/calls?day=${singaporeDate}&tz=${encodeURIComponent(SINGAPORE)}`)).json() as LlmCallsResponse;
  expect(calls.calls.map((c) => c.id)).toEqual(["call_late"]);
  expect((await app.request("/api/activity/calls?day=9999-12-31&tz=Mars%2FOlympus")).status).toBe(200);
});
