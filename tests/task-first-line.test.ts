import { expect, test } from "bun:test";
import { firstLine } from "../src/shared/task-board.js";

// The one line a card, a notice or a thread's row says of Markdown: the
// words of its first line that says something, with none of its marks.

test("lines that say nothing are passed over: blanks, a rule, a fence's opening", () => {
  expect(firstLine("\n\n---\n\n```ts\nconst a = 1;\n```")).toBe("const a = 1;");
  expect(firstLine("   \n")).toBe("");
});

test("only the text's beginning is read, whole lines of it: a long text's first line is the same", () => {
  expect(firstLine(`**Done**: all of it.\n\n${"More *words* here.\n\n".repeat(2000)}`)).toBe("Done: all of it.");
  // A first line longer than the part that is read is still whole.
  const line = "x".repeat(5000);
  expect(firstLine(`**${line}** end\n\nmore`)).toBe(`${line} end`);
});
