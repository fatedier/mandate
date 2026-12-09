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

test("unfiltered summary exposes model options, includedCalls/pricedCalls, agent token totals, and daily expired counts", () => {
  const db = seedMultiModel();
  const res = summarizeActivity(db, input(), deps);

  // Models list is populated and ordered by total tokens desc.
  expect(res.models).toBeDefined();
  expect(res.models!.length).toBeGreaterThanOrEqual(3);
  const totals = res.models!.map((m) => m.inputTokens + m.outputTokens);
  expect(totals).toEqual([...totals].sort((a, b) => b - a));

  // Included model group carries includedCalls and provider/model metadata.
  const includedGroup = res.groups.find((g) => g.provider === "codex-plan" && g.model === "gpt-5.5");
  expect(includedGroup).toBeDefined();
  expect(includedGroup!.includedCalls).toBe(2);
  expect(includedGroup!.pricedCalls).toBe(0);
  expect(includedGroup!.inputTokens).toBe(100_000);
  expect(includedGroup!.outputTokens).toBe(2_000);

  // Agents carry inputTokens, outputTokens, and expiredCalls.
  const managers = res.ledger.agents.find((a) => a.role === "managers")!;
  expect(managers.inputTokens).toBeGreaterThan(0);
  expect(managers.outputTokens).toBeGreaterThan(0);
  expect(managers.expiredCalls).toBeGreaterThan(0);

  // Ledger days carry expiredCalls and expiredRewrittenTokens.
  const dayWithExpired = res.ledger.days.find((d) => d.expiredExtraMicros > 0);
  expect(dayWithExpired).toBeDefined();
  expect(dayWithExpired!.expiredCalls).toBeGreaterThan(0);
  expect(dayWithExpired!.expiredRewrittenTokens).toBeGreaterThan(0);
});

test("modelFilter narrows daily, spend, groups, and ledger to one provider+model while keeping unfiltered models list", () => {
  const db = seedMultiModel();
  const all = summarizeActivity(db, input(), deps);

  const claude = summarizeActivity(db, input({ modelFilter: { provider: "gw", model: "anthropic/claude-test" } }), deps);
  expect(claude.models).toEqual(all.models);
  expect(claude.filter).toEqual({ provider: "gw", model: "anthropic/claude-test" });
  expect(claude.groups.map((g) => g.key)).toEqual(["gw / anthropic/claude-test"]);
  expect(claude.spend.includedCalls).toBe(0);
  expect(claude.spend.pricedCalls).toBeGreaterThan(0);
  expect(claude.ledger.previousSpendMicros).toBeNull();
  const expiredRow = claude.ledger.cache.rows.find((r) => r.kind === "expired");
  expect(expiredRow).toBeDefined();
  expect(expiredRow!.calls).toBeGreaterThan(0);
  expect(claude.ledger.days.some((d) => d.expiredCalls > 0 && d.expiredExtraMicros > 0)).toBe(true);
  expect(claude.ledger.agents.every((a) => a.calls > 0 && a.inputTokens >= 0)).toBe(true);

  const plan = summarizeActivity(db, input({ modelFilter: { provider: "codex-plan", model: "gpt-5.5" } }), deps);
  expect(plan.models).toEqual(all.models);
  expect(plan.groups.map((g) => g.key)).toEqual(["codex-plan / gpt-5.5"]);
  expect(plan.spend.pricedCalls).toBe(0);
  expect(plan.spend.includedCalls).toBe(2);
  expect(plan.daily.map((d) => d.inputTokens)).toEqual([60_000, 40_000]);
  expect(plan.daily.map((d) => d.outputTokens)).toEqual([1_200, 800]);
  expect(plan.ledger.agents).toEqual([
    expect.objectContaining({ role: "workers", calls: 2, inputTokens: 100_000, outputTokens: 2_000, money: "included" })
  ]);
});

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

test("GET /api/activity/summary parses provider and model query parameters through the worker", async () => {
  const { db, env } = freshLedgerDb();
  seedVaried(db);
  seedWake(db, "w-inc", "t-worker", "user");
  seedCall(db, {
    id: "inc-route",
    t: -1 * DAY,
    scopeId: "t-worker",
    apiType: "codex",
    providerName: "codex-plan",
    model: "gpt-5.5",
    input: 50_000,
    read: 40_000,
    output: 900,
    source: "included",
    micros: null,
    metadata: { wakeId: "w-inc" }
  });
  const app = buildActivityTestApp({ store: env.store });
  const res = await app.request("/api/activity/summary?days=30&group=model&provider=codex-plan&model=gpt-5.5");
  expect(res.status).toBe(200);
  const body = (await res.json()) as ActivitySummaryResponse;
  expect(body.filter).toEqual({ provider: "codex-plan", providerName: "codex-plan", model: "gpt-5.5" });
  expect(body.groups.map((g) => g.key)).toEqual(["codex-plan / gpt-5.5"]);
  expect(body.spend.includedCalls).toBe(1);
  expect(body.models?.length).toBeGreaterThanOrEqual(3);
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

test("daily Logs drill-down with days= applies the rolling-window cutoff on the boundary day", async () => {
  const realNow = Date.now;
  const fixedNow = Date.parse("2026-11-30T12:00:00.000Z");
  Date.now = () => fixedNow;
  try {
    const { db, env } = freshLedgerDb();
    const cutoff = fixedNow - 7 * DAY; // 2026-11-23T12:00:00.000Z
    const cutoffDate = "2026-11-23";
    const insertCall = (id: string, atIso: string) => {
      db.prepare(`
        insert into llm_calls (id, purpose, scope_type, scope_id, provider, provider_name, model, base_url, metadata_json,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, status, started_at, finished_at, latency_ms,
          created_at, updated_at, cost_source, cost_micros)
        values (?, 'agent_wake_step', 'agent_thread', 't-boundary', 'anthropic', 'gw', 'claude-boundary', 'https://gw.example.test/v1', '{}',
          10000, 200, 0, 0, 'succeeded', ?, ?, 1000, ?, ?, 'list', 50000)
      `).run(id, atIso, atIso, atIso, atIso);
    };
    insertCall("boundary-before", new Date(cutoff - 2 * HOUR).toISOString()); // 10:00 UTC (excluded)
    insertCall("boundary-after", new Date(cutoff + 2 * HOUR).toISOString()); // 14:00 UTC (included)

    const app = buildActivityTestApp({ store: env.store });
    const summaryRes = await (await app.request("/api/activity/summary?days=7&tz=UTC&provider=gw&model=claude-boundary")).json() as ActivitySummaryResponse;
    expect(summaryRes.daily.find((d) => d.date === cutoffDate)?.calls).toBe(1);

    const bounded = await (await app.request(`/api/activity/calls?days=7&tz=UTC&day=${cutoffDate}&provider=gw&model=claude-boundary`)).json() as { calls: Array<{ id: string }> };
    expect(bounded.calls.map((c) => c.id)).toEqual(["boundary-after"]);

    // Standalone ?day=... without days= keeps the full calendar day.
    const fullDay = await (await app.request(`/api/activity/calls?tz=UTC&day=${cutoffDate}&provider=gw&model=claude-boundary`)).json() as { calls: Array<{ id: string }> };
    expect(fullDay.calls.map((c) => c.id).sort()).toEqual(["boundary-after", "boundary-before"]);
  } finally {
    Date.now = realNow;
  }
});
