import { expect, test } from "bun:test";
import { PaneService } from "../src/server/modules/panes/pane-service.js";
import { type TmuxClient } from "../src/server/platform/tmux/tmux.js";
import type { RawTmuxState } from "../src/server/platform/tmux/tmux-types.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
test("PaneService.splitPane uses the worker worktree as cwd", async () => {
  const env = freshStoresEnv("md-pane-service-");
  const projectId = seedProject(env.projects, {
    workingDir: "/tmp/project",
    tmuxSessionName: "md-app"
  });
  seedWorker(env.workers, projectId, {
    tmuxWindowName: "main",
    worktreePath: "/tmp/project-worktree"
  });
  const calls: string[][] = [];
  const client: TmuxClient = {
    socketArgs: [],
    runner: {
      async run(_command, args) {
        calls.push(args);
        return { status: 0, signal: null, stdout: "%2\n", stderr: "" };
      }
    }
  };
  const refreshed: string[][] = [];
  const service = new PaneService({
    projects: env.projects,
    workers: env.workers,
    tmuxClient: client,
    getRawState: rawState,
    refreshWindows: (windowIds) => refreshed.push(windowIds)
  });

  expect(await service.splitPane("%1", "right")).toEqual({ paneId: "%2" });
  expect(calls[0]).toEqual([
    "split-window", "-h", "-t", "%1", "-c", "/tmp/project-worktree", "-P", "-F", "#{pane_id}"
  ]);
  expect(refreshed).toStrictEqual([["@1"]]);
});

function rawState(): RawTmuxState {
  return {
    sessions: [],
    windows: [{
      sessionName: "md-app",
      windowId: "@1",
      windowIndex: 1,
      windowName: "main",
      windowActive: true,
      windowPanes: 1,
      windowLayout: "",
      windowZoomed: false
    }],
    panes: [{
      sessionName: "md-app",
      windowId: "@1",
      paneId: "%1",
      windowIndex: 1,
      windowName: "main",
      paneIndex: 0,
      paneActive: true,
      windowActive: true,
      currentPath: "/tmp/app",
      currentCommand: "zsh",
      paneTitle: "",
      panePid: 123,
      paneTty: "/dev/ttys001",
      paneWidth: 120,
      paneHeight: 40,
      captureHash: "hash",
      changedAt: "2026-05-10T00:00:00.000Z",
      preview: "",
      processes: [],
      foregroundProcesses: []
    }]
  };
}

function serviceWith(raw: ReturnType<typeof rawState>, psOutput: string, calls: Array<{ command: string; args: string[] }>) {
  const env = freshStoresEnv("md-pane-lookup-");
  const client: TmuxClient = {
    socketArgs: [],
    runner: {
      async run(command, args) {
        calls.push({ command, args });
        return { status: 0, signal: null, stdout: psOutput, stderr: "" };
      }
    }
  };
  const service = new PaneService({
    projects: env.projects, workers: env.workers, tmuxClient: client, getRawState: () => raw, refreshWindows: () => {}
  });
  return { service, cleanup: env.cleanup };
}

test("a monitored pane's lookup reads its processes now: the last poll can be seconds behind a program just started", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const raw = rawState();
  raw.panes[0]!.processes = [{ pid: 123, ppid: 1, state: "Ss+", command: "-zsh" }];
  raw.panes[0]!.foregroundProcesses = [{ pid: 123, ppid: 1, state: "Ss+", command: "-zsh" }];
  const { service } = serviceWith(raw, "123 1 Ss -zsh\n9 123 S+ codex\n", calls);
  expect((await service.getPane("%1"))?.foregroundProcesses).toEqual([{ command: "codex" }]);
  expect(calls.length).toBe(1);
});
