import { expect, test } from "bun:test";
import { MODELS_DEV_FORMAT, trimModelsDev } from "../src/server/modules/pricing/models-dev.js";
import { isPrivateAddress } from "../src/server/modules/pricing/private-address.js";
import { priceUsage } from "../src/server/modules/pricing/rates.js";

const API = {
  known: { id: "known", name: "Known", api: "https://known.example.test/v1", models: { a: { id: "a", cost: { input: 1, output: 2 } } } },
  fill: {
    id: "fill", name: "Fill", api: "https://fill.example.test/v1",
    models: {
      m1: { id: "m1", cost: { input: 0.5, output: 1, cache_read: 0.05 } },
      zero: { id: "zero", cost: { input: 0, output: 0 } },
      half: { id: "half", cost: { input: 1 } }
    }
  },
  "fill-coding-plan": { id: "fill-coding-plan", name: "Fill plan", api: "https://plan.example.test/v1", models: { p: { id: "p", cost: { input: 1, output: 2 } } } },
  "all-free": { id: "all-free", name: "All free", api: "https://free.example.test/v1", models: { f: { id: "f", cost: { input: 0, output: 0 } } } },
  local: { id: "local", name: "Local", api: "http://127.0.0.1:1234/v1", models: { l: { id: "l", cost: { input: 1, output: 1 } } } },
  noapi: { id: "noapi", name: "No api", models: { n: { id: "n", cost: { input: 1, output: 1 } } } }
};

const usage = (input: number, extra: { cacheRead?: number; cacheWrite?: number } = {}) =>
  ({ input, output: 0, cacheRead: extra.cacheRead ?? 0, cacheWrite: extra.cacheWrite ?? 0, cacheWrite1h: 0 });

test("trim keeps priced models as rates, drops $0 and half-priced ones, private and address-less providers, and lists plans apart", () => {
  const t = trimModelsDev(API, "2026-10-22");
  expect(t.date).toBe("2026-10-22");
  expect(t.providers.map((p) => p.id)).toEqual(["known", "fill"]);
  expect(t.providers[1]!.models).toEqual([{ id: "m1", rates: { base: { input: 0.5, output: 1, cacheRead: 0.05 } } }]);
  expect(t.plans).toEqual([
    { id: "fill-coding-plan", api: "https://plan.example.test/v1" },
    { id: "all-free", api: "https://free.example.test/v1" }
  ]);
  expect(trimModelsDev("not a catalog", "2026-10-22")).toEqual({ date: "2026-10-22", format: MODELS_DEV_FORMAT, providers: [], plans: [] });
});

test("trimModelsDev preserves limit.context and falls back to limit.input", () => {
  const t = trimModelsDev({
    demo: {
      id: "demo",
      name: "Demo",
      api: "https://demo.example.test/v1",
      models: {
        a: { id: "a", cost: { input: 1, output: 2 }, limit: { context: 200_000, output: 16_384 } },
        b: { id: "b", cost: { input: 1, output: 2 }, limit: { input: 128_000 } },
        c: { id: "c", cost: { input: 1, output: 2 }, limit: { context: 2048 } }
      }
    }
  }, "2026-10-22");
  expect(t.providers[0]!.models.map((m) => [m.id, m.contextWindow])).toEqual([
    ["a", 200_000],
    ["b", 128_000],
    ["c", undefined]
  ]);
});

test("a context tier and context_over_200k are the long-context tier", () => {
  const t = trimModelsDev({
    tiered: {
      id: "tiered", name: "Tiered", api: "https://tiered.example.test/v1",
      models: {
        t: { id: "t", cost: { input: 1, output: 2, cache_read: 0.1, tiers: [{ input: 2, output: 4, cache_read: 0.2, tier: { type: "context", size: 256_000 } }] } },
        o: { id: "o", cost: { input: 1, output: 2, context_over_200k: { input: 2, output: 4 } } },
        w: { id: "w", cost: { input: 1, output: 2, tiers: [{ cache_write: 2.5, tier: { type: "context", size: 256_000 } }] } }
      }
    }
  }, "2026-10-22");
  const [t1, o, w] = t.providers[0]!.models;
  expect(t1!.rates).toEqual({ base: { input: 1, output: 2, cacheRead: 0.1 }, tiers: [{ above: 256_000, rates: { input: 2, output: 4, cacheRead: 0.2 } }] });
  expect(priceUsage(t1!.rates, usage(300_000), null)!.usd).toBeCloseTo(0.6, 12);
  expect(o!.rates).toEqual({ base: { input: 1, output: 2 }, tiers: [{ above: 200_000, rates: { input: 2, output: 4 } }] });
  // A cache price given only above a tier: below it, cache writes count at the input price.
  expect(priceUsage(w!.rates, usage(300_000, { cacheWrite: 300_000 }), null)!.usd).toBeCloseTo(0.75, 12);
  expect(priceUsage(w!.rates, usage(100_000, { cacheWrite: 100_000 }), null)!.usd).toBeCloseTo(0.1, 12);
});

test("private addresses: loopback, private ranges and localhost names", () => {
  for (const url of ["http://127.0.0.1:1234/v1", "http://localhost:8080", "http://api.localhost/v1", "http://10.1.2.3", "http://172.20.0.5", "http://192.168.1.9", "http://169.254.1.1", "http://[::1]:11434", "http://[fd00::1]/v1", "http://localhost.:8000/v1", "http://api.localhost.:8000", "http://0.0.0.0:1234/v1", "http://[::]:1234/v1"]) {
    expect(isPrivateAddress(url)).toBe(true);
  }
  for (const url of ["https://api.example.test/v1", "https://8.8.8.8", "not a url", "https://100.128.0.1/v1", "https://local.example.test/v1"]) {
    expect(isPrivateAddress(url)).toBe(false);
  }
});
