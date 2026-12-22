import { expect, test } from "bun:test";
import { sortThreadsForSidebar } from "../../src/client/lib/thread-dot.js";

test("sortThreadsForSidebar: failed and needs you first, then newest activity regardless of viewed/decision/result state", () => {
  const threads = [
    { id: "a", lastActivityAt: "2026-09-27T10:00:00Z" },
    { id: "b", lastActivityAt: "2026-09-27T12:00:00Z" },
    { id: "c", lastActivityAt: "2026-09-27T09:00:00Z" },
    { id: "d", lastActivityAt: "2026-09-27T08:00:00Z" }
  ];
  const dots = { a: "idle", b: "idle", c: "decision", d: "needs_you" } as const;
  expect(sortThreadsForSidebar(threads, (id) => dots[id as keyof typeof dots]).map((t) => t.id)).toEqual(["d", "b", "a", "c"]);
  // Viewing thread c clears its decision mark to idle without changing the list order.
  const afterView = { a: "idle", b: "idle", c: "idle", d: "needs_you" } as const;
  expect(sortThreadsForSidebar(threads, (id) => afterView[id as keyof typeof afterView]).map((t) => t.id)).toEqual(["d", "b", "a", "c"]);
  // A failure ranks with what needs you: first, by activity.
  const failed = { a: "failed", b: "idle", c: "result", d: "needs_you" } as const;
  expect(sortThreadsForSidebar(threads, (id) => failed[id as keyof typeof failed]).map((t) => t.id)).toEqual(["a", "d", "b", "c"]);
  // Decision, result, working, watching, and idle all sort together by newest activity.
  const mixed = { a: "watching", b: "idle", c: "working", d: "result" } as const;
  expect(sortThreadsForSidebar(threads, (id) => mixed[id as keyof typeof mixed]).map((t) => t.id)).toEqual(["b", "a", "c", "d"]);
});
