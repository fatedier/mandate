import { expect, test } from "bun:test";
import * as tmuxModule from "../src/server/platform/tmux/tmux.js";
import type { CommandResult, CommandRunner } from "../src/server/platform/process/command-runner.js";
import { freshProjectEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import type { FakeTmuxServer } from "./helpers/fake-tmux.js";
import { tempDir } from "./helpers/temp.js";
import { workerToolContext } from "./helpers/typed.js";
import { TmuxRuntime } from "../src/server/runtime/runtimes/tmux-runtime.js";
import { Analyzer } from "../src/server/modules/analysis/analyzer.js";
import { buildPanesTool } from "../src/server/modules/panes/tools/panes-tools.js";
import { PaneReadCursorStore } from "../src/server/modules/panes/pane-read-cursor.js";
import { buildSessionsTestApp } from "./helpers/test-app.js";

// tmux runs while the server goes on, as git does: a project's create, adopt
// and session rebuild, a worker's window, the sessions list, the projects
// state pushed to every page. A tmux call takes a few milliseconds, but
// thousands of them a minute added up to stalls; and two requests may now
// interleave between asking tmux and acting on the answer.

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const ok = (stdout = ""): CommandResult => ({ status: 0, signal: null, stdout, stderr: "" });

/** The fake tmux, answering only without holding the server's thread; each
 *  answer is what tmux said when asked, given when released. */
function heldTmux(fake: FakeTmuxServer) {
  const waiting: Array<{ args: string[]; go: () => void }> = [];
  const runner: CommandRunner = {
    run: async (command, args, options) => {
      const answer = fake.client.runner!.run(command, args, options);
      return new Promise((resolve) => { waiting.push({ args, go: () => resolve(answer) }); });
    }
  };
  const drain = async <T>(done: Promise<T>, which: "oldest" | "newest" = "oldest"): Promise<T> => {
    let finished = false;
    done.then(() => { finished = true; }, () => { finished = true; });
    for (let turns = 0; turns < 400 && !finished; turns++) {
      if (waiting.length > 0) (which === "oldest" ? waiting.shift()! : waiting.pop()!).go();
      await settle();
    }
    return done;
  };
  return { client: { socketArgs: fake.client.socketArgs, runner } satisfies tmuxModule.TmuxClient, waiting, drain };
}

/** tmux as the fake has it, asked directly: not through the code under test. */
const rawTmux = (env: ReturnType<typeof freshProjectEnv>, args: string[]) =>
  env.tmux.answer(args);

const windowsNamed = (env: ReturnType<typeof freshProjectEnv>, session: string, name: string) =>
  rawTmux(env, ["list-windows", "-t", session, "-F", "#{window_name}"]).stdout.split("\n").filter((line) => line.trim() === name).length;

test("the server answers other requests while the sessions list waits on tmux", async () => {
  const env = freshProjectEnv("md-tmux-async-sessions-");
  rawTmux(env, ["new-session", "-d", "-s", "md-tc", "-c", "/"]);
  const tmux = heldTmux(env.tmux);
  const app = buildSessionsTestApp({ projects: env.projects, tmuxClient: tmux.client, getRawState: () => null });
  app.get("/ping", (c) => c.text("pong"));
  const listed = app.request("/api/tmux/sessions");
  while (tmux.waiting.length === 0) await settle();
  expect(await (await app.request("/ping")).text()).toBe("pong");
  const response = await tmux.drain(Promise.resolve(listed));
  expect(response.status).toBe(200);
});

test("a pane an agent asks for after its worker was archived is refused, and opens no window", async () => {
  const env = freshProjectEnv("md-tmux-async-archived-spawn-");
  const wd = tempDir("md-wd-");
  const projectId = seedProject(env.projects, { workingDir: wd, tmuxSessionName: "md-tf" });
  rawTmux(env, ["new-session", "-d", "-s", "md-tf", "-c", wd]);
  const workerId = seedWorker(env.workers, projectId, { name: "F", tmuxWindowName: "f" });
  const paneRuntime = new TmuxRuntime({ tmuxClient: env.tmux.client, projectsStore: env.projects, workersStore: env.workers });
  const ctx = workerToolContext(wd, {
    threadId: "t", wakeId: "w",
    worker: env.workers.getById(workerId)!, project: env.projects.getById(projectId)!,
    tmuxClient: env.tmux.client, analyzer: new Analyzer(), paneRuntime
  });
  // Archived while the agent's turn still had the worker it started with.
  env.workers.archive(workerId);
  const panesTool = buildPanesTool({ cursors: new PaneReadCursorStore() });
  const answer = await panesTool.handler({ action: "spawn" }, ctx);
  expect(typeof answer === "object" && answer !== null && "error" in answer).toBe(true);
  expect(windowsNamed(env, "md-tf", "f")).toBe(0);
});

test("keys sent to one pane at once reach tmux one send at a time, in the order they came", async () => {
  const env = freshProjectEnv("md-tmux-async-keys-");
  const sent: string[] = [];
  const waiting: Array<() => void> = [];
  let inFlight = 0;
  let most = 0;
  const tmuxClient: tmuxModule.TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_command, args) => {
        if (!args.includes("send-keys")) return ok();
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise<void>((resolve) => { waiting.push(resolve); });
        sent.push(args.at(-1)!);
        inFlight--;
        return ok();
      }
    }
  };
  const runtime = new TmuxRuntime({ tmuxClient, projectsStore: env.projects, workersStore: env.workers });
  const all = Promise.all(["one", "two", "three"].map((word) => runtime.sendKeys("%1", ["-l", word])));
  for (let turns = 0; turns < 50 && sent.length < 3; turns++) {
    waiting.shift()?.();
    await settle();
  }
  await all;
  expect(sent).toEqual(["one", "two", "three"]);
  expect(most).toBe(1);
});
