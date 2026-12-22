import { expect, test } from "bun:test";
import { formatSubagentResultText } from "../src/shared/subagent-messages.js";

// What a parent reads when one of its subagents ends, and how long a run
// took, as it says it.

const run = {
  title: "Find the retry call sites",
  reply: "Two call sites: src/server/runtime/agent-runtime.ts:472 and src/server/modules/agent/wake-loop.ts:612.",
  error: null
};

test("a failed run gives its reason with one full stop; an interrupted one says to start it again", () => {
  expect(formatSubagentResultText({ ...run, reply: null, outcome: "failed", error: "The provider refused the request.", durationMs: 130_000 }))
    .toBe("[Subagent result] “Find the retry call sites”: failed after 2m 10s: The provider refused the request.");
  expect(formatSubagentResultText({ ...run, reply: "Found one so far.", outcome: "failed", error: "it kept repeating a failing call", durationMs: 130_000 })).toBe(
    "[Subagent result] “Find the retry call sites”: failed after 2m 10s: it kept repeating a failing call.\n\nFound one so far."
  );
  expect(formatSubagentResultText({ ...run, reply: null, outcome: "failed", error: null, durationMs: 0 }))
    .toBe("[Subagent result] “Find the retry call sites”: failed after 0s: unknown error.");
  expect(formatSubagentResultText({ ...run, reply: null, outcome: "interrupted", durationMs: 90_000 }))
    .toBe("[Subagent result] “Find the retry call sites”: was interrupted when Mandate restarted, before it finished. Start it again if you still need it.");
});
