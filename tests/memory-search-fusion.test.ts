import { expect, test } from "bun:test";
import { fuseByRank } from "../src/server/modules/memory/local-provider-helpers.js";

test("an empty list contributes nothing and shifts no other ranks", () => {
  const withEmpty = fuseByRank([
    { path: "fts", ids: ["a", "b"] },
    { path: "vector", ids: [] }
  ]);
  const without = fuseByRank([{ path: "fts", ids: ["a", "b"] }]);
  expect(withEmpty.get("a")!.score).toBe(without.get("a")!.score);
  expect(withEmpty.get("b")!.score).toBe(without.get("b")!.score);
  expect(withEmpty.size).toBe(2);
});
