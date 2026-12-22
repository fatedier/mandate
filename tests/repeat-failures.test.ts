import { expect, test } from "bun:test";
import {
  extractPureErrorObject, failureKey, maskError, RepeatFailureTracker, repeatNudgeText, type RepeatVerdict, type ToolOutcome
} from "../src/server/modules/agent/repeat-failures.js";

const fail = (error = "can't find window @3", toolName = "spawn_pane", args: unknown = { cwd: "/w" }): ToolOutcome =>
  ({ toolName, args, isError: true, error });
function run(tracker: RepeatFailureTracker, steps: ToolOutcome[][], threadId = "t1") {
  const verdicts: RepeatVerdict[] = [];
  for (const step of steps) {
    tracker.beginStep(threadId);
    for (const outcome of step) verdicts.push(tracker.record(threadId, outcome));
  }
  return verdicts;
}

test("identical calls issued together in one step count once", () => {
  const v = run(new RepeatFailureTracker(), [[fail(), fail(), fail()], [fail(), fail()]]);
  expect(v.map((x) => x.count)).toStrictEqual([1, 1, 1, 2, 2]);
  expect(v.some((x) => x.nudge || x.stop)).toBe(false);
});

test("digits and ids are masked, nothing else", () => {
  expect(maskError("wake_Ed2rFv6tGb9 not found after 3 tries (id 0f3a9c2e1b)"))
    .toBe("<id> not found after <n> tries (id <id>)");
  expect(maskError("Thread Not Found")).toBe("Thread Not Found");
  expect(failureKey("t", { b: 1, a: [2, { d: 3, c: 4 }] }, "x")).toBe(failureKey("t", { a: [2, { c: 4, d: 3 }], b: 1 }, "x"));
  expect(failureKey("t", {}, "a")).not.toBe(failureKey("t", {}, "b"));
});

test("repeatNudgeText adapts to scopes without wake tools and extractPureErrorObject matches single-key error results only", () => {
  expect(repeatNudgeText("worker")).toContain("`monitor`");
  expect(repeatNudgeText("personal")).toContain("`alarms`");
  expect(repeatNudgeText("subagent")).not.toContain("alarms");
  expect(repeatNudgeText("subagent")).not.toContain("schedule");
  expect(repeatNudgeText("side_chat")).not.toContain("schedule");

  expect(extractPureErrorObject({ error: "Give `scope`." })).toEqual({ error: "Give `scope`." });
  expect(extractPureErrorObject({ error: "   " })).toBeNull();
  expect(extractPureErrorObject({ ok: true, error: "warning" })).toBeNull();
  expect(extractPureErrorObject({ status: "failed", error: "boom" })).toBeNull();
  expect(extractPureErrorObject("error")).toBeNull();
  expect(extractPureErrorObject(["error"])).toBeNull();
});
