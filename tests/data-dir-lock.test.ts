import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DATA_DIR_LOCK_FILE,
  isDataDirLockFor,
  isDataDirLockedByAnotherProcess,
  isDataDirLockedByCurrentProcess,
  lockDataDir
} from "../src/server/platform/fs/data-dir-lock.js";
import { MandateStore } from "../src/server/app/store.js";
import { createAppContainer } from "../src/server/app/container.js";
import { onCleanup } from "./helpers/cleanup.js";

function freshDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "md-data-dir-lock-"));
  onCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a data directory held by one server is refused to a second, and free again once the first lets go", async () => {
  const dir = freshDir();
  const first = await lockDataDir(dir, { waitMs: 0 });
  expect(first === null).toBe(false);
  expect(await lockDataDir(dir, { waitMs: 0 })).toBeNull();
  first!.release();
  const again = await lockDataDir(dir, { waitMs: 0 });
  expect(again === null).toBe(false);
  again!.release();
});

test("two data directories are held apart, and a missing one is made with 0700 permissions", async () => {
  const a = await lockDataDir(freshDir(), { waitMs: 0 });
  const missing = path.join(freshDir(), "nested", "data");
  const b = await lockDataDir(missing, { waitMs: 0 });
  expect(a === null || b === null).toBe(false);
  expect(fs.existsSync(missing)).toBe(true);
  if (process.platform !== "win32") {
    expect(fs.statSync(missing).mode & 0o777).toBe(0o700);
  }
  a!.release();
  b!.release();
});

test("a second one waits a moment: a server that is still stopping as the next starts gives way", async () => {
  const dir = freshDir();
  const leaving = await lockDataDir(dir, { waitMs: 0 });
  setTimeout(() => leaving!.release(), 150);
  const next = await lockDataDir(dir, { waitMs: 2000, pollMs: 20 });
  expect(next === null).toBe(false);
  next!.release();
});

test("one that keeps it past the wait is still refused", async () => {
  const dir = freshDir();
  const held = await lockDataDir(dir, { waitMs: 0 });
  const started = Date.now();
  expect(await lockDataDir(dir, { waitMs: 200, pollMs: 20 })).toBeNull();
  expect(Date.now() - started).toBeGreaterThanOrEqual(190);
  held!.release();
});

/** Runs the cross-process probe against `dir` in the requested mode. */
async function probe(dir: string, mode = "lock"): Promise<string> {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "helpers", "data-dir-lock-probe.ts"), dir, mode], { stdout: "pipe", stderr: "pipe" });
  const said = (await new Response(child.stdout).text()).trim();
  await child.exited;
  return said;
}

test("another process is refused while one holds the directory, and gets it once that one lets go", async () => {
  const dir = freshDir();
  const held = await lockDataDir(dir, { waitMs: 0 });
  expect(await probe(dir)).toBe("REFUSED");
  held!.release();
  expect(await probe(dir)).toBe("GOT");
}, 20_000);

// A POSIX record lock goes when the process closes any descriptor of the
// file: a read of the lock file by the server itself (an agent's read tool)
// must not let a second server in.
test("the holding process reading the lock file itself keeps the directory held", async () => {
  const dir = freshDir();
  const held = await lockDataDir(dir, { waitMs: 0 });
  fs.closeSync(fs.openSync(path.join(dir, DATA_DIR_LOCK_FILE), "r"));
  fs.readFileSync(path.join(dir, DATA_DIR_LOCK_FILE));
  expect(await probe(dir)).toBe("REFUSED");
  held!.release();
}, 20_000);

test("current-process lock tracking and handle validation reject forged, released, or mismatched locks", async () => {
  const dir = freshDir();
  const other = freshDir();
  const missing = path.join(freshDir(), "does-not-exist");

  // Probing a missing directory never creates it or a lock file.
  expect(isDataDirLockedByAnotherProcess(missing)).toBe(false);
  expect(fs.existsSync(missing)).toBe(false);

  expect(isDataDirLockedByCurrentProcess(dir)).toBe(false);
  const held = await lockDataDir(dir, { waitMs: 0 });
  expect(held).not.toBeNull();
  expect(isDataDirLockedByCurrentProcess(dir)).toBe(true);
  expect(isDataDirLockedByAnotherProcess(dir)).toBe(false);
  expect(isDataDirLockFor(held, dir)).toBe(true);
  expect(isDataDirLockFor(held, other)).toBe(false);
  // A plain object with the same shape is not a genuine lock handle.
  expect(isDataDirLockFor({ dir: held!.dir, guarded: true, release() {} }, dir)).toBe(false);

  // The holding process itself may open MandateStore on the directory.
  const store = new MandateStore(dir);
  store.db.close();

  held!.release();
  expect(isDataDirLockedByCurrentProcess(dir)).toBe(false);
  expect(isDataDirLockFor(held, dir)).toBe(false);
  // A stale unlocked server.lock does not report as locked by another process.
  expect(isDataDirLockedByAnotherProcess(dir)).toBe(false);
});

test("another process cannot open MandateStore or createAppContainer on a locked data directory", async () => {
  const dir = freshDir();
  const held = await lockDataDir(dir, { waitMs: 0 });
  expect(held).not.toBeNull();
  try {
    expect(await probe(dir, "probe-other")).toBe("LOCKED");
    const storeAttempt = await probe(dir, "open-store");
    expect(storeAttempt).toContain("REFUSED:");
    expect(storeAttempt).toContain("locked by another Mandate process");
    expect(fs.existsSync(path.join(dir, "mandate.db"))).toBe(false);

    const containerAttempt = await probe(dir, "open-container");
    expect(containerAttempt).toContain("REFUSED:");
    expect(containerAttempt).toContain("locked by another Mandate process");
    expect(fs.existsSync(path.join(dir, "mandate.db"))).toBe(false);
  } finally {
    held!.release();
  }

  // Once released, another process sees the directory as free and can open MandateStore.
  expect(await probe(dir, "probe-other")).toBe("FREE");
  expect(await probe(dir, "open-store")).toBe("OPENED");
}, 20_000);

test("createAppContainer rejects a lock belonging to another directory without touching the target", async () => {
  const target = freshDir();
  const other = freshDir();
  const prev = process.env.MANDATE_DATA_DIR;
  const wrongLock = await lockDataDir(other, { waitMs: 0 });
  process.env.MANDATE_DATA_DIR = target;
  try {
    await expect(createAppContainer({ dataDirLock: wrongLock! })).rejects.toThrow("DataDirLock");
    expect(fs.existsSync(path.join(target, "mandate.db"))).toBe(false);
    expect(fs.existsSync(path.join(target, DATA_DIR_LOCK_FILE))).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.MANDATE_DATA_DIR;
    else process.env.MANDATE_DATA_DIR = prev;
    wrongLock!.release();
  }
});
