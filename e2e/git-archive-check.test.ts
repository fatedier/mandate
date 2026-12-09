import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { gitArchiveCheck } from "../src/server/platform/git/git-archive-check.js";
import { tempGitRepo } from "./helpers/fixtures.js";

const sh = (dir: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const commitFile = (dir: string, name: string, body: string, msg: string) => {
  fs.writeFileSync(path.join(dir, name), body);
  sh(dir, "add", name);
  sh(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", msg);
};
const input = (dir: string) => ({ worktreePath: dir, repoDir: dir, workingDir: dir, branch: "fix-x", baseRefHint: "main" });

test("real git: unmerged, then squash-merged counts as merged, then dirty", async () => {
  const { dir, cleanup } = tempGitRepo();
  try {
    sh(dir, "checkout", "-b", "fix-x");
    commitFile(dir, "a.txt", "one\n", "a1");
    commitFile(dir, "a.txt", "two\n", "a2");
    expect((await gitArchiveCheck(input(dir))).findings).toEqual(['Branch "fix-x" has 2 commits not in main.']);

    // Squash-merge into main: new commit on main with the branch's content.
    sh(dir, "checkout", "main");
    sh(dir, "merge", "--squash", "fix-x");
    sh(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "squash");
    sh(dir, "checkout", "fix-x");
    expect(await gitArchiveCheck(input(dir))).toMatchObject({ unmergedCommits: 0, findings: [] });

    fs.writeFileSync(path.join(dir, "scratch.txt"), "x");
    expect((await gitArchiveCheck(input(dir))).findings).toEqual(["1 uncommitted file in the worktree."]);
  } finally { cleanup(); }
});

test("real git: a rename is unmerged while the base still has the old path", async () => {
  const { dir, cleanup } = tempGitRepo();
  try {
    commitFile(dir, "old.txt", "same\n", "old");
    sh(dir, "checkout", "-b", "fix-x");
    sh(dir, "mv", "old.txt", "new.txt");
    sh(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "rename");
    // The base gains an identical new.txt but keeps old.txt: the branch's
    // deletion of old.txt is not in it.
    sh(dir, "checkout", "main");
    commitFile(dir, "new.txt", "same\n", "add new");
    sh(dir, "checkout", "fix-x");
    expect((await gitArchiveCheck(input(dir))).findings).toEqual(['Branch "fix-x" has 1 commit not in main.']);
  } finally { cleanup(); }
});

test("real git: untracked files count even where status hides them", async () => {
  const { dir, cleanup } = tempGitRepo();
  try {
    sh(dir, "checkout", "-b", "fix-x");
    sh(dir, "config", "status.showUntrackedFiles", "no");
    fs.writeFileSync(path.join(dir, "notes.txt"), "draft");
    expect((await gitArchiveCheck({ ...input(dir), baseRefHint: "main" })).findings).toEqual(["1 uncommitted file in the worktree."]);
  } finally { cleanup(); }
});

test("real git: ignored files and directories are not findings", async () => {
  const { dir, cleanup } = tempGitRepo();
  try {
    sh(dir, "checkout", "-b", "fix-x");
    commitFile(dir, ".gitignore", ".env\nnode_modules/\n", "ignore");
    fs.writeFileSync(path.join(dir, ".env"), "TOKEN=local");
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.writeFileSync(path.join(dir, "node_modules", "dep.js"), "x");
    const findings = (await gitArchiveCheck({ ...input(dir), baseRefHint: "main" })).findings;
    // The branch has one commit (.gitignore) not in main; the ignored .env and
    // node_modules are not asked about.
    expect(findings).toEqual(['Branch "fix-x" has 1 commit not in main.']);
  } finally { cleanup(); }
});

test("real git: a base recorded as HEAD means the project's checkout, not the worktree whose HEAD is the branch", async () => {
  const { dir, cleanup } = tempGitRepo();
  const wt = `${dir}-wt`;
  try {
    // Created with baseRef "HEAD": branched from the checkout's HEAD (main).
    sh(dir, "worktree", "add", "-b", "fix-x", wt, "HEAD");
    commitFile(wt, "a.txt", "one\n", "a1");
    const findings = (await gitArchiveCheck({ worktreePath: wt, repoDir: wt, workingDir: dir, branch: "fix-x", baseRefHint: "HEAD" })).findings;
    expect(findings).toEqual(['Branch "fix-x" has 1 commit not in main.']);
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
    cleanup();
  }
});

test("real git: squash-merged and the base changed that file again since is merged; a whitespace-only fix after it is not", async () => {
  const { dir, cleanup } = tempGitRepo();
  const lines = (body: string[]) => body.join("\n") + "\n";
  try {
    commitFile(dir, "job.py", lines(["def run(ok):", "    work()", "", "# end"]), "base");
    sh(dir, "checkout", "-b", "fix-x");
    // done() added at the if's level: it runs whether or not ok.
    commitFile(dir, "job.py", lines(["def run(ok):", "    work()", "    if ok:", "    done()", "", "# end"]), "add");
    sh(dir, "checkout", "main");
    sh(dir, "merge", "--squash", "fix-x");
    sh(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "squash");
    // The base changes the same file again: its file is no longer the branch's.
    commitFile(dir, "job.py", lines(["def run(ok):", "    work()", "    if ok:", "    done()", "", "# end of job"]), "later");
    sh(dir, "checkout", "fix-x");
    expect(await gitArchiveCheck(input(dir))).toMatchObject({ unmergedCommits: 0, findings: [], merged: { branch: "fix-x" } });

    // Moving done() into the if changes only whitespace, and what the code
    // does: the branch's whole change now differs from the squash commit's
    // only in whitespace.
    commitFile(dir, "job.py", lines(["def run(ok):", "    work()", "    if ok:", "        done()", "", "# end"]), "indent");
    expect(await gitArchiveCheck(input(dir))).toMatchObject({ findings: ['Branch "fix-x" has 2 commits not in main.'], merged: null });
  } finally { cleanup(); }
});

test("real git: a project that is a folder of its repository has the branch's files compared from the repository's top", async () => {
  const { dir, cleanup } = tempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, "apps", "service"), { recursive: true });
    commitFile(dir, "apps/service/index.ts", "one\n", "base");
    sh(dir, "checkout", "-b", "fix-x");
    commitFile(dir, "apps/service/index.ts", "two\n", "change");
    sh(dir, "checkout", "main");
    // The worker's worktree is gone: the check reads the project's folder.
    const project = path.join(dir, "apps", "service");
    const gone = { worktreePath: null, repoDir: project, workingDir: project, branch: "fix-x", baseRefHint: "main" };
    expect(await gitArchiveCheck(gone)).toMatchObject({ findings: ['Branch "fix-x" has 1 commit not in main.'], merged: null });
    sh(dir, "merge", "--squash", "fix-x");
    sh(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "squash");
    commitFile(dir, "apps/service/index.ts", "three\n", "later");
    // Not the same file now, and three is not two: the branch's change is in
    // the base only as its squash commit.
    expect(await gitArchiveCheck(gone)).toMatchObject({ unmergedCommits: 0, findings: [], merged: { branch: "fix-x" } });
  } finally { cleanup(); }
});

test("real git: the same edit made to the other of two identical blocks is not the branch's change", async () => {
  const { dir, cleanup } = tempGitRepo();
  const block = (name: string, timeout: number) => [`${name}:`, "  image: base", "  steps: build", "  cache: on", `  timeout: ${timeout}`, "  retries: 1", "  notify: off", "  owner: ci"];
  const ci = (linux: number, macos: number) => [...block("linux", linux), ...block("macos", macos)].join("\n") + "\n";
  try {
    commitFile(dir, "ci.yml", ci(10, 10), "base");
    sh(dir, "checkout", "-b", "fix-x");
    commitFile(dir, "ci.yml", ci(30, 10), "linux timeout");
    sh(dir, "checkout", "main");
    // main makes the same edit, to the macOS job: the same lines around it.
    commitFile(dir, "ci.yml", ci(10, 30), "macos timeout");
    sh(dir, "checkout", "fix-x");
    expect(await gitArchiveCheck(input(dir))).toMatchObject({ findings: ['Branch "fix-x" has 1 commit not in main.'], merged: null });
  } finally { cleanup(); }
});

test("real git: a project folder whose repository shows diffs relative to it still has every file of the branch compared", async () => {
  const { dir, cleanup } = tempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, "apps", "service"), { recursive: true });
    commitFile(dir, "apps/service/index.ts", "one\n", "base");
    sh(dir, "config", "diff.relative", "true");
    sh(dir, "checkout", "-b", "fix-x");
    commitFile(dir, "apps/service/index.ts", "two\n", "change");
    commitFile(dir, "root.txt", "outside the folder\n", "outside");
    sh(dir, "checkout", "main");
    const project = path.join(dir, "apps", "service");
    const gone = { worktreePath: null, repoDir: project, workingDir: project, branch: "fix-x", baseRefHint: "main" };
    expect(await gitArchiveCheck(gone)).toMatchObject({ findings: ['Branch "fix-x" has 2 commits not in main.'], merged: null });
  } finally { cleanup(); }
});
