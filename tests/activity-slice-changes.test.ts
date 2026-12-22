import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createPriceCatalog } from "../src/server/modules/pricing/catalog.js";
import { PricingPass } from "../src/server/modules/pricing/pricing-pass.js";
import type { ProviderConfig } from "../src/server/config/types.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
// Every change to a stored call that the Overview's answer reads is counted,
// and written to the hour the call was created in: a kept slice of that hour
// is then known to be out of date. A change the answer does not read (a
// payload emptied, the stream statistics dropped) counts nothing.

function state(db: Database): { seq: number; changes: Map<string, number> } {
  const seq = (db.prepare("select seq from activity_rollup_state where id = 1").get() as { seq: number }).seq;
  const rows = db.prepare("select start, seq from activity_slice_changes").all() as Array<{ start: string; seq: number }>;
  return { seq, changes: new Map(rows.map((row) => [row.start, row.seq])) };
}

/** The slices whose change `run` raised, and by how much the counter went up. */
function changed(db: Database, run: () => unknown): { slices: string[]; by: number } {
  const before = state(db);
  run();
  const after = state(db);
  const slices = [...after.changes].filter(([start, seq]) => seq > (before.changes.get(start) ?? -1)).map(([start]) => start).sort();
  // A slice's mark is the counter's value when its call changed: the last
  // change's is the counter as it stands, and none is ahead of it.
  for (const seq of after.changes.values()) expect(seq).toBeLessThanOrEqual(after.seq);
  if (slices.length) expect(Math.max(...slices.map((start) => after.changes.get(start)!))).toBe(after.seq);
  return { slices, by: after.seq - before.seq };
}

function insertCall(db: Database, id: string, createdAt: string, columns: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    id, purpose: "agent_wake_step", scope_type: "agent_thread", scope_id: "t-1", provider: "openai-compatible", provider_name: "gw",
    model: "model-test", base_url: "https://gw.example.test/v1", status: "succeeded", started_at: createdAt, finished_at: createdAt, created_at: createdAt, updated_at: createdAt,
    input_tokens: 1000, output_tokens: 10, metadata_json: JSON.stringify({ wakeId: "w-1", wakeReason: "user", threadScope: "manager", stream: { partCount: 9 } }),
    ...columns
  };
  const names = Object.keys(row);
  db.prepare(`insert into llm_calls (${names.join(", ")}) values (${names.map(() => "?").join(", ")})`).run(...(Object.values(row) as never[]));
}

test("a metadata merge counts when it changes a key the answer reads, and not otherwise", () => {
  const { store } = freshStoresEnv();
  const db = store.db;
  insertCall(db, "a", "2026-03-04T05:10:00.000Z");
  expect(changed(db, () => store.mergeLlmCallMetadata("a", { cacheTtl: "5m" }))).toEqual({ slices: ["2026-03-04T05"], by: 1 });
  expect(changed(db, () => store.mergeLlmCallMetadata("a", { stream: { partCount: 3 } }))).toEqual({ slices: [], by: 0 });
  // The same value written again is no change.
  expect(changed(db, () => store.mergeLlmCallMetadata("a", { cacheTtl: "5m" }))).toEqual({ slices: [], by: 0 });
  for (const patch of [{ threadScope: "worker" }, { wakeId: "w-2" }, { wakeReason: "alarm" }, { contextInputTokens: 5000 }, { fallbackAttempt: true }]) {
    expect(changed(db, () => store.mergeLlmCallMetadata("a", patch)), JSON.stringify(patch)).toEqual({ slices: ["2026-03-04T05"], by: 1 });
  }
});

test("the pricing pass counts each call it prices, prices again or clears", () => {
  const { store } = freshStoresEnv();
  const db = store.db;
  const FILL = "https://fill.example.test/v1";
  const catalogWith = (input: number) => createPriceCatalog({ litellm: null, modelsDev: { date: "2026-03-01", plans: [], providers: [{ id: "fill", name: "Fill", api: FILL, models: [{ id: "m1", rates: { base: { input, output: 2 } } }] }] } });
  let catalog = catalogWith(1);
  let providers: Record<string, ProviderConfig> = { fill: { type: "custom", baseURL: FILL, apiKey: "", models: [{ id: "m1" }, { id: "m2" }] } as never };
  const now = Date.UTC(2026, 2, 10);
  const pass = new PricingPass({ db, data: { catalog: () => catalog }, providers: () => providers, now: () => now });
  insertCall(db, "priced", "2026-03-04T05:10:00.000Z", { model: "m1", base_url: FILL, provider_name: "fill" });
  insertCall(db, "unknown", "2026-03-05T09:10:00.000Z", { model: "m2", base_url: FILL, provider_name: "fill" });
  // The first price: one call priced from the catalog, the other Unpriced.
  expect(changed(db, () => pass.tick()).slices).toEqual(["2026-03-04T05", "2026-03-05T09"]);
  expect((db.prepare("select group_concat(cost_source) s from (select cost_source from llm_calls order by id)").get() as { s: string }).s).toBe("catalog,unpriced");
  expect(changed(db, () => pass.tick())).toEqual({ slices: [], by: 0 });
  // The list changes and now has the other model: the Unpriced call is priced again.
  catalog = createPriceCatalog({ litellm: null, modelsDev: { date: "2026-03-02", plans: [], providers: [{ id: "fill", name: "Fill", api: FILL, models: [{ id: "m1", rates: { base: { input: 1, output: 2 } } }, { id: "m2", rates: { base: { input: 3, output: 4 } } }] }] } });
  const repriced = changed(db, () => { for (let i = 0; i < 4; i += 1) pass.tick(); });
  expect(repriced.slices).toEqual(["2026-03-05T09"]);
  // The connection's price for one model changes: its calls are cleared, then priced again.
  providers = { fill: { type: "custom", baseURL: FILL, apiKey: "", models: [{ id: "m1", price: { input: 9, output: 9 } }, { id: "m2" }] } as never };
  const cleared = changed(db, () => { for (let i = 0; i < 6; i += 1) pass.tick(); });
  expect(cleared.slices).toEqual(["2026-03-04T05"]);
  expect(cleared.by).toBeGreaterThanOrEqual(2);
});
