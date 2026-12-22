import { expect, test } from "bun:test";
import {
  setProviderModels
} from "../src/server/modules/settings/config-patch-helpers.js";

test("a price the catalog cannot read is refused with the forms it reads", () => {
  expect(() => setProviderModels({}, { models: [{ id: "m1", price: { as: "nowhere" } }] }))
    .toThrow('models[].price must be { as: "litellm:<model>" } or { as: "models.dev:<provider>/<model>" } or input and output prices, each a number of USD per 1M tokens, 0 or more');
});

test("a model's context window is whole tokens from 10000 to 100000000", () => {
  const saved = (contextWindowTokens: unknown) => {
    const target: Record<string, unknown> = {};
    setProviderModels(target, { models: [{ id: "m1", contextWindowTokens }] });
    return (target.models as Array<Record<string, unknown>>)[0];
  };
  expect(saved(128_000)).toMatchObject({ id: "m1", contextWindowTokens: 128_000 });
  expect(saved(1_048_576)).toMatchObject({ contextWindowTokens: 1_048_576 });
  expect("contextWindowTokens" in saved(null)!).toBe(false);
  for (const bad of [0, 9999, 100_000_001, 128000.5, "128000"]) {
    expect(() => saved(bad)).toThrow("models[].contextWindowTokens must be whole tokens from 10000 to 100000000");
  }
});
