import { afterEach, expect, test } from "bun:test";
import { answersMetadata } from "../src/shared/questions.js";
import fs from "node:fs";
import path from "node:path";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import { loadConfig } from "../src/server/config/load-config.js";
import type { Config } from "../src/server/config/types.js";
import { buildPersonalScope, PERSONAL_REUSED_TOOLS, pickPersonalReusedTools, type PersonalScopeDeps } from "../src/server/modules/personal/personal-scope.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { StickyNotesService } from "../src/server/modules/sticky-notes/sticky-notes-service.js";
import { renderPersonalRuntimeContext } from "../src/server/modules/personal/personal-context.js";
import { toolPack } from "../src/server/runtime/tool-packs.js";
import { applyAgentPatch } from "../src/server/modules/settings/config-section-patches.js";
import { normalizePersonalAgentName, displayPersonalAgentName } from "../src/shared/personal-agent-name.js";
import { modelRefForScope } from "../src/server/modules/agent/agent-routes.js";
import type { ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import { z } from "zod";
import type { Database } from "bun:sqlite";
import type { MandateStore } from "../src/server/app/store.js";
import type { ManagerToolPackContext } from "../src/server/modules/module.js";
import type { PaneMonitorManager } from "../src/server/modules/agent/pane-monitor-manager.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import type { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { buildCommonToolPacks, buildManagerToolPacks } from "../src/server/modules/registry.js";
import { stub } from "./helpers/typed.js";
import type { AgentStore } from "../src/server/modules/agent/agent-store.js";
import type { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import type { AgentAlarmManager } from "../src/server/modules/agent/agent-alarm-manager.js";
import type { SubagentService } from "../src/server/runtime/subagents.js";
import type { CurrentVerdict } from "../src/shared/api/thread-status.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function fakeTool(name: string): ToolDefinition {
  return { name, description: name, parameters: z.object({}), handler: async () => ({ ok: true }) };
}

function scopeEnv(name = "", memoryOf: (env: StoresEnv) => MemoryManager | null = () => null, skillRegistry = new SkillRegistry(), extra: Pick<PersonalScopeDeps, "notificationChannels" | "taskBoard" | "stickyNotes" | "calendar"> = {}) {
  env = freshStoresEnv("md-global-scope-");
  const config: Config = { ...loadConfig(env.dir) };
  config.agent = { ...config.agent, personalAgentName: name };
  const workStore = new WorkItemStore(env.store.db);
  const planStore = new PlanStore(env.store.db);
  // Every reused name plus one the personal agent must not get.
  const managerTools = [...PERSONAL_REUSED_TOOLS, "create_worker"].map(fakeTool);
  const workDir = path.join(env.dir, "agent");
  fs.mkdirSync(path.join(workDir, "notes"), { recursive: true });
  const busy = new Set<string>();
  /** The manager stop check's verdicts that show, by thread. */
  const verdicts = new Map<string, CurrentVerdict>();
  const scope = buildPersonalScope({
    workDir,
    getConfig: () => config,
    records: new WorkerRecordStore(env.store.db),
    agentStore: env.agentStore,
    projectsStore: env.projects,
    workersStore: env.workers,
    workStore,
    planStore,
    skillRegistry,
    memory: memoryOf(env),
    toolPacks: [pickPersonalReusedTools([toolPack("manager.all", ["manager"], managerTools)])],
    isBusy: (threadId) => busy.has(threadId),
    verdictOf: (threadId) => verdicts.get(threadId) ?? null,
    ...extra
  });
  return { env, config, workStore, planStore, scope, workDir, busy, verdicts };
}

test("the personal scope gets the manager's read tools, its shell and the projects' lifecycle, by their real names, and none of its other actions", async () => {
  // The manager's real packs, as agent-scopes builds them (stubs where a pack
  // only needs a dependency to exist).
  const source = [
    ...buildCommonToolPacks({
      scope: "manager",
      store: stub<MandateStore>({ db: stub<Database>() }),
      skillRegistry: stub<SkillRegistry>(),
      paneMonitorManager: stub<PaneMonitorManager>(),
      memory: stub<MemoryManager>(),
      agentStore: stub<AgentStore>(),
      projectsStore: stub<ProjectsStore>(),
      workersStore: stub<WorkersStore>(),
      getWakeScheduler: () => stub<WakeScheduler>(),
      alarmManager: stub<AgentAlarmManager>(),
      subagents: stub<Pick<SubagentService, "start" | "stop">>()
    }),
    ...buildManagerToolPacks(stub<ManagerToolPackContext>())
  ];
  const sourceNames = source.flatMap((pack) => pack.tools.map((t) => t.name));
  // Positive control: the manager really has the actions that must stay out,
  // and its `workers` tool carries full lifecycle actions before personal narrows it.
  for (const action of ["message_worker", "dismiss_work_item", "name_thread"]) {
    expect([action, sourceNames.includes(action)]).toEqual([action, true]);
  }
  const managerWorkers = source.flatMap((pack) => pack.tools).find((t) => t.name === "workers")!;
  const managerWorkersJson = z.toJSONSchema(managerWorkers.parameters) as { properties?: { action?: { enum?: string[] } } };
  expect(managerWorkersJson.properties?.action?.enum).toEqual(["list", "status", "read", "plan", "create", "archive", "restore"]);
  // Manager projects is read-only (`list` only); runtime also rejects mutating actions.
  const managerProjects = source.flatMap((pack) => pack.tools).find((t) => t.name === "projects")!;
  const managerProjectsJson = z.toJSONSchema(managerProjects.parameters) as { properties?: { action?: { enum?: string[] } } };
  expect(managerProjectsJson.properties?.action?.enum).toEqual(["list"]);
  expect(managerProjects.parameters.safeParse({ action: "create", name: "x", workingDir: "/tmp/x" }).success).toBe(false);
  await expect(managerProjects.handler({ action: "create", name: "x", workingDir: "/tmp/x" } as never, stub())).rejects.toThrow("not permitted for read-only project access");
  const pickedTools = pickPersonalReusedTools(source).tools;
  const picked = pickedTools.map((t) => t.name).sort();
  // It has a working directory of its own: `write`, `edit`
  // and its own alarms are in. Its read is the manager's, the one that
  // returns an image itself.
  const managerRead = source.flatMap((pack) => pack.tools).find((t) => t.name === "read")!;
  expect(pickedTools.find((t) => t.name === "read")).toBe(managerRead);
  expect(managerRead.description).toContain("A PNG, JPEG, WebP or GIF image returns as the image itself");
  expect(picked).toEqual([
    "alarms",
    "bash",
    "chat_history",
    "edit",
    // And sees what of it still runs: its subagents and background commands.
    "list_tasks",
    "memory",
    // It lists active projects, adds a repository on this machine as a project,
    // and archives one, when the user asks.
    "projects",
    "read",
    // Reads skills and their references, maintains learned skills, and queues skill reviews.
    "skill",
    // It hands a self-contained job to a subagent, and may stop it.
    "stop_task",
    "subagent",
    // Read-only view of workers (list, status, read, plan); no create/archive/restore.
    "workers",
    "write"
  ]);
  // Its `workers` tool exposes only read actions (`list`, `status`, `read`, `plan`).
  const personalWorkers = pickedTools.find((t) => t.name === "workers")!;
  const personalWorkersJson = z.toJSONSchema(personalWorkers.parameters) as { properties?: { action?: { enum?: string[] } } };
  expect(personalWorkersJson.properties?.action?.enum).toEqual(["list", "status", "read", "plan"]);
  // And the scope registers exactly what it is given under "personal".
  const { scope } = scopeEnv();
  expect(scope.toolDefinitions.map((t) => t.name).sort()).toEqual([...PERSONAL_REUSED_TOOLS].sort());
});

test("its initial context names it; its runtime context lists threads, active/attention workers only, and what waits on the user", async () => {
  const { env, scope, planStore, busy } = scopeEnv("Jarvis");
  const thread = env.agentStore.createManagerThread("Docs overhaul");
  const projectId = seedProject(env.projects, { name: "mandate", workingDir: "/tmp/m", tmuxSessionName: "m" });
  const workerId = seedWorker(env.workers, projectId, { name: "release", ownerThreadId: thread.id });
  expect(planStore.update(workerId, { steps: [{ title: "Tag the release", status: "done", note: "git tag v3.21 pushed" }] })).toMatchObject({ ok: true });
  const asks = seedWorker(env.workers, projectId, { name: "evict", tmuxWindowName: "evict", ownerThreadId: thread.id });
  planStore.update(asks, { openQuestions: ["Keep the old flag as an alias?"], steps: [{ title: "Decide", status: "in_progress" }] });
  const personal = env.agentStore.getOrCreatePersonalThread();
  const initial = (await scope.buildInitialContext!(personal.id))!;
  expect(initial).toContain("- Name: Jarvis");
  const context = (await scope.buildRuntimeContext!(personal.id))!;
  expect(context).not.toContain("Your name:");
  expect(context).toContain("- Docs overhaul · needs you · 2 workers");
  // An idle worker whose plan is done is omitted from Active workers (and Waiting on the user).
  expect(context).not.toContain("release (mandate)");
  expect(context).not.toContain("- release: ");
  // A worker that asked or has an active step appears under Active workers.
  expect(context).toContain("## Active workers\n- evict (mandate) · thread: Docs overhaul · Waiting for an answer · step: Decide");
  // Its thread rests and nobody took the question up: it waits on the user, with its words.
  const waitsOnUser = async () => {
    const text = (await scope.buildRuntimeContext!(personal.id))!;
    const start = text.indexOf("## Waiting on the user");
    return start === -1 ? "" : text.slice(start);
  };
  expect(await waitsOnUser()).toBe([
    "## Waiting on the user",
    "- evict: Needs you · thread: Docs overhaul · asks: Keep the old flag as an alias?"
  ].join("\n"));
  // Its manager asked the user too; while the manager works, the worker's question is the manager's.
  env.agentStore.appendMessage({
    threadId: thread.id, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: "c1", toolName: "ask_user", result: { asked: true, questionId: "q_1", question: "Tag 3.21\ntoday?", options: [] } }
  });
  busy.add(thread.id);
  expect(await waitsOnUser()).toBe([
    "## Waiting on the user",
    "- manager: Needs you · thread: Docs overhaul · asks: Tag 3.21 today?"
  ].join("\n"));
});

test("its runtime context lists what it asked the user and has no answer to, omitted when none", async () => {
  const { env, scope } = scopeEnv("Jarvis");
  const personal = env.agentStore.getOrCreatePersonalThread();
  const section = async () => (await scope.buildRuntimeContext!(personal.id)) ?? "";
  expect(await section()).not.toContain("## What you asked the user");
  env.agentStore.appendMessage({
    threadId: personal.id, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: "c1", toolName: "ask_user", result: { asked: true, questionId: "q_ab12cd", question: "Tag 3.21 today?\nThe changelog is written.", options: [] } }
  });
  expect(await section()).toBe("## What you asked the user\n- q_ab12cd · Tag 3.21 today? The changelog is written.");
  env.agentStore.appendMessage({ threadId: personal.id, role: "user", source: "user", content: { type: "text", text: "Yes.", metadata: answersMetadata([{ id: "q_ab12cd", question: "Tag 3.21 today?" }]) } });
  expect(await section()).not.toContain("## What you asked the user");
});

test("empty sections are omitted instead of emitting empty None placeholders", () => {
  const text = renderPersonalRuntimeContext({ name: "Mandate", threads: [], workers: [], waiting: [], waits: [], questions: [], workDir: "/w", notesIndex: null, timeZone: "UTC" });
  expect(text).toBe("");
});

test("its runtime context lists the channels it can name, read when the context is built", async () => {
  let choices = [{ name: "Phone", about: "Telegram", on: true }];
  const { scope, env: stores } = scopeEnv("", () => null, new SkillRegistry(), { notificationChannels: () => choices });
  const id = stores.agentStore.getOrCreatePersonalThread().id;
  expect((await scope.buildRuntimeContext!(id))!).toBe("## Notification channels\n- Phone · Telegram");
  choices = [{ name: "Phone", about: "Telegram", on: false }];
  expect((await scope.buildRuntimeContext!(id))!).toBe("## Notification channels\n- Phone · Telegram · off");
});

test("the name is one trimmed line of at most 40 characters; blank means not named", () => {
  expect(normalizePersonalAgentName("  Jar\n vis ")).toBe("Jar vis");
  expect(normalizePersonalAgentName("   ")).toBe("");
  expect(normalizePersonalAgentName("x".repeat(41))).toBeNull();
  expect(displayPersonalAgentName("")).toBe("Mandate");
  const root = { agent: { preferences: "p" } } as Record<string, unknown>;
  applyAgentPatch(root as never, { personalAgentName: "  Friday " });
  expect((root.agent as Record<string, unknown>).personalAgentName).toBe("Friday");
  // Another agent setting saved later keeps it (AGENT_KEYS allowlist).
  applyAgentPatch(root as never, { preferences: "q" });
  expect((root.agent as Record<string, unknown>).personalAgentName).toBe("Friday");
  expect(() => applyAgentPatch(root as never, { personalAgentName: "x".repeat(41) })).toThrow(/at most 40/);
  expect(() => applyAgentPatch(root as never, { personalAgentName: 7 })).toThrow(/must be a string/);
});

test("a message posted to the personal agent's thread is checked against the personal agent's own model", () => {
  const { config } = scopeEnv();
  config.agent.manager = { ...config.agent.manager, modelRef: "main/vision" };
  config.agent.worker = { ...config.agent.worker, modelRef: "main/text" };
  config.agent.personal = { ...config.agent.personal, modelRef: "main/personal" };
  expect(modelRefForScope(config, "personal")).toBe("main/personal");
  expect(modelRefForScope(config, "manager")).toBe("main/vision");
  expect(modelRefForScope(config, "worker")).toBe("main/text");
});

// Blue rows are Home's as much as the rest: the personal agent reads them in its
// context, by the same words; a thread that failed is said in the thread list.
test("its thread list says each thread's state as the sidebar does: a queued message is working, a blue thread its verdict, a stop its reason", async () => {
  const { env, scope, busy, verdicts } = scopeEnv("Jarvis");
  // A message waits to start a turn: no wake has run yet.
  const queued = env.agentStore.createManagerThread("Docs overhaul");
  busy.add(queued.id);
  const blue = env.agentStore.createManagerThread("Release plan");
  verdicts.set(blue.id, { verdict: "result", replySeq: 2, replyText: "The plan is written." });
  const halted = env.agentStore.createManagerThread("Search timeout");
  env.agentStore.finishWake(env.agentStore.createWake({ threadId: halted.id, reason: "user", triggerMessageId: null }).id, "stuck", "schedule_wake failed 5 times in a row");
  env.agentStore.createManagerThread("PR reviews");
  const text = (await scope.buildRuntimeContext!(env.agentStore.getOrCreatePersonalThread().id))!;
  const threads = text.slice(text.indexOf("## Threads"), text.indexOf("## Waiting on the user"));
  expect(threads).toContain("- Docs overhaul · working");
  expect(threads).toContain("- Release plan · result to read");
  expect(threads).toContain("- Search timeout · stopped: schedule_wake failed 5 times in a row");
  expect(threads).toContain("- PR reviews · idle");
  expect(threads).not.toContain("last activity");
});

test("its runtime context lists the open tasks, or omits the section when there are none", async () => {
  const bare = scopeEnv();
  expect((await bare.scope.buildRuntimeContext!(bare.env.agentStore.getOrCreatePersonalThread().id)) ?? "").not.toContain("## Tasks");
  bare.env.cleanup();
  env = freshStoresEnv("md-global-scope-tasks-");
  const holder: { board: TaskBoardService | null } = { board: null };
  const { env: e, scope } = scopeEnv("", () => null, new SkillRegistry(), { taskBoard: { list: () => holder.board!.list() } });
  holder.board = new TaskBoardService({ db: e.store.db, agentStore: e.agentStore, sse: { emit: () => {} } as never, threadDots: () => new Map() });
  const task = holder.board.create({ title: "Rework the loyalty card sign-up" }, "owner");
  expect((await scope.buildRuntimeContext!(e.agentStore.getOrCreatePersonalThread().id))!).toContain(`## Tasks\nRework the loyalty card sign-up (${task.id}) · todo`);
});

test("its runtime context lists the open sticky notes and those the user finished lately, or omits when empty", async () => {
  const bare = scopeEnv();
  expect((await bare.scope.buildRuntimeContext!(bare.env.agentStore.getOrCreatePersonalThread().id)) ?? "").not.toContain("## Sticky notes");
  bare.env.cleanup();
  const holder: { notes: StickyNotesService | null } = { notes: null };
  const { env: e, scope } = scopeEnv("", () => null, new SkillRegistry(), {
    stickyNotes: { open: () => holder.notes!.open(), doneSince: (ms: number) => holder.notes!.doneSince(ms) }
  });
  holder.notes = new StickyNotesService({ db: e.store.db, sse: { emit: () => {} } as never, about: () => "Freezer temperature watch" });
  const thread = e.agentStore.createManagerThread("Freezer temperature watch");
  const open = holder.notes.add({ title: "The freezer alarm fired", body: "Two readings above the limit.", kind: "alert", threadId: thread.id });
  const finished = holder.notes.add({ title: "Docs merged", body: "Two docs went in.", kind: "fyi" });
  holder.notes.done(finished.id);
  const removed = holder.notes.add({ title: "Old alarm", body: "Stale.", kind: "later" });
  holder.notes.remove(removed.id, "resolved");
  const context = (await scope.buildRuntimeContext!(e.agentStore.getOrCreatePersonalThread().id))!;
  const section = context.slice(context.indexOf("## Sticky notes"));
  expect(section).toMatch(new RegExp(`^## Sticky notes\\n- \`${open.id}\` Alert · "The freezer alarm fired" · thread "Freezer temperature watch" · left \\d\\d:\\d\\d · not seen yet\\nDone by the user lately:\\n- "Docs merged" \\(done \\d\\d:\\d\\d\\)$`));
  expect(section.includes("Old alarm")).toBe(false);
});
