import { expect, test } from "bun:test";
import type { AgentPendingMonitorDto } from "@shared/api-contracts";
import type { ThreadWorker } from "@/hooks/useThreadWorkers";
import { workerStrip } from "@/routes/window/chat/worker-strip";
import { threadWorker } from "../helpers/client-builders.js";

// A worker goes on after its first reply, in turns woken by its own watches,
// and none of that reached its manager's thread: the thread looked stuck. The
// strip above the composer lists each worker at work, running a turn or asleep
// on a watch it set, and how long it has been at it.

const at = (minute: number) => `2026-10-14T10:${String(minute).padStart(2, "0")}:00.000Z`;

function worker(workerId: string, over: Partial<ThreadWorker> = {}): ThreadWorker {
  return threadWorker(workerId, { ownerThreadId: "thr-1", ...over });
}
const pane = (id: string, createdAt: string, paneName: string | null = "codex"): AgentPendingMonitorDto => ({
  kind: "pane", id, windowKey: "w", paneId: "%3", paneName, stableMs: 30_000, timeoutAt: at(59), note: "", createdAt
});
function stripOf(workers: ThreadWorker[], facts: { since?: Record<string, string>; steps?: Record<string, string>; waits?: Record<string, AgentPendingMonitorDto[]> } = {}) {
  return workerStrip(workers, {
    runningSince: (id) => facts.since?.[id] ?? null,
    stepOf: (id) => facts.steps?.[id] ?? null,
    waitsOf: (id) => facts.waits?.[id] ?? []
  });
}

test("the running come first, then the waiting, each the longest at it first", () => {
  const strip = stripOf([
    worker("w-late", { watching: "pane" }),
    worker("r-late", { running: true }),
    worker("w-early", { watching: "pane" }),
    worker("r-unknown", { running: true }),
    worker("r-early", { running: true })
  ], {
    since: { "r-late": at(9), "r-early": at(1) },
    waits: { "w-late": [pane("m1", at(8))], "w-early": [pane("m2", at(0))] }
  });
  expect(strip.map((row) => row.workerId)).toEqual(["r-early", "r-late", "r-unknown", "w-early", "w-late"]);
});
