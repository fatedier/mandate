import { expect, test } from "bun:test";
import { gitArchiveCheck } from "../src/server/platform/git/git-archive-check.js";
import type { GitClient } from "../src/server/platform/git/git.js";

type Answer = { status?: number | null; stdout?: string };

/** Answers git by the argument list after `-C <dir>`; unknown commands fail.
 *  A key may be prefixed with its dir (`/wt: …`) to answer there only; an
 *  answer may be a function of what was written to stdin. */
function fakeGit(answers: Record<string, Answer | ((input: string | undefined) => Answer)>): GitClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    runner: {
      run: async (_bin: string, args: string[], options?: { input?: string }) => {
        const key = args.slice(2).join(" ");
        calls.push(key);
        const found = answers[`${args[1]}: ${key}`] ?? answers[key];
        const a = typeof found === "function" ? found(options?.input) : found;
        return { status: a ? (a.status === undefined ? 0 : a.status) : 1, signal: null, stdout: a?.stdout ?? "", stderr: "" };
      }
    }
  };
}

const K = "status --porcelain -z --untracked-files=normal --ignore-submodules=none";
const base = { worktreePath: "/wt", repoDir: "/wt", workingDir: "/repo", branch: "fix-x", baseRefHint: "origin/master" };

test("clean worktree and a branch already in its base: safe", async () => {
  const git = fakeGit({
    "status --porcelain -z --untracked-files=normal --ignore-submodules=none": { stdout: "" },
    "rev-list --count origin/master..fix-x": { stdout: "0\n" }
  });
  const r = await gitArchiveCheck(base, git);
  expect(r).toMatchObject({ dirtyFiles: 0, unmergedCommits: 0, branch: "fix-x", baseRef: "origin/master", findings: [] });
});

test("ignored files are not asked about: status is read without them", async () => {
  // Removing the worktree takes them, as archiving always has, and nothing
  // asks about them.
  const git = fakeGit({
    [K]: { stdout: " M a.ts\0?? folder with space/\0" },
    "rev-list --count origin/master..fix-x": { stdout: "0\n" }
  });
  expect((await gitArchiveCheck(base, git)).findings).toEqual(["2 uncommitted files in the worktree."]);
  expect(git.calls[0]).toBe(K);
});

test("a checkout attached as a worker records no base: it is measured against the remote's default, not its own branch", async () => {
  const git = fakeGit({
    "branch --show-current": { stdout: "fix-x\n" },
    "rev-list --count fix-x..fix-x": { stdout: "0\n" },
    "symbolic-ref --quiet --short refs/remotes/origin/HEAD": { stdout: "origin/main\n" },
    "rev-list --count origin/main..fix-x": { stdout: "3\n" },
    "merge-base origin/main fix-x": { stdout: "mb\n" },
    "diff --name-only --no-relative --no-renames --ignore-submodules=none -z mb fix-x": { stdout: "a.ts\0" }
  });
  const r = await gitArchiveCheck({ worktreePath: null, repoDir: "/repo", workingDir: "/repo", branch: "fix-x", baseRefHint: null }, git);
  expect({ baseRef: r.baseRef, unmergedCommits: r.unmergedCommits }).toEqual({ baseRef: "origin/main", unmergedCommits: 3 });
});

test("a rebase the checkout remembers onto the branch itself is no base either: the remote's default is", async () => {
  // A shared checkout rebased another branch onto this one, then switched to
  // it: its reflog names the worker's own branch.
  const git = fakeGit({
    "reflog show --no-abbrev HEAD": { stdout: "abc HEAD@{0}: rebase (start): checkout fix-x\n" },
    "rev-parse --verify fix-x^{commit}": { stdout: "abc\n" },
    "symbolic-ref --quiet --short refs/remotes/origin/HEAD": { stdout: "origin/main\n" },
    "rev-list --count origin/main..fix-x": { stdout: "0\n" }
  });
  const r = await gitArchiveCheck({ worktreePath: null, repoDir: "/repo", workingDir: "/repo", branch: "fix-x", baseRefHint: null }, git);
  expect({ baseRef: r.baseRef, unmergedCommits: r.unmergedCommits, findings: r.findings }).toEqual({ baseRef: "origin/main", unmergedCommits: 0, findings: [] });
});

test("a branch whose only possible base is itself asks instead of passing", async () => {
  const git = fakeGit({
    "branch --show-current": { stdout: "fix-x\n" },
    "rev-list --count fix-x..fix-x": { stdout: "0\n" }
  });
  const r = await gitArchiveCheck({ worktreePath: null, repoDir: "/repo", workingDir: "/repo", branch: "fix-x", baseRefHint: null }, git);
  expect(r.findings).toEqual(['Could not tell which branch "fix-x" merges into.']);
});

test("dirty worktree: counts files, untracked included", async () => {
  const git = fakeGit({
    "status --porcelain -z --untracked-files=normal --ignore-submodules=none": { stdout: " M a.ts\0?? b.ts\0R  d.ts\0c.ts\0" },
    "rev-list --count origin/master..fix-x": { stdout: "0\n" }
  });
  expect((await gitArchiveCheck(base, git)).findings).toEqual(["3 uncommitted files in the worktree."]);
});

test("commits whose files differ from the base: unmerged", async () => {
  const git = fakeGit({
    "status --porcelain -z --untracked-files=normal --ignore-submodules=none": { stdout: "" },
    "rev-list --count origin/master..fix-x": { stdout: "4\n" },
    "merge-base origin/master fix-x": { stdout: "abc\n" },
    "diff --name-only --no-relative --no-renames --ignore-submodules=none -z abc fix-x": { stdout: "a.ts\0b.ts\0" },
    "diff --quiet --no-relative --ignore-submodules=none origin/master fix-x -- :(top,literal)a.ts :(top,literal)b.ts": { status: 1 }
  });
  expect((await gitArchiveCheck(base, git)).findings).toEqual(['Branch "fix-x" has 4 commits not in origin/master.']);
});

test("squash-merged: commits exist, but every file the branch changed matches the base", async () => {
  const git = fakeGit({
    "status --porcelain -z --untracked-files=normal --ignore-submodules=none": { stdout: "" },
    "rev-list --count origin/master..fix-x": { stdout: "4\n" },
    "merge-base origin/master fix-x": { stdout: "abc\n" },
    "diff --name-only --no-relative --no-renames --ignore-submodules=none -z abc fix-x": { stdout: "a.ts\0" },
    "diff --quiet --no-relative --ignore-submodules=none origin/master fix-x -- :(top,literal)a.ts": { status: 0 }
  });
  expect(await gitArchiveCheck(base, git)).toMatchObject({ unmergedCommits: 0, findings: [] });
});

test("shared-cwd style (no worktree, no branch): nothing to check", async () => {
  const git = fakeGit({});
  expect(await gitArchiveCheck({ ...base, worktreePath: null, branch: null }, git))
    .toEqual({ dirtyFiles: null, unmergedCommits: null, branch: null, baseRef: null, findings: [], merged: null });
  expect(git.calls).toStrictEqual([]);
});

test("a git failure is a finding, never a silent pass", async () => {
  const git = fakeGit({ "rev-list --count origin/master..fix-x": { stdout: "0\n" } });
  expect((await gitArchiveCheck(base, git)).findings).toEqual(["Could not read the worktree's status."]);
});

const DIFF = "--binary --no-color --no-ext-diff --no-relative --no-renames --ignore-submodules=none";
/** The branch is 4 commits ahead and its one file differs from the base now. */
const squashed = (patchIdsOfBase: string): Record<string, Answer | ((input: string | undefined) => Answer)> => ({
  [K]: { stdout: "" },
  "rev-parse --verify --quiet refs/heads/fix-x^{commit}": { stdout: "t1\n" },
  // Compared at the commit it was read at: the one a delete may then remove.
  "rev-list --count origin/master..t1": { stdout: "4\n" },
  "merge-base origin/master t1": { stdout: "mb\n" },
  "diff --name-only --no-relative --no-renames --ignore-submodules=none -z mb t1": { stdout: "a.ts\0" },
  "diff --quiet --no-relative --ignore-submodules=none origin/master t1 -- :(top,literal)a.ts": { status: 1 },
  [`diff ${DIFF} mb t1`]: { stdout: "BRANCH DIFF" },
  [`log -p ${DIFF} --no-merges --format=commit %H mb..origin/master -- :(top,literal)a.ts`]: { stdout: "BASE LOG" },
  "patch-id --verbatim": (input) => ({ stdout: input === "BRANCH DIFF" ? "p-own 0000000000000000000000000000000000000000\n" : input === "BASE LOG" ? patchIdsOfBase : "" }),
  // At c2, the squash commit, the file was the branch's.
  "diff --quiet --no-relative --ignore-submodules=none c2 t1 -- :(top,literal)a.ts": { status: 0 },
  "diff --quiet --no-relative --ignore-submodules=none c3 t1 -- :(top,literal)a.ts": { status: 1 }
});

test("squash-merged, and the base changed the same file again since: the branch's changes are one of the base's commits, so it is merged", async () => {
  // The file comparison alone fails: the base's file is not the branch's any more.
  const r = await gitArchiveCheck(base, fakeGit(squashed("p-other c1\np-own c2\n")));
  expect(r).toMatchObject({ unmergedCommits: 0, findings: [], merged: { branch: "fix-x", tip: "t1" } });
});

test("changes that are none of the base's commits: unmerged", async () => {
  const r = await gitArchiveCheck(base, fakeGit(squashed("p-other c1\n")));
  expect(r).toMatchObject({ unmergedCommits: 4, findings: ['Branch "fix-x" has 4 commits not in origin/master.'], merged: null });
});

test("a base commit with the branch's patch whose files were not the branch's is no proof", async () => {
  // A patch id leaves out where in a file the change is: the same edit to the
  // other of two alike blocks has it too.
  const r = await gitArchiveCheck(base, fakeGit(squashed("p-own c3\n")));
  expect(r).toMatchObject({ unmergedCommits: 4, findings: ['Branch "fix-x" has 4 commits not in origin/master.'], merged: null });
});

test("a patch git could not read is not taken as merged", async () => {
  const answers = squashed("p-own c2\n");
  // Cut off by its timeout: what it wrote is not the whole patch.
  answers[`diff ${DIFF} mb t1`] = { status: null, stdout: "BRANCH DIFF" };
  expect((await gitArchiveCheck(base, fakeGit(answers))).findings).toEqual(['Branch "fix-x" has 4 commits not in origin/master.']);
});

/** The recorded branch fix-x is gone; the worker's worktree /wt is on `current`. */
const gone = (current: string, renamedFrom: string | null): Record<string, Answer | ((input: string | undefined) => Answer)> => ({
  [K]: { stdout: "" },
  "rev-parse --verify --quiet refs/heads/fix-x^{commit}": { status: 1 },
  "/wt: branch --show-current": { stdout: `${current}\n` },
  [`/wt: reflog show --date=unix --format=%H%x09%gd%x09%gs refs/heads/${current} --`]: {
    stdout: [
      ...(renamedFrom ? [`t2\trefs/heads/${current}@{1700000300}\tBranch: renamed refs/heads/${renamedFrom} to refs/heads/${current}`] : []),
      `t2\trefs/heads/${current}@{1700000200}\tcommit: work`,
      `t0\trefs/heads/${current}@{1700000100}\tbranch: Created from origin/master`
    ].join("\n") + "\n"
  },
  [`rev-parse --verify --quiet refs/heads/${current}^{commit}`]: { stdout: "t2\n" },
  "/wt: rev-parse --verify HEAD": { stdout: "h1\n" }
});

test("a worker's branch renamed in its worktree is checked, and named, by its new name", async () => {
  const git = fakeGit({ ...gone("mr-x", "fix-x"), "rev-list --count origin/master..t2": { stdout: "0\n" } });
  expect(await gitArchiveCheck(base, git)).toMatchObject({ branch: "mr-x", unmergedCommits: 0, findings: [], merged: { branch: "mr-x", tip: "t2" } });
});

test("a branch renamed from another than the worker's is not taken over: the worktree's commit is checked instead", async () => {
  // Never the base's own branch, nor anyone else's: only git's record that it was the worker's.
  const git = fakeGit({ ...gone("master", "dev"), "rev-list --count origin/master..h1": { stdout: "0\n" } });
  const r = await gitArchiveCheck(base, git);
  expect(r).toMatchObject({ branch: "fix-x", unmergedCommits: 0, findings: [], merged: null });
  expect(git.calls.filter((c) => c.startsWith("rev-list"))).toEqual(["rev-list --count origin/master..h1"]);
});

test("a recorded branch the worker deleted, its worktree's commit merged: nothing to ask", async () => {
  const git = fakeGit({ ...gone("master", null), "rev-list --count origin/master..h1": { stdout: "0\n" } });
  expect(await gitArchiveCheck(base, git)).toMatchObject({ branch: "fix-x", unmergedCommits: 0, findings: [], merged: null });
});

test("a recorded branch the worker deleted, its worktree's commit not in the base: asked as before", async () => {
  const git = fakeGit({
    ...gone("master", null),
    "rev-list --count origin/master..h1": { stdout: "2\n" },
    "merge-base origin/master h1": { stdout: "mb\n" },
    "diff --name-only --no-relative --no-renames --ignore-submodules=none -z mb h1": { stdout: "a.ts\0" },
    "diff --quiet --no-relative --ignore-submodules=none origin/master h1 -- :(top,literal)a.ts": { status: 1 }
  });
  expect(await gitArchiveCheck(base, git)).toMatchObject({ branch: "fix-x", unmergedCommits: null, findings: ['Could not compare "fix-x" with origin/master.'], merged: null });
});

test("a recorded branch git did not answer about is not replaced, nor is a worktree the worker does not own read", async () => {
  const unanswered = fakeGit({ ...gone("mr-x", "fix-x"), "rev-parse --verify --quiet refs/heads/fix-x^{commit}": { status: null } });
  expect((await gitArchiveCheck(base, unanswered)).findings).toEqual(['Could not compare "fix-x" with origin/master.']);
  const borrowed = fakeGit(gone("mr-x", "fix-x"));
  expect((await gitArchiveCheck({ ...base, worktreePath: null }, borrowed)).findings).toEqual(['Could not compare "fix-x" with origin/master.']);
  expect([...unanswered.calls, ...borrowed.calls].filter((c) => c === "branch --show-current" || c === "rev-parse --verify HEAD")).toEqual([]);
});
