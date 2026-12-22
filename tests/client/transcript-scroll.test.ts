import { expect, test } from "bun:test";
import { movedUpByReader, scrollTopAfterPrepend } from "@/routes/window/chat/transcript-scroll";

// A scroller 500px tall over 3000px of content: its end is at top 2500.
const box = (top: number, height = 3000, client = 500) => ({ top, height, client });

test("with no row to measure, scrollTop moves by how much the content grew", () => {
  expect(scrollTopAfterPrepend({ top: 120, height: 1000, anchorTop: null }, { height: 1600, anchorTop: null })).toBe(720);
  expect(scrollTopAfterPrepend({ top: 120, height: 1000, anchorTop: 300 }, { height: 1600, anchorTop: null })).toBe(720);
});

test("movedUpByReader: the drop in scrollTop the layout does not explain, however small", () => {
  expect(movedUpByReader(box(2500), box(2490))).toBe(true);
  expect(movedUpByReader(box(2500), box(2497))).toBe(true);
  expect(movedUpByReader(box(2500), box(2500))).toBe(false);
  // Content 40px shorter pulls the scroller back to its new end; 10px more is the reader's.
  expect(movedUpByReader(box(2500), box(2460, 2960))).toBe(false);
  expect(movedUpByReader(box(2500), box(2450, 2960))).toBe(true);
  // A view 100px taller pulls it back too.
  expect(movedUpByReader(box(2500), box(2400, 3000, 600))).toBe(false);
  // Within 2px of the end is at it.
  expect(movedUpByReader(box(2500), box(2499))).toBe(false);
  // A rubber band past the end recovering while the reply grows: not counted.
  expect(movedUpByReader(box(2510), box(2507, 3020))).toBe(false);
  // Moving down is never up.
  expect(movedUpByReader(box(2400), box(2450))).toBe(false);
});
