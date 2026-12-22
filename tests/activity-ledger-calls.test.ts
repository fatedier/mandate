import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { LlmCallDetailResponse, LlmCallsResponse } from "../src/shared/api-contracts.js";
import type { AppDeps } from "../src/server/app/deps.js";
import type { Config } from "../src/server/config/types.js";
import { annotateCalls } from "../src/server/modules/activity/call-annotations.js";
import { loadWindowVerdicts } from "../src/server/modules/activity/window-verdicts.js";
import { DAY, freshLedgerDb, GPT, ledgerCatalog, ledgerDeps, ledgerProviders, MIN, seedCall, seedWake } from "./helpers/ledger-seed.js";
import { stub } from "./helpers/typed.js";
import { buildActivityTestApp } from "./helpers/activity-app.js";

const app = (store: AppDeps["store"]) => buildActivityTestApp({
  store,
  config: stub<Config>({ models: stub<Config["models"]>({ providers: ledgerProviders, prices: { autoUpdate: false } }) }),
  priceData: { catalog: () => ledgerCatalog }
});

async function list(hono: Hono, query: string): Promise<LlmCallsResponse["calls"]> {
  const res = await hono.request(`/api/activity/calls?limit=100&${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as LlmCallsResponse).calls;
}

const ids = (calls: Array<{ id: string }>) => calls.map((c) => c.id).sort();

test("window pass and row annotation agree at the window's edge", async () => {
  const { env, db } = freshLedgerDb();
  // The previous step is 8 days old; the next one, a day old, sits in a 7-day window.
  seedCall(db, { id: "old", t: -6 * DAY });
  seedCall(db, { id: "edge", t: DAY });
  const verdicts = loadWindowVerdicts(db, new Date(Date.now() - 7 * DAY).toISOString());
  expect(verdicts.get("edge")?.kind).toBe("expired");
  const [annotated] = annotateCalls(db, env.store.listLlmCallSummaries(10, { q: "edge" }), ledgerDeps);
  expect(annotated!.ledger?.verdict).toMatchObject({ kind: "expired", idleMs: verdicts.get("edge")!.idleMs });
  expect(ids(await list(app(env.store), "view=expired&days=7"))).toEqual(["edge"]);
});

test("view=slow, view=timers, view=failed", async () => {
  const { env, db } = freshLedgerDb();
  seedWake(db, "w-alarm", "t-global", "alarm");
  seedWake(db, "w-hb", "t-manager", "sweep");
  seedWake(db, "w-user", "t-manager", "user");
  seedCall(db, { id: "fast", t: 0, latencyMs: 59_999 });
  seedCall(db, { id: "slow", t: MIN, latencyMs: 60_000 });
  seedCall(db, { id: "alarm", scopeId: "t-global", t: 2 * MIN, metadata: { wakeId: "w-alarm" } });
  seedCall(db, { id: "hb", t: 3 * MIN, metadata: { wakeId: "w-hb" } });
  seedCall(db, { id: "user", t: 4 * MIN, metadata: { wakeId: "w-user" } });
  seedCall(db, { id: "gone-alarm", scopeId: "t-gone", t: 5 * MIN, metadata: { wakeId: "w-gone", wakeReason: "alarm" } });
  seedCall(db, { id: "dream", purpose: "memory_dream", scopeType: "memory", scopeId: "global", model: GPT, t: 6 * MIN });
  seedCall(db, { id: "failed", t: 7 * MIN, status: "failed" });
  // A recorded reason without a wake id belongs to no wake, as the summary reads it.
  seedCall(db, { id: "no-wake", t: 8 * MIN, metadata: { wakeReason: "alarm" } });
  seedCall(db, { id: "empty-wake", t: 9 * MIN, metadata: { wakeId: "", wakeReason: "alarm" } });
  const hono = app(env.store);
  expect(ids(await list(hono, "view=slow"))).toEqual(["slow"]);
  expect(ids(await list(hono, "view=timers&days=7"))).toEqual(["alarm", "dream", "gone-alarm", "hb"]);
  expect(ids(await list(hono, "view=failed"))).toEqual(ids(await list(hono, "status=failed")));
  expect(ids(await list(hono, "view=failed"))).toEqual(["failed"]);
});

test("the call detail carries the split and the verdict", async () => {
  const { env, db } = freshLedgerDb();
  seedCall(db, { id: "a", t: 0 });
  seedCall(db, { id: "b", t: 24 * MIN, input: 165_630, read: 0, write: 165_626, output: 434, micros: 836_826 });
  seedCall(db, { id: "r", scopeId: "t-worker", t: 0, source: "reported", micros: 4_200 });
  const hono = app(env.store);
  const detail = await (await hono.request("/api/activity/calls/b")).json() as Extract<LlmCallDetailResponse, { call: unknown }>;
  expect(detail.call.ledger?.verdict?.kind).toBe("expired");
  expect(detail.call.tokenSplit!.rows.map((r) => r.kind)).toEqual(["cache_write", "output", "uncached_input"]);
  expect(detail.call.tokenSplit!.rows[0]).toEqual({ kind: "cache_write", tokens: 165_626, micros: 828_130 });
  expect(detail.call.tokenSplit!.rows.reduce((sum, r) => sum + r.micros, 0)).toBe(836_826);
  // A reported amount, split as its model's rates share it.
  const reported = await (await hono.request("/api/activity/calls/r")).json() as Extract<LlmCallDetailResponse, { call: unknown }>;
  expect(reported.call.tokenSplit!.rows).toEqual([
    { kind: "output", tokens: 1_000, micros: 200 },
    { kind: "uncached_input", tokens: 100_000, micros: 4_000 }
  ]);
});

test("filters reject junk without a 500", async () => {
  const { env, db } = freshLedgerDb();
  seedCall(db, { id: "a", t: 0 });
  const hono = app(env.store);
  expect(ids(await list(hono, "view=nonsense"))).toEqual(["a"]);
  expect(ids(await list(hono, "view=expired&days=abc"))).toEqual([]);
  expect(ids(await list(hono, "agent=nobody&days=7"))).toEqual([]);
  // An unreadable window is the default 30 days; a negative one is clamped to a day, as the summary does.
  expect(ids(await list(hono, "agent=managers&days=abc"))).toEqual(["a"]);
  expect(ids(await list(hono, "agent=managers&days=-3"))).toEqual([]);
});

test("Cache expired's extra is unknown, not $0, when none of its calls has rates", async () => {
  const { env, db } = freshLedgerDb();
  seedCall(db, { id: "a", model: "anthropic/claude-unpriced", t: 0, source: "reported", micros: 5_000 });
  seedCall(db, { id: "b", model: "anthropic/claude-unpriced", t: 10 * MIN, source: "reported", micros: 5_000 });
  const body = (await (await app(env.store).request("/api/activity/calls?view=expired&days=7")).json()) as LlmCallsResponse;
  expect(body.totals).toEqual({ calls: 1, extraMicros: null });
});
