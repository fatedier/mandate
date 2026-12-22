import { expect, test } from "bun:test";
import type { ActivitySummaryResponse } from "../src/shared/api-contracts.js";
import { rollupInputs, summarizeActivityRolled } from "../src/server/modules/activity/activity-rollup.js";
import { summarizeActivity, type SummaryInput } from "../src/server/modules/activity/activity-summary-away.js";
import { keepSlices } from "../src/server/modules/activity/slice-store.js";
import { buildActivityTestApp } from "./helpers/activity-app.js";
import { DAY, freshLedgerDb, GPT, HOUR, ledgerCatalog, ledgerDeps, ledgerProviders, seedCall, seedVaried, seedWake } from "./helpers/ledger-seed.js";
import { statementsRan } from "./helpers/sql-watch.js";

const deps = ledgerDeps;
const INPUTS = rollupInputs(ledgerCatalog, ledgerProviders);
const now = Date.now();
const input = (over: Partial<SummaryInput> = {}): SummaryInput => ({
  days: 30,
  group: "model",
  now,
  zone: "UTC",
  day: null,
  ...over
});

function seedMultiModel() {
  const { db } = freshLedgerDb();
  seedVaried(db);
  // Add a plan-included model on a separate connection.
  seedWake(db, "w-inc", "t-worker", "user");
  seedCall(db, {
    id: "inc-1",
    t: -2 * DAY + 3 * HOUR,
    scopeId: "t-worker",
    apiType: "codex",
    providerName: "codex-plan",
    model: "gpt-5.5",
    input: 60_000,
    read: 48_000,
    output: 1_200,
    source: "included",
    micros: null,
    metadata: { wakeId: "w-inc" }
  });
  seedCall(db, {
    id: "inc-2",
    t: -1 * DAY + 4 * HOUR,
    scopeId: "t-worker",
    apiType: "codex",
    providerName: "codex-plan",
    model: "gpt-5.5",
    input: 40_000,
    read: 30_000,
    output: 800,
    source: "included",
    micros: null,
    metadata: { wakeId: "w-inc" }
  });
  return db;
}

test("model-filtered summary from kept slices matches full scan byte-for-byte and does not re-read kept calls", () => {
  const db = seedMultiModel();
  // Populate slices from unfiltered rollup.
  const first = summarizeActivityRolled(db, input(), deps, INPUTS);
  keepSlices(db, first.built, "0000");

  for (const filter of [
    { provider: "gw", model: "anthropic/claude-test" },
    { provider: "gw", model: GPT },
    { provider: "codex-plan", model: "gpt-5.5" },
    { provider: "missing", model: "none" }
  ]) {
    const expected = JSON.stringify(summarizeActivity(db, input({ modelFilter: filter }), deps));
    let actual = "";
    const { ran } = statementsRan(db, /from llm_calls l\b/, () => {
      actual = JSON.stringify(summarizeActivityRolled(db, input({ modelFilter: filter }), deps, INPUTS).result);
    });
    expect(actual, JSON.stringify(filter)).toBe(expected);
    // Kept slices cover all seeded calls (all are >= 1 day old); no full scan.
    const rowsRead = ran.reduce((sum, r) => sum + (Array.isArray(r.result) ? r.result.length : 0), 0);
    expect(rowsRead, JSON.stringify(filter)).toBe(0);
  }
});

test("modelFilter also works when combined with a picked day across slices and raw scan", () => {
  const db = seedMultiModel();
  const first = summarizeActivityRolled(db, input(), deps, INPUTS);
  keepSlices(db, first.built, "0000");

  const plan = summarizeActivity(db, input({ modelFilter: { provider: "codex-plan", model: "gpt-5.5" } }), deps);
  const picked = plan.daily[0]!.date;
  const filter = { provider: "codex-plan", model: "gpt-5.5" };
  const expected = JSON.stringify(summarizeActivity(db, input({ modelFilter: filter, day: picked }), deps));
  const actual = JSON.stringify(summarizeActivityRolled(db, input({ modelFilter: filter, day: picked }), deps, INPUTS).result);
  expect(actual).toBe(expected);
  expect(JSON.parse(actual).daily).toHaveLength(1);
  expect(JSON.parse(actual).daily[0].inputTokens).toBe(60_000);
});

test("missing-provider bucket (provider='') stays separate from named connections and wildcard (provider=null)", async () => {
  const { db, env } = freshLedgerDb();
  const sharedModel = "legacy-shared-model";
  seedCall(db, {
    id: "named-conn",
    t: -2 * DAY,
    providerName: "gw",
    model: sharedModel,
    input: 20_000,
    output: 500,
    source: "list",
    micros: 100_000
  });
  seedCall(db, {
    id: "legacy-null",
    t: -2 * DAY + HOUR,
    providerName: "gw",
    model: sharedModel,
    input: 5_000,
    output: 100,
    source: "list",
    micros: 25_000
  });
  // Simulate a legacy row recorded before provider_name was always populated.
  db.prepare("update llm_calls set provider_name = null where id = 'legacy-null'").run();

  const first = summarizeActivityRolled(db, input(), deps, INPUTS);
  keepSlices(db, first.built, "0000");

  // Explicit empty provider matches ONLY the missing-provider bucket (both raw and slices).
  const missingRaw = summarizeActivity(db, input({ modelFilter: { provider: "", model: sharedModel } }), deps);
  const missingRolled = summarizeActivityRolled(db, input({ modelFilter: { provider: "", model: sharedModel } }), deps, INPUTS).result;
  expect(JSON.stringify(missingRolled)).toBe(JSON.stringify(missingRaw));
  expect(missingRaw.groups).toHaveLength(1);
  expect(missingRaw.groups[0]!.provider).toBeNull();
  expect(missingRaw.groups[0]!.calls).toBe(1);
  expect(missingRaw.groups[0]!.inputTokens).toBe(5_000);

  // Wildcard null matches BOTH buckets.
  const wildcard = summarizeActivity(db, input({ modelFilter: { provider: null, model: sharedModel } }), deps);
  expect(wildcard.groups).toHaveLength(2);
  expect(wildcard.daily.reduce((s, d) => s + d.calls, 0)).toBe(2);

  // HTTP endpoint distinguishes `?provider=&model=...` from `?model=...`.
  const app = buildActivityTestApp({ store: env.store });
  const missingRes = await (await app.request(`/api/activity/summary?days=30&provider=&model=${encodeURIComponent(sharedModel)}`)).json() as ActivitySummaryResponse;
  expect(missingRes.filter).toEqual({ provider: "", model: sharedModel });
  expect(missingRes.groups).toHaveLength(1);
  expect(missingRes.groups[0]!.calls).toBe(1);
  expect(missingRes.groups[0]!.inputTokens).toBe(5_000);

  const anyRes = await (await app.request(`/api/activity/summary?days=30&model=${encodeURIComponent(sharedModel)}`)).json() as ActivitySummaryResponse;
  expect(anyRes.filter).toEqual({ provider: null, model: sharedModel });
  expect(anyRes.groups).toHaveLength(2);

  // Logs endpoint (/api/activity/calls) preserves the same distinction so
  // clicking a daily row, agent row, or View logs for a legacy bucket stays scoped.
  const legacyCalls = await (await app.request(`/api/activity/calls?provider=&model=${encodeURIComponent(sharedModel)}`)).json() as { calls: Array<{ id: string }> };
  expect(legacyCalls.calls.map((c) => c.id)).toEqual(["legacy-null"]);

  const allCalls = await (await app.request(`/api/activity/calls?model=${encodeURIComponent(sharedModel)}`)).json() as { calls: Array<{ id: string }> };
  expect(allCalls.calls.map((c) => c.id).sort()).toEqual(["legacy-null", "named-conn"]);
});
