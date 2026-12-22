import { expect, test } from "bun:test";
import { rowMayScroll } from "@/components/tab-drag";

// A tab carried along a row: it stays over its own group's tabs and inside
// the row's window, and the row scrolls under it only toward more of its
// group. Rects as a browser gives them; happy-dom has no layout.

const row = { left: 0, right: 500 };

test("near the left edge it scrolls only while the group goes on past that one", () => {
  expect(rowMayScroll(20, row, { left: -200, right: 300 })).toBe(true);
  expect(rowMayScroll(20, row, { left: 10, right: 300 })).toBe(false);
});

// Where it drops is where the pointer is (a wide tab held by its ×, over a
// short neighbour, drops there); the copy is cut to the room its group has in
// the row; the row scrolls no further than its group goes.
import { clipInsets, dropTarget, scrollRange } from "@/components/tab-drag";

const slots = [{ id: "a", left: 0, right: 260 }, { id: "b", left: 262, right: 346 }, { id: "c", left: 348, right: 500 }];

test("between slots, or past the group's ends, it is the nearest slot", () => {
  expect(dropTarget(261, slots)).toBe("a");
  expect(dropTarget(-80, slots)).toBe("a");
  expect(dropTarget(900, slots)).toBe("c");
  expect(dropTarget(5, [])).toBeNull();
});

test("the copy is cut to its group's room in the row: nothing when it fits", () => {
  expect(clipInsets({ left: 100, right: 240 }, { left: 50, right: 400 })).toEqual({ left: 0, right: 0 });
  expect(clipInsets({ left: 300, right: 440 }, { left: 300, right: 330 })).toEqual({ left: 0, right: 110 });
  expect(clipInsets({ left: 20, right: 160 }, { left: 50, right: 400 })).toEqual({ left: 30, right: 0 });
});

test("while a tab is carried the row scrolls only as far as its group reaches, never back past where it started", () => {
  // Content coordinates: the group spans 100–900 in a 300px window.
  expect(scrollRange(0, { left: 100, right: 900 }, 300, 8)).toEqual({ min: 0, max: 608 });
  // A group fully in view at the start: no scrolling either way.
  expect(scrollRange(40, { left: 60, right: 300 }, 300, 8)).toEqual({ min: 40, max: 40 });
  // Started scrolled past its left end (it was out of view): it may come back to it.
  expect(scrollRange(500, { left: 100, right: 700 }, 300, 8)).toEqual({ min: 92, max: 500 });
});
