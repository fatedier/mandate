import { expect, test } from "bun:test";
import type { ProviderConfig } from "../src/server/config/types.js";
import { createPriceCatalog, type PriceCatalog } from "../src/server/modules/pricing/catalog.js";
import type { ModelsDevPrices } from "../src/server/modules/pricing/models-dev.js";
import { PricingPass } from "../src/server/modules/pricing/pricing-pass.js";
import { tempDir } from "./helpers/temp.js";
import { testStore } from "./helpers/test-store.js";

const FILL = "https://fill.example.test/v1";

function catalogWith(date: string, models: ModelsDevPrices["providers"][number]["models"]): PriceCatalog {
  return createPriceCatalog({
    litellm: null,
    modelsDev: { date, plans: [], providers: [{ id: "fill", name: "Fill", api: FILL, models }] }
  });
}

const BASE_CATALOG = catalogWith("2026-10-22", [{ id: "m1", rates: { base: { input: 1, output: 2 } } }]);

/** Now, as the pass reads it: its 30 days back, and each tick's time spent. */
const NOW = Date.UTC(2026, 10, 3, 12, 0, 0);
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

function setup(providers: Record<string, ProviderConfig>, options: { batchSize?: number; clearBatchesPerTick?: number; clearWindow?: number; now?: () => number } = {}, readiness: { ready?: () => boolean; ensure?: () => void } = {}) {
  const store = testStore(tempDir("md-pricing-pass-"));
  let catalog = BASE_CATALOG;
  let current = providers;
  const pass = new PricingPass({
    db: store.db,
    data: { catalog: () => catalog, ...readiness },
    providers: () => current,
    now: () => NOW,
    ...options
  });
  let seq = 0;
  const insert = (row: { model?: string; providerName?: string; metadataName?: string; status?: string; startedAt?: string; input?: number | null; output?: number | null; ttft?: number | null; baseURL?: string; provider?: string; reported?: number | null }) => {
    seq += 1;
    const id = `llm_${String(seq).padStart(6, "0")}`;
    const at = row.startedAt ?? new Date(Date.UTC(2026, 9, 21, 0, 0, seq)).toISOString();
    store.db.prepare(`insert into llm_calls (id, purpose, provider, model, base_url, provider_name, metadata_json, status, started_at, created_at, updated_at,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, ttft_ms, reported_cost_micros)
      values (?, 'agent_wake_step', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`).run(
      id, row.provider ?? "openai-compatible", row.model ?? "m1", row.baseURL ?? FILL, row.providerName ?? "fill",
      row.metadataName ? JSON.stringify({ providerName: row.metadataName }) : null,
      row.status ?? "succeeded", at, at, at, row.input === undefined ? 1_000_000 : row.input, row.output === undefined ? 0 : row.output,
      row.ttft === undefined ? 500 : row.ttft, row.reported ?? null);
    return id;
  };
  const read = (id: string) => store.db.prepare("select provider_name, cost_micros, cost_source, cost_api_micros, cost_ref, cost_note from llm_calls where id = ?").get(id) as Record<string, unknown>;
  const pending = () => (store.db.prepare("select count(*) n from llm_calls where cost_source is null").get() as { n: number }).n;
  /** The calls written from here on, by id: a trigger notes each update. */
  const watchWrites = () => {
    store.db.exec("create temp table if not exists written (id text)");
    store.db.exec("delete from temp.written");
    store.db.exec("create temp trigger if not exists note_write after update on llm_calls begin insert into written values (new.id); end");
    return () => (store.db.prepare("select id from temp.written").all() as Array<{ id: string }>).map((r) => r.id);
  };
  const jobs = () => (store.db.prepare("select key from pricing_seen where key not like 'conn:%' and key != 'data:version' order by key").all() as Array<{ key: string }>).map((r) => r.key);
  return {
    store, pass, insert, read, pending, watchWrites, jobs,
    setCatalog: (next: PriceCatalog) => { catalog = next; },
    setProviders: (next: Record<string, ProviderConfig>) => { current = next; }
  };
}

const fill = (extra: Partial<ProviderConfig> = {}): ProviderConfig =>
  ({ type: "custom", baseURL: FILL, apiKey: "", models: [{ id: "m1", input: ["text"] }], ...extra });

test("a call on a connection no longer there is billed as its type bills by default: Codex stays Included", () => {
  const CODEX = "https://chatgpt.com/backend-api/codex";
  const codex: ProviderConfig = { type: "codex", baseURL: CODEX, apiKey: "", models: [{ id: "gpt-5.5", input: ["text"] }] };
  const s = setup({ codex });
  const kept = s.insert({ providerName: "codex", provider: "codex", baseURL: CODEX, model: "gpt-5.5" });
  const never = s.insert({ providerName: "signed-out", provider: "codex", baseURL: CODEX, model: "gpt-5.5" });
  s.pass.tick();
  expect(s.read(kept).cost_source).toBe("included");
  expect(s.read(never).cost_source).toBe("included");
  s.setProviders({});
  for (let i = 0; i < 3; i += 1) s.pass.tick();
  expect(s.read(kept)).toMatchObject({ cost_source: "included", cost_micros: null });
});

const WITH_ZZ = () => catalogWith("2026-10-23", [{ id: "m1", rates: { base: { input: 1, output: 2 } } }, { id: "zz", rates: { base: { input: 3, output: 3 } } }]);

test("a data change writes only the calls whose price it changes, and never clears one first", () => {
  const s = setup({ fill: fill() });
  const stays = Array.from({ length: 5 }, () => s.insert({ model: "yy", startedAt: daysAgo(3) }));
  const gets = s.insert({ model: "zz", startedAt: daysAgo(3) });
  s.pass.tick();
  const written = s.watchWrites();
  s.setCatalog(WITH_ZZ());
  for (let i = 0; i < 3; i += 1) s.pass.tick();
  expect(written()).toEqual([gets]);
  expect(stays.map((id) => s.read(id).cost_source)).toEqual(Array(5).fill("unpriced"));
  expect(s.pending()).toBe(0);
});

// The Activity slices are worked out again after a price change: not while
// the pass still has old calls to write prices into, a batch of them
// putting slices out of date again at every tick.
test("the pass is idle once nothing is queued and no finished call waits for a price", () => {
  const s = setup({ fill: fill() }, { batchSize: 1, clearBatchesPerTick: 1, clearWindow: 2 });
  const ids = Array.from({ length: 5 }, () => s.insert({}));
  // Finished calls wait for their first price.
  expect(s.pass.idle()).toBe(false);
  for (let i = 0; i < 5; i += 1) s.pass.tick();
  expect([s.pending(), s.pass.idle()]).toEqual([0, true]);
  // A call still running waits for nothing.
  s.insert({ status: "running" });
  expect(s.pass.idle()).toBe(true);

  // A connection's billing changes: its calls are cleared a window a tick,
  // and priced again one a tick, some of them after the last window.
  s.setProviders({ fill: fill({ billing: "free" }) });
  s.pass.tick();
  expect(s.jobs().length).toBe(1);
  expect(s.pass.idle()).toBe(false);
  let ticks = 1;
  while (!s.pass.idle() && ticks < 30) {
    s.pass.tick();
    ticks += 1;
  }
  expect(ticks).toBeGreaterThan(3);
  expect(s.jobs()).toEqual([]);
  expect(ids.map((id) => s.read(id).cost_source)).toEqual(Array(5).fill("free"));
});
