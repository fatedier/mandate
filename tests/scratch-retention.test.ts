import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  personalAgentDir,
  personalAgentScratchDir,
  threadNotesDir,
  threadResourcesDir,
  threadScratchDir
} from "../src/server/platform/fs/resources.js";
import {
  SCRATCH_RETENTION_DAYS,
  findStaleScratchEntries,
  removeStaleScratchEntries,
  type StaleScratchWork
} from "../src/server/platform/db/scratch-retention.js";
import { runRetentionAway } from "../src/server/platform/db/retention-away.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { tempDir } from "./helpers/temp.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-01T12:00:00.000Z");
const OLD = new Date(NOW.getTime() - (SCRATCH_RETENTION_DAYS + 1) * DAY_MS);
const FRESH = new Date(NOW.getTime() - 2 * DAY_MS);

function touch(target: string, at: Date): void {
  fs.utimesSync(target, at, at);
}

function writeAged(filePath: string, content: string, at: Date): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  touch(filePath, at);
}

test("sweeps stale scratch files and folders for threads and personal agent while never touching notes or sibling work folders", async () => {
  const env = freshStoresEnv("md-scratch-ret-");
  const thread = env.agentStore.createManagerThread("Nightly checks");

  const tNotes = threadNotesDir(thread.id, env.dir);
  const tScratch = threadScratchDir(thread.id, env.dir);
  const pDir = personalAgentDir(env.dir);
  const pScratch = personalAgentScratchDir(env.dir);

  // Old files in notes/ and personal agent work/ must NEVER be deleted.
  const oldNote = path.join(tNotes, "matters", "old-matter.md");
  writeAged(oldNote, "# kept", OLD);
  touch(path.dirname(oldNote), OLD);
  const oldWork = path.join(pDir, "work", "saved.txt");
  writeAged(oldWork, "kept", OLD);
  touch(path.dirname(oldWork), OLD);

  // Stale & fresh entries inside thread scratch/
  const staleFile = path.join(tScratch, "old.log");
  writeAged(staleFile, "old", OLD);
  const staleDir = path.join(tScratch, "verify-run-old");
  writeAged(path.join(staleDir, "nested", "out.txt"), "old", OLD);
  touch(path.join(staleDir, "nested"), OLD);
  touch(staleDir, OLD);

  const freshFile = path.join(tScratch, "recent.log");
  writeAged(freshFile, "fresh", FRESH);

  // Stale & fresh entries inside personal agent scratch/
  const pStale = path.join(pScratch, "tmp-dump.json");
  writeAged(pStale, "{}", OLD);
  const pFresh = path.join(pScratch, "today.json");
  writeAged(pFresh, "{}", FRESH);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path).sort()).toEqual([pStale, staleFile, staleDir].sort());

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(3);

  expect(fs.existsSync(staleFile)).toBe(false);
  expect(fs.existsSync(staleDir)).toBe(false);
  expect(fs.existsSync(pStale)).toBe(false);
  expect(fs.existsSync(freshFile)).toBe(true);
  expect(fs.existsSync(pFresh)).toBe(true);
  expect(fs.existsSync(oldNote)).toBe(true);
  expect(fs.existsSync(oldWork)).toBe(true);
  // The scratch directories themselves stay in place.
  expect(fs.existsSync(tScratch)).toBe(true);
  expect(fs.existsSync(pScratch)).toBe(true);
});

test("keeps a directory whose top-level mtime is old when any nested file is still within the retention window", async () => {
  const env = freshStoresEnv("md-scratch-subtree-");
  const thread = env.agentStore.createManagerThread("Subtree check");
  const tScratch = threadScratchDir(thread.id, env.dir);

  const dir = path.join(tScratch, "ongoing-run");
  const oldFile = path.join(dir, "a", "old.txt");
  const freshFile = path.join(dir, "b", "fresh.txt");
  writeAged(oldFile, "old", OLD);
  writeAged(freshFile, "fresh", FRESH);
  touch(path.join(dir, "a"), OLD);
  touch(path.join(dir, "b"), OLD);
  touch(dir, OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries).toHaveLength(0);
  expect(fs.existsSync(dir)).toBe(true);
});

test("never follows symlinks: an expired symlink unlinks only itself and a symlinked scratch dir is skipped", async () => {
  const env = freshStoresEnv("md-scratch-symlink-");
  const outside = tempDir("md-scratch-outside-");
  const externalTarget = path.join(outside, "precious.txt");
  writeAged(externalTarget, "do not delete", OLD);

  const thread1 = env.agentStore.createManagerThread("Symlink entry");
  const t1Scratch = threadScratchDir(thread1.id, env.dir);
  fs.mkdirSync(t1Scratch, { recursive: true });
  const linkEntry = path.join(t1Scratch, "old-link");
  fs.symlinkSync(outside, linkEntry);
  // Age the symlink itself via lutimesSync so only the link appears expired.
  fs.lutimesSync(linkEntry, OLD, OLD);

  // Thread 2 has `scratch` itself as a symlink to `outside`: must be skipped completely.
  const thread2 = env.agentStore.createManagerThread("Symlinked scratch dir");
  fs.mkdirSync(threadResourcesDir(thread2.id, env.dir), { recursive: true });
  const symlinkedScratch = threadScratchDir(thread2.id, env.dir);
  fs.symlinkSync(outside, symlinkedScratch);
  fs.lutimesSync(symlinkedScratch, OLD, OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([linkEntry]);

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(1);
  expect(fs.existsSync(linkEntry)).toBe(false);
  expect(fs.existsSync(externalTarget)).toBe(true);
  expect(fs.lstatSync(symlinkedScratch).isSymbolicLink()).toBe(true);
});

test("skips busy threads and personal agent with running wakes, and re-checks activity and mtimes before deleting", async () => {
  const env = freshStoresEnv("md-scratch-busy-");
  const busyThread = env.agentStore.createManagerThread("Busy");
  const laterBusyThread = env.agentStore.createManagerThread("Later busy");
  const touchedThread = env.agentStore.createManagerThread("Touched");
  const personal = env.agentStore.getOrCreatePersonalThread();

  const busyFile = path.join(threadScratchDir(busyThread.id, env.dir), "old.txt");
  const laterBusyFile = path.join(threadScratchDir(laterBusyThread.id, env.dir), "old.txt");
  const touchedFile = path.join(threadScratchDir(touchedThread.id, env.dir), "old.txt");
  const personalFile = path.join(personalAgentScratchDir(env.dir), "old.txt");
  writeAged(busyFile, "a", OLD);
  writeAged(laterBusyFile, "b", OLD);
  writeAged(touchedFile, "c", OLD);
  writeAged(personalFile, "d", OLD);

  // Mark busyThread and personal as running before scan.
  env.agentStore.createWake({ threadId: busyThread.id, reason: "user", triggerMessageId: null });
  env.agentStore.createWake({ threadId: personal.id, reason: "user", triggerMessageId: null });

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path).sort()).toEqual([laterBusyFile, touchedFile].sort());

  // Between scan and delete: laterBusyThread starts a wake, and touchedFile is updated.
  env.agentStore.createWake({ threadId: laterBusyThread.id, reason: "user", triggerMessageId: null });
  touch(touchedFile, FRESH);

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(0);
  expect([busyFile, laterBusyFile, touchedFile, personalFile].every((p) => fs.existsSync(p))).toBe(true);
});

test("removes orphaned thread scratch directories and cleans read-only nested files (e.g. Go module caches)", async () => {
  const env = freshStoresEnv("md-scratch-orphan-ro-");
  const liveThread = env.agentStore.createManagerThread("Go cache");

  // Orphaned thread scratch (no row in agent_threads)
  const orphanScratch = threadScratchDir("thr_gone_forever", env.dir);
  writeAged(path.join(orphanScratch, "artifact.bin"), "bin", FRESH);

  // Read-only nested tree inside live thread's scratch (simulating Go mod cache 0555/0444)
  const roRoot = path.join(threadScratchDir(liveThread.id, env.dir), "gomod-cache");
  const roSub = path.join(roRoot, "pkg", "mod");
  const roFile = path.join(roSub, "module.go");
  writeAged(roFile, "package mod", OLD);
  touch(roSub, OLD);
  touch(path.join(roRoot, "pkg"), OLD);
  touch(roRoot, OLD);
  fs.chmodSync(roFile, 0o444);
  fs.chmodSync(roSub, 0o555);
  fs.chmodSync(path.join(roRoot, "pkg"), 0o555);
  fs.chmodSync(roRoot, 0o555);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path).sort()).toEqual([orphanScratch, roRoot].sort());

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(2);
  expect(fs.existsSync(orphanScratch)).toBe(false);
  expect(fs.existsSync(threadResourcesDir("thr_gone_forever", env.dir))).toBe(false);
  expect(fs.existsSync(roRoot)).toBe(false);
});

test("integrates with runRetentionAway off the main thread and leaves disk untouched until removal runs", async () => {
  const env = freshStoresEnv("md-scratch-worker-");
  const thread = env.agentStore.createManagerThread("Worker sweep");
  const stale = path.join(threadScratchDir(thread.id, env.dir), "stale.log");
  writeAged(stale, "old", OLD);

  const outcome = await runRetentionAway({
    dbPath: env.store.db.filename,
    nowMs: NOW.getTime(),
    retention: { chatRetentionDays: 90, chatMaxTableBytes: 512 * 1024 * 1024, chatToolResultHeadChars: 2000 },
    ceiling: null,
    dataDir: env.dir,
    runningPaths: []
  }).done;

  expect("error" in outcome.scratch).toBe(false);
  const work = outcome.scratch as StaleScratchWork;
  expect(work.entries.map((e) => e.path)).toEqual([stale]);
  // Worker is strictly read-only.
  expect(fs.existsSync(stale)).toBe(true);

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, work);
  expect(deleted).toBe(1);
  expect(fs.existsSync(stale)).toBe(false);
});

test("stops mid-pass when shouldStop becomes true, leaving remaining entries untouched", async () => {
  const env = freshStoresEnv("md-scratch-stop-");
  const thread = env.agentStore.createManagerThread("Stop mid-pass");
  const a = path.join(threadScratchDir(thread.id, env.dir), "a.log");
  const b = path.join(threadScratchDir(thread.id, env.dir), "b.log");
  writeAged(a, "a", OLD);
  writeAged(b, "b", OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries).toHaveLength(2);

  let stop = false;
  let seen = 0;
  const { deleted } = await removeStaleScratchEntries(
    {
      db: env.store.db,
      dataDir: env.dir,
      now: NOW,
      shouldStop: () => stop,
      onBeforeDelete: () => {
        seen += 1;
        if (seen >= 2) stop = true;
      }
    },
    found
  );
  expect(deleted).toBe(1);
  expect([fs.existsSync(a), fs.existsSync(b)].filter(Boolean)).toHaveLength(1);
});

test("revalidates scratch ancestor directories before deletion so a symlink swap cannot delete outside scratch", async () => {
  const env = freshStoresEnv("md-scratch-ancestor-swap-");
  const outside = tempDir("md-scratch-outside-swap-");
  const victim = path.join(outside, "stale.txt");
  writeAged(victim, "external", OLD);

  const thread = env.agentStore.createManagerThread("Swap race");
  const scratchDir = threadScratchDir(thread.id, env.dir);
  const original = path.join(scratchDir, "stale.txt");
  writeAged(original, "local", OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([original]);

  // Between discovery and removal, replace `scratch/` with a symlink to `outside`.
  fs.rmSync(scratchDir, { recursive: true, force: true });
  fs.symlinkSync(outside, scratchDir);

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(0);
  expect(fs.existsSync(victim)).toBe(true);
});

test("revalidates activity after async mtime traversal so a wake starting mid-pass protects its scratch files", async () => {
  const env = freshStoresEnv("md-scratch-midpass-wake-");
  const thread = env.agentStore.createManagerThread("Midpass wake");
  const stale = path.join(threadScratchDir(thread.id, env.dir), "script.sh");
  writeAged(stale, "#!/bin/sh\necho hi\n", OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([stale]);

  const { deleted } = await removeStaleScratchEntries(
    {
      db: env.store.db,
      dataDir: env.dir,
      now: NOW,
      onBeforeDelete: () => {
        env.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
      }
    },
    found
  );
  expect(deleted).toBe(0);
  expect(fs.existsSync(stale)).toBe(true);
});

test("protects a thread's scratch while a background task is running after its parent wake finished", async () => {
  const env = freshStoresEnv("md-scratch-bgtask-");
  const thread = env.agentStore.createManagerThread("BG task");
  const stale = path.join(threadScratchDir(thread.id, env.dir), "cache.bin");
  writeAged(stale, "data", OLD);

  const tasks = new BackgroundTaskStore(env.store.db);
  const task = tasks.createCommand({
    parentThreadId: thread.id,
    title: "sleep 60",
    command: "sleep 60",
    outputPath: path.join(env.dir, "out.log"),
    pid: 12345,
    startedAt: NOW.toISOString()
  });

  // Discovery skips the thread while its background task is active.
  expect(findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }).entries).toHaveLength(0);

  // Even if the task starts between discovery and removal, removal skips it too.
  tasks.finishCommand(task.id, { status: "finished", reply: null, error: null, at: NOW.toISOString(), exitCode: 0 });
  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([stale]);

  tasks.createCommand({
    parentThreadId: thread.id,
    title: "sleep 60",
    command: "sleep 60",
    outputPath: path.join(env.dir, "out2.log"),
    pid: 12346,
    startedAt: NOW.toISOString()
  });
  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(0);
  expect(fs.existsSync(stale)).toBe(true);
});

test("protects shared personal agent scratch while a side chat wake or background task is active", async () => {
  const env = freshStoresEnv("md-scratch-sidechat-");
  env.agentStore.getOrCreatePersonalThread();
  const sideChat = env.agentStore.createSideChatThread();
  const stale = path.join(personalAgentScratchDir(env.dir), "shared.tmp");
  writeAged(stale, "shared", OLD);

  // Side chat running wake protects personal scratch even when personal thread is idle.
  const wake = env.agentStore.createWake({ threadId: sideChat.id, reason: "user", triggerMessageId: null });
  expect(findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }).entries).toHaveLength(0);

  // After wake finishes, discovery finds it, but a new side-chat wake before delete protects it again.
  env.agentStore.finishWake(wake.id, "finished");
  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([stale]);

  // Even an archived side chat (e.g. while stop() waits for its wake to finish) protects shared scratch.
  env.agentStore.archiveThread(sideChat.id);
  env.agentStore.createWake({ threadId: sideChat.id, reason: "user", triggerMessageId: null });
  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(0);
  expect(fs.existsSync(stale)).toBe(true);
});

test("keeps a scratch file rewritten right before deletion without an async check-to-unlink gap", async () => {
  const env = freshStoresEnv("md-scratch-rewrite-");
  const thread = env.agentStore.createManagerThread("Rewrite race");
  const stale = path.join(threadScratchDir(thread.id, env.dir), "report.txt");
  writeAged(stale, "old", OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([stale]);

  const { deleted } = await removeStaleScratchEntries(
    {
      db: env.store.db,
      dataDir: env.dir,
      now: NOW,
      onBeforeDelete: () => {
        fs.writeFileSync(stale, "freshly rewritten");
        touch(stale, FRESH);
      }
    },
    found
  );
  expect(deleted).toBe(0);
  expect(fs.readFileSync(stale, "utf8")).toBe("freshly rewritten");
});

test("keeps a directory when a nested file is updated between initial traversal and detach", async () => {
  const env = freshStoresEnv("md-scratch-nested-rewrite-");
  const thread = env.agentStore.createManagerThread("Nested rewrite");
  const dir = path.join(threadScratchDir(thread.id, env.dir), "verify-run");
  const nested = path.join(dir, "sub", "report.md");
  writeAged(nested, "old", OLD);
  touch(path.join(dir, "sub"), OLD);
  touch(dir, OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([dir]);

  const { deleted } = await removeStaleScratchEntries(
    {
      db: env.store.db,
      dataDir: env.dir,
      now: NOW,
      onBeforeDelete: () => {
        fs.writeFileSync(nested, "updated report");
        touch(nested, FRESH);
      }
    },
    found
  );
  expect(deleted).toBe(0);
  expect(fs.readFileSync(nested, "utf8")).toBe("updated report");
});

test("rediscovers and cleans interrupted detached orphan tombstones on a later sweep", async () => {
  const env = freshStoresEnv("md-scratch-orphan-tombstone-");
  const orphanThreadDir = threadResourcesDir("thr_crashed_orphan", env.dir);
  const tombstone = path.join(orphanThreadDir, ".mandate-sweep-abc123");
  writeAged(path.join(tombstone, "leftover.bin"), "leftover", FRESH);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries).toEqual([{ path: tombstone, threadSegment: "thr_crashed_orphan", orphanedThreadDir: true }]);

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(1);
  expect(fs.existsSync(tombstone)).toBe(false);
  expect(fs.existsSync(orphanThreadDir)).toBe(false);
});

test("preserves fresh detached content across later sweeps when another writer recreates the original directory before restore", async () => {
  const env = freshStoresEnv("md-scratch-restore-collision-");
  const thread = env.agentStore.createManagerThread("Restore collision");
  const scratchDir = threadScratchDir(thread.id, env.dir);
  const dir = path.join(scratchDir, "verify-run");
  const nested = path.join(dir, "report.md");
  writeAged(nested, "old", OLD);
  touch(dir, OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([dir]);

  const { deleted } = await removeStaleScratchEntries(
    {
      db: env.store.db,
      dataDir: env.dir,
      now: NOW,
      onBeforeDelete: () => {
        fs.writeFileSync(nested, "fresh nested report");
        touch(nested, FRESH);
      },
      onAfterDetach: () => {
        // Another writer recreates `verify-run` while the post-detach check runs.
        writeAged(path.join(dir, "new-run.txt"), "new run", FRESH);
      }
    },
    found
  );
  expect(deleted).toBe(0);

  // Recovered fresh directory survives a second full sweep untouched.
  const secondFound = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(secondFound.entries).toHaveLength(0);

  const scratchNames = fs.readdirSync(scratchDir);
  const recoveredName = scratchNames.find((n) => n.startsWith("verify-run-recovered-"));
  expect(recoveredName).toBeDefined();
  expect(fs.readFileSync(path.join(scratchDir, recoveredName!, "report.md"), "utf8")).toBe("fresh nested report");
  expect(fs.readFileSync(path.join(dir, "new-run.txt"), "utf8")).toBe("new run");
});

test("protects a thread's scratch while it has an active or in-flight command monitor", async () => {
  const env = freshStoresEnv("md-scratch-monitor-");
  const thread = env.agentStore.createManagerThread("Monitor thread");
  const stale = path.join(threadScratchDir(thread.id, env.dir), "check.sh");
  writeAged(stale, "#!/bin/sh\necho ok\n", OLD);

  // Unfired scheduled monitor row protects the thread during discovery and removal.
  const nowIso = NOW.toISOString();
  env.store.db.prepare(
    `insert into agent_monitors (id, thread_id, command, cwd, every_ms, wake_when, note, timeout_ms, created_at, timeout_at, next_run_at)
     values ('mon_1', ?, 'sh check.sh', ?, 60000, 'changed', 'watch', 3600000, ?, ?, ?)`
  ).run(thread.id, env.dir, nowIso, nowIso, nowIso);
  expect(findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }).entries).toHaveLength(0);

  // Once the monitor fires, discovery sees the stale file, but a live in-flight
  // runtime callback (`getBusyThreadIds`) still protects it during removal.
  env.store.db.prepare("update agent_monitors set fired_result = 'changed' where id = 'mon_1'").run();
  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([stale]);

  const { deleted } = await removeStaleScratchEntries(
    { db: env.store.db, dataDir: env.dir, now: NOW, getBusyThreadIds: () => [thread.id] },
    found
  );
  expect(deleted).toBe(0);
  expect(fs.existsSync(stale)).toBe(true);
});

test("uses indexed queries for activity and watermark checks with no full scans of wakes or tasks", () => {
  const env = freshStoresEnv("md-scratch-plan-");
  const planOf = (sql: string) =>
    (env.store.db.prepare(`explain query plan ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join(" | ");

  expect(planOf("select thread_id from agent_wakes where status = 'running'")).toContain("idx_agent_wakes_running");
  expect(planOf("select parent_thread_id from background_tasks where status in ('queued', 'running')")).toContain("idx_background_tasks_open");
  expect(planOf("select thread_id from agent_monitors where fired_result is null")).toContain("idx_agent_monitors_due");
  expect(planOf("select coalesce(max(rowid), 0) as r from agent_wakes")).toContain("SEARCH agent_wakes");
  expect(planOf("select coalesce(max(id), 0) as m from agent_monitor_runs")).toContain("SEARCH agent_monitor_runs");
});

function createFakeRepoAndLinkedWorktree(commonGitDir: string, worktreeName: string, worktreeDir: string, at: Date): string {
  const adminDir = path.join(commonGitDir, "worktrees", worktreeName);
  fs.mkdirSync(adminDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
  const realAdminDir = fs.realpathSync(adminDir);
  const realWorktreeDir = fs.realpathSync(worktreeDir);
  fs.writeFileSync(path.join(adminDir, "gitdir"), `${path.join(realWorktreeDir, ".git")}\n`);
  fs.writeFileSync(path.join(adminDir, "commondir"), "../..\n");
  writeAged(path.join(worktreeDir, ".git"), `gitdir: ${realAdminDir}\n`, at);
  writeAged(path.join(worktreeDir, "README.md"), "hello\n", at);
  touch(worktreeDir, at);
  return realAdminDir;
}

test("removes only the verified worktree admin entries for deleted scratch worktrees and preserves moved worktrees in the same repo", async () => {
  const env = freshStoresEnv("md-scratch-git-prune-");
  const repoCommonDir = path.join(tempDir("md-scratch-git-repo-"), ".git");
  fs.mkdirSync(path.join(repoCommonDir, "worktrees"), { recursive: true });

  const thread = env.agentStore.createManagerThread("Git scratch");
  const scratchDir = threadScratchDir(thread.id, env.dir);
  fs.mkdirSync(scratchDir, { recursive: true });

  // One top-level linked worktree and one nested linked worktree from the same repo.
  const topWt = path.join(scratchDir, "wt-top");
  const nestedParent = path.join(scratchDir, "verify-bundle");
  const nestedWt = path.join(nestedParent, "wt-nested");
  const topAdmin = createFakeRepoAndLinkedWorktree(repoCommonDir, "wt-top", topWt, OLD);
  const nestedAdmin = createFakeRepoAndLinkedWorktree(repoCommonDir, "wt-nested", nestedWt, OLD);
  touch(nestedParent, OLD);

  // Another worktree in the SAME repository whose checkout was moved away (would be
  // destroyed by repo-wide `git worktree prune`, must remain intact here).
  const movedOrig = path.join(tempDir("md-scratch-moved-wt-"), "moved-wt");
  const movedAdmin = createFakeRepoAndLinkedWorktree(repoCommonDir, "moved-wt", movedOrig, FRESH);
  fs.renameSync(movedOrig, `${movedOrig}-relocated`);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path).sort()).toEqual([nestedParent, topWt].sort());

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(2);
  expect(fs.existsSync(topWt)).toBe(false);
  expect(fs.existsSync(nestedParent)).toBe(false);
  expect(fs.existsSync(topAdmin)).toBe(false);
  expect(fs.existsSync(nestedAdmin)).toBe(false);
  // Moved worktree's admin metadata in the same repo is preserved.
  expect(fs.existsSync(movedAdmin)).toBe(true);
});

test("prunes an inner linked worktree from a second repository nested inside an outer linked worktree", async () => {
  const env = freshStoresEnv("md-scratch-git-nested-repos-");
  const outerRepo = path.join(tempDir("md-scratch-outer-repo-"), ".git");
  const innerRepo = path.join(tempDir("md-scratch-inner-repo-"), ".git");

  const thread = env.agentStore.createManagerThread("Nested repos");
  const scratchDir = threadScratchDir(thread.id, env.dir);
  const outerWt = path.join(scratchDir, "outer-wt");
  const innerWt = path.join(outerWt, "vendor", "inner-wt");

  const outerAdmin = createFakeRepoAndLinkedWorktree(outerRepo, "outer-wt", outerWt, OLD);
  const innerAdmin = createFakeRepoAndLinkedWorktree(innerRepo, "inner-wt", innerWt, OLD);
  touch(path.join(outerWt, "vendor"), OLD);
  touch(outerWt, OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([outerWt]);

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(1);
  expect(fs.existsSync(outerWt)).toBe(false);
  expect(fs.existsSync(outerAdmin)).toBe(false);
  expect(fs.existsSync(innerAdmin)).toBe(false);
});

test("respects locked worktrees and ignores forged .git pointer files targeting unrelated worktrees", async () => {
  const env = freshStoresEnv("md-scratch-git-forged-");
  const repoCommonDir = path.join(tempDir("md-scratch-git-forged-repo-"), ".git");
  const externalWt = path.join(tempDir("md-scratch-ext-wt-"), "real-wt");
  const realAdminDir = createFakeRepoAndLinkedWorktree(repoCommonDir, "real-wt", externalWt, FRESH);

  const thread = env.agentStore.createManagerThread("Forged and locked");
  const scratchDir = threadScratchDir(thread.id, env.dir);

  const forgedDir = path.join(scratchDir, "forged-wt");
  writeAged(path.join(forgedDir, ".git"), `gitdir: ${realAdminDir}\n`, OLD);
  touch(forgedDir, OLD);

  const lockedWt = path.join(scratchDir, "locked-wt");
  const lockedAdmin = createFakeRepoAndLinkedWorktree(repoCommonDir, "locked-wt", lockedWt, OLD);
  fs.writeFileSync(path.join(lockedAdmin, "locked"), "keep\n");

  const submodWt = path.join(scratchDir, "submod-wt");
  const submodAdmin = createFakeRepoAndLinkedWorktree(repoCommonDir, "submod-wt", submodWt, OLD);
  fs.mkdirSync(path.join(submodAdmin, "modules", "dep"), { recursive: true });

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(3);
  expect(fs.existsSync(realAdminDir)).toBe(true);
  expect(fs.existsSync(lockedAdmin)).toBe(true);
  expect(fs.existsSync(submodAdmin)).toBe(true);
});

test("skips worktree admin pruning when retrying an already-detached tombstone so a moved checkout's metadata is never deleted", async () => {
  const env = freshStoresEnv("md-scratch-detached-copy-");
  const repoCommonDir = path.join(tempDir("md-scratch-detached-repo-"), ".git");
  const thread = env.agentStore.createManagerThread("Detached copy");
  const scratchDir = threadScratchDir(thread.id, env.dir);

  // Create a worktree under scratch/, then move it outside scratch without repairing metadata.
  const origWt = path.join(scratchDir, "orig-wt");
  const origAdmin = createFakeRepoAndLinkedWorktree(repoCommonDir, "orig-wt", origWt, FRESH);
  const movedOutside = path.join(tempDir("md-scratch-moved-out-"), "orig-wt");
  fs.renameSync(origWt, movedOutside);

  // Simulate an interrupted sweep of a copied snapshot containing a copy of `orig-wt/.git`.
  const tombstone = path.join(scratchDir, ".mandate-sweep-deadbeef");
  writeAged(path.join(tombstone, ".git"), `gitdir: ${origAdmin}\n`, OLD);
  touch(tombstone, OLD);

  const found = findStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW });
  expect(found.entries.map((e) => e.path)).toEqual([tombstone]);

  const { deleted } = await removeStaleScratchEntries({ db: env.store.db, dataDir: env.dir, now: NOW }, found);
  expect(deleted).toBe(1);
  expect(fs.existsSync(tombstone)).toBe(false);
  // Surviving moved checkout's admin directory is preserved.
  expect(fs.existsSync(origAdmin)).toBe(true);
});

test("manager, worker, and personal prompts keep manual git worktrees out of Mandate's worktrees/ folder", () => {
  const prompts = [
    fs.readFileSync("src/server/modules/agent/prompts/manager.md", "utf8"),
    fs.readFileSync("src/server/modules/agent/prompts/worker.md", "utf8"),
    fs.readFileSync("src/server/modules/personal/prompts/personal.md", "utf8")
  ];
  for (const raw of prompts) {
    const text = raw.replace(/\s+/g, " ");
    expect(text).toContain("Do not run `git worktree add` into Mandate's `worktrees/` folder");
    expect(text).toContain("`git worktree remove`");
  }
});
