import { expect, test } from "bun:test";
import type { ProviderConfig } from "../src/server/config/types.js";
import { ratesForReportedCall, ratesForStoredCall, splitStoredAmount, type StoredCostRow } from "../src/server/modules/pricing/call-rates.js";
import { createPriceCatalog } from "../src/server/modules/pricing/catalog.js";
// Sample rates, per 1M tokens.
const catalog = createPriceCatalog({
  litellm: {
    date: "2026-01-02",
    entries: Object.assign(Object.create(null), {
      "claude-test": { provider: "anthropic", rates: { base: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 } } },
      "gpt-test": { provider: "openai", rates: { base: { input: 2, output: 10, cacheRead: 0.1 }, tiers: [{ above: 272_000, rates: { input: 4, output: 15, cacheRead: 0.2 } }] } }
    })
  },
  modelsDev: null,
  openrouter: { date: "2026-01-02", entries: Object.assign(Object.create(null), { "vendor/judge-test": { rates: { base: { input: 0.042, output: 0 } } } }) }
});

const GW = "https://gw.example.test/v1";
const provider = (models: ProviderConfig["models"]): ProviderConfig => ({ type: "custom", baseURL: GW, apiKey: "", models });
const providers: Record<string, ProviderConfig> = {
  gw: provider([{ id: "m", input: ["text"], price: { input: 1, output: 2, cacheRead: 0.1 } }, { id: "aliased", input: ["text"], price: { as: "litellm:gpt-test" } }])
};

const litellmRef = (modelId: string, providerId = "anthropic") => JSON.stringify({ origin: "litellm", providerId, providerName: "Anthropic", modelId, dataDate: "2026-01-02" });
const yourRef = JSON.stringify({ origin: "your-price", providerId: "your-price", providerName: "Your price", modelId: "", dataDate: null });

function row(o: Partial<StoredCostRow> = {}): StoredCostRow {
  return {
    providerName: "gw", provider: "openai-compatible", baseURL: GW, model: "claude-test",
    costSource: "list", costRef: litellmRef("claude-test"), costMicros: 1_000,
    inputTokens: 100_000, outputTokens: 2_000, cacheReadTokens: 20_000, cacheWriteTokens: 70_000, cacheWrite1hTokens: 0,
    serviceTier: null, ...o
  };
}

test("your price rates come from the connection's model setting", () => {
  const yours = { model: "m", costSource: "your_price", costRef: yourRef };
  expect(ratesForStoredCall(row(yours), catalog, providers)).toEqual({ input: 1, output: 2, cacheRead: 0.1 });
});

test("no rates for reported, free, unpriced, a bad ref, or no catalog", () => {
  expect(ratesForStoredCall(row({ costSource: "reported", costRef: null }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row({ costSource: "free", costRef: null }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row({ costSource: "unpriced", costRef: null }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row({ costSource: null }), catalog, providers)).toBeNull();
  // The source decides: a reported or free amount was not computed from any ref it may carry.
  expect(ratesForStoredCall(row({ costSource: "reported" }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row({ costSource: "free" }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row({ costRef: "{not json" }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row({ costRef: JSON.stringify(["x"]) }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row({ costRef: litellmRef("gone-from-the-list") }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row(), null, providers)).toBeNull();
  // Your price on a connection that is gone, or whose setting is now Price as.
  expect(ratesForStoredCall(row({ model: "m", costSource: "your_price", costRef: yourRef, providerName: "gone" }), catalog, providers)).toBeNull();
  expect(ratesForStoredCall(row({ model: "aliased", costSource: "your_price", costRef: yourRef }), catalog, providers)).toBeNull();
});

test("nothing to split: no amount, or rates that price nothing", () => {
  expect(splitStoredAmount(row({ costMicros: null }), { input: 4, output: 20 })).toBeNull();
  expect(splitStoredAmount(row({ costMicros: 500 }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
});

test("a reported amount is shared out by the rates its call would have been priced at, in pricing's order", () => {
  const reported = (o: Partial<StoredCostRow>) => row({ costSource: "reported", costRef: null, ...o });
  const withPrices: Record<string, ProviderConfig> = {
    gw: provider([
      { id: "m", input: ["text"], price: { input: 1, output: 2, cacheRead: 0.1 } },
      { id: "aliased", input: ["text"], price: { as: "litellm:gpt-test" } },
      { id: "claude-test", input: ["text"], price: { as: "litellm:gone-from-the-list" } }
    ])
  };
  // Your price; Price as; the model's own list price when its Price as no longer resolves; by name.
  expect(ratesForReportedCall(reported({ model: "m" }), catalog, withPrices)).toEqual({ input: 1, output: 2, cacheRead: 0.1 });
  expect(ratesForReportedCall(reported({ model: "aliased", inputTokens: 100_000 }), catalog, withPrices)?.input).toBe(2);
  expect(ratesForReportedCall(reported({}), catalog, withPrices)?.input).toBe(4);
  expect(ratesForReportedCall(reported({ model: "anthropic/claude-test" }), catalog, providers)?.input).toBe(4);
  expect(ratesForReportedCall(reported({ model: "nobody-prices-this" }), catalog, providers)).toBeNull();
  // Not a reported amount: none of this.
  expect(ratesForReportedCall(row(), catalog, providers)).toBeNull();
});
