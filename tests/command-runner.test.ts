import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { asyncCommandRunFrom, commandDidNotAnswer } from "../src/server/platform/process/command-runner.js";

const logged: string[] = [];
const realError = console.error;
afterEach(() => { console.error = realError; logged.length = 0; });
function captureLog() {
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
}

// The async run: the command runs while the server goes on, and answers with
// its output, its exit code or signal, or the error that kept it from
// starting. A fake child stands in for the process: tests run no binaries.

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: string[] = [];
  kill(signal: string) { this.signals.push(signal); return true; }
  /** Exits without its streams ending: a descendant still holds them. */
  exitHeld(code: number | null, signal: string | null) { this.emit("exit", code, signal); }
  /** Writes, then ends both streams and closes with `code`/`signal`. */
  async finish(code: number | null, signal: string | null, out = "", err = "") {
    if (out) this.stdout.write(out);
    if (err) this.stderr.write(err);
    this.stdout.end();
    this.stderr.end();
    await new Promise((resolve) => setTimeout(resolve, 0));
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}
function fakeSpawn(seen: unknown[] = []) {
  const children: FakeChild[] = [];
  const spawnChild = ((command: string, args: string[], options: unknown) => {
    seen.push({ command, args, options });
    const child = new FakeChild();
    children.push(child);
    return child;
  }) as never;
  return { spawnChild, children, seen };
}
test("the async run answers with the output, an exit code, a signal, a missing binary", async () => {
  captureLog();
  const f = fakeSpawn();
  const run = asyncCommandRunFrom(f.spawnChild);
  const ok = run("git", ["status"]);
  await f.children[0]!.finish(0, null, "ok\n");
  expect(await ok).toStrictEqual({ status: 0, signal: null, stdout: "ok\n", stderr: "" });
  const three = run("git", ["status"]);
  await f.children[1]!.finish(3, null, "out\n", "err\n");
  expect(await three).toStrictEqual({ status: 3, signal: null, stdout: "out\n", stderr: "err\n" });
  const killed = run("git", ["status"]);
  await f.children[2]!.finish(null, "SIGKILL");
  expect(await killed).toStrictEqual({ status: null, signal: "SIGKILL", stdout: "", stderr: "" });
  const missing = Object.assign(new Error("ENOENT: no such file or directory, posix_spawn 'git'"), { code: "ENOENT" });
  const notThere = run("git", ["status"]);
  f.children[3]!.emit("error", missing);
  await f.children[3]!.finish(-2, null);
  expect(await notThere).toStrictEqual({ status: null, signal: null, stdout: "", stderr: "", error: missing });
  expect(logged).toStrictEqual([]);
});

test("a launch that fails as spawn is called answers as a failed spawn, never a thrown error", async () => {
  const notADirectory = Object.assign(new Error("ENOTDIR: not a directory, posix_spawn 'git'"), { code: "ENOTDIR" });
  const run = asyncCommandRunFrom((() => { throw notADirectory; }) as never);
  expect(await run("git", ["status"], { cwd: "/etc/hosts" })).toStrictEqual({ status: null, signal: null, stdout: "", stderr: "", error: notADirectory });
});

test("a child that exits before its timeout, its output held open, still answers once the timeout has stopped it", async () => {
  const f = fakeSpawn();
  const run = asyncCommandRunFrom(f.spawnChild, { drainMs: 10 });
  const held = run("git", ["fetch"], { timeout: 20 });
  f.children[0]!.stdout.write("fetched\n");
  f.children[0]!.exitHeld(0, null);
  const r = await held;
  expect(r).toMatchObject({ status: null, signal: null, stdout: "fetched\n" });
  expect((r.error as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
});

test("a stopped child whose exit is never reported still answers, as a timeout, and is killed outright", async () => {
  // Seen under the full test suite's load: a git child with no exit or close
  // event at all, a second after its timeout. The call must still end: one
  // that never answers holds its request, and the project's turn, forever.
  captureLog();
  const f = fakeSpawn();
  const run = asyncCommandRunFrom(f.spawnChild, { drainMs: 10, exitWaitMs: 30 });
  const stopped = run("git", ["rev-parse", "--git-dir"], { timeout: 5 });
  f.children[0]!.stdout.write("partial\n");
  const r = await stopped;
  expect(r).toMatchObject({ status: null, stdout: "partial\n" });
  expect((r.error as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
  expect(commandDidNotAnswer(r)).toBe(true);
  expect(f.children[0]!.signals).toStrictEqual(["SIGTERM", "SIGKILL"]);
  expect(f.children[0]!.stdout.destroyed && f.children[0]!.stderr.destroyed).toBe(true);
});
