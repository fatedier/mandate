import {
  DEFAULT_GIT,
  gitBranchRenamedFrom,
  gitBranchTip,
  gitCommand,
  gitCurrentBranch,
  gitHeadCommit,
  gitLastRebaseTarget,
  gitOriginHeadRef,
  gitRefExists,
  gitResolveDefaultBaseRef,
  type GitClient
} from "./git.js";
import type { ArchiveCheckDto } from "../../../shared/api/workers.js";
import type { CommandRunOptions } from "../process/command-runner.js";

const TIMEOUT_MS = 15_000;
/** A branch's whole patch, or the base's patches to its files since the
 *  merge base: past this, it is not read, and the branch is not shown merged. */
const PATCH_MAX_BYTES = 32 * 1024 * 1024;
/** The same patch for the same change, whatever the user's diff settings
 *  (diff.relative would leave out, and rename, what is outside the folder). */
const PATCH_OPTIONS = ["--binary", "--no-color", "--no-ext-diff", "--no-relative", "--no-renames", "--ignore-submodules=none"];

/** The archive check, and what it lets the archive delete. */
export interface GitArchiveCheck extends ArchiveCheckDto {
  /** Resolved local branch tip commit SHA when the branch exists locally. */
  branchTip?: string;
  /** The branch found merged and the commit it was found at: deleting it
   *  there loses nothing, though git's own safe delete refuses a squash or
   *  rebase merge. Null when no branch was found merged. */
  merged: { branch: string; tip: string } | null;
}

/** The base a worker's branch is measured against — the same one the
 *  Changes tab uses: what git last rebased it onto, else the ref it was
 *  created from, else the project's default. */
export async function resolveWorkerBaseRef(
  input: { repoDir: string; workingDir: string; baseRefHint: string | null },
  client: GitClient = DEFAULT_GIT
): Promise<string | null> {
  const rebasedOnto = await gitLastRebaseTarget(input.repoDir, client);
  if (rebasedOnto && await gitRefExists(input.repoDir, rebasedOnto, client)) return rebasedOnto;
  return input.baseRefHint ?? await gitResolveDefaultBaseRef(input.workingDir, client);
}

function git(client: GitClient, repoDir: string, args: string[], options: CommandRunOptions = {}) {
  return gitCommand(client, ["-C", repoDir, ...args], { encoding: "utf8", timeout: TIMEOUT_MS, ...options });
}

/**
 * What archiving this worker would lose. Only a worker
 * with its own worktree is checked for uncommitted files, and only one with a
 * branch for unmerged work. A branch counts as merged when its tip is in the
 * base, when every file it changed since the merge base already matches the
 * base, or when they all matched it at one of its commits since then whose
 * change is the branch's whole change (found by `git patch-id`), as a squash
 * merge's commit does: the last two let squash and rebase merges through, the
 * third also once the base has changed those files again. When the recorded
 * base is a local branch behind its remote (e.g. local `master` behind
 * `origin/master`), its local remote-tracking counterpart (`<base>@{upstream}`
 * or `origin/<base>`) is also checked with no network fetch. Unrelated
 * branches such as `origin/HEAD` are never substituted for a different target
 * base (e.g. a backport targeting `origin/release`).
 *
 * A worker that deleted or renamed its recorded branch in a worktree of its
 * own is measured by what is there now: the branch git records it renamed
 * to, else the worktree's commit (no branch of the worker's to delete).
 */
export async function gitArchiveCheck(
  input: { worktreePath: string | null; repoDir: string; workingDir: string; branch: string | null; baseRefHint: string | null },
  client: GitClient = DEFAULT_GIT
): Promise<GitArchiveCheck> {
  const findings: string[] = [];
  let dirtyFiles: number | null = null;
  if (input.worktreePath) {
    // Untracked files count whatever status.showUntrackedFiles says. Ignored
    // files are not asked about:
    // removing the worktree takes them, as archiving always has. -z: paths
    // come unquoted, NUL-separated. Submodules count whatever their ignore
    // setting says.
    const r = await git(client, input.worktreePath, [
      "status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=none"
    ]);
    if (r.status !== 0) findings.push("Could not read the worktree's status.");
    else {
      dirtyFiles = porcelainEntries(r.stdout).length;
      if (dirtyFiles > 0) findings.push(`${dirtyFiles} uncommitted file${dirtyFiles === 1 ? "" : "s"} in the worktree.`);
    }
  }

  let unmergedCommits: number | null = null;
  let baseRef: string | null = null;
  let branch = input.branch;
  let branchTip: string | undefined;
  let merged: GitArchiveCheck["merged"] = null;
  if (input.branch) {
    baseRef = await resolveWorkerBaseRef({ repoDir: input.repoDir, workingDir: input.workingDir, baseRefHint: input.baseRefHint }, client);
    // A base relative to HEAD ("HEAD", "@", "HEAD~1") was the project's
    // checkout when the worker was made; read in the worktree, HEAD is the
    // branch itself and every commit would look merged.
    if (baseRef && /^(HEAD|@)/.test(baseRef)) baseRef = await resolveInCheckout(client, input.workingDir, baseRef);
    // A base that is the branch itself proves nothing: a rebase a shared
    // checkout remembers onto it, or, with no remote default, the default
    // for a checkout attached as a worker (its current branch). Try the
    // remote's default; failing that, ask.
    if (baseRef === input.branch) baseRef = await gitOriginHeadRef(input.workingDir, client);
    if (baseRef === input.branch) baseRef = null;
    if (!baseRef) findings.push(`Could not tell which branch "${input.branch}" merges into.`);
    else {
      const work = await workerWork(client, { ...input, branch: input.branch });
      branch = work.branch;
      if (work.tip) branchTip = work.tip;
      const primary = await checkMergedIntoRef(client, input.repoDir, baseRef, work.ref);
      if (primary?.merged) {
        unmergedCommits = 0;
        if (work.tip) merged = { branch, tip: work.tip };
      } else {
        let mergedBase: string | null = null;
        if (primary !== null || work.tip !== null) {
          for (const candidate of await alternateRemoteBaseRefs(client, input.repoDir, baseRef, branch)) {
            const alt = await checkMergedIntoRef(client, input.repoDir, candidate.ref, work.ref);
            if (alt?.merged) {
              mergedBase = candidate.label;
              break;
            }
          }
        }
        if (mergedBase) {
          baseRef = mergedBase;
          unmergedCommits = 0;
          if (work.tip) merged = { branch, tip: work.tip };
        } else if (!primary) {
          findings.push(`Could not compare "${branch}" with ${baseRef}.`);
        } else if (work.headOnly) {
          // The worktree's commit, the worker's branch gone: asked as before.
          findings.push(`Could not compare "${branch}" with ${baseRef}.`);
        } else {
          unmergedCommits = primary.ahead;
          findings.push(`Branch "${branch}" has ${primary.ahead} commit${primary.ahead === 1 ? "" : "s"} not in ${baseRef}.`);
        }
      }
    }
  }
  return { dirtyFiles, unmergedCommits, branch, ...(branchTip ? { branchTip } : {}), baseRef, findings, merged };
}

async function checkMergedIntoRef(
  client: GitClient,
  repoDir: string,
  baseRef: string,
  workRef: string
): Promise<{ ahead: number; merged: boolean } | null> {
  const count = await git(client, repoDir, ["rev-list", "--count", `${baseRef}..${workRef}`]);
  const ahead = count.status === 0 ? Number.parseInt(count.stdout.trim(), 10) : Number.NaN;
  if (!Number.isFinite(ahead)) return null;
  if (ahead === 0 || await contentInBase(client, repoDir, baseRef, workRef)) {
    return { ahead: 0, merged: true };
  }
  return { ahead, merged: false };
}

function isOwnBranchRef(ref: string, branch: string, remoteName?: string): boolean {
  if (ref === branch || ref === `refs/heads/${branch}`) return true;
  if (remoteName && remoteName !== ".") {
    if (ref === `${remoteName}/${branch}` || ref === `refs/remotes/${remoteName}/${branch}`) return true;
  }
  if (ref.startsWith("refs/remotes/")) {
    const afterRemote = ref.slice("refs/remotes/".length);
    const slash = afterRemote.indexOf("/");
    return slash > 0 && afterRemote.slice(slash + 1) === branch;
  }
  const slash = ref.indexOf("/");
  return slash > 0 && ref.slice(slash + 1) === branch;
}

function formatBaseLabel(fullRef: string): string {
  if (fullRef.startsWith("refs/remotes/")) return fullRef.slice("refs/remotes/".length);
  if (fullRef.startsWith("refs/heads/")) return fullRef.slice("refs/heads/".length);
  return fullRef;
}

/** Local remote-tracking ref representing the same intended base branch when
 *  `baseRef` resolves to a local branch behind its remote (zero network
 *  calls). Tags, commits, and remote refs return none. Uses the branch's
 *  configured upstream exclusively when any upstream config exists (never
 *  falling back to a fork's `origin/<base>` even if the upstream tracking ref
 *  is missing), keeps fully qualified refs for unambiguous git comparisons,
 *  and never compares a branch against itself on any remote. */
async function alternateRemoteBaseRefs(
  client: GitClient,
  repoDir: string,
  baseRef: string,
  branch: string
): Promise<Array<{ ref: string; label: string }>> {
  const resolvedBase = await git(client, repoDir, ["rev-parse", "--symbolic-full-name", "--verify", "--quiet", baseRef]);
  const fullBase = resolvedBase.status === 0 ? resolvedBase.stdout.trim() : "";
  if (!fullBase.startsWith("refs/heads/")) return [];
  const localBranch = fullBase.slice("refs/heads/".length);

  const candidates: Array<{ ref: string; label: string }> = [];
  const add = (fullRef: string | null | undefined, remoteName?: string) => {
    const trimmed = fullRef?.trim();
    if (!trimmed || !trimmed.startsWith("refs/remotes/") || trimmed === baseRef || trimmed === fullBase || isOwnBranchRef(trimmed, branch, remoteName)) return;
    if (!candidates.some((entry) => entry.ref === trimmed)) {
      candidates.push({ ref: trimmed, label: formatBaseLabel(trimmed) });
    }
  };

  const configuredRemote = await git(client, repoDir, ["config", "--get", `branch.${localBranch}.remote`]);
  if (configuredRemote.status === 0 && configuredRemote.stdout.trim()) {
    const remoteName = configuredRemote.stdout.trim();
    if (remoteName === ".") return candidates;
    const upstream = await git(client, repoDir, ["rev-parse", "--symbolic-full-name", `${localBranch}@{upstream}`]);
    if (upstream.status === 0) add(upstream.stdout, remoteName);
    return candidates;
  }
  if (configuredRemote.status !== 1) return [];

  const configuredMerge = await git(client, repoDir, ["config", "--get", `branch.${localBranch}.merge`]);
  if (configuredMerge.status !== 1) return [];

  const originRemoteRef = `refs/remotes/origin/${localBranch}`;
  if (await gitRefExists(repoDir, originRemoteRef, client)) {
    add(originRemoteRef, "origin");
  }
  return candidates;
}

/** What the worker's work is now: the branch it goes by, the ref that is
 *  compared — the commit the branch was read at, so that a merge found is
 *  that commit's, the one a delete may then remove — that commit, and
 *  whether only the worktree's commit is left (no branch of the worker's). */
async function workerWork(
  client: GitClient,
  input: { worktreePath: string | null; repoDir: string; branch: string }
): Promise<{ branch: string; ref: string; tip: string | null; headOnly: boolean }> {
  const tip = await gitBranchTip(input.repoDir, input.branch, client);
  if (tip) return { branch: input.branch, ref: tip, tip, headOnly: false };
  if (tip === undefined || !input.worktreePath) return { branch: input.branch, ref: input.branch, tip: null, headOnly: false };
  // Taken over only by git's record that it was the worker's branch: never
  // the base's, nor one another worker or the user had.
  const current = await gitCurrentBranch(input.worktreePath, client);
  if (current && current !== input.branch && await gitBranchRenamedFrom(input.worktreePath, current, input.branch, client)) {
    const renamed = await gitBranchTip(input.repoDir, current, client);
    if (renamed) return { branch: current, ref: renamed, tip: renamed, headOnly: false };
  }
  const head = await gitHeadCommit(input.worktreePath, client);
  return head ? { branch: input.branch, ref: head, tip: null, headOnly: true } : { branch: input.branch, ref: input.branch, tip: null, headOnly: false };
}

/** A HEAD-relative ref as the project's checkout reads it: its branch when it
 *  names one, else the commit; null when it does not resolve. */
async function resolveInCheckout(client: GitClient, workingDir: string, ref: string): Promise<string | null> {
  const name = await git(client, workingDir, ["rev-parse", "--abbrev-ref", ref]);
  const branch = name.status === 0 ? name.stdout.trim() : "";
  if (branch && !/^(HEAD|@)/.test(branch)) return branch;
  const commit = await git(client, workingDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return commit.status === 0 ? commit.stdout.trim() || null : null;
}

/** `git status --porcelain -z` entries. A rename or copy is followed by its
 *  source path as an entry of its own, which is skipped. */
function porcelainEntries(stdout: string): Array<{ code: string; path: string }> {
  const fields = stdout.split("\0");
  const entries: Array<{ code: string; path: string }> = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    entries.push({ code, path: field.slice(3) });
    if (code.includes("R") || code.includes("C")) i++;
  }
  return entries;
}

async function contentInBase(client: GitClient, repoDir: string, baseRef: string, branch: string): Promise<boolean> {
  const mb = await git(client, repoDir, ["merge-base", baseRef, branch]);
  if (mb.status !== 0) return false;
  // No rename detection: a rename must list its old path too, or a base that
  // gained the new path but kept the old one would pass.
  // Submodule commits count whatever diff.ignoreSubmodules says. Every path
  // the branch changed, named from the repository's top, whatever
  // diff.relative says (a git older than 2.28 fails here: not merged).
  const changed = await git(client, repoDir, ["diff", "--name-only", "--no-relative", "--no-renames", "--ignore-submodules=none", "-z", mb.stdout.trim(), branch]);
  if (changed.status !== 0) return false;
  const paths = changed.stdout.split("\0").filter((p) => p.length > 0);
  if (paths.length === 0) return true;
  // Read from the repository's top, whichever folder of it the project is.
  const literal = paths.map((p) => `:(top,literal)${p}`);
  const sameAt = (commit: string) => git(client, repoDir, ["diff", "--quiet", "--no-relative", "--ignore-submodules=none", commit, branch, "--", ...literal]);
  const same = await sameAt(baseRef);
  if (same.status === 0) return true;
  if (same.status !== 1) return false;
  // The base changed these files again after taking the branch's change:
  // that change may still be one of its commits, as a squash merge makes it.
  const own = await git(client, repoDir, ["diff", ...PATCH_OPTIONS, mb.stdout.trim(), branch], { maxBuffer: PATCH_MAX_BYTES });
  if (own.status !== 0 || !own.stdout) return false;
  const [ownPatch] = await patchIds(client, repoDir, own.stdout);
  if (!ownPatch) return false;
  const log = await git(client, repoDir, [
    "log", "-p", ...PATCH_OPTIONS, "--no-merges", "--format=commit %H", `${mb.stdout.trim()}..${baseRef}`, "--", ...literal
  ], { maxBuffer: PATCH_MAX_BYTES });
  if (log.status !== 0 || !log.stdout) return false;
  // A patch id leaves out where in a file the change is: the same edit to
  // the other of two alike blocks has the same one. It only picks the
  // commits to look at; one whose files are then, every one, the branch's
  // is the proof, as the squash commit's are.
  for (const patch of await patchIds(client, repoDir, log.stdout)) {
    if (patch.id === ownPatch.id && (await sameAt(patch.commit)).status === 0) return true;
  }
  return false;
}

/** `git patch-id` of each patch in this text, in order: verbatim, as
 *  whitespace can be what a change does (an indent in Python). A git older
 *  than 2.40 has no --verbatim: it fails, and nothing is shown merged. */
async function patchIds(client: GitClient, repoDir: string, patches: string): Promise<Array<{ id: string; commit: string }>> {
  const r = await git(client, repoDir, ["patch-id", "--verbatim"], { input: patches });
  if (r.status !== 0) return [];
  return r.stdout.split("\n").flatMap((line) => {
    const [id, commit] = line.split(" ");
    return id && commit ? [{ id, commit }] : [];
  });
}
