import { expect, spyOn, test } from "bun:test";
import type { ActivitySummaryResponse } from "../src/shared/api-contracts.js";
import type { Config } from "../src/server/config/types.js";
import { summarizeActivity, type SummaryResult } from "../src/server/modules/activity/activity-summary-away.js";
import { sliceKeeperFor } from "../src/server/modules/activity/slice-keeper.js";
import { buildActivityTestApp } from "./helpers/activity-app.js";
import { freshLedgerDb, ledgerCatalog, ledgerProviders, seedVaried } from "./helpers/ledger-seed.js";
import { stub } from "./helpers/typed.js";

// The page's answer is read from the hours kept as slices; what an answer
// had to work out is kept once it is sent, for the next one.

const ZONE = "Asia/Singapore";
const deps = { catalog: ledgerCatalog, providers: ledgerProviders };
/** As the page receives it. */
const overTheWire = (summary: SummaryResult) => JSON.parse(JSON.stringify(summary)) as SummaryResult;

function served() {
  const { env, db } = freshLedgerDb();
  seedVaried(db);
  const app = buildActivityTestApp({
    store: env.store,
    priceData: { catalog: () => ledgerCatalog },
    config: stub<Config>({ models: stub<Config["models"]>({ providers: ledgerProviders }) })
  });
  const read = async (query = "days=7&group=purpose") => {
    const { cacheSeal: _cacheSeal, ...summary } = await (await app.request(`/api/activity/summary?${query}&tz=${encodeURIComponent(ZONE)}`)).json() as ActivitySummaryResponse;
    return {
      ...summary,
      ...(summary.models
        ? { models: summary.models.map(({ providerName: _providerName, ...opt }) => opt) }
        : {})
    } satisfies SummaryResult;
  };
  /** The answer worked out from every call, on this thread. */
  const whole = (days = 7) => overTheWire(summarizeActivity(db, { days, group: "purpose", now: Date.now(), zone: ZONE, day: null }, deps));
  return { db, read, whole, keeper: sliceKeeperFor(db) };
}

/** What was logged as an error while `run` ran, kept off the test's output. */
async function errorsLogged(run: () => Promise<void>): Promise<string[]> {
  const said = spyOn(console, "error").mockImplementation(() => {});
  try {
    await run();
    return said.mock.calls.map((call) => String(call[0]));
  } finally {
    said.mockRestore();
  }
}

test("a kept slice that cannot be read: the page still answers, from every call, and the slices are turned off", async () => {
  const { db, read, whole, keeper } = served();
  await read();
  await keeper.idle();
  db.prepare("update activity_slices set facts = 'not json' where start = (select max(start) from activity_slices where spend_calls > 0)").run();
  const before = db.prepare("select seq, floor from activity_rollup_state where id = 1").get() as { seq: number; floor: number };
  expect(keeper.enabled).toBe(true);
  const said = await errorsLogged(async () => {
    expect(await read()).toEqual(whole());
    expect(keeper.enabled).toBe(false);
    // Nothing kept so far is trusted again.
    expect(db.prepare("select seq, floor from activity_rollup_state where id = 1").get()).toEqual({ seq: before.seq + 1, floor: before.seq + 1 });
    expect(await read()).toEqual(whole());
  });
  // Said once, with what went wrong, however many answers follow.
  expect(said.length).toBe(1);
  expect(said[0]).toMatch(/JSON/);
});
