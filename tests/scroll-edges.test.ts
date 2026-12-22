import { expect, test } from "bun:test";
import { EDGE_FADE_PX, revealScrollLeft } from "../src/client/lib/scroll-edges.js";

test("revealScrollLeft brings a tab clear of the right fade without pushing its start under a sticky left-pinned tab", () => {
  // Narrow mobile tab row with a 101px sticky Workers tab (leftInset = 109) and a 152px active tab.
  const next = revealScrollLeft({
    start: 122,
    end: 274,
    scrollLeft: 0,
    clientWidth: 265,
    scrollWidth: 440,
    leftInset: 109
  });
  // Clamped to start - leftInset = 13 so the tab's left stays at 109 (clear of the 101px pinned tab).
  expect(next).toBe(13);
  expect(122 - next).toBe(109);
});

test("revealScrollLeft still clears the right fade normally when the tab fits between leftInset and right fade", () => {
  const next = revealScrollLeft({
    start: 220,
    end: 320,
    scrollLeft: 0,
    clientWidth: 300,
    scrollWidth: 500,
    leftInset: EDGE_FADE_PX
  });
  expect(next).toBe(320 - 300 + EDGE_FADE_PX);
});
