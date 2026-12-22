import { expect, test } from "bun:test";
import { copyButtonPlace } from "@/routes/terminal/terminal-helpers";

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height });

// An 80×24 grid of 10px cells at (10, 20) inside a shell at the origin,
// scrolled so its first visible row is buffer row 100.
const base = {
  grid: rect(10, 20, 800, 240),
  shell: rect(0, 0, 820, 300),
  viewport: rect(0, 0, 820, 300),
  cols: 80,
  rows: 24,
  viewportY: 100
};

// The Copy button sits by what is selected, as a phone's own copy menu
// does. The same grid, its room the whole shell; a 60×32 button.
const copy = { ...base, room: base.viewport, size: { width: 60, height: 32 }, clearBelow: 0 };
test("the Copy button goes by what is in sight of the selection, line by line", () => {
  // Rows 5–6 in sight, row 6 selected to column 5: across, only row 5's
  // part (columns 60–80, 610–810 px) is in a room from 400 px.
  expect(copyButtonPlace({ ...copy, room: rect(400, 0, 420, 300), range: { start: { x: 60, y: 105 }, end: { x: 5, y: 106 } } })).toEqual({ left: 680, top: 30 });
  // Its first lines above a room that starts at row 10 (120 px down): placed
  // by the first line in the room, under it as there is no room above.
  expect(copyButtonPlace({ ...copy, room: rect(0, 120, 820, 180), range: { start: { x: 0, y: 104 }, end: { x: 20, y: 110 } } })).toEqual({ left: 80, top: 138 });
});

test("a block selection (Alt or Option and drag) has the same columns on every line: the Copy button goes by them", () => {
  // Columns 60–70 (610–710 px) on rows 5–7, dragged either way across.
  const block = { start: { x: 70, y: 105 }, end: { x: 60, y: 107 } };
  expect(copyButtonPlace({ ...copy, block: true, range: block })).toEqual({ left: 630, top: 30 });
  // A room that ends at 510 px shows none of it.
  expect(copyButtonPlace({ ...copy, block: true, room: rect(0, 0, 510, 300), range: block })).toBeNull();
});
