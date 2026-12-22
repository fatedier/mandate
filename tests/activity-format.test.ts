import { expect, test } from "bun:test";
import {
  tokenBreakdown
} from "../src/client/routes/activity/format.js";

test("tokenBreakdown pairs each whole with the part it contains", () => {
  // cache is the cached portion of input and reasoning the thinking portion of
  // output — each counted inside its whole, never beside it. The
  // shares are of the group's own whole, not of some grand total.
  expect(tokenBreakdown({
    inputTokens: 25_412,
    outputTokens: 200,
    reasoningTokens: 139,
    cacheReadTokens: 22_016
  })).toEqual([
    { label: "input", value: 25_412, part: { label: "cached", value: 22_016, share: 86.6 } },
    { label: "output", value: 200, part: { label: "reasoning", value: 139, share: 69.5 } }
  ]);
});
