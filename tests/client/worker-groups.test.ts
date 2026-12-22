import { expect, test } from "bun:test";
import { workerGroup } from "../../src/client/lib/worker-groups.js";

test("workerGroup: what went wrong first (failed, stopped each its own), then one that waits for an answer, then the plan state", () => {
  expect(workerGroup({ state: "failed", waiting: "failed" })).toBe("failed");
  expect(workerGroup({ state: "stopped", waiting: "stopped" })).toBe("stopped");
  // A question in its plan, at rest: it waits for an answer, its manager's first.
  expect(workerGroup({ state: "asking", waiting: null })).toBe("asking");
  expect(workerGroup({ state: "planning", waiting: null })).toBe("in_progress");
  expect(workerGroup({ state: "in_progress", waiting: null })).toBe("in_progress");
  expect(workerGroup({ state: "blocked", waiting: null })).toBe("blocked");
  expect(workerGroup({ state: "paused", waiting: null })).toBe("idle");
  // A finished plan is its manager's to hear: no group of its own.
  expect(workerGroup({ state: "done", waiting: null })).toBe("idle");
});
