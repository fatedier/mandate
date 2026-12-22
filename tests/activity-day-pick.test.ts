import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { buildActivitySummary } from "../src/server/modules/activity/activity-summary.js";
import { activityRange } from "../src/server/modules/activity/local-days.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
// One day picked on the Overview: the figures and the sections below count
// that day of the window, cut at the reader's midnight.

const SINGAPORE = "Asia/Singapore";
const NOW = Date.parse("2026-10-27T04:00:00.000Z");
function insertCall(db: Database, id: string, createdAt: string, error: string | null = null) {
  db.prepare(`
    insert into llm_calls
      (id, purpose, provider, model, scope_type, status, error_json,
       input_tokens, output_tokens, cache_read_tokens, started_at, finished_at, latency_ms, created_at, updated_at)
    values (?, 'agent_wake_step', 'openai-compatible', 'gpt-test', 'agent_thread', ?, ?, 100, 10, 0, ?, ?, 1000, ?, ?)
  `).run(id, error ? "failed" : "succeeded", error ? JSON.stringify({ message: error }) : null, createdAt, createdAt, createdAt, createdAt);
}

test("the window's first day, picked, counts only the part of it inside the window", () => {
  const env = freshStoresEnv("md-activity-day-pick-edge-");
  // The 24 hours before 04:00 UTC on the 27th open at 12:00 on the 26th in
  // Singapore: the 26th's bar holds only its afternoon and evening.
  insertCall(env.store.db, "morning", "2026-10-26T01:00:00.000Z");
  insertCall(env.store.db, "evening", "2026-10-26T10:00:00.000Z");
  insertCall(env.store.db, "next-morning", "2026-10-27T01:00:00.000Z");
  const window = buildActivitySummary(env.store.db, 1, "purpose", NOW, activityRange({ days: 1, now: NOW, zone: SINGAPORE }));
  const picked = buildActivitySummary(env.store.db, 1, "purpose", NOW, activityRange({ days: 1, now: NOW, zone: SINGAPORE, day: "2026-10-26" }));
  expect(window.daily.find((d) => d.date === "2026-10-26")?.calls).toBe(1);
  expect(picked.daily.map((d) => [d.date, d.calls])).toEqual([["2026-10-26", 1]]);
});
