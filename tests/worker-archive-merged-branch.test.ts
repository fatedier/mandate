import { expect, test } from "bun:test";
import type { CommandResult, CommandRunOptions } from "../src/server/platform/process/command-runner.js";
import { WorkerService } from "../src/server/modules/workers/worker-service.js";
import { TmuxRuntime } from "../src/server/runtime/runtimes/tmux-runtime.js";
import { freshProjectEnv, seedProject, seedWorker } from "./helpers/fixtures.js";
import { tempDir } from "./helpers/temp.js";

// Archiving a worker whose branch was merged by squash: the archive check
// finds it merged, so the branch is deleted although git's own safe delete
// (`branch -d`) refuses a squash merge, as long as it is still where the check
// found it. A branch the worker renamed is checked, recorded and deleted by
// its new name.

const ok = (stdout = ""): CommandResult => ({ status: 0, signal: null, stdout, stderr: "" });
const no = (stderr = ""): CommandResult => ({ status: 1, signal: null, stdout: "", stderr });
const DIFF = "--binary --no-color --no-ext-diff --no-relative --no-renames --ignore-submodules=none";

type Answers = Record<string, CommandResult | ((input: string | undefined) => CommandResult)>;

/** A repository whose worker branch is 3 commits ahead of origin/master and
 *  squash-merged into it: the base changed its file again since. `tips` are
 *  what the branch is at, one per time it is asked. */
function squashMerged(branch: string, tips: string[]): Answers {
  const at = tips[0]!; // compared at the commit the check read
  return {
    [`rev-parse --verify --quiet refs/heads/${branch}^{commit}`]: () => ok(`${tips.length > 1 ? tips.shift() : tips[0]}\n`),
    [`rev-list --count origin/master..${at}`]: ok("3\n"),
    [`merge-base origin/master ${at}`]: ok("mb\n"),
    [`diff --name-only --no-relative --no-renames --ignore-submodules=none -z mb ${at}`]: ok("a.ts\0"),
    [`diff --quiet --no-relative --ignore-submodules=none origin/master ${at} -- :(top,literal)a.ts`]: no(),
    [`diff ${DIFF} mb ${at}`]: ok("BRANCH DIFF"),
    [`log -p ${DIFF} --no-merges --format=commit %H mb..origin/master -- :(top,literal)a.ts`]: ok("BASE LOG"),
    "patch-id --verbatim": (input) => ok(input === "BRANCH DIFF" ? "p-own 0000\n" : input === "BASE LOG" ? "p-x c1\np-own c2\n" : ""),
    [`diff --quiet --no-relative --ignore-submodules=none c2 ${at} -- :(top,literal)a.ts`]: ok(),
    [`show-ref --verify refs/heads/${branch}`]: ok(`t1 refs/heads/${branch}\n`)
  };
}

function setUp(answers: Answers, worker: { branch: string } = { branch: "fix-x" }) {
  const env = freshProjectEnv("md-archive-merged-");
  const wd = tempDir("md-wd-");
  const wt = tempDir("md-wt-");
  const calls: string[] = [];
  const all: Answers = {
    "status --porcelain -z --untracked-files=normal --ignore-submodules=none": ok(""),
    "reflog show --no-abbrev HEAD": ok(""),
    // One repository: the worktree is the project's.
    "rev-parse --git-common-dir": ok("/repos/one.git\n"),
    [`worktree remove ${wt}`]: ok(),
    "branch -D fix-x": ok(),
    "branch -D mr-x": ok(),
    "branch -d fix-x": no("error: the branch 'fix-x' is not fully merged"),
    ...answers
  };
  const gitClient = {
    runner: {
      async run(_command: string, args: string[], options?: CommandRunOptions) {
        const dir = args[0] === "-C" ? args[1] : "";
        const key = (args[0] === "-C" ? args.slice(2) : args).join(" ");
        calls.push(key);
        const found = all[`${dir === wt ? "wt" : "wd"}: ${key}`] ?? all[key];
        return typeof found === "function" ? found(options?.input) : found ?? no();
      }
    }
  };
  const projectId = seedProject(env.projects, { isGit: true, workingDir: wd, tmuxSessionName: "md-am" });
  const id = seedWorker(env.workers, projectId, { mode: "new-branch-new-worktree", branch: worker.branch, baseRef: "origin/master", worktreePath: wt, tmuxWindowName: "f" });
  const service = new WorkerService({
    projects: env.projects, workers: env.workers, agentStore: env.agentStore, tmuxClient: env.tmux.client, gitClient, broadcast: () => {},
    tmuxRuntime: new TmuxRuntime({ tmuxClient: env.tmux.client, projectsStore: env.projects, workersStore: env.workers })
  });
  return { env, service, id, calls, wt };
}

test("a branch the check found squash-merged is deleted, though git's safe delete would refuse it", async () => {
  const s = setUp(squashMerged("fix-x", ["t1"]));
  const r = await s.service.archive({ id: s.id });
  expect(r).toMatchObject({ ok: true, cleanupFailures: [] });
  expect(s.calls).toContain("branch -D fix-x");
  expect(s.calls).not.toContain("branch -d fix-x");
});

test("a branch that moved after the check is deleted only safely: git keeps it, and says so", async () => {
  const s = setUp(squashMerged("fix-x", ["t1", "t9"]));
  const r = await s.service.archive({ id: s.id });
  expect(r).toMatchObject({ ok: true, cleanupFailures: [{ kind: "branch", branch: "fix-x", error: expect.stringContaining("not fully merged") }] });
  expect(s.calls).not.toContain("branch -D fix-x");
});

test("an archive the user confirmed over unmerged commits still deletes the branch only safely", async () => {
  const answers = squashMerged("fix-x", ["t1"]);
  answers["patch-id --verbatim"] = (input) => ok(input === "BRANCH DIFF" ? "p-own 0000\n" : "p-x c1\n");
  const s = setUp(answers);
  expect(await s.service.archive({ id: s.id })).toMatchObject({ ok: false, status: 409 });
  const r = await s.service.archive({ id: s.id, confirmed: true });
  expect(r).toMatchObject({ ok: true, cleanupFailures: [{ kind: "branch", branch: "fix-x" }] });
  expect(s.calls).not.toContain("branch -D fix-x");
});

test("a branch the worker renamed in its worktree is checked, recorded and deleted by its new name", async () => {
  const s = setUp({
    ...squashMerged("mr-x", ["t2"]),
    "rev-parse --verify --quiet refs/heads/fix-x^{commit}": no(),
    "show-ref --verify refs/heads/fix-x": no(),
    "wt: branch --show-current": ok("mr-x\n"),
    "wt: reflog show --date=unix --format=%H%x09%gd%x09%gs refs/heads/mr-x --": ok(
      "t2\trefs/heads/mr-x@{1700000300}\tBranch: renamed refs/heads/fix-x to refs/heads/mr-x\n" +
      "t0\trefs/heads/mr-x@{1700000100}\tbranch: Created from origin/master\n"
    )
  });
  const r = await s.service.archive({ id: s.id });
  expect(r).toMatchObject({ ok: true, cleanupFailures: [] });
  expect(s.calls).toContain("branch -D mr-x");
  expect(s.env.workers.getById(s.id)).toMatchObject({ branch: "mr-x" });
  expect(s.env.workers.getById(s.id)!.archivedAt).toBeTruthy();
});

test("the archive check the page reads names the renamed branch, and nothing it is not shown", async () => {
  const s = setUp({
    ...squashMerged("mr-x", ["t2"]),
    "rev-parse --verify --quiet refs/heads/fix-x^{commit}": no(),
    "wt: branch --show-current": ok("mr-x\n"),
    "wt: reflog show --date=unix --format=%H%x09%gd%x09%gs refs/heads/mr-x --": ok(
      "t2\trefs/heads/mr-x@{1700000300}\tBranch: renamed refs/heads/fix-x to refs/heads/mr-x\n"
    )
  });
  expect(await s.service.archiveCheck(s.id)).toStrictEqual({ dirtyFiles: 0, unmergedCommits: 0, branch: "mr-x", baseRef: "origin/master", findings: [] });
  // Only reading: nothing recorded.
  expect(s.env.workers.getById(s.id)).toMatchObject({ branch: "fix-x", archivedAt: null });
});
