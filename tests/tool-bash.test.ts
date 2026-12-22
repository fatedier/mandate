import { afterAll, expect, test } from "bun:test";
import { MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "../src/server/modules/agent/wake-message-adapter.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createBashTool } from "../src/server/modules/agent/tools/bash.js";
import { PERSONAL_FOREGROUND_MS } from "../src/server/modules/personal/personal-scope.js";
import { type ShellProcess } from "../src/server/platform/process/shell-command-runner.js";
import type { BackgroundTaskDto } from "../src/shared/api-contracts.js";
import { COMMAND_LIMIT_REACHED, CommandLimitReached, commandMoveRefusedMessage } from "../src/shared/command-messages.js";
import { onCleanup } from "./helpers/cleanup.js";
import { stub, toolContext, workerToolContext } from "./helpers/typed.js";
import type { ProjectRow } from "../src/server/modules/projects/projects-store.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";
import type { ShellCommandRunner } from "../src/server/platform/process/shell-command-runner.js";

// Never let unit tests route through the module-level singleton runner: it
// captures the developer's real login shell (sourcing their rc files) and
// writes a snapshot into the real data dir. Tests get an isolated runner
// with a scratch HOME and snapshot dir instead.
const isolatedHome = mkdtempSync(path.join(os.tmpdir(), "tool-bash-home-"));
afterAll(() => rmSync(isolatedHome, { recursive: true, force: true }));
const isolatedTool = createBashTool({
  runner: testShellRunner(isolatedHome)
});

const ctx = workerToolContext("/tmp", { threadId: "t", wakeId: "w" });

test("bashTool: what a stopped command started is killed even when it ignores SIGTERM and its output went elsewhere", async () => {
  const dir = tempDir("tool-bash-stubborn-");
  const pidFile = path.join(dir, "child.pid");
  const stop = new AbortController();
  const running = isolatedTool.handler(
    { command: `/bin/bash -c 'trap "" TERM; echo $$ > ${pidFile}; exec sleep 30' >/dev/null 2>&1 & wait`, timeout: 60_000 },
    { ...ctx, signal: stop.signal }
  );
  for (let i = 0; i < 100 && !(existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()); i++) await new Promise((r) => setTimeout(r, 20));
  const childPid = Number(readFileSync(pidFile, "utf8").trim());
  const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
  onCleanup(() => { if (alive()) process.kill(childPid, "SIGKILL"); });
  stop.abort();
  await expect(running).rejects.toThrow("Stopped by user.");
  for (let i = 0; i < 200 && alive(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(alive()).toBe(false);
});

// Background commands: with a command service the shell runs a command in
// the background, and moves one still running at its timeout there.

/** A runner that answers at once as the real one does at a call's timeout,
 *  the command having printed `printed` and still running: offered the
 *  hand-over (detachAtTimeout), it hands the command over; else it kills it
 *  there. How the real runner gets there is
 *  tests/shell-command-runner-spawn.test.ts's. */
function atTimeout(printed = ""): ShellCommandRunner {
  return {
    run: async (_command, options) => {
      if (options.detachAtTimeout) {
        options.detachAtTimeout({ pid: null, onOutput: () => {}, exited: new Promise(() => {}), kill: () => {} }, Buffer.from(printed));
        return { stdout: printed, stderr: "", exitCode: -1, timedOut: false, detached: true };
      }
      return { stdout: printed, stderr: `\n[bash: command timed out after ${options.timeoutMs}ms]`, exitCode: -1, timedOut: true };
    },
    spawn: async () => null
  };
}
const isolatedRunner = atTimeout();
const commandTask = (id: string, command: string): BackgroundTaskDto => ({
  id, kind: "command", parentThreadId: "t", childThreadId: null, type: "general", title: command, status: "running", stoppedBy: null, error: null,
  createdAt: "2026-10-19T09:00:00.000Z", startedAt: "2026-10-19T09:00:00.000Z", finishedAt: null, seq: 1, exitCode: null, command, outputPath: `/out/${id}.log`
});
const fakeCommands = () => {
  const started: unknown[] = [];
  const adopted: Array<{ command: string; title: string; soFar: string; startedAgoMs: number }> = [];
  return {
    started, adopted,
    api: {
      start: async (input: { parentThreadId: string; command: string; title: string; cwd: string; owner: unknown }) => { started.push(input); return commandTask("task_bg", input.command); },
      adopt: async (input: { command: string; title: string; process: ShellProcess; soFar: Buffer; startedAt?: string }) => {
        adopted.push({ command: input.command, title: input.title, soFar: input.soFar.toString(), startedAgoMs: Date.now() - Date.parse(input.startedAt ?? "") });
        input.process.kill();
        return commandTask("task_mv", input.command);
      }
    }
  };
};

test("a background command with no description is named by its command, cut to 80 characters; a worker's output belongs to its project", async () => {
  const c = fakeCommands();
  const tool = createBashTool({ runner: isolatedRunner, commands: c.api });
  const long = `echo ${"x".repeat(100)}`;
  await tool.handler({ command: long, run_in_background: true }, toolContext({ ...ctx, project: stub<ProjectRow>({ id: "proj_1" }) }));
  expect(c.started).toStrictEqual([expect.objectContaining({ title: long.slice(0, 80), owner: { kind: "project", projectId: "proj_1" } })]);
});

// Its whole output is in its file: the result keeps its task and as much of
// the output's end as leaves it within what the model is given inline, so it
// is never swapped for a preview (which would lose the task for the page).
test("a command moved with a long output so far keeps its task and the end that fits inline", async () => {
  const c = fakeCommands();
  const line = "x".repeat(90);
  const printed = Array.from({ length: 700 }, (_, i) => `${String(i).padStart(5, "0")} ${line}\n`).join("");
  const tool = createBashTool({ runner: atTimeout(printed), commands: c.api });
  const result = await tool.handler({ command: "make lint", timeout: 1500 }, ctx) as Record<string, unknown>;
  expect(result).toMatchObject({ taskId: "task_mv", status: "running" });
  expect(JSON.stringify(result).length).toBeLessThanOrEqual(MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS);
  const soFar = result.outputSoFar as string;
  expect(soFar.endsWith(`00699 ${line}`)).toBe(true);
  expect(soFar.startsWith("0")).toBe(true);
  expect(soFar.length).toBeGreaterThan(MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS - 2000);
});

test("with a fixed foreground a command moves at its end whatever timeout a call names, and a sleep is killed there", async () => {
  const c = fakeCommands();
  const tool = createBashTool({ runner: atTimeout("early\n"), commands: c.api, foregroundMs: 300 });
  const moved = await tool.handler({ command: "printf 'early\\n'; sleep 5", timeout: 600_000 }, ctx);
  expect(moved).toMatchObject({ taskId: "task_mv", status: "running", movedAfterMs: 300, outputSoFar: "early" });
  const slept = await tool.handler({ command: "sleep 5", timeout: 600_000 }, ctx);
  expect(String(slept)).toContain("[bash: command timed out after 300ms]");
});

test("the limit is the tool's error for a start; a move refused at it is stopped, and its agent told so with its output so far", async () => {
  // As the service refuses a move: it kills the process, and rejects.
  const refused = {
    start: async () => { throw new CommandLimitReached(20); },
    adopt: async (input: { process: ShellProcess }) => { input.process.kill(); throw new CommandLimitReached(20); }
  };
  const tool = createBashTool({ runner: atTimeout("started\n"), commands: refused });
  await expect(tool.handler({ command: "true", run_in_background: true }, ctx)).rejects.toThrow(COMMAND_LIMIT_REACHED);
  const result = await tool.handler({ command: "make e2e", timeout: 200 }, ctx);
  expect(result).toStrictEqual({ status: "stopped", movedAfterMs: 200, outputSoFar: "started", message: commandMoveRefusedMessage(200, 20) });
});

test("a background start checks the cwd as a foreground call does: outside the scope, nothing starts", async () => {
  const c = fakeCommands();
  const tool = createBashTool({ runner: isolatedRunner, commands: c.api });
  const result = await tool.handler({ command: "true", cwd: "/nonexistent-dir-for-bash", run_in_background: true }, ctx);
  expect(String(result)).toContain("exitCode: -1");
  expect(c.started).toStrictEqual([]);
});

test("bash description recommends rg only when ripgrep is available", () => {
  const c = fakeCommands();
  for (const deps of [
    { runner: isolatedRunner },
    { runner: isolatedRunner, commands: c.api },
    { runner: isolatedRunner, commands: c.api, foregroundMs: 30_000 }
  ]) {
    const withRg = createBashTool({ ...deps, hasRipgrep: true });
    const withoutRg = createBashTool({ ...deps, hasRipgrep: false });
    expect(withRg.description).toContain("Prefer `rg` over recursive `grep`");
    expect(withoutRg.description).not.toContain("Prefer `rg`");
  }
});

test("bash description tailors panes and default cwd guidance to the owning scope", () => {
  const c = fakeCommands();
  const worker = createBashTool({ runner: isolatedRunner, commands: c.api, scope: "worker" });
  expect(worker.description).toContain("cwd defaults to the project working directory.");
  expect(worker.description).toContain("`panes`");

  for (const scope of ["manager", "personal", "dream"] as const) {
    const tool = createBashTool({ runner: isolatedRunner, commands: scope === "dream" ? null : c.api, scope });
    expect(tool.description).toContain("cwd defaults to your working directory.");
    expect(tool.description).not.toContain("panes");
    expect(tool.description).not.toContain("project working directory");
  }

  const subagent = createBashTool({ runner: isolatedRunner, scope: "subagent" });
  expect(subagent.description).toContain("cwd defaults to your parent's working directory.");
  expect(subagent.description).not.toContain("panes");
});

test("default foreground timeouts: personal 10s, manager/worker 30s, non-background scopes 60s", async () => {
  expect(PERSONAL_FOREGROUND_MS).toBe(10_000);
  const c = fakeCommands();

  const seenTimeouts: number[] = [];
  const spyRunner: ShellCommandRunner = {
    run: async (_command, opts) => {
      seenTimeouts.push(opts?.timeoutMs ?? -1);
      return { stdout: "ok", stderr: "", exitCode: 0, timedOut: false, stopped: false };
    },
    spawn: isolatedRunner.spawn
  };

  const personal = createBashTool({ runner: spyRunner, commands: c.api, foregroundMs: PERSONAL_FOREGROUND_MS, scope: "personal" });
  expect(personal.description).toContain("after 10 s move to the background");
  await personal.handler({ command: "true" }, ctx);

  const worker = createBashTool({ runner: spyRunner, commands: c.api, scope: "worker" });
  expect(worker.description).toContain("default 30 s");
  await worker.handler({ command: "true" }, ctx);

  const manager = createBashTool({ runner: spyRunner, commands: c.api, scope: "manager" });
  expect(manager.description).toContain("default 30 s");
  await manager.handler({ command: "true" }, ctx);

  const subagent = createBashTool({ runner: spyRunner, scope: "subagent" });
  expect(subagent.description).toContain("default 60000");
  await subagent.handler({ command: "true" }, ctx);

  expect(seenTimeouts).toEqual([10_000, 30_000, 30_000, 60_000]);
});
