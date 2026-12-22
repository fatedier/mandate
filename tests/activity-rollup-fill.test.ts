import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { ProviderConfig } from "../src/server/config/types.js";
import { checkedKey, fillActivitySlices, rollupInputs, type FillResult } from "../src/server/modules/activity/activity-rollup.js";
import { fillActivityAway, type FillRequest } from "../src/server/modules/activity/activity-summary-away.js";
import { ActivityFill } from "../src/server/modules/activity/slice-fill.js";
import { SliceKeeper } from "../src/server/modules/activity/slice-keeper.js";
import { keepSlices } from "../src/server/modules/activity/slice-store.js";
import { DAY, freshLedgerDb, GPT, HOUR, ledgerCatalog, ledgerDeps, ledgerProviders, MIN, seedCall, seedVaried, seedWake } from "./helpers/ledger-seed.js";
// The slices no answer has asked for yet are worked out ahead: at start what
// is missing, and all of them again when the prices they were worked out
// with change. The first time under new prices, a month's answer from the
// slices is checked against the one from every call.

const deps = ledgerDeps;
const INPUTS = rollupInputs(ledgerCatalog, ledgerProviders);
const now = Date.now();
/** The build these tests run as: a check noted under another is owed again. */
const BUILD = "build-a";
const KEY = checkedKey(INPUTS, BUILD);
const fill = (db: Database, inputs = INPUTS, at = now, build = BUILD) => fillActivitySlices(db, { now: at, checked: checkedKey(inputs, build) }, deps, inputs);
const keepAll = (db: Database, rows: FillResult["built"]) => keepSlices(db, rows, "0000");
const checked = (db: Database) => (db.prepare("select checked from activity_rollup_state where id = 1").get() as { checked: string | null }).checked;
const markChecked = (db: Database, inputs: string | null) => db.prepare("update activity_rollup_state set checked = ? where id = 1").run(inputs);
/** The varied calls of two days ago, three weeks of calls before them, and
 *  one from before anything is kept. */
function store(): Database {
  const { db } = freshLedgerDb();
  seedVaried(db);
  for (let day = 1; day <= 21; day += 1) {
    seedWake(db, `w-day-${day}`, "t-manager", day % 3 ? "user" : "sweep");
    for (let k = 0; k < 4; k += 1) {
      seedCall(db, {
        id: `d${day}-${k}`, t: -day * DAY + k * 5 * HOUR + k * 7 * MIN, scopeId: k % 2 ? "t-global" : "t-manager", model: k === 2 ? GPT : undefined,
        read: k ? 80_000 : 0, write: k ? 5_000 : 100_000, micros: 40_000 + 1_000 * day + 10 * k, latencyMs: 900 + 130 * k,
        ...(k === 3 ? { status: "failed", source: null, micros: null } : {}),
        metadata: { wakeId: `w-day-${day}` }
      });
    }
  }
  db.prepare("update llm_calls set error_json = ? where id like 'd%-3'").run(JSON.stringify({ message: "Too Many Requests" }));
  seedCall(db, { id: "long-ago", t: -70 * DAY, micros: 900_000 });
  return db;
}

test("hours the code before worked out otherwise are found at a new build's first fill", () => {
  const db = store();
  keepAll(db, fill(db).built);
  markChecked(db, KEY);
  // What another version of the code would have kept: an hour with spend, as if empty.
  db.prepare(`update activity_slices set facts = (select facts from activity_slices where spend_calls = 0 limit 1), vals = x'', spend_micros = 0, spend_calls = 0
    where start = (select max(start) from activity_slices where spend_calls > 0)`).run();
  expect(fill(db).compared).toBeNull();
  expect(fill(db, INPUTS, now, "build-b").compared?.same).toBe(false);
});

test("the fill worked out on its own thread is the one this thread works out", async () => {
  const db = store();
  const away = await fillActivityAway({ dbPath: db.filename, providers: ledgerProviders, prices: ledgerCatalog.sources(), inputs: INPUTS, checked: KEY, now });
  const here = fill(db);
  expect(away.compared).toEqual({ same: true, where: null });
  expect(away.built.map((row) => [row.start, row.builtSeq, row.inputs, row.facts])).toEqual(here.built.map((row) => [row.start, row.builtSeq, row.inputs, row.facts]));
  expect(away.built.every((row) => row.vals instanceof Uint8Array)).toBe(true);
});

// ---- When a fill runs.

const OTHER: Record<string, ProviderConfig> = { gw: { type: "custom", baseURL: "https://gw.example.test/v1", apiKey: "", billing: "free", models: [] } };

function filler(db: Database, run?: (request: FillRequest) => Promise<FillResult>, build = BUILD) {
  const asked: FillRequest[] = [];
  const said: string[] = [];
  const settings = { idle: true, providers: ledgerProviders };
  const keeper = new SliceKeeper(db, { log: (message) => said.push(message) });
  const filling = new ActivityFill({
    db, keeper,
    catalog: () => ledgerCatalog,
    providers: () => settings.providers,
    pricingIdle: () => settings.idle,
    now: () => now,
    build,
    log: (message) => said.push(message),
    fill: (request) => {
      asked.push(request);
      return run ? run(request) : Promise.resolve(fillActivitySlices(db, { now: request.now, checked: request.checked }, { catalog: ledgerCatalog, providers: request.providers }, request.inputs));
    }
  });
  /** A check, and whatever it started done and kept. */
  const check = async () => {
    filling.check();
    await filling.settled();
    await keeper.idle();
  };
  return { filling, keeper, asked, said, settings, check };
}

test("after a restart the fill is asked once more, and has nothing to check", async () => {
  const db = store();
  const before = filler(db);
  await before.check();
  await before.check();
  const results: FillResult[] = [];
  const after = filler(db, async (request) => {
    const result = fillActivitySlices(db, { now: request.now, checked: request.checked }, deps, request.inputs);
    results.push(result);
    return result;
  });
  await after.check();
  await after.check();
  expect(results).toEqual([{ built: [], compared: null }]);
});

test("after a restart into a new build the fill checks once, and works out nothing", async () => {
  const db = store();
  const before = filler(db);
  await before.check();
  const results: FillResult[] = [];
  const after = filler(db, async (request) => {
    const result = fillActivitySlices(db, { now: request.now, checked: request.checked }, deps, request.inputs);
    results.push(result);
    return result;
  }, "build-b");
  await after.check();
  await after.check();
  expect(results).toEqual([{ built: [], compared: { same: true, where: null } }]);
  expect(checked(db)).toBe(checkedKey(INPUTS, "build-b"));
});

test("a fill that fails is said once and left until the settings change", async () => {
  const db = store();
  const { check, keeper, said, asked, settings } = filler(db, () => Promise.reject(new Error("unable to open database file")));
  await check();
  await check();
  await check();
  await check();
  expect(asked.length).toBe(1);
  expect(said.length).toBe(1);
  expect(said[0]).toContain("unable to open database file");
  // The answers go on reading and keeping slices of their own.
  expect(keeper.enabled).toBe(true);
  settings.providers = OTHER;
  await check();
  await check();
  expect(asked.length).toBe(2);
});

// The check runs on a timer of the server's: nothing it meets may be thrown there.
test("a check that cannot read the settings is said, not thrown", async () => {
  const db = store();
  const said: string[] = [];
  const filling = new ActivityFill({
    db, keeper: new SliceKeeper(db, { log: (message) => said.push(message) }),
    catalog: () => { throw new Error("the price data is unreadable"); },
    providers: () => ledgerProviders,
    pricingIdle: () => true,
    log: (message) => said.push(message),
    fill: () => Promise.reject(new Error("never asked"))
  });
  filling.check();
  await filling.settled();
  expect(said.length).toBe(1);
  expect(said[0]).toContain("the price data is unreadable");
});
