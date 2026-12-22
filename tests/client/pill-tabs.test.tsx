import { expect, test } from "bun:test";
import { scrollEdges } from "@/lib/scroll-edges";
// ── a row wider than its box scrolls, and says so at the edges ──────────

test("scrollEdges: which sides of a scrolled row have more", () => {
  expect(scrollEdges({ scrollLeft: 0, clientWidth: 342, scrollWidth: 342 })).toBe("none");
  expect(scrollEdges({ scrollLeft: 0, clientWidth: 342, scrollWidth: 400 })).toBe("right");
  expect(scrollEdges({ scrollLeft: 30, clientWidth: 342, scrollWidth: 400 })).toBe("both");
  expect(scrollEdges({ scrollLeft: 58, clientWidth: 342, scrollWidth: 400 })).toBe("left");
  // Sub-pixel layout: half a pixel short of the end is the end.
  expect(scrollEdges({ scrollLeft: 57.5, clientWidth: 342, scrollWidth: 400 })).toBe("left");
});
