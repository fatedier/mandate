import { expect, test } from "bun:test";
import * as path from "node:path";
import { renderTidyOpening, type TidyLine } from "../src/server/modules/skills/skill-tidy-input.js";
import { skillPrompt } from "../src/server/modules/skills/skill-authoring-standard.js";

// The tidy's and the review's prompts, and the opening the tidy reads: every
// learned skill, one line each.

const PROMPTS = path.join(import.meta.dir, "../src/server/modules/skills/prompts");

const STANDARD = `How a skill is written:
- Keep the default path lean and fast: cover the 80% normal case in the fewest, clearest steps. Put rare edge cases, deep audits, and error-specific checks in conditional branches ("Only when X happens, do Y") — never as mandatory steps on every run.
- Keep the main skill body within 6,000 characters. Put deep troubleshooting guides, error matrices, environment-specific quirks, and long checklists or examples in on-demand \`references/<file>.md\` (up to 10 flat files, at most 20,000 characters each) instead of bloating the main body. Reference them inline from the relevant conditional branch (e.g. \`If deploy fails with error X, load troubleshooting.md via skill({ action: "read", name: "<skill>", path: "troubleshooting.md" })\`).
- Every mandatory check has an ongoing runtime cost on every future run. Add one only when the failure it prevents is recurring and costly; prefer consolidating multi-step shell routines into a reusable script over listing dozens of manual commands.
- It reads as the current procedure, with no account of a run, update notes, dates, or ticket numbers. Fold new lessons into the step they update and remove what is superseded.
- Keep user-mandated rules and recurring pitfall guards, but drop or demote checks that were one-off, redundant, or disproportionately slow for routine runs. Never compress wording into unreadable shorthand just to cram more rules under the length budget.`;

const TIDY_PROMPT = `You tidy the learned skills: written procedures for kinds of work that come back. Keep them few, correct and distinct, so that an agent finds one procedure for its kind of work and can follow it.

Read a skill with \`skill\` (\`action: "read"\`) before you change it (and pass \`path\` to inspect any of its \`references\`). Look for:
- skills that cover the same kind of work: merge them into the one that covers it best, keeping only the distinct steps that still earn their keep;
- a skill that has grown into a record of particular tasks: rewrite it as the general procedure for its kind of work and leave out what was true of one task only;
- a skill whose main body has bloated past 6,000 characters or into an overly defensive checklist or dense shorthand: keep the lean default fast path in the main body, move detailed troubleshooting branches, error matrices, and rare edge-case checklists into on-demand \`references\` files (with clear inline triggers pointing to them), and cut redundant or low-value steps rather than squeezing prose denser;
- long manual command sequences repeated across runs: note where a reusable script belongs instead of spelling out every shell step;
- steps that contradict each other, or that a newer step superseded: keep the one the user's rules support, and remove the other; search memory for the user's rules about that step before you choose;
- a skill in the wrong place: global when it does not depend on one project, the project's when it does;
- a skill that is no longer right: archive it, saying why.

${STANDARD}

Change nothing you are unsure of: a skill left as it is costs less than a wrong one. Make at most five changes, those that matter most first. End with \`finish\`, saying in one sentence what you changed, or why nothing needed to change.`;

const REVIEW_AROUND = [
  "Read a skill with `skill` (`action: \"read\"`) in this review before you change it; if the skill has `references`, read any relevant reference with `path` before changing or replacing it.",
  STANDARD,
  "Give it a short lowercase name with hyphens and a one-sentence description of the kind of work it is for. Choose its scope: the project when the procedure depends on that project, otherwise global.",
  "End with `finish`, saying in one sentence what you changed and why, or why nothing should change."
].join("\n\n");

test("the tidy's and the review's prompts carry the one authoring standard, word for word", () => {
  expect(skillPrompt(path.join(PROMPTS, "skill-tidy-system.md"))).toBe(TIDY_PROMPT);
  const review = skillPrompt(path.join(PROMPTS, "skill-review-system.md"));
  expect(review.endsWith(REVIEW_AROUND)).toBe(true);
  expect(review).not.toContain("A skill is general to its kind of work");
  expect(review).not.toContain("When you change a skill, fold what this work taught");
});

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
