import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { ACTIVITY_GROUP_KEYS } from "../src/shared/api/activity.js";
import { rollupInputs, summarizeActivityRolled } from "../src/server/modules/activity/activity-rollup.js";
import { summarizeActivity, type SummaryInput } from "../src/server/modules/activity/activity-summary-away.js";
import { activityRange } from "../src/server/modules/activity/local-days.js";
import { keepSlices } from "../src/server/modules/activity/slice-store.js";
import { BASE, DAY, freshLedgerDb, GPT, HOUR, ledgerCatalog, ledgerDeps, ledgerProviders, MIN, seedCall, seedVaried, seedWake } from "./helpers/ledger-seed.js";
import { statementsRan } from "./helpers/sql-watch.js";

// The Overview's answer merged from kept slices and what is new is the
// answer worked out from every call, whatever is kept and whatever has
// changed since.

const deps = ledgerDeps;
const INPUTS = rollupInputs(ledgerCatalog, ledgerProviders);
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const input = (over: Partial<SummaryInput> = {}): SummaryInput => ({ days: 30, group: "purpose", now, zone: "Asia/Singapore", day: null, ...over });
const scratch = (db: Database, over: Partial<SummaryInput> = {}) => JSON.stringify(summarizeActivity(db, input(over), deps));
const rolled = (db: Database, over: Partial<SummaryInput> = {}, inputs = INPUTS) => {
  const answer = summarizeActivityRolled(db, input(over), deps, inputs);
  return { json: JSON.stringify(answer.result), built: answer.built };
};
const keep = (db: Database, over: Partial<SummaryInput> = {}) => keepSlices(db, rolled(db, over).built, "0000");
/** How many calls the window's read handed back while `run` ran. */
function callsRead(db: Database, run: () => unknown): number {
  return statementsRan(db, /from llm_calls l\b/, run).ran.reduce((sum, r) => sum + (Array.isArray(r.result) ? r.result.length : 0), 0);
}

/** The varied calls of two days ago, and ten days of calls before them:
 *  steps of two threads in wakes of their own, a failure a day, a reported
 *  amount a day, a compaction on some. */
function store(): Database {
  const { db } = freshLedgerDb();
  seedVaried(db);
  for (let day = 1; day <= 10; day += 1) {
    seedWake(db, `w-day-${day}`, "t-manager", day % 3 ? "user" : "sweep");
    for (let k = 0; k < 6; k += 1) {
      const t = -day * DAY + k * 3 * HOUR + k * 7 * MIN;
      seedCall(db, {
        id: `d${day}-${k}`, t, scopeId: k % 2 ? "t-global" : "t-manager", model: k % 3 === 2 ? GPT : undefined,
        read: k ? 80_000 : 0, write: k ? 5_000 : 100_000, output: 500 + 40 * k, latencyMs: 900 + 130 * k, micros: 40_000 + 1_000 * day + 10 * k,
        ...(k === 4 ? { source: "reported" as const } : {}),
        ...(k === 5 ? { status: "failed", source: null, micros: null } : {}),
        metadata: { wakeId: `w-day-${day}`, ...(k === 3 ? { fallbackAttempt: true } : {}) }
      });
    }
    if (day % 4 === 0) seedCall(db, { id: `d${day}-c`, t: -day * DAY + 4 * HOUR, purpose: "agent_compression", write: 20_000 });
  }
  // Dream runs that left no calls: one on an old day, one today.
  for (const [id, at] of [["dr-old", BASE - 5 * DAY + 5 * HOUR], ["dr-today", now - 30 * MIN]] as const) {
    db.prepare("insert into memory_dream_runs (id, trigger, status, phase, started_at) values (?, 'schedule', 'failed', 'user', ?)").run(id, iso(at));
  }
  db.prepare("update llm_calls set error_json = ? where id like 'd%-5'").run(JSON.stringify({ message: "Too Many Requests" }));
  db.prepare("update llm_calls set ttft_ms = 200 + (rowid % 7) * 35 where id like 'd%'").run();
  return db;
}

const WINDOWS: Array<Partial<SummaryInput>> = [
  { days: 1 }, { days: 7 }, { days: 30 }, { days: 90 },
  { days: 30, day: activityRange(input()).clock.dayOf(iso(BASE - 5 * DAY + 4 * HOUR)) },
  { days: 30, day: activityRange(input()).clock.dayOf(iso(now - DAY)) },
  { days: 30, day: activityRange(input()).clock.dayOf(iso(now)) }
];

test("with nothing kept the answer is the one worked out from every call, and every whole slice comes back to keep", () => {
  const db = store();
  for (const window of WINDOWS) {
    for (const group of ACTIVITY_GROUP_KEYS) {
      expect(rolled(db, { ...window, group }).json, JSON.stringify({ ...window, group })).toBe(scratch(db, { ...window, group }));
    }
  }
  const { built } = rolled(db, { days: 7 });
  const range = activityRange(input({ days: 7 }));
  // Every hour that starts inside the window and has ended, empty ones too.
  const whole = Math.floor(now / HOUR) - Math.floor(Date.parse(range.since) / HOUR) - 1;
  expect(built.length).toBe(whole);
  expect(built.every((row) => row.inputs === INPUTS)).toBe(true);
  expect(built.filter((row) => row.spendCalls > 0).length).toBeGreaterThan(10);
});

test("a reader whose days do not start on the hour is answered from every call, and no slice is used or made", () => {
  const db = store();
  keep(db);
  for (const zone of ["Asia/Kolkata", "Asia/Kathmandu", "America/St_Johns"]) {
    const { ran } = statementsRan(db, /activity_slices/, () => {
      const answer = rolled(db, { zone });
      expect(answer.json, zone).toBe(scratch(db, { zone }));
      expect(answer.built, zone).toEqual([]);
    });
    expect(ran, zone).toEqual([]);
  }
  // Zones a whole number of hours off are served, with or without summer time.
  for (const zone of ["UTC", "America/New_York", "Europe/Berlin", null]) {
    expect(rolled(db, { zone }).json, String(zone)).toBe(scratch(db, { zone }));
    expect(callsRead(db, () => rolled(db, { zone })), String(zone)).toBeLessThan(10);
  }
});
