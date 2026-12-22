import { expect, test } from "bun:test";
import { TOOLTIP_DELAY_MS, TOOLTIP_SKIP_DELAY_MS } from "@/lib/tooltip-delay";
test("tooltips wait for the pointer to rest, then let neighbours open quickly", () => {
  // Instant tooltips fired a label per icon when brushing past the collapsed
  // rail. 600ms is in the range native macOS and
  // the usual desktop apps use; the skip delay keeps a scan quick.
  expect(TOOLTIP_DELAY_MS).toBeGreaterThanOrEqual(500);
  expect(TOOLTIP_SKIP_DELAY_MS).toBeGreaterThan(0);
  expect(TOOLTIP_SKIP_DELAY_MS).toBeLessThan(TOOLTIP_DELAY_MS);
});
