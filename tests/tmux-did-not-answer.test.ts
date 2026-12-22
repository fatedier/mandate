import { expect, test } from "bun:test";
import {
  tmuxKillSession, tmuxListWindows, tmuxNewSession
} from "../src/server/platform/tmux/tmux.js";
import { CommandDidNotAnswerError } from "../src/server/platform/process/command-runner.js";
import { TmuxRuntime } from "../src/server/runtime/runtimes/tmux-runtime.js";
import { WorkerService } from "../src/server/modules/workers/worker-service.js";
import { BroadcastCenter } from "../src/server/runtime/broadcast-center.js";
import { stallingTmux } from "./helpers/fake-tmux.js";
import { freshProjectEnv } from "./helpers/fixtures.js";
import { buildWorkersTestApp, buildProjectsTestApp, deleteJson, postJson } from "./helpers/test-app.js";
import { tempDir } from "./helpers/temp.js";
import { seedProject } from "./helpers/fixtures.js";
import type { GitClient } from "../src/server/platform/git/git.js";
import type { LifecycleEvent } from "../src/server/runtime/events.js";

/**
 * A tmux that does not answer in time is not a tmux that says no. Read as
 * "no", it made Mandate open a second window beside the worker's own, split
 * an extra pane, register a project with none of its workers, and show every
 * project as gone. Bun 1.4.2's spawnSync can stall every call this way
 * (oven-sh/bun#34069); an ordinary timeout does it one call at a time.
 */

function makeApps(stalls: (args: string[]) => boolean, gitClient?: GitClient) {
  const env = freshProjectEnv("md-unanswered-");
  const tmuxClient = stallingTmux(env.tmux.client, stalls);
  const events: LifecycleEvent[] = [];
  const deps = {
    projects: env.projects, workers: env.workers, agentStore: env.agentStore, tmuxClient, gitClient,
    broadcast: (event: LifecycleEvent) => { events.push(event); },
    tmuxRuntime: new TmuxRuntime({ tmuxClient, projectsStore: env.projects, workersStore: env.workers })
  };
  return { ...env, tmuxClient, events, tmuxRuntime: deps.tmuxRuntime, projectsApp: buildProjectsTestApp(deps), workersApp: buildWorkersTestApp(deps) };
}

test("archiving goes ahead when tmux does not answer about the window: the window is left, and said so", async () => {
  let stalled = false;
  const s = makeApps((args) => stalled && args.includes("list-windows"));
  const proj = await postJson(s.projectsApp, "/api/projects", { name: "P", workingDir: tempDir("md-wd-") });
  const worker = await postJson(s.workersApp, `/api/projects/${proj.body.id}/workers`, { name: "F", mode: "shared-cwd" });
  expect(worker.status).toBe(200);
  stalled = true;
  const r = await deleteJson(s.workersApp, `/api/workers/${worker.body.id}?confirmed=1`);
  expect(r.status).toBe(200);
  expect(s.workers.getById(worker.body.id)!.archivedAt).toBeTruthy();
  expect(r.body.cleanupFailures).toEqual([{ kind: "terminal", windowName: worker.body.tmuxWindowName, error: expect.stringContaining("did not answer") }]);
  expect(s.tmux.calls.some((c) => c[0] === "kill-window")).toBe(false);
});

test("a shell pane is not split when tmux does not answer which panes the worker has", async () => {
  let stalled = false;
  const s = makeApps((args) => stalled && args.includes("list-panes") && args.some((a) => a.includes("pane_current_command")));
  const proj = await postJson(s.projectsApp, "/api/projects", { name: "P", workingDir: tempDir("md-wd-") });
  const worker = await postJson(s.workersApp, `/api/projects/${proj.body.id}/workers`, { name: "F", mode: "shared-cwd" });
  const splits = () => s.tmux.calls.filter((c) => c[0] === "split-window").length;
  const before = splits();
  stalled = true;
  const r = await postJson(s.workersApp, `/api/workers/${worker.body.id}/panes`, {});
  expect(r.status).toBe(503);
  expect(splits()).toBe(before);
});

test("the projects broadcast keeps what it last sent when tmux does not answer", async () => {
  let stalled = false;
  const s = makeApps((args) => stalled && args.includes("list-windows"));
  await postJson(s.projectsApp, "/api/projects", { name: "P", workingDir: tempDir("md-wd-") });
  const sent: unknown[] = [];
  const center = new BroadcastCenter({
    sse: { emit: (_event: string, data: unknown) => sent.push(data) },
    projectsStore: s.projects, workersStore: s.workers, tmuxClient: s.tmuxClient
  } as unknown as ConstructorParameters<typeof BroadcastCenter>[0]);
  await center.projectsState();
  expect(sent).toHaveLength(1);
  stalled = true;
  await expect(center.projectsState()).resolves.toBeUndefined();
  expect(sent).toHaveLength(1);
});

test("a project whose new session tmux does not answer about is not left active, and the user is told to retry", async () => {
  const s = makeApps((args) => args.includes("has-session"));
  const r = await postJson(s.projectsApp, "/api/projects", { name: "P", workingDir: tempDir("md-wd-") });
  expect(r.status).toBe(503);
  expect(s.projects.listActive()).toEqual([]);
});

test("a new worker whose window check does not answer leaves no branch behind, so it can be created again", async () => {
  const gitCalls: string[][] = [];
  const git: GitClient = {
    runner: {
      async run(_command, args) {
        gitCalls.push(args);
        if (args.includes("show-ref")) return { status: 1, signal: null, stdout: "", stderr: "" }; // the branch is new
        if (args.includes("rev-parse")) return { status: 0, signal: null, stdout: "abc123\n", stderr: "" };
        return { status: 0, signal: null, stdout: "", stderr: "" }; // worktree add / remove, branch -D
      }
    }
  };
  let stalled = false;
  const s = makeApps((args) => stalled && args.includes("list-windows"), git);
  const wd = tempDir("md-wd-");
  const projectId = seedProject(s.projects, { isGit: true, workingDir: wd, tmuxSessionName: "md-g" });
  await tmuxNewSession("md-g", wd, s.tmux.client);
  stalled = true;
  const r = await postJson(s.workersApp, `/api/projects/${projectId}/workers`, { name: "F", mode: "new-branch-new-worktree", branch: "feat-x", baseRef: "main" });
  expect(r.status).toBe(503);
  expect(gitCalls.some((a) => a.includes("worktree") && a.includes("add"))).toBe(true);
  expect(gitCalls.some((a) => a.includes("branch") && a.includes("-D") && a.includes("feat-x"))).toBe(true);
  expect(s.workers.listActiveByProject(projectId)).toEqual([]);
});

test("a restore whose window check does not answer after the session was rebuilt opens no window, and the same restore can be retried", async () => {
  let listWindows = 0;
  let stallAt = -1;
  const s = makeApps((args) => args.includes("list-windows") && ++listWindows === stallAt);
  const proj = await postJson(s.projectsApp, "/api/projects", { name: "P", workingDir: tempDir("md-wd-") });
  const worker = await postJson(s.workersApp, `/api/projects/${proj.body.id}/workers`, { name: "F", mode: "shared-cwd" });
  const id = worker.body.id as string;
  await deleteJson(s.workersApp, `/api/workers/${id}?confirmed=1`);
  const session = s.projects.getById(proj.body.id)!.tmuxSessionName;
  const windowName = s.workers.getById(id)!.tmuxWindowName;
  await tmuxKillSession(session, s.tmux.client);
  // 1: the conflict check (no session, no window). The rebuild opens the
  // session; the worker, not recorded until its window is there, is not
  // among those it reopens. 2: its own window's check stalls.
  stallAt = listWindows + 2;
  const service = new WorkerService({ projects: s.projects, workers: s.workers, agentStore: s.agentStore, tmuxClient: s.tmuxClient, tmuxRuntime: s.tmuxRuntime });
  await expect(service.restore({ id })).rejects.toThrow(CommandDidNotAnswerError);
  expect((await tmuxListWindows(session, s.tmux.client)).includes(windowName)).toBe(false);
  expect((await service.restore({ id })).ok).toBe(true);
});
