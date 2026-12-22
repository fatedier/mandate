import { expect, test } from "bun:test";
import { asSchema } from "ai";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildSubagentScope, pickSubagentTools } from "../src/server/runtime/scopes/subagent-scope.js";
import { toolPack } from "../src/server/runtime/tool-packs.js";
import type { TmuxRuntime } from "../src/server/runtime/runtimes/tmux-runtime.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import type { AgentThread } from "../src/server/modules/agent/agent-store.js";
import type { ToolContext, ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { newId } from "../src/server/platform/ids.js";
import { onCleanup } from "./helpers/cleanup.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";

/** Outside every root a worker has, and nowhere anything can be written. */
const NOWHERE = "/mandate-test-nowhere/notes.md";

/** The whole runtime over fresh stores, never ready (no wake runs), with a
 *  worker whose worker has a tree of its own, a manager thread and the personal
 *  agent's thread to start subagents from. */
function setup() {
  const env = freshStoresEnv("md-subagent-scope-");
  const runtime = testAgentRuntime(env, {
    tmuxRuntime: stub<TmuxRuntime>()
  });
  onCleanup(() => runtime.dispose());
  const tasks = new BackgroundTaskStore(env.store.db);
  const projectDir = path.join(env.dir, "project-1");
  const treeDir = path.join(env.dir, "project-1-retry-map");
  fs.mkdirSync(projectDir);
  fs.mkdirSync(treeDir);
  const projectId = seedProject(env.projects, { name: "project-1", workingDir: projectDir, tmuxSessionName: "md-project-1" });
  const workerId = seedWorker(env.workers, projectId, {
    name: "Retry map", mode: "new-branch-new-worktree", branch: "retry-map", worktreePath: treeDir, tmuxWindowName: "retry-map"
  });
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  const manager = env.agentStore.createManagerThread("Release 0.72");
  const personal = env.agentStore.getOrCreatePersonalThread();
  /** A subagent of `parent`, made as the subagent tool makes one: the
   *  child's thread for the task's id, then the task naming that thread. */
  const subagentOf = (parent: AgentThread) => {
    const taskId = newId("task");
    const child = env.agentStore.createSubagentThread(taskId);
    tasks.create({
      id: taskId, parentThreadId: parent.id, childThreadId: child.id, type: "general",
      title: "Find the retry call sites", task: "Find every call site of retryWake and list them with file and line."
    });
    return child;
  };
  const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  /** A tool call as the wake loop makes it: the thread's dispatcher, and its tool scope. */
  const call = (threadId: string, toolName: string, args: unknown) =>
    deps.toolDispatcherForThread(threadId).dispatch(
      { toolCallId: `call_${toolName}`, toolName, args },
      { threadId, wakeId: "wake_test", scope: deps.buildToolScope(threadId) }
    );
  /** The tools the model is offered on a step of the thread's wake. */
  const offered = (threadId: string) => Object.keys(deps.toolDispatcherForThread(threadId).registry.tools).sort();
  return { ...env, runtime, deps, sub: runtime.scopes.subagent, tasks, projectId, workerId, treeDir, worker, manager, personal, subagentOf, call, offered };
}

test("a worker's subagent reads and writes only within the worker's roots, and its shell starts in the worker's tree; a manager's or the personal agent's reads anywhere", async () => {
  const s = setup();
  const ofWorker = s.subagentOf(s.worker);
  expect(s.deps.buildToolScope(ofWorker.id)).toEqual(s.deps.buildToolScope(s.worker.id));
  const notes = path.join(s.treeDir, "notes.md");
  fs.writeFileSync(notes, "retryWake is called from two places\n");
  expect((await s.call(ofWorker.id, "read", { path: notes })).result).toContain("retryWake is called from two places");
  const outside: Array<[string, Record<string, unknown>]> = [
    ["read", { path: NOWHERE }],
    ["write", { path: NOWHERE, content: "x" }],
    ["edit", { path: NOWHERE, oldString: "a", newString: "b" }]
  ];
  for (const [toolName, args] of outside) {
    const refused = await s.call(ofWorker.id, toolName, args);
    expect([toolName, refused.isError, refused.error?.startsWith("path is outside worker scope")]).toEqual([toolName, true, true]);
  }
  // Its shell, by default, in the worker's tree, and never outside the
  // roots. The tree is taken away first, so no shell ever starts here: bash
  // says where it would have run.
  fs.rmSync(s.treeDir, { recursive: true });
  expect((await s.call(ofWorker.id, "bash", { command: "pwd" })).result).toBe(`stderr:\ncwd does not exist: ${s.treeDir}\nexitCode: -1`);
  expect((await s.call(ofWorker.id, "bash", { command: "pwd", cwd: "/mandate-test-nowhere" })).result).toContain("path is outside worker scope");
  // A manager's and the personal agent's work where theirs do: any path.
  for (const parent of [s.manager, s.personal]) {
    const child = s.subagentOf(parent);
    expect(s.deps.buildToolScope(child.id)).toEqual(s.deps.buildToolScope(parent.id));
    expect(await s.call(child.id, "read", { path: NOWHERE })).toEqual({ result: "File does not exist." });
  }
});

test("what a subagent read is its own: it edits a file only once it has read it, whatever its parent read", async () => {
  const s = setup();
  const child = s.subagentOf(s.worker);
  const notes = path.join(s.treeDir, "notes.md");
  fs.writeFileSync(notes, "retryWake is called from two places\n");
  expect((await s.call(s.worker.id, "read", { path: notes })).isError).toBeUndefined();
  const edit = { path: notes, oldString: "two places", newString: "three places" };
  expect(await s.call(child.id, "edit", edit)).toEqual({ isError: true, error: `read must be called before editing file: ${notes}` });
  await s.call(child.id, "read", { path: notes });
  expect((await s.call(child.id, "edit", edit)).result).toEqual(expect.stringMatching(/^Updated /));
  expect(fs.readFileSync(notes, "utf8")).toBe("retryWake is called from three places\n");
});

test("a subagent whose task or parent is gone is offered no tools and runs nothing", async () => {
  const s = setup();
  const orphan = s.agentStore.createSubagentThread("task_without_row");
  const ofDeleted = s.agentStore.createSubagentThread("task_of_deleted");
  s.tasks.create({ id: "task_of_deleted", parentThreadId: "thr_deleted", childThreadId: ofDeleted.id, type: "general", title: "t", task: "x" });
  const scope = { kind: "manager" as const, managerDir: "", projectWorkingDirs: [] };
  for (const child of [orphan, ofDeleted]) {
    expect(s.offered(child.id)).toEqual([]);
    // The same failure as its tool scope's, which comes first in a wake.
    await expect(s.deps.toolDispatcherForThread(child.id).dispatch({ toolCallId: "c1", toolName: "read", args: { path: NOWHERE } }, { threadId: child.id, wakeId: "w", scope }))
      .rejects.toThrow(`no parent thread for subagent thread ${child.id}`);
    expect(() => s.sub.buildToolScope(child.id)).toThrow(`no parent thread for subagent thread ${child.id}`);
  }
});

test("general subagents receive a read-only skill tool and Available skills manifest scoped to their parent, while page subagents do not", async () => {
  const s = setup();
  const { SkillRegistry } = await import("../src/server/modules/skills/skill-registry.js");
  const { buildSkillTool } = await import("../src/server/modules/skills/skill-tool.js");
  const registry = new SkillRegistry([[
    {
      name: "deploy-guide",
      description: "How to deploy safely.",
      scope: ["manager", "worker", "personal"],
      sourcePath: "/virtual/deploy-guide/SKILL.md",
      builtIn: true,
      loadBody: async () => "Follow the deploy checklist.",
      resolveReference: () => null
    },
    {
      name: "manager-only",
      description: "Manager coordination playbook.",
      scope: ["manager"],
      sourcePath: "/virtual/manager-only/SKILL.md",
      builtIn: true,
      loadBody: async () => "Coordinate workers carefully.",
      resolveReference: () => null
    }
  ]]);

  const managerPack = toolPack("skills.manager", ["manager"], [buildSkillTool(registry, "manager") as ToolDefinition]);
  const workerPack = toolPack("skills.worker", ["worker"], [buildSkillTool(registry, "worker") as ToolDefinition]);
  const personalPack = toolPack("skills.personal", ["personal"], [buildSkillTool(registry, "personal") as ToolDefinition]);
  const sub = buildSubagentScope({
    agentStore: s.agentStore,
    backgroundTasks: s.tasks,
    workersStore: s.workers,
    projectsStore: s.projects,
    skillRegistry: registry,
    toolPacks: {
      worker: pickSubagentTools("worker", [workerPack]),
      manager: pickSubagentTools("manager", [managerPack]),
      personal: pickSubagentTools("personal", [personalPack])
    },
    page: { dir: path.join(s.dir, "page"), toolPack: toolPack("page.empty", ["subagent"], []) },
    parentToolScope: () => ({ kind: "manager", managerDir: s.dir, projectWorkingDirs: [] })
  });

  const mgrSub = s.subagentOf(s.manager);
  const workerSub = s.subagentOf(s.worker);
  const personalSub = s.subagentOf(s.personal);
  const mgrInitial = await sub.buildInitialContext?.(mgrSub.id);
  expect(mgrInitial).toContain("## Available skills");
  expect(mgrInitial).toContain("- deploy-guide: How to deploy safely.");
  expect(mgrInitial).toContain("- manager-only: Manager coordination playbook.");
  expect(mgrInitial).toContain('`skill` (`action: "read"`)');
  expect(mgrInitial).toContain("in your reply or report");
  const workerInitial = await sub.buildInitialContext?.(workerSub.id);
  expect(workerInitial).toContain("- deploy-guide: How to deploy safely.");
  expect(workerInitial).not.toContain("manager-only");
  const personalInitial = await sub.buildInitialContext?.(personalSub.id);
  expect(personalInitial).toContain("- deploy-guide: How to deploy safely.");
  expect(personalInitial).not.toContain("manager-only");

  // Read-only schema exposes only `read` action and rejects mutating actions at runtime.
  const dispatcher = sub.dispatcherForThread!(mgrSub.id);
  const skillDef = dispatcher.registry.definitions!.find((d) => d.name === "skill")!;
  const schema = asSchema(skillDef.parameters).jsonSchema as { properties?: { action?: { const?: string; enum?: string[] } } };
  expect(schema.properties?.action?.const ?? schema.properties?.action?.enum).toEqual(
    schema.properties?.action?.const ? "read" : ["read"]
  );

  const ctx: ToolContext = { threadId: mgrSub.id, wakeId: "wake_test", scope: { kind: "manager", managerDir: s.dir, projectWorkingDirs: [] } };
  const readRes = await dispatcher.dispatch({ toolCallId: "s1", toolName: "skill", args: { action: "read", name: "deploy-guide" } }, ctx);
  expect(readRes.isError).toBeFalsy();
  expect(String(readRes.result ?? "")).toContain("Follow the deploy checklist.");
  const archiveRes = await dispatcher.dispatch({ toolCallId: "s2", toolName: "skill", args: { action: "archive", name: "deploy-guide", reason: "test" } }, ctx);
  expect(archiveRes.isError).toBe(true);

  // Page subagents do not receive the general Available skills initial context.
  const pageTaskId = newId("task");
  const pageChild = s.agentStore.createSubagentThread(pageTaskId);
  s.tasks.create({ id: pageTaskId, parentThreadId: s.personal.id, childThreadId: pageChild.id, type: "page", title: "Page edit", task: "Edit page" });
  expect(await sub.buildInitialContext?.(pageChild.id)).toBeNull();
});
