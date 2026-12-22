import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  personalAgentScratchDir, threadResourcesDir, threadScratchDir
} from "../src/server/platform/fs/resources.js";
import {
  SCRATCH_RETENTION_DAYS, findStaleScratchEntries, removeStaleScratchEntries
} from "../src/server/platform/db/scratch-retention.js";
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
