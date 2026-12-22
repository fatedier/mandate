import { expect, test } from "bun:test";
import {
  describeOutputChanges, quoteUntrusted
} from "../src/server/modules/agent/monitor-output.js";
test("changes are capped at 40 lines and 2000 chars, saying how many were left out", () => {
  const next = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const changes = describeOutputChanges("", next);
  expect(changes.added).toBe(100);
  expect(changes.lines.length).toBe(41);
  expect(changes.lines.at(-1)).toBe("… 60 more changed lines");
  const wide = describeOutputChanges("", Array.from({ length: 10 }, () => "y".repeat(400)).join("\n"));
  const shown = wide.lines.slice(0, -1).join("\n");
  expect(shown.length).toBeLessThanOrEqual(2000);
  expect(wide.lines.at(-1)).toMatch(/^… \d+ more changed lines$/);
});

// Shown as printed, like bash's output: the agent wrote the command and can
// run it with bash, so hiding parts of its output here protects nothing.
test("changed lines and quoted output show the output as printed", () => {
  expect(describeOutputChanges("", "token=abc123 and sk-abcdefghijklmnop").lines).toEqual(["+ token=abc123 and sk-abcdefghijklmnop"]);
  const lines = quoteUntrusted(`${"a".repeat(5000)}\ntoken=hunter2`, 4000);
  expect(lines.every((line) => line.startsWith("| "))).toBe(true);
  expect(lines.at(-1)).toBe("| token=hunter2");
  expect(lines.join("\n").length).toBeLessThanOrEqual(4000 + 200);
  expect(quoteUntrusted("", 4000)).toEqual(["| (empty)"]);
});

// Two outputs of 10,000 different lines blocked diffLines for 12.6s.
test("outputs that differ in too many places get a summary instead of a diff, quickly", () => {
  const before = Array.from({ length: 10_000 }, (_, i) => `a${i}`).join("\n");
  const after = Array.from({ length: 10_000 }, (_, i) => `b${i}`).join("\n");
  const started = performance.now();
  const changes = describeOutputChanges(before, after);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(changes.lines).toEqual(["… changed in too many places to list (10000 lines before, 10000 after)"]);
});
