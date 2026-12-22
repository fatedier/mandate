import { expect, test } from "bun:test";
import { renderTidyOpening, type TidyLine } from "../src/server/modules/skills/skill-tidy-input.js";
// The tidy's and the review's prompts, and the opening the tidy reads: every
// learned skill, one line each.

const line = (over: Partial<TidyLine> = {}): TidyLine => ({
  name: "release-steps", description: "Cut a release.", where: "global", revision: 3, uses30: 2, uses90: 4,
  lastUsedAt: "2026-11-18T09:00:00.000Z", lastChangedAt: "2026-11-17T10:00:00.000Z", lines: 42, ...over
});

test("the opening lists available then archived skills, one line each, in its fixed words", () => {
  expect(renderTidyOpening({
    available: [line({ references: 2 }), line({ name: "check-ovens", where: "project project-1", lastUsedAt: null, uses30: 0, uses90: 0 })],
    archived: [line({ name: "old-steps", revision: 1 })]
  })).toBe([
    "A tidy of the learned skills. One line each: name — description (where; revision; uses in 30 and 90 days; last used; last changed; lines).",
    "Available:",
    "- release-steps — Cut a release. (global; revision 3; 2 and 4 uses; last used 2026-11-18; last changed 2026-11-17; 42 lines; 2 references)",
    "- check-ovens — Cut a release. (project project-1; revision 3; 0 and 0 uses; last used never; last changed 2026-11-17; 42 lines)",
    "Archived:",
    "- old-steps — Cut a release. (global; revision 1; 2 and 4 uses; last used 2026-11-18; last changed 2026-11-17; 42 lines)"
  ].join("\n"));
  expect(renderTidyOpening({ available: [], archived: [] }).split("\n").slice(1)).toEqual(["Available: none.", "Archived: none."]);
  const long = renderTidyOpening({ available: [line({ description: "x".repeat(300) })], archived: [], budgetChars: 200 });
  expect(long).toContain(`- release-steps — ${"x".repeat(119)}… (global;`);
});
