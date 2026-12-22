import { expect, test } from "bun:test";
import { runtimeConfigLines } from "../src/server/config/runtime-config.js";
// The background jobs' pacing, from config.json's `runtime`: today's values
// unless the file says otherwise, never below what keeps the server sound.

test("the start log names each value the file changed", () => {
  expect(runtimeConfigLines(undefined)).toStrictEqual([]);
  expect(runtimeConfigLines({ pricingPassEveryMs: 200, priceDataEveryMs: 86_400_000 })).toStrictEqual([
    "[mandate] runtime: pricingPassEveryMs 200 ms (default 5000 ms)"
  ]);
});
