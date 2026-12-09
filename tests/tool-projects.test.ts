import { expect, test } from "bun:test";
import { buildProjectsTool } from "../src/server/modules/projects/tools/projects-tools.js";
import { freshProjectEnv, freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { stub, toolContext } from "./helpers/typed.js";
import type { TmuxClient } from "../src/server/platform/tmux/tmux.js";

test("projects (create): creates a tmux-backed project and refuses blank fields", async () => {
  const env = freshProjectEnv("md-cp-rt-");
  const events: unknown[] = [];
  const tool = buildProjectsTool({
    projectsStore: env.projects, workersStore: env.workers,
    tmuxClient: env.tmux.client, broadcast: (event) => { events.push(event); }
  });
  const ctx = { threadId: "t1", wakeId: "w1", scope: { kind: "manager" as const, managerDir: env.dir, projectWorkingDirs: [] } };
  const r = await tool.handler({ action: "create", name: "My App", workingDir: env.dir }, ctx);
  expect("projectId" in r && r.projectId).toBeTruthy();
  const projectId = "projectId" in r ? r.projectId! : "";
  const project = env.projects.getById(projectId)!;
  expect(project.tmuxSessionName).toContain("my_app");
  expect(r).toStrictEqual({ ok: true, projectId: project.id, projectName: "My App", projectSlug: project.tmuxSessionName });
  expect(events).toStrictEqual([{ type: "projectCreated", data: project }]);
  // Missing or blank fields are refused, and nothing is announced.
  expect(await tool.handler({ action: "create", name: "  ", workingDir: env.dir }, ctx)).toStrictEqual({ error: "name is required" });
  expect(await tool.handler({ action: "create", name: "My App", workingDir: "" }, ctx)).toStrictEqual({ error: "workingDir is required" });
  expect(await tool.handler({ action: "archive", projectId: "  " }, ctx)).toStrictEqual({ error: "projectId is required" });
  expect(events).toHaveLength(1);
});

test("projects (list): returns active only, with worker counts", async () => {
  const { projects, workers } = freshStoresEnv("md-lp-");
  const aId = seedProject(projects, { name: "alpha", workingDir: "/a", tmuxSessionName: "alpha" });
  const bId = seedProject(projects, {
    name: "beta", workingDir: "/b", isGit: true, gitRemote: "git@x:b.git",
    tmuxSessionName: "beta"
  });
  seedWorker(workers, aId, { name: "f1", tmuxWindowName: "f1" });
  seedWorker(workers, aId, { name: "f2", tmuxWindowName: "f2" });
  projects.archive(bId);

  const tool = buildProjectsTool({
    projectsStore: projects, workersStore: workers, tmuxClient: stub<TmuxClient>(), broadcast: () => {}
  });
  const r = await tool.handler({ action: "list" }, toolContext());
  expect("projects" in r).toBe(true);
  if (!("projects" in r)) return;
  expect(r.projects.length).toBe(1);
  expect(r.projects[0]!.name).toBe("alpha");
  expect(r.projects[0]!.workerCount).toBe(2);
  expect(r.projects[0]!.isGit).toBe(false);
  expect(r.projects[0]!.slug).toBe("alpha");
});

test("projects (list): empty when no active projects", async () => {
  const { projects, workers } = freshStoresEnv("md-lp-");
  const tool = buildProjectsTool({
    projectsStore: projects, workersStore: workers, tmuxClient: stub<TmuxClient>(), broadcast: () => {}
  });
  const r = await tool.handler({ action: "list" }, toolContext());
  expect(r).toStrictEqual({ projects: [] });
});
