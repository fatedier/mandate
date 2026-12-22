import { expect, test } from "bun:test";
import { priceUsage, type ModelRates, type TokenUsage } from "../src/server/modules/pricing/rates.js";

const usage = (u: Partial<TokenUsage> = {}): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, ...u });
const usd = (rates: ModelRates, u: Partial<TokenUsage>, tier: string | null = null) => priceUsage(rates, usage(u), tier)!.usd;

test("a tier with a long-context rate of its own uses it; without one, above the standard tier the standard tier applies", () => {
  const tiers = [{ above: 272_000, rates: { input: 4, output: 15 } }];
  const own: ModelRates = { base: { input: 2, output: 10 }, tiers, flex: { base: { input: 1, output: 5 }, tiers: [{ above: 272_000, rates: { input: 2, output: 7.5 } }] } };
  expect(usd(own, { input: 300_000 }, "flex")).toBeCloseTo(0.6, 12);
  const none: ModelRates = { base: { input: 2, output: 10 }, tiers, flex: { base: { input: 1, output: 5 } } };
  expect(usd(none, { input: 300_000 }, "flex")).toBeCloseTo(1.2, 12);
  expect(usd(none, { input: 100_000 }, "flex")).toBeCloseTo(0.1, 12);
  // The service tier's long-context rate is for its own threshold: above a
  // higher standard tier it has none for, the standard tier stands.
  const two: ModelRates = {
    base: { input: 2, output: 10 },
    tiers: [{ above: 200_000, rates: { input: 4, output: 15 } }, { above: 400_000, rates: { input: 6, output: 20 } }],
    flex: { base: { input: 1, output: 5 }, tiers: [{ above: 200_000, rates: { input: 2, output: 7.5 } }] }
  };
  expect(usd(two, { input: 500_000, output: 100_000 }, "flex")).toBeCloseTo(3 + 2, 12);
  expect(usd(two, { input: 300_000, output: 100_000 }, "flex")).toBeCloseTo(0.6 + 0.75, 12);
  // A long-context rate only the service tier has still applies above its threshold.
  const flexOnly: ModelRates = { base: { input: 2, output: 10 }, flex: { base: { input: 1, output: 5 }, tiers: [{ above: 272_000, rates: { input: 2 } }] } };
  expect(usd(flexOnly, { input: 300_000 }, "flex")).toBeCloseTo(0.6, 12);
  expect(usd(flexOnly, { input: 100_000 }, "flex")).toBeCloseTo(0.1, 12);
});

test("counts that cannot be true are cut to what can: more cached than the prompt, more 1-hour than all writes", () => {
  const rates: ModelRates = { base: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, cacheWrite1h: 4 } };
  expect(usd(rates, { input: 100, cacheRead: 500 })).toBeCloseTo(100 * 0.2 / 1e6, 15);
  expect(usd(rates, { input: 100, cacheWrite: 50, cacheWrite1h: 80 })).toBeCloseTo((50 * 2 + 50 * 4) / 1e6, 15);
  expect(usd(rates, { input: -5, output: -5 })).toBe(0);
});
