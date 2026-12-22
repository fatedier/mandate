import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildManagerSystemPrompt } from "../src/server/modules/agent/system-prompt.js";

// How each layer is told to ask. These read the texts as they must stand:
// each new passage is there, and what it replaced is gone. Line breaks are not part of a prompt's
// wording: both sides are compared with their whitespace run together.

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const read = (path: string) => flat(readFileSync(path, "utf8"));
const manager = flat(buildManagerSystemPrompt());
const worker = read("src/server/modules/agent/prompts/worker.md");
const personal = read("src/server/modules/personal/prompts/personal.md");

function says(text: string, passages: string[], gone: string[]) {
  for (const passage of passages) expect(text).toContain(flat(passage));
  for (const old of gone) expect(text).not.toContain(flat(old));
}

// Worded in general terms: the work is seen through, and only what is the
// user's is put to them.
test("the manager and the agent see what they were given through to its end, and ask only what is the user's to decide", () => {
  const managerPassage = "See the work a thread was given through to its end: what it takes to finish it and to know it is right is part of it, so have that done and report it rather than asking the user's leave. Theirs to decide are a choice their request leaves open, work beyond what they asked for, and the high-risk steps below; bring such a step to them once the work is finished and checked.";
  says(manager, [managerPassage], []);
  // Before the high-risk steps it points to.
  expect(manager.indexOf(flat(managerPassage))).toBeLessThan(manager.indexOf("A high-risk step needs the user's word"));
  const personalPassage = "- What follows from what the user asked is yours to settle: carry it to its end, decide what their request and their way of working make clear, and say in a line what you assumed. Ask them only what is theirs to decide: a choice their request leaves open, or something it does not cover.";
  says(personal, [personalPassage], []);
  // Among what it does itself, right after doing what a few commands finish.
  const own = personal.indexOf("- Do what the user asks when a few commands finish it");
  expect([own > -1, personal.indexOf(flat(personalPassage)) > own, personal.indexOf(flat(personalPassage)) < personal.indexOf("## Matters")]).toEqual([true, true, true]);
});


test("every layer weighs a step by the same test of risk", () => {
  const test_ = flat("Weigh each step by what a mistake would cost. A step is high-risk when a mistake would cost much and could not easily be put right: it acts on what other people use or rely on; on the user's accounts, money or commitments; or on a check the user relies on; it sends or shows something to others; or it cannot be undone. A step that changes only what you were given to work on, in a way that can be put back, is part of the work. When you cannot tell, treat it as high-risk.");
  for (const prompt of [personal, manager, worker]) expect(prompt).toContain(test_);
});
