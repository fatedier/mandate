import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";
import { AgentHttpService } from "../src/server/modules/agent/agent-http-service.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { buildPersonalThreadsTool } from "../src/server/modules/personal/personal-tools.js";
import { renderPersonalRuntimeContext } from "../src/server/modules/personal/personal-context.js";
import type { ThreadArchiveInput, ThreadArchiveResult } from "../src/server/modules/agent/thread-archive.js";
import type { HandoffService } from "../src/server/modules/personal/handoff-service.js";
import type { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import type { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import type { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import type { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { freshAgentEnv } from "./helpers/fixtures.js";
import { stub, toolContext } from "./helpers/typed.js";

test("initializeAgentSchema migrates legacy agent_threads table without long_lived column", () => {
  const db = new Database(":memory:");
  db.exec(`
    create table agent_threads (
      id text primary key,
      scope text not null,
      scope_id text,
      created_at text not null,
      updated_at text not null,
      archived_at text,
      title text,
      seen_seq integer not null default 0,
      title_by_user integer not null default 0,
      model_override text,
      reasoning_effort text,
      service_tier text
    )
  `);
  db.exec(`
    insert into agent_threads (id, scope, scope_id, created_at, updated_at, title)
    values ('thr_legacy', 'manager', null, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'Legacy thread')
  `);
  // Work items table references workers(id), so create a minimal workers table for schema init.
  db.exec(`create table if not exists workers (id text primary key)`);
  initializeAgentSchema(db);
  const store = new AgentStore(db);
  expect(store.getThreadById("thr_legacy")?.longLived).toBe(false);
  store.setThreadLongLived("thr_legacy", true);
  expect(store.getThreadById("thr_legacy")?.longLived).toBe(true);
  db.close();
});

test("ManagerThreadService and AgentHttpService persist, validate, and broadcast longLived updates", async () => {
  const env = freshAgentEnv("md-ll-http-");
  const sse = new AgentSseEmitter();
  const events: Array<{ id: string; longLived: boolean; title: string }> = [];
  sse.addSink((e) => {
    if (e.event === "managerThreadUpdated") {
      const t = (e.data as { thread: { id: string; longLived: boolean; title: string } }).thread;
      events.push({ id: t.id, longLived: t.longLived, title: t.title });
    }
  });
  const managerThreads = new ManagerThreadService({ agentStore: env.agentStore, sse });
  const http = new AgentHttpService({
    agentStore: env.agentStore,
    wakeScheduler: stub(),
    userMessageQueue: stub(),
    scopes: stub(),
    managerThreads
  });

  // Create default (not long-lived) and explicit long-lived threads via HTTP.
  const plainRes = http.createManagerThread({ title: "One-off investigation" });
  expect(plainRes.status).toBe(201);
  const plainThread = (plainRes.body as { thread: { id: string; longLived: boolean } }).thread;
  expect(plainThread.longLived).toBe(false);

  const longRes = http.createManagerThread({ title: "Core platform", longLived: true });
  expect(longRes.status).toBe(201);
  const longThread = (longRes.body as { thread: { id: string; longLived: boolean } }).thread;
  expect(longThread.longLived).toBe(true);

  expect(http.createManagerThread({ title: "Bad", longLived: "yes" }).status).toBe(400);

  // PATCH toggles longLived, validates bad input, and supports combined title + longLived.
  const badPatch = await http.patchManagerThread(plainThread.id, { longLived: "true" });
  expect(badPatch.status).toBe(400);

  const marked = await http.patchManagerThread(plainThread.id, { longLived: true });
  expect(marked.status).toBe(200);
  expect((marked.body as { thread: { longLived: boolean } }).thread.longLived).toBe(true);

  // Invalid title with valid longLived fails before applying either field.
  const partialBad = await http.patchManagerThread(plainThread.id, { title: "", longLived: false });
  expect(partialBad.status).toBe(400);
  expect(env.agentStore.getThreadById(plainThread.id)?.longLived).toBe(true);

  const combined = await http.patchManagerThread(plainThread.id, { title: "Updated topic", longLived: false });
  expect(combined.status).toBe(200);
  expect((combined.body as { thread: { title: string; longLived: boolean } }).thread).toMatchObject({
    title: "Updated topic",
    longLived: false
  });

  expect(events.at(-1)).toEqual({ id: plainThread.id, longLived: false, title: "Updated topic" });
});

test("personal threads tool supports set_long_lived, send(longLived), list/read markers, and archive guardrails", async () => {
  const env = freshAgentEnv("md-ll-tool-");
  const sse = new AgentSseEmitter();
  const updated: Array<{ id: string; longLived: boolean }> = [];
  sse.addSink((e) => {
    if (e.event === "managerThreadUpdated") {
      const t = (e.data as { thread: { id: string; longLived: boolean } }).thread;
      updated.push({ id: t.id, longLived: t.longLived });
    }
  });
  const plain = env.agentStore.createManagerThread("Quick bugfix");
  const keeper = env.agentStore.createManagerThread("Ongoing architecture", { longLived: true });

  const archiveCalls: ThreadArchiveInput[] = [];
  let workerRefusal = false;
  const managerThreads = new ManagerThreadService({ agentStore: env.agentStore, sse });
  const archive = async (input: ThreadArchiveInput): Promise<ThreadArchiveResult> => {
    archiveCalls.push(input);
    if (workerRefusal && !input.confirmed?.includes("wkr_dirty")) {
      return {
        ok: false,
        status: 409,
        error: "Archiving would lose work in: WorkerA.",
        workers: [{ id: "wkr_dirty", name: "WorkerA", findings: ["2 uncommitted files in the worktree."], dirtyFiles: 2 }],
        archived: [],
        cleanupFailures: []
      };
    }
    env.agentStore.archiveThread(input.threadId);
    return { ok: true, thread: managerThreads.dto(input.threadId)!, workers: [], cleanupFailures: [] };
  };

  const sentInputs: Array<Record<string, unknown>> = [];
  const handoffs = stub<HandoffService>({
    asksNow: () => false,
    sendToThread: (input: Record<string, unknown>) => {
      sentInputs.push(input);
      return { id: "hof_1", threadId: "thr_created", newThreadTitle: input.newThreadTitle ?? null } as never;
    }
  });

  const tool = buildPersonalThreadsTool({
    agentStore: env.agentStore,
    workersStore: stub<WorkersStore>({ listAllActive: () => [] }),
    workStore: stub<WorkItemStore>(),
    projectsStore: stub<ProjectsStore>({ listActive: () => [] }),
    planStore: stub<PlanStore>({ statesOfActive: () => new Map() }),
    sse,
    handoffs,
    threadArchive: { archive }
  });
  const ctx = toolContext({ threadId: "thr_personal", wakeId: "w1" });

  // list marks long-lived threads and omits the key on ordinary threads.
  const listed = (await tool.handler({ action: "list" }, ctx)) as { threads: Array<{ id: string; longLived?: boolean }> };
  expect(listed.threads.find((t) => t.id === plain.id)?.longLived).toBeUndefined();
  expect(listed.threads.find((t) => t.id === keeper.id)?.longLived).toBe(true);

  // read surfaces longLived on open long-lived threads.
  const readKeeper = (await tool.handler({ action: "read", threadId: keeper.id }, ctx)) as { longLived?: boolean };
  expect(readKeeper.longLived).toBe(true);
  const readPlain = (await tool.handler({ action: "read", threadId: plain.id }, ctx)) as { longLived?: boolean };
  expect(readPlain.longLived).toBeUndefined();

  // send forwards longLived only when opening a new thread.
  await tool.handler({ action: "send", newThreadTitle: "Release ops", longLived: true, text: "Track releases here" }, ctx);
  await tool.handler({ action: "send", threadId: plain.id, longLived: true, text: "Check logs" }, ctx);
  expect(sentInputs[0]?.longLived).toBe(true);
  expect(sentInputs[1]?.longLived).toBeUndefined();

  // set_long_lived lets the personal agent mark and unmark threads and emits SSE updates.
  expect(await tool.handler({ action: "set_long_lived", threadId: plain.id, longLived: true }, ctx)).toEqual({
    ok: true, threadId: plain.id, longLived: true
  });
  expect(await tool.handler({ action: "set_long_lived", threadId: plain.id, longLived: false }, ctx)).toEqual({
    ok: true, threadId: plain.id, longLived: false
  });
  expect(updated).toEqual([{ id: plain.id, longLived: true }, { id: plain.id, longLived: false }]);

  // Ordinary thread archives cleanly without confirmedByUser.
  expect(await tool.handler({ action: "archive", threadId: plain.id }, ctx)).toEqual({
    ok: true, threadId: plain.id, archivedWorkers: []
  });

  // Long-lived thread refuses routine archive without confirmedByUser and never touches threadArchive.
  const beforeCalls = archiveCalls.length;
  const refused = (await tool.handler({ action: "archive", threadId: keeper.id }, ctx)) as { error?: string; longLived?: boolean };
  expect(refused.longLived).toBe(true);
  expect(refused.error).toContain("long-lived");
  expect(archiveCalls.length).toBe(beforeCalls);

  // When user explicitly asks to archive the long-lived thread (confirmedByUser: true),
  // worker git safety checks still run and refuse dirty workers before allowing confirmation.
  workerRefusal = true;
  const dirtyRefusal = (await tool.handler({ action: "archive", threadId: keeper.id, confirmedByUser: true }, ctx)) as {
    error?: string;
    workers?: Array<{ id: string }>;
  };
  expect(dirtyRefusal.error).toContain("WorkerA");
  expect(dirtyRefusal.workers?.map((w) => w.id)).toEqual(["wkr_dirty"]);
  expect(archiveCalls.at(-1)?.confirmed).toEqual([]);

  // Second call after user sees worker findings confirms wkr_dirty and archives.
  expect(await tool.handler({ action: "archive", threadId: keeper.id, confirmedByUser: true }, ctx)).toEqual({
    ok: true, threadId: keeper.id, archivedWorkers: []
  });
  expect(archiveCalls.at(-1)?.confirmed).toEqual(["wkr_dirty"]);
});

test("renderPersonalRuntimeContext marks long-lived threads in ## Threads", () => {
  const rendered = renderPersonalRuntimeContext({
    threads: [
      { id: "thr_1", title: "Core platform", state: "idle", stopReason: null, longLived: true, workerCount: 1 },
      { id: "thr_2", title: "One-off fix", state: "idle", stopReason: null, longLived: false, workerCount: 0 }
    ],
    workers: [],
    waiting: [],
    waits: [],
    questions: [],
    notesIndex: null,
    timeZone: "UTC"
  });
  expect(rendered).toContain("- Core platform · idle · long-lived · 1 worker");
  expect(rendered).toContain("- One-off fix · idle");
  expect(rendered).not.toContain("- One-off fix · idle · long-lived");
});
