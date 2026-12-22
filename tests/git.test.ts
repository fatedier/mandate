import { describe, expect, test } from "bun:test";
import {
  gitLastRebaseTarget, gitResolveDefaultBaseRef, gitWorktreeRemove, type GitClient
} from "../src/server/platform/git/git.js";
import { gitDiffNames } from "../src/server/platform/git/git-diff.js";
import type { CommandResult, CommandRunner } from "../src/server/platform/process/command-runner.js";

describe("git helpers through an injected runner", () => {
  test("gitWorktreeRemove: allows large remove time", async () => {
    const calls: Array<{ args: string[]; timeout: number | undefined }> = [];
    const client: GitClient = {
      runner: {
        async run(_command, args, options) {
          calls.push({ args, timeout: options?.timeout });
          return { status: 0, signal: null, stdout: "", stderr: "" };
        }
      }
    };

    await gitWorktreeRemove("/repo-worktree", "/repo", {}, client);
    await gitWorktreeRemove("/repo-worktree", "/repo", { force: true }, client);

    expect(calls).toStrictEqual([
      {
        args: ["-C", "/repo", "worktree", "remove", "/repo-worktree"],
        timeout: 60_000
      },
      {
        args: ["-C", "/repo", "worktree", "remove", "--force", "/repo-worktree"],
        timeout: 60_000
      }
    ]);
  });
});

describe("gitDiffNames", () => {
  test("spawns exactly two git commands", async () => {
    let spawns = 0;
    const fake: GitClient = {
      runner: {
        run: async (_bin: string, args: string[]) => {
          spawns += 1;
          if (args.includes("--name-status")) {
            return { status: 0, signal: null, stdout: "M\0a.txt\0", stderr: "" };
          }
          return { status: 0, signal: null, stdout: "u.txt\0", stderr: "" };
        }
      }
    };
    const names = (await gitDiffNames("/repo", "deadbeef", fake))!;
    expect(spawns).toBe(2);
    expect(names.map((n) => n.path)).toEqual(["a.txt", "u.txt"]);
  });
});

describe("gitResolveDefaultBaseRef", () => {
  /** Answers git by the argument list after `-C <dir>`; unknown commands fail. */
  function fakeGit(answers: Record<string, string>): GitClient {
    return {
      runner: {
        run: async (_bin: string, args: string[]) => {
          const out = answers[args.slice(2).join(" ")];
          return { status: out === undefined ? 1 : 0, signal: null, stdout: out ?? "", stderr: "" };
        }
      }
    };
  }

  const REMOTE_DEFAULT = "symbolic-ref --quiet --short refs/remotes/origin/HEAD";
  const CURRENT = "branch --show-current";
  const COMMIT = "rev-parse --verify HEAD";
  const EXISTS = (ref: string) => `rev-parse --verify ${ref}^{commit}`;

  test("a new worker's default base is the remote's default branch, whatever branch the project's checkout is on", async () => {
    expect(await gitResolveDefaultBaseRef("/repo", fakeGit({ [REMOTE_DEFAULT]: "origin/master\n", [EXISTS("origin/master")]: "abc123\n", [CURRENT]: "worker-1\n", [COMMIT]: "abc123\n" }))).toBe("origin/master");
  });

});

/**
 * `base_ref` is written when Mandate creates a worker and never again, so a
 * rebase performed by an agent in a shell leaves it naming the old fork. The
 * old ref usually stays an ancestor, so `merge-base` still resolves — just far
 * behind, and the comparison then lists far more files than the work touched.
 *
 * git recorded the answer at the time. This reads it rather than inferring a
 * base from topology, and answers null wherever it cannot be sure, because the
 * caller keeps its stored base then.
 */
describe("gitLastRebaseTarget", () => {
  function runner(stdout: string, status = 0): { runner: CommandRunner; calls: string[][] } {
    const calls: string[][] = [];
    return {
      calls,
      runner: {
        async run(_command: string, args: string[]): Promise<CommandResult> {
          calls.push(args);
          return { status, signal: null, stdout, stderr: "" };
        }
      }
    };
  }

  test("answers null when the reflog cannot be read", async () => {
    const r = runner("", 128);
    expect(await gitLastRebaseTarget("/repo", { runner: r.runner })).toBeNull();
  });

});
