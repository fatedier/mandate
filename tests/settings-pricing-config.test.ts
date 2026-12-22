import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/server/config.js";
import { applyModelsPatch } from "../src/server/modules/settings/config-section-patches.js";
import { providerBilling } from "../src/shared/settings.js";
import { tempDir } from "./helpers/temp.js";
function load(config: unknown) {
  const dir = tempDir("mandate-pricing-config-");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config), "utf8");
  return loadConfig(dir);
}

const gateway = (extra: Record<string, unknown> = {}) => ({
  type: "custom",
  baseURL: "https://gw.example.test/v1",
  apiKey: "test-key",
  models: [
    { id: "openai/gpt-6.1-sol", input: ["text"], price: { as: "litellm:gpt-6.1-sol" } },
    { id: "vendor/judge-1.14", input: ["text"], price: { as: "openrouter:vendor/judge-1.14" } },
    { id: "local-model", input: ["text"], price: { input: 3, output: 15, cacheWrite1h: 6 } },
    { id: "plain", input: ["text"] }
  ],
  ...extra
});

test.each([
  [{ input: -1, output: 2 }],
  [{ input: 1 }],
  [{ input: 1, output: 2, cacheRead: "0.1" }],
  [{ as: "" }],
  [{ as: "openai/gpt-6.1-sol" }],
  [{ as: "litellm:gpt-test", input: 1, output: 1 }],
  [{ as: "litellm:" }],
  [{ as: "genai-prices:openai/gpt" }],
  [{ as: "models.dev:fill" }],
  [{ as: "openrouter:" }],
  [{ as: "openrouter: x" }]
])("a bad price %p is refused on save", (price) => {
  const root: Record<string, unknown> = {};
  expect(() => applyModelsPatch(root, { providers: { gw: gateway({ models: [{ id: "m", input: ["text"], price }] }) } }))
    .toThrow(/models\[\]\.price/);
});

test("billing survives save and load; absent means the type's default", () => {
  const root: Record<string, unknown> = {};
  applyModelsPatch(root, { providers: { gw: gateway({ billing: "free" }), codex: { type: "codex" }, openai: { type: "openai", apiKey: "k" } } });
  const providers = (root.models as { providers: Record<string, Record<string, unknown>> }).providers;
  expect(providers.gw!.billing).toBe("free");
  expect(providers.codex!.billing).toBeUndefined();
  expect(() => applyModelsPatch({}, { providers: { gw: gateway({ billing: "monthly" }) } })).toThrow(/billing/);

  const config = load({ models: { providers: { gw: gateway({ billing: "free" }), codex: { type: "codex" }, openai: { type: "openai" } } } });
  expect(providerBilling(config.models.providers.gw!)).toBe("free");
  expect(providerBilling(config.models.providers.codex!)).toBe("plan");
  expect(providerBilling(config.models.providers.openai!)).toBe("usage");
});
