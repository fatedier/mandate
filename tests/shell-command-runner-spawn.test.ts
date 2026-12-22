import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type ShellProcess } from "../src/server/platform/process/shell-command-runner.js";
import { onCleanup } from "./helpers/cleanup.js";
import { testShellRunner } from "./helpers/shell-runner.js";
// The runner's long-lived handle: a process handed over to whoever keeps it
// (a background command), started by spawn or moved at a foreground call's
// timeout.

// Every directory the file makes, removed after its last test: a stopped
// login shell may still be writing its snapshot when a test ends.
const root = mkdtempSync(path.join(os.tmpdir(), "runner-spawn-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = mkdtempSync(path.join(root, "home-"));
const runner = testShellRunner(home);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
test("output that came before anyone listened is held for the first listener", async () => {
  const proc = (await runner.spawn("printf 'early'", { cwd: "/tmp" }))!;
  await proc.exited;
  let out = "";
  proc.onOutput((c) => { out += c.toString(); });
  expect(out).toBe("early");
});

test("a moved command is no longer the call's to stop: an abort after the move kills nothing", async () => {
  const stop = new AbortController();
  let handed: ShellProcess | null = null;
  await runner.run("sleep 0.6; exit 4", { cwd: "/tmp", timeoutMs: 200, signal: stop.signal, detachAtTimeout: (proc) => { handed = proc; } });
  stop.abort();
  expect(await handed!.exited).toEqual({ code: 4, signal: null });
});

test("a foreground call whose shell has exited signals the group only at its timeout too", async () => {
  // Any signal to a pid alone (others' late SIGKILLs go to their groups).
  const sent: Array<number> = [];
  const kill = process.kill.bind(process);
  onCleanup(() => { process.kill = kill; });
  process.kill = ((pid: number, signal?: string | number) => { if (pid > 0 && signal !== 0) sent.push(pid); return kill(pid, signal); }) as typeof process.kill;
  const result = await runner.run("perl -e 'setpgrp(0,0); sleep 20' & echo $!; exit 0", { cwd: "/tmp", timeoutMs: 400 });
  process.kill = kill;
  const grandchild = Number(result.stdout.trim());
  onCleanup(() => { if (alive(grandchild)) process.kill(grandchild, "SIGKILL"); });
  expect(result.timedOut).toBe(true);
  expect(result.exitCode).toBe(0);
  expect(sent).toStrictEqual([]);
});

// A stop and the login environment, which is read once, on first use.
test("shell command runner: a stop while the login environment is first read, or before, does not wait for it", async () => {
  const home = mkdtempSync(path.join(root, "slow-rc-"));
  writeFileSync(path.join(home, ".bashrc"), "sleep 2\n");
  const fresh = () => testShellRunner(home, { snapshotDir: mkdtempSync(path.join(root, "slow-snap-")) });
  const already = new AbortController();
  already.abort();
  const before = Date.now();
  expect(await fresh().run("true", { cwd: "/tmp", timeoutMs: 5_000, signal: already.signal })).toMatchObject({ stopped: true, exitCode: -1 });
  const stop = new AbortController();
  const running = fresh().run("true", { cwd: "/tmp", timeoutMs: 5_000, signal: stop.signal });
  setTimeout(() => stop.abort(), 100);
  expect(await running).toMatchObject({ stopped: true, exitCode: -1 });
  expect(Date.now() - before).toBeLessThan(1_500);
});
