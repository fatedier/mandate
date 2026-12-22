import type { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveDataDir } from "../fs/data-dir.js";
import { personalAgentDir, personalAgentScratchDir, resourcesRoot, segment, threadsResourcesRoot } from "../fs/resources.js";
import { logError } from "../logger.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DETACHED_PREFIX = ".mandate-sweep-";
const MAX_GIT_POINTER_BYTES = 8192;

/** Default retention window for top-level entries inside a thread's or the
 *  personal agent's `scratch/` directory. */
export const SCRATCH_RETENTION_DAYS = 7;

export interface StaleScratchEntry {
  /** Absolute path to a stale top-level entry inside `scratch/`, or an
   *  orphaned thread's `scratch/` (or detached tombstone) directory. */
  path: string;
  /** Segmented thread folder name owning this scratch dir, or null for the
   *  personal agent's `scratch/` dir. */
  threadSegment: string | null;
  /** True when the path is an orphaned thread's `scratch/` directory (or its
   *  detached `.mandate-sweep-*` sibling) whose thread row no longer exists in
   *  `agent_threads`. */
  orphanedThreadDir: boolean;
}

export interface StaleScratchWork {
  entries: StaleScratchEntry[];
}

export interface ScratchSweepInput {
  db: Database;
  dataDir?: string;
  now: Date;
  maxAgeDays?: number;
  /** Static list of thread ids currently busy (passed into the retention worker). */
  busyThreadIds?: readonly string[];
  /** Live getter for thread ids with in-flight runtime work (e.g. executing
   *  command monitors), sampled on every pre-delete re-check on the server. */
  getBusyThreadIds?: () => readonly string[];
}

interface BusyActivitySnapshot {
  busySegments: Set<string>;
  personalBusy: boolean;
  /** O(1)/O(log N) monotonic watermark across wakes, background tasks, and
   *  command monitor runs so any work that started and finished during async
   *  traversal is detected without scanning history tables. */
  watermark: string;
}

function collectExtraBusy(input: Pick<ScratchSweepInput, "busyThreadIds" | "getBusyThreadIds">): string[] {
  const out: string[] = [];
  if (input.busyThreadIds) out.push(...input.busyThreadIds);
  if (input.getBusyThreadIds) out.push(...input.getBusyThreadIds());
  return out;
}

/**
 * Bounded O(active) + O(log N) activity check using partial indexes and
 * persisted sequence counters — never scans `agent_wakes`, `background_tasks`,
 * or `agent_monitor_runs` history.
 */
function readBusyActivity(
  db: Database,
  extraBusy: readonly string[]
): BusyActivitySnapshot {
  const busyRawIds = new Set<string>();

  // Partial index `idx_agent_wakes_running`
  for (const row of db.prepare("select thread_id from agent_wakes where status = 'running'").all() as Array<{ thread_id: string }>) {
    busyRawIds.add(row.thread_id);
  }
  // Partial index `idx_background_tasks_open` (no DISTINCT so SQLite never picks full-table `idx_background_tasks_parent`)
  for (const row of db.prepare("select parent_thread_id from background_tasks where status in ('queued', 'running')").all() as Array<{ parent_thread_id: string }>) {
    busyRawIds.add(row.parent_thread_id);
  }
  // Partial index `idx_agent_monitors_due` (unfired scheduled command monitors)
  for (const row of db.prepare("select thread_id from agent_monitors where fired_result is null").all() as Array<{ thread_id: string }>) {
    busyRawIds.add(row.thread_id);
  }
  for (const id of extraBusy) busyRawIds.add(id);

  const busySegments = new Set<string>();
  for (const id of busyRawIds) busySegments.add(segment(id));

  // Side chats share the personal agent's working directory and `scratch/`.
  // Include archived rows too: stopping a side chat archives it before its
  // wake or background tasks finish winding down. Only query when at least
  // one thread is active (PRIMARY KEY lookup per active id).
  let personalBusy = false;
  if (busyRawIds.size > 0) {
    const hit = db
      .prepare(
        "select 1 as found from agent_threads where id in (select value from json_each(?)) and scope in ('personal', 'side_chat') limit 1"
      )
      .get(JSON.stringify([...busyRawIds])) as { found: number } | null;
    personalBusy = hit !== null;
  }

  // O(log N) rightmost-leaf reads + O(1) single-row counter (no full scans).
  const wakeRowid = (db.prepare("select coalesce(max(rowid), 0) as r from agent_wakes").get() as { r: number }).r;
  const taskSeq = (db.prepare("select coalesce(n, 0) as n from background_task_seq where id = 1").get() as { n: number } | null)?.n ?? 0;
  const monitorRunId = (db.prepare("select coalesce(max(id), 0) as m from agent_monitor_runs").get() as { m: number }).m;
  const watermark = `${wakeRowid}:${taskSeq}:${monitorRunId}`;

  return { busySegments, personalBusy, watermark };
}

function readExistingThreadSegments(db: Database): Set<string> {
  return new Set(
    (db.prepare("select id from agent_threads").all() as Array<{ id: string }>).map((r) => segment(r.id))
  );
}

function threadExistsForSegment(db: Database, seg: string): boolean {
  // Fast path: almost all thread ids equal their segment (PRIMARY KEY seek).
  const exact = db.prepare("select 1 as found from agent_threads where id = ?").get(seg) as { found: number } | null;
  if (exact !== null) return true;
  return readExistingThreadSegments(db).has(seg);
}

function isRealDirectorySync(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function isRealDirectoryAsync(dir: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(dir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function scratchAncestorChain(entry: StaleScratchEntry, dataDir: string): string[] {
  const resRoot = resourcesRoot(dataDir);
  if (entry.threadSegment === null) {
    return [
      resRoot,
      path.join(resRoot, "global"),
      personalAgentDir(dataDir),
      personalAgentScratchDir(dataDir)
    ];
  }
  const threadsRoot = threadsResourcesRoot(dataDir);
  const threadDir = path.join(threadsRoot, entry.threadSegment);
  if (entry.orphanedThreadDir) {
    return [resRoot, threadsRoot, threadDir, path.resolve(entry.path)];
  }
  return [resRoot, threadsRoot, threadDir, path.join(threadDir, "scratch")];
}

function areAllRealDirectoriesSync(dirs: readonly string[]): boolean {
  for (const dir of dirs) {
    if (!isRealDirectorySync(dir)) return false;
  }
  return true;
}

function verifyScratchAncestorsSync(entry: StaleScratchEntry, dataDir: string): boolean {
  if (!isInsideScratchPath(entry, dataDir)) return false;
  return areAllRealDirectoriesSync(scratchAncestorChain(entry, dataDir));
}

async function verifyScratchAncestorsAsync(entry: StaleScratchEntry, dataDir: string): Promise<boolean> {
  if (!isInsideScratchPath(entry, dataDir)) return false;
  for (const dir of scratchAncestorChain(entry, dataDir)) {
    if (!(await isRealDirectoryAsync(dir))) return false;
  }
  return true;
}

/**
 * Latest mtime across `entryPath` and (when it is a real directory) all of its
 * non-symlink descendants. Short-circuits as soon as any node is at or newer
 * than `cutoffMs` so active recent trees are skipped quickly.
 *
 * Returns `null` if `entryPath` vanished (`ENOENT`), or `Infinity` if an
 * unexpected read error prevents proving the subtree is stale.
 */
function latestMtimeSync(entryPath: string, cutoffMs: number): number | null {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(entryPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    logError("scratch retention", err, `could not stat ${entryPath}`);
    return Number.POSITIVE_INFINITY;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return rootStat.mtimeMs;

  let latest = rootStat.mtimeMs;
  if (latest >= cutoffMs) return latest;

  const stack: string[] = [entryPath];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      logError("scratch retention", err, `could not read ${dir}`);
      return Number.POSITIVE_INFINITY;
    }
    for (const child of children) {
      const childPath = path.join(dir, child.name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(childPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        logError("scratch retention", err, `could not stat ${childPath}`);
        return Number.POSITIVE_INFINITY;
      }
      if (st.mtimeMs > latest) latest = st.mtimeMs;
      if (latest >= cutoffMs) return latest;
      if (!st.isSymbolicLink() && st.isDirectory()) stack.push(childPath);
    }
  }
  return latest;
}

async function latestMtimeAsync(entryPath: string, cutoffMs: number): Promise<number | null> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(entryPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    logError("scratch retention", err, `could not stat ${entryPath}`);
    return Number.POSITIVE_INFINITY;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return rootStat.mtimeMs;

  let latest = rootStat.mtimeMs;
  if (latest >= cutoffMs) return latest;

  const stack: string[] = [entryPath];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let children: fs.Dirent[];
    try {
      children = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      logError("scratch retention", err, `could not read ${dir}`);
      return Number.POSITIVE_INFINITY;
    }
    for (const child of children) {
      const childPath = path.join(dir, child.name);
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(childPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        logError("scratch retention", err, `could not stat ${childPath}`);
        return Number.POSITIVE_INFINITY;
      }
      if (st.mtimeMs > latest) latest = st.mtimeMs;
      if (latest >= cutoffMs) return latest;
      if (!st.isSymbolicLink() && st.isDirectory()) stack.push(childPath);
    }
  }
  return latest;
}

function collectStaleTopLevelEntries(
  scratchDir: string,
  threadSegment: string | null,
  cutoffMs: number,
  out: StaleScratchEntry[]
): void {
  if (!isRealDirectorySync(scratchDir)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(scratchDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logError("scratch retention", err, `could not read ${scratchDir}`);
    }
    return;
  }
  for (const entry of entries) {
    const entryPath = path.join(scratchDir, entry.name);
    // Always verify freshness (including for any `.mandate-sweep-*` left after
    // a crash or failed restore) so fresh content is never unconditionally deleted.
    const latest = latestMtimeSync(entryPath, cutoffMs);
    if (latest !== null && latest < cutoffMs) {
      out.push({ path: entryPath, threadSegment, orphanedThreadDir: false });
    }
  }
}

/**
 * Finds stale top-level entries inside thread and personal-agent `scratch/`
 * directories without modifying the filesystem (runs in the retention worker
 * off the main thread).
 *
 * Rules:
 * - Never follows symlinks (neither ancestor directories nor entries).
 * - Skips any thread (or the personal agent / side chats) with a running wake,
 *   queued/running background task, or active command monitor.
 * - An existing thread's top-level `scratch/` entry is stale only when every
 *   file/folder inside its subtree has `mtime < now - maxAgeDays`.
 * - For a thread folder whose row no longer exists in `agent_threads`, marks
 *   both `scratch/` and any interrupted `.mandate-sweep-*` tombstone directory
 *   for removal.
 */
export function findStaleScratchEntries(input: ScratchSweepInput): StaleScratchWork {
  const dataDir = input.dataDir ?? resolveDataDir();
  const cutoffMs = input.now.getTime() - (input.maxAgeDays ?? SCRATCH_RETENTION_DAYS) * DAY_MS;
  const activity = readBusyActivity(input.db, collectExtraBusy(input));
  const existingSegments = readExistingThreadSegments(input.db);
  const entries: StaleScratchEntry[] = [];

  const resRoot = resourcesRoot(dataDir);
  if (!isRealDirectorySync(resRoot)) return { entries };

  const threadsRoot = threadsResourcesRoot(dataDir);
  if (isRealDirectorySync(threadsRoot)) {
    let threadFolders: fs.Dirent[];
    try {
      threadFolders = fs.readdirSync(threadsRoot, { withFileTypes: true });
    } catch (err) {
      threadFolders = [];
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logError("scratch retention", err, `could not read ${threadsRoot}`);
      }
    }
    for (const folder of threadFolders) {
      if (folder.isSymbolicLink() || !folder.isDirectory()) continue;
      const seg = folder.name;
      if (activity.busySegments.has(seg)) continue;
      const threadDir = path.join(threadsRoot, seg);
      if (!existingSegments.has(seg)) {
        let children: fs.Dirent[];
        try {
          children = fs.readdirSync(threadDir, { withFileTypes: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            logError("scratch retention", err, `could not read ${threadDir}`);
          }
          continue;
        }
        for (const child of children) {
          if (child.name !== "scratch" && !child.name.startsWith(DETACHED_PREFIX)) continue;
          const candidate = path.join(threadDir, child.name);
          if (isRealDirectorySync(candidate)) {
            entries.push({ path: candidate, threadSegment: seg, orphanedThreadDir: true });
          }
        }
        continue;
      }
      const scratchDir = path.join(threadDir, "scratch");
      if (!isRealDirectorySync(scratchDir)) continue;
      collectStaleTopLevelEntries(scratchDir, seg, cutoffMs, entries);
    }
  }

  if (!activity.personalBusy) {
    const personalChain = [resRoot, path.join(resRoot, "global"), personalAgentDir(dataDir), personalAgentScratchDir(dataDir)];
    if (areAllRealDirectoriesSync(personalChain)) {
      collectStaleTopLevelEntries(personalAgentScratchDir(dataDir), null, cutoffMs, entries);
    }
  }

  return { entries };
}

function isInsideScratchPath(entry: StaleScratchEntry, dataDir: string): boolean {
  const resolved = path.resolve(entry.path);
  if (entry.threadSegment === null) {
    if (entry.orphanedThreadDir) return false;
    const base = path.resolve(personalAgentScratchDir(dataDir));
    return path.dirname(resolved) === base && resolved !== base;
  }
  const threadDir = path.resolve(path.join(threadsResourcesRoot(dataDir), entry.threadSegment));
  if (entry.orphanedThreadDir) {
    const base = path.basename(resolved);
    return path.dirname(resolved) === threadDir && (base === "scratch" || base.startsWith(DETACHED_PREFIX));
  }
  const threadScratch = path.join(threadDir, "scratch");
  return path.dirname(resolved) === threadScratch && resolved !== threadScratch;
}

function isEntryBlockedByActivity(
  db: Database,
  entry: StaleScratchEntry,
  activity: BusyActivitySnapshot
): boolean {
  if (entry.threadSegment === null) return activity.personalBusy;
  if (activity.busySegments.has(entry.threadSegment)) return true;
  if (entry.orphanedThreadDir && threadExistsForSegment(db, entry.threadSegment)) return true;
  return false;
}

/** Makes read-only files/directories (e.g. Go module caches) writable before
 *  deletion without ever following symlinks. */
async function makeSubtreeWritable(rootPath: string): Promise<void> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(rootPath);
  } catch {
    return;
  }
  if (rootStat.isSymbolicLink()) return;
  if (!rootStat.isDirectory()) {
    try { await fs.promises.chmod(rootPath, rootStat.mode | 0o600); } catch { /* best-effort */ }
    return;
  }

  const stack: string[] = [rootPath];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    try {
      const st = await fs.promises.lstat(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      await fs.promises.chmod(dir, st.mode | 0o700);
    } catch {
      continue;
    }
    let children: fs.Dirent[];
    try {
      children = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      const childPath = path.join(dir, child.name);
      try {
        const st = await fs.promises.lstat(childPath);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(childPath);
        } else {
          await fs.promises.chmod(childPath, st.mode | 0o600);
        }
      } catch {
        // best-effort
      }
    }
  }
}

async function readSmallRegularFile(filePath: string): Promise<string | null> {
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_GIT_POINTER_BYTES) return null;
    return await fs.promises.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

interface LinkedWorktreeAdminEntry {
  adminDir: string;
  recordedDotGit: string;
}

/**
 * Finds the specific per-worktree admin directories (`<commonGitDir>/worktrees/<name>`)
 * belonging to any linked git worktrees inside `detachedPath` (including nested
 * worktrees from other repositories). Only entries whose `<adminDir>/gitdir`
 * back-pointer matches the scratch path being removed are returned so forged
 * `.git` files or unrelated/moved worktrees in the same repository are never touched.
 */
async function collectLinkedWorktreeAdminEntriesAsync(
  detachedPath: string,
  entry: StaleScratchEntry,
  alreadyDetached: boolean
): Promise<LinkedWorktreeAdminEntry[]> {
  // For an already-detached `.mandate-sweep-*` retry, the original entry name
  // is no longer known; skip admin pruning rather than matching a broader prefix
  // that could hit a copied snapshot or moved checkout's metadata.
  if (alreadyDetached) return [];
  let realOrigParent: string;
  try {
    realOrigParent = await fs.promises.realpath(path.dirname(entry.path));
  } catch {
    return [];
  }
  const realOrigEntry = path.join(realOrigParent, path.basename(entry.path));

  const found = new Map<string, string>();
  const stack: string[] = [detachedPath];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const dotGitPath = path.join(dir, ".git");
    let dotGitStat: fs.Stats | null = null;
    try {
      dotGitStat = await fs.promises.lstat(dotGitPath);
    } catch {
      dotGitStat = null;
    }

    if (dotGitStat && !dotGitStat.isSymbolicLink() && dotGitStat.isFile()) {
      const content = await readSmallRegularFile(dotGitPath);
      const match = content?.match(/^gitdir:\s*(.+)$/m);
      if (match?.[1]) {
        const rel = path.relative(detachedPath, dir);
        const realOrigDir = rel ? path.join(realOrigEntry, rel) : realOrigEntry;
        const lexicalOrigDir = rel ? path.join(path.resolve(entry.path), rel) : path.resolve(entry.path);
        const adminDir = path.resolve(realOrigDir, match[1].trim());
        if (
          path.basename(path.dirname(adminDir)) === "worktrees"
          && await isRealDirectoryAsync(adminDir)
        ) {
          let realAdminDir: string | null = null;
          try {
            realAdminDir = await fs.promises.realpath(adminDir);
          } catch {
            realAdminDir = null;
          }
          if (realAdminDir && path.basename(path.dirname(realAdminDir)) === "worktrees") {
            const recordedRaw = (await readSmallRegularFile(path.join(realAdminDir, "gitdir")))?.trim();
            const commondirRaw = (await readSmallRegularFile(path.join(realAdminDir, "commondir")))?.trim();
            if (recordedRaw && commondirRaw) {
              const recordedDotGit = path.resolve(realAdminDir, recordedRaw);
              const expectedRealDotGit = path.join(realOrigDir, ".git");
              const expectedLexicalDotGit = path.join(lexicalOrigDir, ".git");
              if (recordedDotGit === expectedRealDotGit || recordedDotGit === expectedLexicalDotGit) {
                const commonGitDir = path.resolve(realAdminDir, commondirRaw);
                if (await isRealDirectoryAsync(commonGitDir)) {
                  let realCommonGitDir: string | null = null;
                  try {
                    realCommonGitDir = await fs.promises.realpath(commonGitDir);
                  } catch {
                    realCommonGitDir = null;
                  }
                  if (
                    realCommonGitDir
                    && path.dirname(realAdminDir) === path.join(realCommonGitDir, "worktrees")
                  ) {
                    found.set(realAdminDir, recordedDotGit);
                  }
                }
              }
            }
          }
        }
      }
      // Continue traversing children below a linked worktree root so nested
      // linked worktrees from other repositories are discovered too.
    }

    let children: fs.Dirent[];
    try {
      children = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (child.name === ".git" || child.isSymbolicLink() || !child.isDirectory()) continue;
      stack.push(path.join(dir, child.name));
    }
  }

  return [...found.entries()].map(([adminDir, recordedDotGit]) => ({ adminDir, recordedDotGit }));
}

/**
 * Removes ONLY the verified per-worktree admin directory (`<commonGitDir>/worktrees/<name>`)
 * for a scratch worktree we just deleted, leaving every other worktree in that
 * repository (moved, recovered, or active) untouched.
 */
async function removePrunableWorktreeAdminDir(entry: LinkedWorktreeAdminEntry): Promise<void> {
  if (path.basename(path.dirname(entry.adminDir)) !== "worktrees") return;
  if (!(await isRealDirectoryAsync(entry.adminDir))) return;

  // Respect `git worktree lock`.
  try {
    await fs.promises.lstat(path.join(entry.adminDir, "locked"));
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
  }

  // Preserve worktree admin directories with embedded submodule repositories
  // (`modules/`), which may hold object stores or linked worktrees used outside scratch.
  try {
    await fs.promises.lstat(path.join(entry.adminDir, "modules"));
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
  }

  // Re-verify the admin entry still points to our deleted path and that path is gone.
  const currentRaw = (await readSmallRegularFile(path.join(entry.adminDir, "gitdir")))?.trim();
  if (!currentRaw) return;
  if (path.resolve(entry.adminDir, currentRaw) !== entry.recordedDotGit) return;
  try {
    await fs.promises.lstat(entry.recordedDotGit);
    // A checkout was recreated at the original path: keep its metadata.
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
  }

  await removeDetachedTree(entry.adminDir);
  // Best-effort remove `<commonGitDir>/worktrees` if now empty, matching `git worktree prune`.
  try { await fs.promises.rmdir(path.dirname(entry.adminDir)); } catch { /* keep if non-empty */ }
}

async function removeDetachedTree(detachedPath: string): Promise<void> {
  try {
    await fs.promises.rm(detachedPath, { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A read-only tree (0555 dirs, e.g. Go module caches or frozen snapshots)
    // fails with EACCES/EPERM under Node, but Bun's recursive rm reports
    // ENOTEMPTY once a read-only subdirectory sits beside files it could not unlink.
    if (code !== "EACCES" && code !== "EPERM" && code !== "ENOTEMPTY") throw err;
    await makeSubtreeWritable(detachedPath);
    await fs.promises.rm(detachedPath, { recursive: true, force: true });
  }
}

/** Restores a detached directory whose post-detach freshness recheck found
 *  fresh content. If another writer already recreated `originalPath`, renames
 *  to a non-sweep sibling name so future sweeps preserve it normally. */
function restoreFreshDetachedDir(detachedPath: string, originalPath: string): void {
  try {
    if (!fs.existsSync(originalPath)) {
      fs.renameSync(detachedPath, originalPath);
      return;
    }
    const base = path.basename(originalPath);
    const parent = path.dirname(originalPath);
    const recovered = path.join(parent, `${base}-recovered-${crypto.randomBytes(4).toString("hex")}`);
    fs.renameSync(detachedPath, recovered);
  } catch (restoreErr) {
    logError("scratch retention", restoreErr, `could not restore ${originalPath}`);
  }
}

/**
 * Removes stale scratch entries found by `findStaleScratchEntries`, re-checking
 * ancestor real-directory identity, thread/task/monitor/side-chat liveness,
 * O(1)/O(log N) activity watermarks, and subtree freshness with no async yield
 * between final validation and atomic detach/unlink (`unlinkSync` for
 * files/symlinks; `renameSync`, post-detach subtree freshness recheck, then
 * async `rm` for directories).
 */
export async function removeStaleScratchEntries(
  input: ScratchSweepInput & {
    shouldStop?: () => boolean;
    /** Test hook invoked right after async mtime traversal and before the final atomic check+detach. */
    onBeforeDelete?: (entry: StaleScratchEntry) => void | Promise<void>;
    /** Test hook invoked right after a directory is detached and before its post-detach freshness check. */
    onAfterDetach?: (entry: StaleScratchEntry, detachedPath: string) => void | Promise<void>;
  },
  found: StaleScratchWork
): Promise<{ deleted: number }> {
  if (found.entries.length === 0) return { deleted: 0 };
  const dataDir = input.dataDir ?? resolveDataDir();
  const cutoffMs = input.now.getTime() - (input.maxAgeDays ?? SCRATCH_RETENTION_DAYS) * DAY_MS;
  const adminEntriesToPrune = new Map<string, LinkedWorktreeAdminEntry>();
  let deleted = 0;

  for (const entry of found.entries) {
    if (input.shouldStop?.()) break;
    if (!(await verifyScratchAncestorsAsync(entry, dataDir))) continue;
    const beforeActivity = readBusyActivity(input.db, collectExtraBusy(input));
    if (isEntryBlockedByActivity(input.db, entry, beforeActivity)) continue;

    const alreadyDetached = path.basename(entry.path).startsWith(DETACHED_PREFIX);
    try {
      if (!entry.orphanedThreadDir) {
        const latest = await latestMtimeAsync(entry.path, cutoffMs);
        if (latest === null || latest >= cutoffMs) continue;
      }

      await input.onBeforeDelete?.(entry);

      // Final synchronous critical section: zero awaits between verifying
      // shutdown, symlink-free ancestors, live/intervening activity, and entry
      // freshness and detaching/unlinking the entry from its live path.
      if (input.shouldStop?.()) break;
      if (!verifyScratchAncestorsSync(entry, dataDir)) continue;
      const afterActivity = readBusyActivity(input.db, collectExtraBusy(input));
      if (isEntryBlockedByActivity(input.db, entry, afterActivity)) continue;
      // If any wake, background task, or monitor run landed during traversal,
      // skip this entry until the next sweep rather than racing its writes.
      if (!entry.orphanedThreadDir && afterActivity.watermark !== beforeActivity.watermark) continue;

      let st: fs.Stats;
      try {
        st = fs.lstatSync(entry.path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }

      if (!entry.orphanedThreadDir && st.mtimeMs >= cutoffMs) continue;

      if (st.isSymbolicLink() || !st.isDirectory()) {
        try {
          fs.unlinkSync(entry.path);
          deleted += 1;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        continue;
      }

      // Directory: atomically rename to a detached sibling in the same tick
      // so no wake starting afterward can observe it, then re-verify nested
      // mtimes before removing recursively off the event loop.
      const detachedPath = alreadyDetached
        ? entry.path
        : path.join(path.dirname(entry.path), `${DETACHED_PREFIX}${crypto.randomBytes(6).toString("hex")}`);
      if (!alreadyDetached) {
        try {
          fs.renameSync(entry.path, detachedPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw err;
        }
      }

      await input.onAfterDetach?.(entry, detachedPath);

      if (!entry.orphanedThreadDir) {
        const postDetachLatest = await latestMtimeAsync(detachedPath, cutoffMs);
        if (postDetachLatest === null) continue;
        if (postDetachLatest >= cutoffMs) {
          if (!alreadyDetached) restoreFreshDetachedDir(detachedPath, entry.path);
          continue;
        }
      }

      const linkedAdmins = await collectLinkedWorktreeAdminEntriesAsync(detachedPath, entry, alreadyDetached);
      await removeDetachedTree(detachedPath);
      deleted += 1;
      for (const admin of linkedAdmins) adminEntriesToPrune.set(admin.adminDir, admin);

      if (entry.orphanedThreadDir) {
        // Best-effort remove the parent thread resource dir if now empty.
        try { await fs.promises.rmdir(path.dirname(entry.path)); } catch { /* keep if non-empty */ }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logError("scratch retention", err, `could not delete ${entry.path}`);
      }
    }
  }

  for (const adminEntry of adminEntriesToPrune.values()) {
    if (input.shouldStop?.()) break;
    try {
      await removePrunableWorktreeAdminDir(adminEntry);
    } catch (err) {
      logError("scratch retention", err, `could not prune worktree metadata ${adminEntry.adminDir}`);
    }
  }

  return { deleted };
}
