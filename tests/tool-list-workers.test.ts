import { expect, test } from "bun:test";
import { buildWorkersTool, type WorkerSummary } from "../src/server/modules/workers/tools/workers-tools.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { toolContext } from "./helpers/typed.js";

test("workers (list): all active workers when projectId omitted", async () => {
  const { projects, workers } = freshStoresEnv("md-lf-");
  const aId = seedProject(projects, { name: "alpha", workingDir: "/a", tmuxSessionName: "alpha" });
  const bId = seedProject(projects, { name: "beta", workingDir: "/b", tmuxSessionName: "beta" });
  seedWorker(workers, aId, { name: "f1", tmuxWindowName: "f1" });
  seedWorker(workers, bId, { name: "f2", tmuxWindowName: "f2" });

  const tool = buildWorkersTool({ workersStore: workers, projectsStore: projects });
  const all = await tool.handler({ action: "list" }, toolContext()) as { workers: WorkerSummary[] };
  expect(all.workers.length).toBe(2);
  const names = all.workers.map((f) => f.name).sort();
  expect(names).toEqual(["f1", "f2"]);
});

test("workers (readOnly): allows list/status/read and refuses create/archive/restore", async () => {
  const { projects, workers } = freshStoresEnv("md-lf-ro-");
  const tool = buildWorkersTool({ workersStore: workers, projectsStore: projects, readOnly: true });
  expect(await tool.handler({ action: "list" }, toolContext())).toEqual({ workers: [] });
  for (const action of ["create", "archive", "restore"] as const) {
    await expect(tool.handler({ action }, toolContext())).rejects.toThrow("not permitted for read-only worker access");
  }
});
