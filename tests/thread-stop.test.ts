import { expect, test } from "bun:test";
import { threadDot, threadStop, workerStop, type ThreadWorkerSignal } from "../src/shared/thread-dot.js";
const w = (over: Partial<ThreadWorkerSignal> = {}): ThreadWorkerSignal => ({ waiting: null, running: false, watching: null, ...over });
const idle = { running: false, failed: false, watching: false };

// A worker's question goes to its manager first. It is the thread's to show
// only once nothing in the thread moves or will wake by itself: then only the
// user can move it. A worker's failure is its manager's, and marks nothing.
test("a worker's question marks its thread only once the whole thread rests; a failed worker marks nothing", () => {
  const asking = w({ asking: true });
  expect(threadDot({ ...idle, running: true }, [asking])).toBe("working");
  expect(threadDot(idle, [asking, w({ running: true })])).toBe("working");
  expect(threadDot(idle, [asking, w({ watching: "command" })])).toBe("watching");
  expect(threadDot({ ...idle, watching: true }, [asking])).toBe("watching");
  expect(threadDot(idle, [asking])).toBe("needs_you");
  expect(threadDot(idle, [asking, w({ waiting: "failed" })])).toBe("needs_you");
  // The asking worker still running its own turn is a thread at work.
  expect(threadDot(idle, [w({ asking: true, running: true })])).toBe("working");
  expect(threadDot(idle, [w({ waiting: "failed" }), w({ running: true })])).toBe("working");
  expect(threadStop(idle, [w({ waiting: "failed" }), w({ running: true })])).toBeNull();
});

test("a worker on its own: running or watching is not stopped; then failed, needs you, stopped", () => {
  expect(workerStop(w({ running: true, asking: true }))).toBeNull();
  expect(workerStop(w({ watching: "pane" }))).toBeNull();
  expect(workerStop(w({ watching: "pane", asking: true }))).toBeNull();
  expect(workerStop(w({ waiting: "failed" }))).toBe("failed");
  expect(workerStop(w({ waiting: "failed", asking: true }))).toBe("failed");
  expect(workerStop(w({ asking: true }))).toBe("needs_you");
  expect(workerStop(w({ waiting: "stopped" }))).toBe("needs_you");
  expect(workerStop(w())).toBe("stopped");
});
