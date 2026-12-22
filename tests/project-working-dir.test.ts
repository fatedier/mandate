import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { GitClient } from "../src/server/platform/git/git.js";
import type { CommandResult } from "../src/server/platform/process/command-runner.js";
import type { LifecycleEvent } from "../src/server/runtime/events.js";
import { expandLeadingTilde, ProjectService } from "../src/server/modules/projects/project-service.js";
import { freshProjectEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { buildProjectsTestApp, patchJson } from "./helpers/test-app.js";
import { tempDir } from "./helpers/temp.js";

const ok = (stdout = ""): CommandResult => ({ status: 0, signal: null, stdout, stderr: "" });
const TIMED_OUT: CommandResult = {
  status: null, signal: "SIGTERM", stdout: "", stderr: "",
  error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" })
};
const no = (): CommandResult => ({ status: 1, signal: null, stdout: "", stderr: "" });
const REMOTE = "git@example.com:project-1.git";

/** Git as a test lays it out: the repository (common dir) each directory
 *  belongs to, the worktrees each repository lists as its own, and every
 *  call made. A repair links the worktrees it names to the repository it
 *  runs in. */
function layoutGit() {
  const repos = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const calls: string[][] = [];
  const stalls = { repair: false };
  const client: GitClient = {
    runner: {
      async run(_bin, args) {
        calls.push(args);
        const [, dir, ...rest] = args;
        const repo = repos.get(dir!);
        switch (rest.join(" ")) {
          case "rev-parse --git-dir": return repo ? ok(".git\n") : no();
          case "config --get remote.origin.url": return repo ? ok(`${REMOTE}\n`) : no();
          case "rev-parse --git-common-dir": return repo ? ok(`${repo}\n`) : no();
          // As git writes them: a line per attribute, or with -z a NUL after each and between records.
          case "worktree list --porcelain": return repo ? ok([dir, ...(lists.get(dir!) ?? [])].map((p) => `worktree ${p}\nHEAD abc\n`).join("\n")) : no();
          case "worktree list --porcelain -z": return repo ? ok([dir, ...(lists.get(dir!) ?? [])].map((p) => `worktree ${p}\0HEAD abc\0\0`).join("")) : no();
        }
        if (rest[0] === "worktree" && rest[1] === "repair") {
          if (stalls.repair) return TIMED_OUT;
          for (const worktree of rest.slice(2)) if (repo) repos.set(worktree, repo);
          return ok();
        }
        return no();
      }
    }
  };
  return { client, repos, lists, calls, stalls };
}

let env: ReturnType<typeof freshProjectEnv> | null = null;

function setup() {
  env = freshProjectEnv("md-project-workdir-");
  const git = layoutGit();
  const events: LifecycleEvent[] = [];
  const changed: Array<{ projectId: string; from: string; to: string }> = [];
  const app = buildProjectsTestApp({
    projects: env.projects, workers: env.workers, tmuxClient: env.tmux.client,
    gitClient: git.client, broadcast: (event) => events.push(event),
    onWorkingDirChanged: ({ project, from }) => changed.push({ projectId: project.id, from, to: project.workingDir })
  });
  return { env, git, events, changed, app };
}

test("what cannot be a project's directory is refused and nothing changes; the directory it already has changes nothing", async () => {
  const s = setup();
  const from = tempDir("md-wd-from-");
  const id = seedProject(s.env.projects, { name: "project-1", workingDir: from });
  const file = path.join(tempDir("md-wd-file-"), "notes.txt");
  fs.writeFileSync(file, "x");
  const archived = seedProject(s.env.projects, { name: "project-2", workingDir: from, tmuxSessionName: "md-project-2" });
  s.env.projects.archive(archived);
  const cases: Array<[string, string, unknown, number, string]> = [
    ["relative", id, { workingDir: "code/project-1" }, 400, "Give the directory as an absolute path."],
    ["empty", id, { workingDir: "  " }, 400, "workingDir is required"],
    ["missing", id, { workingDir: path.join(from, "gone") }, 400, "That directory does not exist."],
    ["a file", id, { workingDir: file }, 400, "That is a file, not a directory."],
    ["unknown project", "proj_none", { workingDir: from }, 404, "project not found"],
    ["archived project", archived, { workingDir: from }, 404, "project not found"]
  ];
  for (const [name, projectId, body, status, error] of cases) {
    const r = await patchJson(s.app, `/api/projects/${projectId}`, body);
    expect([name, r.status, r.body.error]).toEqual([name, status, error]);
  }
  const same = await patchJson(s.app, `/api/projects/${id}`, { workingDir: from });
  expect([same.status, same.body.workingDir]).toEqual([200, from]);
  expect(s.env.projects.getById(id)!.workingDir).toBe(from);
  expect([s.events, s.changed]).toEqual([[], []]);
});

test("a worker whose worktree belongs to another repository refuses the change and is named; once it is archived the change goes through", async () => {
  const s = setup();
  const from = tempDir("md-wd-from-");
  const to = tempDir("md-wd-to-");
  const id = seedProject(s.env.projects, { name: "project-1", workingDir: from, isGit: true, gitRemote: REMOTE });
  const own = tempDir("md-wt-own-");
  const other = tempDir("md-wt-other-");
  s.git.repos.set(from, "/repos/project-1/.git").set(to, "/repos/project-1/.git").set(own, "/repos/project-1/.git").set(other, "/repos/project-9/.git");
  seedWorker(s.env.workers, id, { name: "search", mode: "new-branch-new-worktree", branch: "search", worktreePath: own, tmuxWindowName: "search" });
  const elsewhere = seedWorker(s.env.workers, id, { name: "billing", mode: "existing-branch-existing-worktree", branch: "billing", worktreePath: other, tmuxWindowName: "billing" });
  // In the project's directory, or with a worktree no longer on disk: nothing to check.
  seedWorker(s.env.workers, id, { name: "docs", mode: "shared-cwd", tmuxWindowName: "docs" });
  seedWorker(s.env.workers, id, { name: "gone", mode: "new-branch-new-worktree", branch: "gone", worktreePath: path.join(from, "no-such-worktree"), tmuxWindowName: "gone" });

  const refused = await patchJson(s.app, `/api/projects/${id}`, { workingDir: to });
  expect([refused.status, refused.body.error, refused.body.workers]).toEqual([
    409,
    `These workers' worktrees belong to another repository than ${to}: billing. Archive them first.`,
    [{ id: elsewhere, name: "billing" }]
  ]);
  expect(s.env.projects.getById(id)!.workingDir).toBe(from);
  // A directory that is no repository at all: every worktree is another repository's.
  const plain = tempDir("md-wd-plain-");
  expect((await patchJson(s.app, `/api/projects/${id}`, { workingDir: plain })).body.workers.map((w: { name: string }) => w.name).sort()).toEqual(["billing", "search"]);

  s.env.workers.archive(elsewhere);
  const moved = await patchJson(s.app, `/api/projects/${id}`, { workingDir: to });
  expect([moved.status, s.env.projects.getById(id)!.workingDir]).toEqual([200, to]);
  // The old directory is still there: nothing was repaired.
  expect(s.git.calls.some((args) => args.includes("repair"))).toBe(false);
});

test("a repair git does not finish in time leaves the worktree as the move broke it; the change, its repository settled, stands", async () => {
  const s = setup();
  const from = path.join(tempDir("md-wd-old-"), "project-1");
  const to = tempDir("md-wd-to-");
  const id = seedProject(s.env.projects, { name: "project-1", workingDir: from, isGit: true, gitRemote: REMOTE });
  const worktree = tempDir("md-wt-");
  seedWorker(s.env.workers, id, { name: "search", mode: "new-branch-new-worktree", branch: "search", worktreePath: worktree, tmuxWindowName: "search" });
  s.git.repos.set(to, `${to}/.git`);
  s.git.lists.set(to, [worktree]);
  s.git.stalls.repair = true;
  const r = await patchJson(s.app, `/api/projects/${id}`, { workingDir: to });
  expect([r.status, s.env.projects.getById(id)!.workingDir]).toEqual([200, to]);
});

test("leading ~ and ~/ expand against the server home directory on create and workingDir change", async () => {
  const fakeHome = tempDir("md-fake-home-");
  const existing = path.join(fakeHome, "existing-app");
  const newApp = path.join(fakeHome, "new-app");
  fs.mkdirSync(existing);
  fs.mkdirSync(newApp);

  expect(expandLeadingTilde("~", fakeHome)).toBe(fakeHome);
  expect(expandLeadingTilde("~/", fakeHome)).toBe(fakeHome);
  expect(expandLeadingTilde("~/projects/app/", fakeHome)).toBe(path.join(fakeHome, "projects/app"));
  expect(expandLeadingTilde("~other/app", fakeHome)).toBe("~other/app");

  const s = setup();
  const service = new ProjectService({
    projects: s.env.projects,
    workers: s.env.workers,
    tmuxClient: s.env.tmux.client,
    gitClient: s.git.client,
    homeDir: fakeHome
  });

  const created = await service.create({ name: "Home App", workingDir: "~/new-app/" });
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const expectedCreated = path.join(fakeHome, "new-app");
  expect(created.project.workingDir).toBe(expectedCreated);
  expect(fs.statSync(expectedCreated).isDirectory()).toBe(true);

  const moved = await service.changeWorkingDir({ id: created.project.id, workingDir: "~/existing-app" });
  expect(moved.ok).toBe(true);
  if (!moved.ok) return;
  expect(moved.project.workingDir).toBe(existing);

  // ~other/foo is not expanded and is rejected as a non-absolute path.
  const rejected = await service.changeWorkingDir({ id: created.project.id, workingDir: "~other/existing-app" });
  expect(rejected).toEqual({ ok: false, status: 400, error: "Give the directory as an absolute path." });
});
