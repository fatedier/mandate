import { expect, test } from "bun:test";
import { formatTokenCount } from "../src/shared/format-tokens.js";
import { formatTokenCount as fromActivity } from "../src/client/routes/activity/activity-model.js";

// One formatter for every token figure the app prints: the Activity page, the
// header's meter, a compaction's boundary, and the server's /context line.
test("formatTokenCount: one decimal from a thousand up, and the client's is the same function", () => {
  expect([999, 1000, 8473, 250_000, 250_395, 1_500_000, 6_530_300_000].map(formatTokenCount))
    .toEqual(["999", "1.0k", "8.5k", "250.0k", "250.4k", "1.5M", "6.5B"]);
  expect([formatTokenCount(null), formatTokenCount(Number.NaN)]).toEqual(["—", "—"]);
  expect(fromActivity).toBe(formatTokenCount);
});
