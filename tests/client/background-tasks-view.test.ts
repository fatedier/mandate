import { expect, test } from "bun:test";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import {
  commandOutcomeLabel, commandOutcomeStatus, taskCountsLine, taskKindLabel, taskOpen, taskOutcomeLabel, taskSections
} from "@/routes/window/chat/background-tasks-view";
import { commandResultOf } from "@/routes/window/chat/subagent-lines";
import { backgroundTask } from "../helpers/subagent-client.js";

// The words and the order the line, the list and the strip share: one
// module, so a task reads the same wherever it is shown.

const at = (minute: number) => `2026-10-18T09:${String(minute).padStart(2, "0")}:00.000Z`;
const task = (id: string, over: Partial<BackgroundTaskDto>) => backgroundTask({ id, title: id, ...over });

test("a task's kind, whether it can be stopped, and how it stands or ended", () => {
  expect(taskKindLabel({ kind: "subagent" })).toBe("Subagent");
  // A page subagent says so wherever a task is named; a general one is a Subagent.
  expect(taskKindLabel({ kind: "subagent", type: "page" })).toBe("Page subagent");
  expect(taskKindLabel({ kind: "subagent", type: "general" })).toBe("Subagent");
  expect(taskKindLabel(task("t_page", { type: "page" }))).toBe("Page subagent");
  expect((["queued", "running", "finished", "stopped", "failed", "interrupted"] as const).map((status) => [status, taskOpen({ status })]))
    .toEqual([["queued", true], ["running", true], ["finished", false], ["stopped", false], ["failed", false], ["interrupted", false]]);
  expect((["finished", "stopped", "failed", "interrupted", "queued", "running"] as const).map((status) => taskOutcomeLabel({ status })))
    .toEqual(["Finished", "Stopped", "Failed", "Interrupted", "Queued", "Running"]);
  expect(taskOutcomeLabel({ kind: "command", status: "stopped", stoppedBy: "timeout" })).toBe("Stopped · timed out");
  expect(commandOutcomeLabel({ outcome: "timeout", exitCode: null })).toBe("Stopped · timed out");
  expect(commandOutcomeStatus({ outcome: "timeout", exitCode: null })).toBe("stopped");
  expect(commandResultOf({
    id: "m1",
    threadId: "thr_1",
    seq: 1,
    role: "user",
    source: "command-result",
    sourceThreadId: null,
    wakeId: null,
    createdAt: at(1),
    content: {
      type: "text",
      text: "[Background command] “Hung”: stopped after 30m 00s: timed out.",
      metadata: { taskId: "task_1", title: "Hung", outcome: "timeout", exitCode: null, signal: "SIGTERM", durationMs: 1_800_000, outputLines: 0 }
    }
  })).toMatchObject({ taskId: "task_1", outcome: "timeout" });
});

test("the list's order: running the longest at it first, queued in the order they start, done the latest to end first; the counts say only what runs and waits", () => {
  // As the server lists them: newest first.
  const tasks = [
    task("q2", { status: "queued", startedAt: null, createdAt: at(9) }),
    task("q1", { status: "queued", startedAt: null, createdAt: at(8) }),
    task("r2", { status: "running", createdAt: at(7), startedAt: at(7) }),
    task("d2", { status: "stopped", startedAt: at(2), finishedAt: at(6) }),
    task("r1", { status: "running", createdAt: at(1), startedAt: at(1) }),
    task("d1", { status: "finished", startedAt: at(1), finishedAt: at(3) })
  ];
  const sections = taskSections(tasks);
  expect([sections.running, sections.queued, sections.done].map((part) => part.map((t) => t.id))).toEqual([["r1", "r2"], ["q1", "q2"], ["d2", "d1"]]);
  expect(taskCountsLine(sections)).toBe("2 running · 2 queued");
  expect(taskCountsLine(taskSections([tasks[2]!]))).toBe("1 running");
  // Done ones are not counted: older ones are there to load, not to number.
  expect(taskCountsLine(taskSections([tasks[3]!]))).toBe("");
});
