import { expect, test } from "bun:test";
import { buildWorkersTool, type WorkerPaneInfo } from "../src/server/modules/workers/tools/workers-tools.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { toolContext } from "./helpers/typed.js";
import type { TmuxSnapshot } from "../src/server/platform/tmux/tmux-types.js";
import type { TaskListItem } from "../src/server/runtime/task-list.js";

// The window-key agreement between pane-monitor-target.ts and worker-window-store.ts
// is pinned in tests/window-key-contract.test.ts, not here — that test needs
// both stores and a DB-backed WorkerWindowStore, which workers (status)
// doesn't touch.

interface StatusResult {
  worker?: { name: string };
  aggregateStatus?: string;
  aggregateTitle?: string;
  panes?: WorkerPaneInfo[];
  backgroundTasks?: TaskListItem[];
  error?: string;
}

function seedAlphaLogin(env: ReturnType<typeof freshStoresEnv>) {
  const pId = seedProject(env.projects, { name: "alpha", workingDir: "/a", tmuxSessionName: "alpha" });
  const workerId = seedWorker(env.workers, pId, { name: "login", tmuxWindowName: "login" });
  return { pId, workerId };
}

test("workers (status): returns shape with worker + panes from snapshot", async () => {
  const env = freshStoresEnv("md-gfs-");
  const { workerId } = seedAlphaLogin(env);

  const fakeSnapshot = {
    sessions: [{
      sessionName: "alpha",
      windows: [{
        windowName: "login",
        aggregate: { status: "working", title: "Implementing login" },
        panes: [
          { paneId: "%1", analysis: { status: "working", summary: "running tests" }, currentCommand: "pnpm", changedAt: "2026-05-03T10:00:00Z" }
        ]
      }]
    }]
  };

  const tool = buildWorkersTool({
    workersStore: env.workers,
    projectsStore: env.projects,
    getSnapshot: () => fakeSnapshot as unknown as TmuxSnapshot
  });
  const r = await tool.handler({ action: "status", workerId: workerId }, toolContext()) as StatusResult;
  expect(r.worker).toBeTruthy();
  expect(r.worker?.name).toBe("login");
  expect(r.aggregateStatus).toBe("working");
  expect(r.aggregateTitle).toBe("Implementing login");
  expect(r.panes?.length).toBe(1);
  expect(r.panes?.[0]!.status).toBe("working");
  expect(r.panes?.[0]!.command).toBe("pnpm");
  expect(r.panes?.[0]!.summary).toBe("running tests");
  expect(r.panes?.[0]!.changedAt).toBe("2026-05-03T10:00:00Z");
});

test("workers (status): returns error for missing worker", async () => {
  const env = freshStoresEnv("md-gfs-");
  const tool = buildWorkersTool({
    workersStore: env.workers, projectsStore: env.projects,
    getSnapshot: () => ({} as unknown as TmuxSnapshot)
  });
  const r = await tool.handler({ action: "status", workerId: "nope" }, toolContext()) as StatusResult;
  expect(String(r.error)).toMatch(/not found/i);
});

test("workers (status): handles null snapshot (pre-first-poll)", async () => {
  const env = freshStoresEnv("md-gfs-");
  const { workerId } = seedAlphaLogin(env);
  const tool = buildWorkersTool({
    workersStore: env.workers, projectsStore: env.projects,
    getSnapshot: () => null
  });
  const r = await tool.handler({ action: "status", workerId: workerId }, toolContext()) as StatusResult;
  expect(r.worker).toBeTruthy();
  expect(r.aggregateStatus).toBe("unknown");
  expect(r.panes?.length).toBe(0);
});

test("workers (status): a session without the worker's window reports nothing of another window", async () => {
  const env = freshStoresEnv("md-gfs-");
  const { workerId } = seedAlphaLogin(env);
  const other = {
    sessions: [{
      sessionName: "alpha",
      windows: [{
        windowName: "signup",
        aggregate: { status: "working", title: "Someone else's work" },
        panes: [{ paneId: "%9", analysis: { status: "working", summary: "x" }, currentCommand: "vim", changedAt: "2026-05-03T10:00:00Z" }]
      }]
    }]
  };
  const tool = buildWorkersTool({
    workersStore: env.workers, projectsStore: env.projects,
    getSnapshot: () => other as unknown as TmuxSnapshot
  });
  const r = await tool.handler({ action: "status", workerId: workerId }, toolContext()) as StatusResult;
  expect(r.worker).toBeTruthy();
  expect(r.aggregateStatus).toBe("unknown");
  expect(r.panes?.length).toBe(0);
});

test("workers (status) says what runs in the background for the worker, and the description says so", async () => {
  const env = freshStoresEnv("md-gfs-tasks-");
  const { workerId } = seedAlphaLogin(env);
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  const item = { taskId: "task_cmd", kind: "command" as const, title: "Run the e2e suite", status: "running" as const, runningFor: "2m 05s", command: "make e2e", outputPath: "/out/task_cmd.log", outputBytes: 2048, outputLines: 40 };
  const asked: string[] = [];
  const tool = buildWorkersTool({
    workersStore: env.workers, projectsStore: env.projects, agentStore: env.agentStore,
    getSnapshot: () => ({ sessions: [] } as unknown as TmuxSnapshot),
    tasksOfThread: (threadId) => { asked.push(threadId); return [item]; }
  });
  expect(tool.description).toContain("get the current analyzer status, active panes, and running background tasks for a worker");
  expect((await tool.handler({ action: "status", workerId: workerId }, toolContext()) as StatusResult).backgroundTasks).toEqual([item]);
  expect(asked).toStrictEqual([worker.id]);
  // A worker whose worker never ran has none.
  const other = seedWorker(env.workers, env.workers.getById(workerId)!.projectId, { name: "logout", tmuxWindowName: "logout" });
  expect((await tool.handler({ action: "status", workerId: other }, toolContext()) as StatusResult).backgroundTasks).toEqual([]);
});
