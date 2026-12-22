import { expect, test } from "bun:test";
import { diffLines, lineChangesBetween, type DiffLine } from "../src/shared/line-diff.js";

/** The added and removed lines of a diff, counted off its lines. */
function countLineChanges(lines: readonly DiffLine[]): { added: number; removed: number } {
  return { added: lines.filter((line) => line.kind === "+").length, removed: lines.filter((line) => line.kind === "-").length };
}

const show = (lines: DiffLine[]) => lines.map((l) => `${l.kind}${l.text}`);

test("a middle past the limit is removed and added whole, the ends still context", () => {
  const { lines, aligned } = diffLines(["a", "b", "c", "z"], ["a", "c", "b", "z"], 3);
  expect(aligned).toBe(false);
  expect(show(lines)).toEqual([" a", "-b", "-c", "+c", "+b", " z"]);
  // At the limit it aligns.
  const at = diffLines(["a", "b", "c", "z"], ["a", "c", "b", "z"], 4);
  expect(at.aligned).toBe(true);
  expect(countLineChanges(at.lines)).toEqual({ added: 1, removed: 1 });
});

test("counting a side left empty costs nothing, and a middle past the limit is not counted", () => {
  const long = Array.from({ length: 3_000_000 }, (_, i) => `line ${i}`);
  expect(lineChangesBetween(long, [], 1)).toEqual({ added: 0, removed: 3_000_000 });
  expect(lineChangesBetween([], long, 1)).toEqual({ added: 3_000_000, removed: 0 });
  expect(lineChangesBetween(["a", "b", "c", "z"], ["a", "c", "b", "z"], 3)).toBe(null);
  expect(lineChangesBetween(["a", "b", "c", "z"], ["a", "c", "b", "z"], 4)).toEqual({ added: 1, removed: 1 });
});
