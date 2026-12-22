import { expect, test } from "bun:test";
import { buildWorkerScope, type WorkerScopeDeps } from "../src/server/runtime/scopes/worker-scope.js";
import { Analyzer } from "../src/server/modules/analysis/analyzer.js";
import type { TmuxRuntime } from "../src/server/runtime/runtimes/tmux-runtime.js";
import { analyseWindow } from "./helpers/analysis.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";

test("the worker's pane digest shows what the analyser decided for each pane, else that it is running", async () => {
  const env = freshStoresEnv("md-worker-pane-ctx-");
  const projectId = seedProject(env.projects);
  const workerId = seedWorker(env.workers, projectId);
  const thread = env.agentStore.getOrCreateThread("worker", workerId);
  const analyzer = new Analyzer();
  analyseWindow(analyzer, [
    { paneId: "%21", currentCommand: "zsh", capture: "alice@host p % ", foreground: ["-zsh"] },
    // Nothing on screen and nothing the heuristics know: undecided.
    { paneId: "%22", currentCommand: "less", capture: "", foreground: ["less notes.txt"] }
  ]);
  expect(analyzer.getCachedAnalysis("%22")?.status).toBe("unknown");
  const pane = (id: string) => ({ id, workerId, command: [], cwd: "/tmp", pid: null, status: "running" as const, spawnedAt: "" });
  const scope = buildWorkerScope(stub<WorkerScopeDeps>({
    agentStore: env.agentStore,
    projectsStore: env.projects,
    workersStore: env.workers,
    analyzer,
    tmuxRuntime: stub<TmuxRuntime>({ listPanes: async () => [pane("%21"), pane("%22"), pane("%23")] })
  }));
  const context = await scope.buildRuntimeContext!(thread.id);
  expect(context).toContain("- %21 [idle_shell]");
  expect(context).toContain("- %22 [running]");
  expect(context).toContain("- %23 [running]");
});
