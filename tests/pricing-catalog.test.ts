import { expect, test } from "bun:test";
import { createPriceCatalog, refKey, type PriceQuery, type TokenUsage } from "../src/server/modules/pricing/catalog.js";
import type { LitellmPrices } from "../src/server/modules/pricing/litellm.js";
import type { ModelsDevPrices } from "../src/server/modules/pricing/models-dev.js";
import type { OpenRouterPrices } from "../src/server/modules/pricing/openrouter.js";

// Sample rates, per 1M tokens, in the trimmed forms the catalog reads.
const LITELLM: LitellmPrices = {
  date: "2026-10-21",
  entries: {
    "claude-test-1": { provider: "anthropic", rates: { base: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 } } },
    "gpt-test-5": {
      provider: "openai",
      rates: {
        base: { input: 2, output: 10, cacheRead: 0.1 },
        tiers: [{ above: 272_000, rates: { input: 4, output: 15 } }],
        flex: { base: { input: 1, output: 5 } },
        priority: { base: { input: 4, output: 20 } }
      }
    },
    "gemini/gemini-test-2": { provider: "gemini", rates: { base: { input: 1.25, output: 10 } } },
    "deepseek/deepseek-test": { provider: "deepseek", rates: { base: { input: 0.28, output: 0.42, cacheRead: 0.028 } } },
    "gemini/gemini-free-test": { provider: "gemini", rates: { base: { input: 0, output: 0 } } }
  }
};

const MODELS_DEV: ModelsDevPrices = {
  date: "2026-10-22",
  providers: [
    {
      id: "fill", name: "Fill", api: "https://fill.example.test/v1",
      models: [
        { id: "m1", rates: { base: { input: 0.5, output: 1, cacheRead: 0.05, cacheWrite: 0.6 }, tiers: [{ above: 200_000, rates: { input: 1, output: 2 } }] } }
      ]
    },
    { id: "share-a", name: "Share A", api: "https://share.example.test/v1", models: [{ id: "a1", rates: { base: { input: 1, output: 1 } } }] },
    { id: "share-b", name: "Share B", api: "https://share.example.test/v1", models: [{ id: "b1", rates: { base: { input: 2, output: 2 } } }] }
  ],
  plans: [{ id: "fill-coding-plan", api: "https://plan.example.test/v1" }, { id: "anthropic-like-plan", api: "https://api.anthropic.com/coding/v1" }]
};

const c = createPriceCatalog({ litellm: LITELLM, modelsDev: MODELS_DEV });
const usage = (x: Partial<TokenUsage> = {}): TokenUsage => ({ input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, ...x });
const q = (model: string, baseURL: string, x: Partial<PriceQuery> = {}): PriceQuery => ({ model, baseURL, providerType: "custom", serviceTier: null, usage: usage(), ...x });

test("what Automatic finds on a gateway is the price by name; at a plan's address, nothing", () => {
  expect(c.match("openai/gpt-test-5", "https://gw.example.test/v1", "openai-compatible")!.label).toBe("OpenAI gpt-test-5");
  expect(c.match("openai/gpt-test-5", "https://plan.example.test/v1", "openai-compatible")).toBeNull();
  expect(c.match("openai/gpt-test-5", "https://plan.example.test/v1/", "openai-compatible")).toBeNull();
  expect(c.match("openai/gpt-test-5", "http://127.0.0.1:11434/v1", "openai-compatible")).toBeNull();
});

test("Price as a catalog model, by its key, from either list", () => {
  const moment = { serviceTier: null, usage: usage({ input: 100_000 }) };
  const listed = c.listPrice(q("claude-test-1", "https://api.anthropic.com/v1"))!;
  const key = refKey(listed.ref);
  expect(key).toBe("litellm:claude-test-1");
  expect(c.priceAs(key, moment)!.usd).toBeCloseTo(0.4, 12);
  expect(c.priceAs("litellm:gemini/gemini-test-2", moment)!.usd).toBeCloseTo(0.125, 12);
  expect(refKey({ origin: "models.dev", providerId: "fill", modelId: "m1" })).toBe("models.dev:fill/m1");
  expect(c.priceAs("models.dev:fill/m1", moment)!.usd).toBeCloseTo(0.05, 12);
  for (const bad of ["litellm:", "litellm:nothing", "litellm:__proto__", "models.dev:fill/", "models.dev:/m1", "models.dev:nobody/m1", "genai-prices:anthropic/claude-test-1", "nothing"]) {
    expect(c.priceAs(bad, moment)).toBeNull();
  }
});

test("Your price, cache rates falling back to the input rate; rates that give no amount give none", () => {
  const moment = { serviceTier: "flex", usage: usage({ input: 1_000_000, cacheRead: 1_000_000 }) };
  const p = c.yourPrice({ input: 3, output: 15 }, moment)!;
  expect(p.usd).toBeCloseTo(3, 12);
  expect(p.ref.origin).toBe("your-price");
  expect(p.noCachePrice).toBe(true);
  expect(c.yourPrice({ input: 3, output: 15, cacheRead: 0.3 }, moment)!.usd).toBeCloseTo(0.3, 12);
  expect(c.yourPrice({ input: -1, output: 1 }, moment)).toBeNull();
  expect(c.yourPrice({ input: 1e308, output: 1e308 }, { serviceTier: null, usage: usage({ input: 1e20 }) })).toBeNull();
});

test("a suggestion by name: LiteLLM first, then a prefix naming a models.dev provider", () => {
  expect(c.suggest("openai/gpt-test-5")!.ref).toMatchObject({ origin: "litellm", modelId: "gpt-test-5" });
  expect(c.suggest("deepseek/deepseek-test")!.label).toBe("deepseek deepseek-test");
  expect(c.suggest("google/gemini-test-2")!.ref.modelId).toBe("gemini/gemini-test-2");
  expect(c.suggest("fill/m1")!.ref).toMatchObject({ origin: "models.dev", providerId: "fill", modelId: "m1" });
  expect(c.suggest("acme/nothing")).toBeNull();
  expect(c.suggest("nothing")).toBeNull();
});

test("search finds models of both lists by provider and id, up to the limit", () => {
  expect(c.search("claude", 10).map((m) => m.ref)).toEqual([expect.objectContaining({ origin: "litellm", modelId: "claude-test-1" })]);
  expect(c.search("google gemini", 10).map((m) => m.label)).toEqual(["Google gemini-test-2"]);
  expect(c.search("fill m1", 10).map((m) => m.ref.origin)).toEqual(["models.dev"]);
  expect(c.search("test", 2)).toHaveLength(2);
  expect(c.search("  ", 10)).toStrictEqual([]);
});

test("data info names each list's date; with neither, nothing prices", () => {
  expect(c.dataInfo()).toMatchObject({ litellmDate: "2026-10-21", modelsDevDate: "2026-10-22" });
  expect(c.dataInfo().version).toMatch(/^[0-9a-z]+\+[0-9a-z]+\+none\+byname\+nousage$/);
  const empty = createPriceCatalog({ litellm: null, modelsDev: null });
  expect(empty.dataInfo()).toEqual({ litellmDate: null, modelsDevDate: null, openrouterDate: null, version: "none+none+none+byname+nousage" });
  expect(empty.namePrice(q("openai/gpt-test-5", "https://gw.example.test/v1"))).toBeNull();
  expect(empty.listPrice(q("gpt-test-5", "https://api.openai.com/v1"))).toBeNull();
  expect(empty.catalogPrice(q("m1", "https://fill.example.test/v1"))).toBeNull();
  expect(empty.isPlanProvider("https://plan.example.test/v1")).toBe(false);
  expect(empty.search("test", 5)).toStrictEqual([]);
  expect(empty.suggest("openai/gpt-test-5")).toBeNull();
});

// OpenRouter's list, the third: last by name, and for its own address after
// models.dev's copy of its models.
const OPENROUTER: OpenRouterPrices = {
  date: "2026-11-03",
  entries: {
    "vendor/judge-1.14": { rates: { base: { input: 0.042, output: 0 } } },
    "deepseek/deepseek-test": { rates: { base: { input: 9, output: 9 } } },
    "fill/m1": { rates: { base: { input: 9, output: 9 } } },
    "vendor/listed": { rates: { base: { input: 9, output: 9 } } },
    "vendor/free-or": { rates: { base: { input: 0, output: 0 } } },
    "openrouter-only/m9": { rates: { base: { input: 1, output: 2 } } }
  }
};
const OR_URL = "https://openrouter.ai/api/v1";
const WITH_OR_COPY: ModelsDevPrices = {
  ...MODELS_DEV,
  providers: [...MODELS_DEV.providers, { id: "openrouter", name: "OpenRouter", api: OR_URL, models: [{ id: "vendor/listed", rates: { base: { input: 3, output: 3 } } }] }]
};
const c3 = createPriceCatalog({ litellm: LITELLM, modelsDev: WITH_OR_COPY, openrouter: OPENROUTER });

test("Price as an OpenRouter model by its key; search finds OpenRouter's models, not its $0 ones", () => {
  const moment = { serviceTier: null, usage: usage({ input: 100_000 }) };
  expect(refKey({ origin: "openrouter", providerId: "openrouter", modelId: "vendor/judge-1.14" })).toBe("openrouter:vendor/judge-1.14");
  expect(c3.priceAs("openrouter:vendor/judge-1.14", moment)!.usd).toBeCloseTo(0.0042, 12);
  for (const bad of ["openrouter:", "openrouter:nothing", "openrouter:__proto__"]) expect(c3.priceAs(bad, moment)).toBeNull();
  expect(c3.search("judge", 10).map((m) => m.label)).toEqual(["OpenRouter vendor/judge-1.14"]);
  expect(c3.search("free-or", 10)).toStrictEqual([]);
});

test("suggestContextWindow resolves across LiteLLM, models.dev, and OpenRouter (including plan/private addresses and $0 models) without altering pricing version", () => {
  const withWindows = createPriceCatalog({
    litellm: {
      date: "2026-10-21",
      format: 3,
      entries: {
        ...LITELLM.entries,
        "claude-test-1": { ...LITELLM.entries["claude-test-1"]!, contextWindow: 200_000 },
        "gemini/gemini-free-test": { ...LITELLM.entries["gemini/gemini-free-test"]!, contextWindow: 1_048_576 }
      }
    },
    modelsDev: {
      ...MODELS_DEV,
      format: 2,
      providers: [
        {
          id: "fill",
          name: "Fill",
          api: "https://fill.example.test/v1",
          models: [{ id: "m1", rates: { base: { input: 0.5, output: 1 } }, contextWindow: 131_072 }]
        }
      ]
    },
    openrouter: {
      date: "2026-11-03",
      format: 2,
      entries: {
        "vendor/free-or": { rates: { base: { input: 0, output: 0 } }, contextWindow: 262_144 }
      }
    }
  });
  expect(withWindows.suggestContextWindow("claude-test-1", "https://api.anthropic.com/v1", "anthropic")).toEqual({
    tokens: 200_000,
    label: "Anthropic claude-test-1",
    origin: "litellm"
  });
  // Plan and private addresses still receive opt-in context window suggestions.
  expect(withWindows.suggestContextWindow("claude-test-1", "https://plan.example.test/v1", "openai-compatible")).toEqual({
    tokens: 200_000,
    label: "Anthropic claude-test-1",
    origin: "litellm"
  });
  expect(withWindows.suggestContextWindow("google/gemini-free-test", "http://127.0.0.1:11434/v1", "openai-compatible")).toEqual({
    tokens: 1_048_576,
    label: "Google gemini-free-test",
    origin: "litellm"
  });
  expect(withWindows.suggestContextWindow("m1", "https://fill.example.test/v1", "openai-compatible")).toEqual({
    tokens: 131_072,
    label: "Fill m1",
    origin: "models.dev"
  });
  expect(withWindows.suggestContextWindow("m1", "https://other.example.test/v1", "openai-compatible")).toEqual({
    tokens: 131_072,
    label: "Fill m1",
    origin: "models.dev"
  });
  expect(withWindows.suggestContextWindow("vendor/free-or", "https://gw.example.test/v1", "openai-compatible")).toEqual({
    tokens: 262_144,
    label: "OpenRouter vendor/free-or",
    origin: "openrouter"
  });
  // Pricing content version ignores contextWindow and format metadata.
  const withoutWindows = createPriceCatalog({
    litellm: LITELLM,
    modelsDev: {
      ...MODELS_DEV,
      providers: [
        {
          id: "fill",
          name: "Fill",
          api: "https://fill.example.test/v1",
          models: [{ id: "m1", rates: { base: { input: 0.5, output: 1 } } }]
        }
      ]
    },
    openrouter: {
      date: "2026-11-03",
      entries: { "vendor/free-or": { rates: { base: { input: 0, output: 0 } } } }
    }
  });
  expect(withWindows.dataInfo().version).toBe(withoutWindows.dataInfo().version);
});
