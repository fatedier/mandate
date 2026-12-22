import { expect, test } from "bun:test";
import type { CatalogPrice, PriceCatalog, PriceQuery, PriceRef } from "../src/server/modules/pricing/catalog.js";
import { priceCall, type CallForPricing, type ConnectionPricing } from "../src/server/modules/pricing/price-call.js";

const ref = (origin: PriceRef["origin"], providerId: string, modelId: string): PriceRef =>
  ({ origin, providerId, providerName: providerId, modelId, dataDate: "2026-10-21" });
const price = (usd: number, r: PriceRef, noCachePrice = false): CatalogPrice => ({ usd, ref: r, noCachePrice, rates: { input: 1, output: 1 } });

/** A catalog that answers from fixed prices and records what it was asked. */
function fakeCatalog(answers: { list?: CatalogPrice | null; catalog?: CatalogPrice | null; name?: CatalogPrice | null; as?: CatalogPrice | null; your?: number | null; planAt?: string } = {}) {
  const calls: Array<{ method: string; q?: Partial<PriceQuery> }> = [];
  const catalog = {
    listPrice: (q: PriceQuery) => { calls.push({ method: "list", q }); return answers.list ?? null; },
    catalogPrice: (q: PriceQuery) => { calls.push({ method: "catalog", q }); return answers.catalog ?? null; },
    namePrice: (q: PriceQuery) => { calls.push({ method: "name", q }); return answers.name ?? null; },
    priceAs: () => { calls.push({ method: "as" }); return answers.as ?? null; },
    yourPrice: () => { calls.push({ method: "your" }); return answers.your === null ? null : price(answers.your ?? 0.001, ref("your-price", "your-price", "")); },
    isPlanProvider: (baseURL: string) => answers.planAt === baseURL
  } as unknown as PriceCatalog;
  return { catalog, calls };
}

const call = (x: Partial<CallForPricing> = {}): CallForPricing => ({
  providerType: "custom",
  baseURL: "https://gw.example.test/v1",
  model: "gpt-6.1-sol",
  startedAt: "2026-10-21T12:00:00.000Z",
  status: "succeeded",
  ttftMs: 800,
  usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
  serviceTier: null,
  reportedMicros: null,
  ...x
});

const LIST = price(0.01, ref("litellm", "openai", "gpt-6.1-sol"));
const FILL = price(0.005, ref("models.dev", "fill", "gpt-6.1-sol"));
const AS = price(0.02, ref("litellm", "openai", "gpt-6.1-sol"));

test("price as when nothing was reported", () => {
  const { catalog } = fakeCatalog({ as: AS, list: LIST });
  const connection: ConnectionPricing = { billing: "usage", price: { as: "litellm:gpt-6.1-sol" } };
  expect(priceCall(call(), connection, catalog)).toMatchObject({ source: "price_as", micros: 20_000, ref: AS.ref });
});

// Activity counts Included and Free calls; a refused call with no usage was
// counted as one of them on a plan or free connection.
test("failed with no usage on a plan or free connection has no amount either: it is no included or free call", () => {
  const { catalog } = fakeCatalog({ list: LIST });
  const empty = { input: null, output: null, cacheRead: null, cacheWrite: null, cacheWrite1h: null };
  for (const connection of [{ billing: "plan" } as const, { billing: "free" } as const]) {
    expect(priceCall(call({ status: "failed", ttftMs: null, usage: empty }), connection, catalog)).toMatchObject({ source: "none", micros: null, apiMicros: null });
    expect(priceCall(call({ status: "failed", ttftMs: 1200, usage: empty }), connection, catalog)).toMatchObject({ source: "none", note: "failed_no_usage" });
  }
});

test("a reported charge counts even without token counts", () => {
  const empty = { input: null, output: null, cacheRead: null, cacheWrite: null, cacheWrite1h: null };
  expect(priceCall(call({ usage: empty, reportedMicros: 4_200 }), null, fakeCatalog().catalog)).toMatchObject({ source: "reported", micros: 4_200 });
});

test("a price of the user's that gives no amount leaves the call Unpriced; on a plan the list price is the reference", () => {
  const { catalog } = fakeCatalog({ list: LIST, your: null });
  expect(priceCall(call(), { billing: "usage", price: { input: 1, output: 1 } }, catalog)).toMatchObject({ source: "unpriced", micros: null });
  expect(priceCall(call(), { billing: "plan", price: { input: 1, output: 1 } }, catalog)).toMatchObject({ source: "included", apiMicros: 10_000 });
});

test("with no list or models.dev price, the price by name: a list price from LiteLLM, a catalog price from models.dev", () => {
  const byLitellm = price(0.003, ref("litellm", "anthropic", "claude-opus-5-5"));
  expect(priceCall(call(), { billing: "usage" }, fakeCatalog({ name: byLitellm }).catalog)).toMatchObject({ source: "list", micros: 3_000, ref: byLitellm.ref });
  const byModelsDev = price(0.004, ref("models.dev", "fill", "m1"));
  expect(priceCall(call(), null, fakeCatalog({ name: byModelsDev }).catalog)).toMatchObject({ source: "catalog", micros: 4_000 });
  // The list price and models.dev at the URL come first.
  expect(priceCall(call(), null, fakeCatalog({ list: LIST, name: byLitellm }).catalog).micros).toBe(10_000);
  expect(priceCall(call(), null, fakeCatalog({ catalog: FILL, name: byLitellm }).catalog).micros).toBe(5_000);
  // A plan's address is still not priced, by name either.
  const PLAN = "https://plan.example.test/v1";
  const plan = fakeCatalog({ name: byLitellm, planAt: PLAN });
  expect(priceCall(call({ baseURL: PLAN }), null, plan.catalog).source).toBe("unpriced");
  // On a plan connection the price by name is the Included reference.
  expect(priceCall(call(), { billing: "plan" }, fakeCatalog({ name: byLitellm }).catalog)).toMatchObject({ source: "included", apiMicros: 3_000 });
});
