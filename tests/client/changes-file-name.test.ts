import { expect, test } from "bun:test";
import { splitFileName } from "@/routes/window/changes/file-name";

// A row in the Changes list shows a file's name, then its directory. A long
// name is cut in the middle, so its end (the extension, a "_test" suffix)
// stays: the row renders `head` (which may be cut) and `tail` (never cut).

// Counted and cut by the characters a person sees (grapheme clusters), not
// UTF-16 units: a cut through a surrogate pair, a combining mark or a ZWJ
// sequence renders garbage in the two spans.
test("an emoji at the cut stays whole, and counts as one character", () => {
  expect(splitFileName("src/abcde😀abcdefghijk")).toEqual({ base: "abcde😀abcdefghijk", head: "abcde", tail: "😀abcdefghijk", dir: "src" });
  // Sixteen emoji are 32 UTF-16 units but 16 characters: not split.
  expect(splitFileName(`x/${"😀".repeat(16)}`).tail).toBe(null);
});
