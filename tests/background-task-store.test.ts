import { expect, test } from "bun:test";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { onCleanup } from "./helpers/cleanup.js";
import { freshStoresEnv } from "./helpers/fixtures.js";

function setup() {
  const env = freshStoresEnv("md-background-tasks-");
  onCleanup(env.cleanup);
  const tasks = new BackgroundTaskStore(env.store.db);
  let n = 0;
  /** A task of `parentThreadId`, with a child thread of its own. */
  const start = (parentThreadId: string) => {
    n += 1;
    return tasks.create({
      parentThreadId,
      childThreadId: `thr_child_${n}`,
      type: "general",
      title: `Job ${n}`,
      task: `Do job ${n}.`
    });
  };
  return { ...env, tasks, start };
}

const ENDED_AT = "2026-01-01T00:05:00.000Z";

test("the queue reads one conversation's oldest queued task and counts only its running ones", () => {
  const s = setup();
  const a1 = s.start("thr_a");
  const a2 = s.start("thr_a");
  const b1 = s.start("thr_b");
  expect(s.tasks.oldestQueued("thr_a")?.id).toBe(a1.id);
  expect(s.tasks.markRunning(a1.id, "2026-01-01T00:00:00.000Z")).toMatchObject({ id: a1.id, status: "running", startedAt: "2026-01-01T00:00:00.000Z" });
  expect(s.tasks.countRunning("thr_a")).toBe(1);
  expect(s.tasks.countRunning("thr_b")).toBe(0);
  expect(s.tasks.oldestQueued("thr_a")?.id).toBe(a2.id);
  expect(s.tasks.oldestQueued("thr_b")?.id).toBe(b1.id);
  // A task stopped while it waited never starts, and nothing is left in line.
  s.tasks.finish(a2.id, { status: "stopped", stoppedBy: "user", reply: null, error: null, at: ENDED_AT });
  expect(s.tasks.markRunning(a2.id, "2026-01-01T00:06:00.000Z")).toMatchObject({ id: a2.id, status: "stopped", startedAt: null });
  expect(s.tasks.oldestQueued("thr_a")).toBeNull();
  expect(s.tasks.countRunning("thr_a")).toBe(1);
  expect(() => s.tasks.markRunning("task_missing", ENDED_AT)).toThrow("background task not found: task_missing");
});

// A background command is a task with no child thread: it runs from the
// start, ends with its exit code, and the subagents' queue never sees it.
test("a command task is created running, with no child thread; it ends with its exit code; the queue and the open list of subagents never see it", () => {
  const s = setup();
  const sub = s.start("thr_a");
  const cmd = s.tasks.createCommand({ parentThreadId: "thr_a", title: "Run the e2e suite", command: "make e2e", outputPath: "/tmp/x/task.log", pid: 4242, startedAt: ENDED_AT });
  expect(cmd).toMatchObject({ kind: "command", status: "running", childThreadId: null, command: "make e2e", outputPath: "/tmp/x/task.log", exitCode: null, startedAt: ENDED_AT });
  expect(s.tasks.pidOf(cmd.id)).toBe(4242);
  expect(s.tasks.listOpen("subagent").map((t) => t.id)).toEqual([sub.id]);
  expect(s.tasks.listOpen("command").map((t) => t.id)).toEqual([cmd.id]);
  expect(s.tasks.listOpen().map((t) => t.id).sort()).toEqual([sub.id, cmd.id].sort());
  expect(s.tasks.countRunning("thr_a", "subagent")).toBe(0);
  expect(s.tasks.countRunning("thr_a", "command")).toBe(1);
  expect(s.tasks.oldestQueued("thr_a")?.id).toBe(sub.id);
  expect(s.tasks.runningOutputPaths()).toEqual(["/tmp/x/task.log"]);
  expect(s.tasks.childThreadIdsOf(["thr_a"])).toEqual([sub.childThreadId!]);
  const ended = s.tasks.finishCommand(cmd.id, { status: "failed", exitCode: 1, reply: "3 issues found", error: "exit 1", at: ENDED_AT })!;
  expect([ended.status, ended.exitCode, ended.seq > cmd.seq]).toEqual(["failed", 1, true]);
  expect(s.tasks.finishCommand(cmd.id, { status: "stopped", stoppedBy: "user", exitCode: null, reply: null, error: null, at: ENDED_AT })).toBeNull();
  expect(s.tasks.runningOutputPaths()).toEqual([]);
  // Two commands: no child thread, no unique clash.
  expect(() => s.tasks.createCommand({ parentThreadId: "thr_a", title: "b", command: "b", outputPath: "/tmp/b", pid: null, startedAt: ENDED_AT })).not.toThrow();
  // A subagent, queued or running, is not finished as a command.
  expect(s.tasks.finishCommand(sub.id, { status: "finished", exitCode: 0, reply: null, error: null, at: ENDED_AT })).toBeNull();
  s.tasks.markRunning(sub.id, ENDED_AT);
  expect(s.tasks.finishCommand(sub.id, { status: "finished", exitCode: 0, reply: null, error: null, at: ENDED_AT })).toBeNull();
  expect(s.tasks.get(sub.id)!.status).toBe("running");
  // Nor a command as a subagent: it stays running.
  const live = s.tasks.createCommand({ parentThreadId: "thr_a", title: "c", command: "c", outputPath: "/tmp/c", pid: null, startedAt: ENDED_AT });
  expect(s.tasks.finish(live.id, { status: "stopped", stoppedBy: "archive", reply: null, error: null, at: ENDED_AT })).toBeNull();
  expect(s.tasks.get(live.id)!.status).toBe("running");
});
