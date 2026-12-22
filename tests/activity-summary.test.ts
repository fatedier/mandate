import { expect, test } from "bun:test";
import { buildActivitySummary } from "../src/server/modules/activity/activity-summary.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { llmCallDetails } from "./helpers/llm-calls.js";

/** The date key `seed(…, { ago })` lands on. UTC, because the endpoint's day
 *  comes from `substr(created_at, 1, 10)` over an ISO string. */
function utcDay(ago: number): string {
  return new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
}

/** Seeds one call. `ago` is days before now; `ms` is its latency. */
function seed(
  db: import("bun:sqlite").Database,
  index: number,
  opts: {
    ago: number; ms: number; status?: string; error?: string; purpose?: string;
    ttft?: number | null; model?: string; provider?: string; providerName?: string; scopeType?: string;
    fallback?: boolean;
    /** An estimated cost, micro-dollars. */
    cost?: number;
    /** Written verbatim, so a test can put something in the column that no
     *  writer would. Wins over `fallback`. */
    rawMetadata?: string;
  }
) {
  const at = new Date(Date.now() - opts.ago * 86_400_000).toISOString();
  db.prepare(`
    insert into llm_calls
      (id, purpose, provider, provider_name, model, scope_type, status, error_json,
       input_tokens, output_tokens, cache_read_tokens,
       started_at, finished_at, latency_ms, ttft_ms, created_at, updated_at, metadata_json, cost_source, cost_micros)
    values (?, ?, ?, ?, ?, ?, ?, ?, 100, 10, 50, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    `call_${index}`,
    opts.purpose ?? "agent_wake_step",
    opts.provider ?? "openai-compatible",
    // As the store writes it: the connection's name, else the provider.
    opts.providerName ?? opts.provider ?? "openai-compatible",
    opts.model ?? "gpt-5.6-sol",
    opts.scopeType ?? "agent_thread",
    opts.status ?? "succeeded",
    opts.error ?? null,
    at, at, opts.ms, opts.ttft ?? null, at, at,
    // Absent and `false` are different rows, not the same one: one writer
    // records `fallbackAttempt: candidateIndex > 0`, so a retry on the first
    // candidate arrives with the key present and false.
    opts.rawMetadata ?? (opts.fallback === undefined
      ? null
      : JSON.stringify({ fallbackAttempt: opts.fallback, candidateIndex: opts.fallback ? 1 : 0 })),
    opts.cost === undefined ? null : "list",
    opts.cost ?? null
  );
}

test("grouped by day, the summary carries the three busiest models and the rest, day by day", () => {
  const env = freshStoresEnv("md-activity-trend-");
  let index = 0;
  const add = (model: string, ago: number, opts: { ttft?: number; cost?: number; failed?: boolean } = {}) =>
    seed(env.store.db, index++, { ago, ms: 2_000, model, ttft: opts.ttft, cost: opts.cost, ...(opts.failed ? { status: "failed", error: "{}" } : {}) });
  // Calls: a 4, b 3, c 2, d 1 — the three busiest and the one other.
  add("a", 1, { ttft: 300, cost: 1_000_000 }); add("a", 1, { ttft: 500, cost: 2_000_000 });
  add("a", 0, { ttft: 700, failed: true }); add("a", 0, { ttft: 900 });
  add("b", 1); add("b", 1); add("b", 0, { cost: 500_000 });
  add("c", 0); add("c", 0, { failed: true });
  add("d", 1, { cost: 4_000_000 });
  const trend = buildActivitySummary(env.store.db, 30, "day").trend!;
  const key = (model: string) => `openai-compatible / ${model}`;
  expect(trend.series).toEqual([
    { key: key("a"), label: key("a"), others: false, models: 1 },
    { key: key("b"), label: key("b"), others: false, models: 1 },
    { key: key("c"), label: key("c"), others: false, models: 1 },
    { key: "others", label: "others", others: true, models: 1 }
  ]);
  const value = (ago: number, k: string) => trend.days.find((d) => d.date === utcDay(ago))!.values.find((v) => v.key === k);
  expect(value(1, key("a"))).toEqual({ key: key("a"), calls: 2, spendMicros: 3_000_000, ttftP95Ms: 500, failedRate: 0 });
  expect(value(0, key("a"))).toEqual({ key: key("a"), calls: 2, spendMicros: 0, ttftP95Ms: 900, failedRate: 50 });
  // A day a model had no call: no reading, not a zero.
  expect(value(1, key("c"))).toEqual({ key: key("c"), calls: 0, spendMicros: 0, ttftP95Ms: null, failedRate: null });
  expect(value(1, "others")).toEqual({ key: "others", calls: 1, spendMicros: 4_000_000, ttftP95Ms: null, failedRate: 0 });
  // Every date the chart draws, in order.
  expect(trend.days.map((d) => d.date)).toEqual(buildActivitySummary(env.store.db, 30, "day").dates);
});

// "Provider / model" is the provider's name from Settings, not the family of
// SDK it runs on: two connections serving one model are two rows. The log
// filter matches the same way.
test("the model grouping and the log filter use the provider's name", () => {
  const env = freshStoresEnv("md-activity-provider-name-");
  seed(env.store.db, 0, { ago: 1, ms: 1000, provider: "openai-compatible", providerName: "provider-1", model: "vendor/gpt" });
  seed(env.store.db, 1, { ago: 1, ms: 1000, provider: "openai-compatible", providerName: "kilo", model: "vendor/gpt" });
  const keys = buildActivitySummary(env.store.db, 30, "model").groups.map((g) => g.key).sort();
  expect(keys).toEqual(["kilo / vendor/gpt", "provider-1 / vendor/gpt"]);
  const ids = (provider: string) => llmCallDetails(env.store, 50, { provider, model: "vendor/gpt" }).map((c) => c.id).sort();
  expect(ids("kilo")).toEqual(["call_1"]);
  expect(ids("provider-1")).toEqual(["call_0"]);
});
