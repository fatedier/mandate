import { expect, test } from "bun:test";
import { WAITING_LABEL } from "@shared/worker-state";
import { WORKER_REPORT_LABEL } from "@shared/worker-report";
import { WORKER_GROUP_LABEL } from "../../src/client/lib/worker-groups.js";
import { workerStatePill, waitingStateLabel } from "../../src/client/lib/worker-status.js";

test("each way a worker waits on you has one name, wherever it is shown", () => {
  expect(WAITING_LABEL).toEqual({ input: "Needs you", failed: "Failed", stopped: "Stopped" });
  // The panel's groups, the report cards, the state pills and rows.
  expect([WORKER_GROUP_LABEL.failed, WORKER_GROUP_LABEL.stopped])
    .toEqual([WAITING_LABEL.failed, WAITING_LABEL.stopped]);
  expect([WORKER_REPORT_LABEL.failed, WORKER_REPORT_LABEL.stopped])
    .toEqual([WAITING_LABEL.failed, WAITING_LABEL.stopped]);
  const at = "2026-09-29T10:00:00.000Z";
  expect([
    workerStatePill(null, at).label,
    workerStatePill(null, at, "stopped").label
  ]).toEqual([WAITING_LABEL.failed, WAITING_LABEL.stopped]);
  expect(workerStatePill(null, at, "stopped").tone).toBe("red");
  expect([
    waitingStateLabel({ state: "failed", waiting: "failed" }),
    waitingStateLabel({ state: "stopped", waiting: "stopped" }),
    waitingStateLabel({ state: "in_progress", waiting: null })
  ]).toEqual([WAITING_LABEL.failed, WAITING_LABEL.stopped, "In progress"]);
});
