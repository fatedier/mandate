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

test("dirty worktree: counts files, untracked included", async () => {
  const git = fakeGit({
    "status --porcelain -z --untracked-files=normal --ignore-submodules=none": { stdout: " M a.ts\0?? b.ts\0R  d.ts\0c.ts\0" },
    "rev-list --count origin/master..fix-x": { stdout: "0\n" }
  });
  expect((await gitArchiveCheck(base, git)).findings).toEqual(["3 uncommitted files in the worktree."]);
});

test("a git failure is a finding, never a silent pass", async () => {
  const git = fakeGit({ "rev-list --count origin/master..fix-x": { stdout: "0\n" } });
  expect((await gitArchiveCheck(base, git)).findings).toEqual(["Could not read the worktree's status."]);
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

test("stale local baseRef falls back to its local upstream remote ref (origin/master) without network fetch", async () => {
  const git = fakeGit({
    [K]: { stdout: "" },
    "rev-parse --verify --quiet refs/heads/fix-x^{commit}": { stdout: "t1\n" },
    "rev-list --count master..t1": { stdout: "3\n" },
    "merge-base master t1": { stdout: "mb\n" },
    "diff --name-only --no-relative --no-renames --ignore-submodules=none -z mb t1": { stdout: "a.ts\0" },
    "diff --quiet --no-relative --ignore-submodules=none master t1 -- :(top,literal)a.ts": { status: 1 },
    "rev-parse --symbolic-full-name --verify --quiet master": { stdout: "refs/heads/master\n" },
    "config --get branch.master.remote": { stdout: "origin\n" },
    "rev-parse --symbolic-full-name master@{upstream}": { stdout: "refs/remotes/origin/master\n" },
    "rev-list --count refs/remotes/origin/master..t1": { stdout: "0\n" }
  });
  const r = await gitArchiveCheck({ ...base, baseRefHint: "master" }, git);
  expect(r).toMatchObject({
    dirtyFiles: 0,
    unmergedCommits: 0,
    branch: "fix-x",
    baseRef: "origin/master",
    findings: [],
    merged: { branch: "fix-x", tip: "t1" }
  });
});

test("stale local baseRef without upstream falls back to refs/remotes/origin/<baseRef> and recognizes squash merge", async () => {
  const git = fakeGit({
    [K]: { stdout: "" },
    "rev-parse --verify --quiet refs/heads/fix-x^{commit}": { stdout: "t1\n" },
    "rev-list --count main..t1": { stdout: "2\n" },
    "merge-base main t1": { stdout: "mb\n" },
    "diff --name-only --no-relative --no-renames --ignore-submodules=none -z mb t1": { stdout: "a.ts\0" },
    "diff --quiet --no-relative --ignore-submodules=none main t1 -- :(top,literal)a.ts": { status: 1 },
    "rev-parse --symbolic-full-name --verify --quiet main": { stdout: "refs/heads/main\n" },
    "rev-parse --verify refs/remotes/origin/main^{commit}": { stdout: "r1\n" },
    "rev-list --count refs/remotes/origin/main..t1": { stdout: "2\n" },
    "merge-base refs/remotes/origin/main t1": { stdout: "mb\n" },
    "diff --quiet --no-relative --ignore-submodules=none refs/remotes/origin/main t1 -- :(top,literal)a.ts": { status: 0 }
  });
  const r = await gitArchiveCheck({ ...base, baseRefHint: "main" }, git);
  expect(r).toMatchObject({
    dirtyFiles: 0,
    unmergedCommits: 0,
    branch: "fix-x",
    baseRef: "origin/main",
    findings: [],
    merged: { branch: "fix-x", tip: "t1" }
  });
});

test("a branch is never considered merged by comparing against its own remote branch on any remote", async () => {
  for (const [remoteName, ownRemote] of [["origin", "refs/remotes/origin/fix-x"], ["upstream", "refs/remotes/upstream/fix-x"]] as const) {
    const git = fakeGit({
      [K]: { stdout: "" },
      "rev-parse --verify --quiet refs/heads/fix-x^{commit}": { stdout: "t1\n" },
      "rev-list --count master..t1": { stdout: "2\n" },
      "merge-base master t1": { stdout: "mb\n" },
      "diff --name-only --no-relative --no-renames --ignore-submodules=none -z mb t1": { stdout: "a.ts\0" },
      "diff --quiet --no-relative --ignore-submodules=none master t1 -- :(top,literal)a.ts": { status: 1 },
      "rev-parse --symbolic-full-name --verify --quiet master": { stdout: "refs/heads/master\n" },
      "config --get branch.master.remote": { stdout: `${remoteName}\n` },
      "rev-parse --symbolic-full-name master@{upstream}": { stdout: `${ownRemote}\n` },
      [`rev-list --count ${ownRemote}..t1`]: { stdout: "0\n" }
    });
    const r = await gitArchiveCheck({ ...base, baseRefHint: "master" }, git);
    expect(r).toMatchObject({
      unmergedCommits: 2,
      baseRef: "master",
      findings: ['Branch "fix-x" has 2 commits not in master.'],
      merged: null
    });
  }
});

test("a local upstream (branch.<base>.remote = .) is never treated as a remote counterpart", async () => {
  const git = fakeGit({
    [K]: { stdout: "" },
    "rev-parse --verify --quiet refs/heads/backport-fix^{commit}": { stdout: "t1\n" },
    "rev-list --count release..t1": { stdout: "1\n" },
    "merge-base release t1": { stdout: "mb\n" },
    "diff --name-only --no-relative --no-renames --ignore-submodules=none -z mb t1": { stdout: "fix.ts\0" },
    "diff --quiet --no-relative --ignore-submodules=none release t1 -- :(top,literal)fix.ts": { status: 1 },
    "rev-parse --symbolic-full-name --verify --quiet release": { stdout: "refs/heads/release\n" },
    "config --get branch.release.remote": { stdout: ".\n" },
    "rev-parse --symbolic-full-name release@{upstream}": { stdout: "refs/heads/main\n" },
    "rev-list --count refs/heads/main..t1": { stdout: "0\n" }
  });
  const r = await gitArchiveCheck({ ...base, branch: "backport-fix", baseRefHint: "release" }, git);
  expect(r).toMatchObject({
    unmergedCommits: 1,
    baseRef: "release",
    findings: ['Branch "backport-fix" has 1 commit not in release.'],
    merged: null
  });
});
