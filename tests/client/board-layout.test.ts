import { expect, test } from "bun:test";
import { foldedColumns, stepTo } from "@/routes/task-board/board-layout";

// A board in a pane. A column folded by hand is out of the row; so, where
// the pane is short of room, is a status with no task, unless the owner has
// opened it by hand. What still does not fit is off to the side, a step away.

const FOUR = ["todo", "progress", "review", "done"];
const folded = (columns: string[], width: number, empty: string[], byHand: Record<string, boolean> = {}) =>
  [...foldedColumns(columns, width, { isEmpty: (column) => empty.includes(column), fold: (column) => byHand[column] })];

test("a status opened by hand stays open with no task, however short the room", () => {
  expect(folded(FOUR, 544, ["review"], { review: false })).toEqual([]);
  expect(folded(FOUR, 544, ["review", "done"], { review: false })).toEqual(["done"]);
});

// Columns of 180 with gaps of 12, in a pane 400 wide whose content keeps 24 from each edge.
const COLUMNS = [24, 216, 408, 600].map((left) => ({ left, width: 180 }));
const pane = (left: number) => ({ left, width: 400, inset: 24 });

test("a step to the right brings the nearest column cut off there into view whole, against the pane's inset", () => {
  // At the start the second column (216–396) is cut at 376: a step ends it 24 from the right edge.
  expect(stepTo("right", pane(0), COLUMNS)).toBe(20);
  expect(stepTo("right", pane(20), COLUMNS)).toBe(212);
  expect(stepTo("right", pane(212), COLUMNS)).toBe(404);
  // The last column is in view whole: nothing further.
  expect(stepTo("right", pane(404), COLUMNS)).toBeNull();
});

test("a step to the left does the same on that side, and stops at the first column", () => {
  expect(stepTo("left", pane(404), COLUMNS)).toBe(384);
  expect(stepTo("left", pane(384), COLUMNS)).toBe(192);
  expect(stepTo("left", pane(192), COLUMNS)).toBe(0);
  expect(stepTo("left", pane(0), COLUMNS)).toBeNull();
});
