import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { summarizeActivity, summarizeActivityAway } from "../src/server/modules/activity/activity-summary-away.js";
import { freshLedgerDb, ledgerCatalog, ledgerProviders, MIN, seedCall, seedSteady, seedVaried } from "./helpers/ledger-seed.js";
import { answerSummary, rollupInputs } from "../src/server/modules/activity/activity-rollup.js";
import { keepSlices } from "../src/server/modules/activity/slice-store.js";
import { watchStatements } from "./helpers/sql-watch.js";

// Opening Activity worked out the whole window from every stored call on the
// server's one thread, long enough to feel with a month of calls, while every request,
// terminal and agent waited. It is worked out on a thread of its own now,
// from the same database and the price list in use.

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

function seeded() {
  const ledger = freshLedgerDb();
  seedSteady(ledger.db);
  return ledger;
}

const request = { days: 7, group: "purpose" as const, now: Date.now(), zone: "Asia/Singapore", day: null };

test("a kept slice that cannot be read answers from every call, and says why", async () => {
  const { db } = varied();
  const inputs = rollupInputs(ledgerCatalog, ledgerProviders);
  const first = await summarizeActivityAway({ ...request, dbPath: db.filename, providers: ledgerProviders, prices: ledgerCatalog.sources(), inputs });
  keepSlices(db, first.built, "0000");
  db.prepare("update activity_slices set facts = '{\"tuples\": [' where start = (select max(start) from activity_slices where spend_calls > 0)").run();
  const away = await summarizeActivityAway({ ...request, dbPath: db.filename, providers: ledgerProviders, prices: ledgerCatalog.sources(), inputs });
  expect(json(away.result)).toEqual(json(summarizeActivity(db, request, { catalog: ledgerCatalog, providers: ledgerProviders })));
  expect(away.built).toEqual([]);
  expect(away.fellBack).toMatch(/JSON/);
});

// The worker reads beside the server, which goes on writing calls (agents,
// the pricing pass). Every read of one answer sees the same calls.
test.each([["from every call", null], ["from the slices", rollupInputs(ledgerCatalog, ledgerProviders)]])("every read of a summary worked out %s sees one snapshot, whatever the server writes between them", (_name, inputs) => {
  const { db } = seeded();
  const fail = (id: string) => db.prepare("update llm_calls set status = 'failed', error_json = ? where id = ?").run(JSON.stringify({ message: "Service Unavailable" }), id);
  fail("m-3");
  const reader = new Database(db.filename, { readonly: true });
  let wrote = false;
  // A failed call lands once the window's calls are read, before the
  // failures' reasons are.
  watchStatements(reader, undefined, (sql) => {
    if (!wrote && /status = 'failed'/.test(sql)) {
      wrote = true;
      // At the failed call's own time and of its kind: its reason would
      // count with that one's, whether the answer is cut by day or by hour.
      seedCall(db, { id: "meanwhile", t: 30 * MIN, micros: 777_000, metadata: { wakeId: "w-1", wakeReason: "user", threadScope: "manager" } });
      fail("meanwhile");
    }
  });
  try {
    const answer = answerSummary(reader, request, { catalog: ledgerCatalog, providers: ledgerProviders }, inputs);
    const summary = answer.result;
    expect(wrote).toBe(true);
    // Worked out the way the row names: the slices did not fall back to every call.
    expect(answer.fellBack).toBe(null);
    // The reasons count the failures the figures count: one, not the one that landed since.
    const steps = summary.groups.find((group) => group.key === "agent_wake_step")!;
    expect([steps.failed, steps.reasons]).toEqual([1, [{ reason: "Service Unavailable", calls: 1 }]]);
    expect(summary.ledger.days.reduce((sum, day) => sum + day.spendMicros, 0)).toBe(summary.spend.micros);
  } finally { reader.close(); }
});

function varied() {
  const ledger = freshLedgerDb();
  seedVaried(ledger.db);
  return ledger;
}
