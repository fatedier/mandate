import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeProjectsSchema } from "../src/server/modules/projects/schema.js";
import { initializeWorkersSchema } from "../src/server/modules/workers/schema.js";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { initializePlansSchema } from "../src/server/modules/plans/schema.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { AgentStore, type AgentWakeReason } from "../src/server/modules/agent/agent-store.js";
import { buildWorkItemWakeSection } from "../src/server/modules/agent/wake-work-items-context.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import type { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import { stub } from "./helpers/typed.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { onCleanup } from "./helpers/cleanup.js";

/** Every worker made here is the manager's, as a create makes a worker its
 *  maker's. */
class ManagersWorkers extends WorkersStore {
  owner: string | null = null;
  override insert(input: Parameters<WorkersStore["insert"]>[0]): string {
    return super.insert({ ...input, ownerThreadId: input.ownerThreadId ?? this.owner });
  }
}

function setup() {
  const db = new Database(":memory:");
  onCleanup(() => db.close());
  initializeProjectsSchema(db);
  initializeWorkersSchema(db);
  initializePlansSchema(db);
  initializeAgentSchema(db);
  const plans = new PlanStore(db);
  const projects = new ProjectsStore(db);
  const workers = new ManagersWorkers(db);
  const workItems = new WorkItemStore(db);
  const agentStore = new AgentStore(db);
  const manager = agentStore.getOrCreateThread("manager", null);
  workers.owner = manager.id;
  const projectId = seedProject(projects, { name: "p", workingDir: "/tmp/p", tmuxSessionName: "p" });
  return { db, projects, workers, workItems, agentStore, manager, projectId, plans };
}

// A worker's plan is shown twice in a manager's context — its index line and
// its work-item line — and read once; the plans that ask are found without
// reading any whole plan.
test("a manager's runtime context reads each of its workers' plans once, and no other plan", async () => {
  const { buildManagerScope } = await import("../src/server/runtime/scopes/manager-scope.js");
  const e = freshStoresEnv("md-wctx-plan-reads-");
  const projectId = seedProject(e.projects, { name: "project-1" });
  const workStore = new WorkItemStore(e.store.db);
  const planStore = new PlanStore(e.store.db);
  const a = e.agentStore.createManagerThread("A");
  const b = e.agentStore.createManagerThread("B");
  const make = (owner: string, name: string) => {
    const id = seedWorker(e.workers, projectId, { name, tmuxWindowName: name });
    e.workers.setOwner(id, owner);
    planStore.update(id, { openQuestions: [`Ship ${name}?`] });
    return id;
  };
  const mine = [make(a.id, "a-one"), make(a.id, "a-two")];
  make(b.id, "b-one");
  const scope = buildManagerScope({
    agentStore: e.agentStore, projectsStore: e.projects, workersStore: e.workers, records: new WorkerRecordStore(e.store.db),
    workStore, planStore, skillRegistry: stub<SkillRegistry>()
  });
  const whole = spyOn(planStore, "get");
  const active = spyOn(planStore, "pagePlansOfActive");
  try {
    const text = (await scope.buildRuntimeContext!(a.id))!;
    for (const id of mine) expect(text).toContain(id);
    expect([whole.mock.calls.map(([id]) => id).sort(), active.mock.calls.length]).toEqual([[...mine].sort(), 0]);
  } finally {
    whole.mockRestore();
    active.mockRestore();
  }
});

const SWEEP_HEADER = "## Sweep (stalled)";

function stalledWorker(s: ReturnType<typeof setup>, name: string): string {
  const workerId = s.workers.insert({
    projectId: s.projectId,
    name,
    mode: "shared-cwd",
    branch: null,
    baseRef: null,
    worktreePath: null,
    tmuxWindowName: name,
    ownership: "app"
  });
  s.agentStore.getOrCreateThread("worker", workerId);
  // Unfinished: a step still in progress, and nothing that will wake the worker.
  s.plans.update(workerId, { conclusion: "half done", steps: [{ title: "the next part", status: "in_progress" }] });
  return workerId;
}

/** Render the wake context as it would look on a wake with this reason. */
function render(s: ReturnType<typeof setup>, reason: AgentWakeReason): string {
  s.agentStore.createWake({ threadId: s.manager.id, reason, triggerMessageId: null });
  return buildWorkItemWakeSection(s.manager.id, s.workItems, s.agentStore, s.plans);
}

describe("the sweep section is gated on the wake that asked for it", () => {

  test("retains the interrupted sweep context when a new user message also triggers recovery", () => {
    const s = setup();
    try {
      const workerId = stalledWorker(s, "recovering");
      render(s, "sweep");
      s.agentStore.recoverInterruptedWakes("restart");
      s.agentStore.createWake({ threadId: s.manager.id, reason: "user", triggerMessageId: "latest-input" });
      const text = buildWorkItemWakeSection(s.manager.id, s.workItems, s.agentStore, s.plans);
      expect(text).toContain(SWEEP_HEADER);
      expect(text).toContain(workerId);
    } finally { s.db.close(); }
  });

});

describe("what the sweep section says", () => {
  test("the sections render in order", () => {
    const s = setup();
    const failedId = s.workers.insert({
      projectId: s.projectId, name: "failed", mode: "shared-cwd", branch: null, baseRef: null,
      worktreePath: null, tmuxWindowName: "failed", ownership: "app"
    });
    s.workItems.setFailure(failedId, { at: "2026-09-27T12:00:00.000Z", message: "boom", kind: "error" });
    const idleId = s.workers.insert({
      projectId: s.projectId, name: "idle", mode: "shared-cwd", branch: null, baseRef: null,
      worktreePath: null, tmuxWindowName: "idle", ownership: "app"
    });
    s.workItems.touch(s.workItems.getByWorker(idleId)!.id);
    s.agentStore.appendMessage({
      threadId: s.manager.id, role: "tool", source: "self",
      content: { type: "tool_result", toolCallId: "c1", toolName: "questions", result: { asked: true, questionId: "q_1", question: "Proceed?", options: [] } }
    });
    const text = render(s, "sweep");
    const order = [
      "## Attention",
      "## Your open questions",
      "## Passive updates (FYI)",
      SWEEP_HEADER
    ].map((h) => text.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

// The index line says what a worker's own page says: Failed after a wake that
// failed, In progress while a wake of it runs on its question's answer.
test("a manager's worker index reads a worker's failure and whether it runs", async () => {
  const { buildManagerScope } = await import("../src/server/runtime/scopes/manager-scope.js");
  const e = freshStoresEnv("md-wctx-index-facts-");
  const projectId = seedProject(e.projects, { name: "project-1" });
  const workStore = new WorkItemStore(e.store.db);
  const planStore = new PlanStore(e.store.db);
  const a = e.agentStore.createManagerThread("A");
  const failed = seedWorker(e.workers, projectId, { name: "broke", tmuxWindowName: "broke" });
  e.workers.setOwner(failed, a.id);
  planStore.update(failed, { conclusion: "half way", steps: [{ title: "Wire", status: "in_progress" }] });
  workStore.setFailure(failed, { at: "2026-09-27T12:00:00.000Z", message: "boom", kind: "error" });
  const answering = seedWorker(e.workers, projectId, { name: "answering", tmuxWindowName: "answering" });
  e.workers.setOwner(answering, a.id);
  planStore.update(answering, { conclusion: "asked", openQuestions: ["Ship it?"], steps: [{ title: "Ship", status: "done", note: "ok" }] });
  const answeringThread = e.agentStore.getOrCreateThread("worker", answering);
  const scope = buildManagerScope({
    agentStore: e.agentStore, projectsStore: e.projects, workersStore: e.workers, records: new WorkerRecordStore(e.store.db),
    workStore, planStore, skillRegistry: stub<SkillRegistry>(), isBusy: (id) => id === answeringThread.id
  });
  const text = (await scope.buildRuntimeContext!(a.id))!;
  expect(text).toMatch(/broke \(id [^)]+\).*; plan: Failed · 0\/1 · half way/);
  expect(text).toMatch(/answering \(id [^)]+\).*; plan: In progress · 1\/1 · asked/);
  // Its line under attention says the same, not that it waits for an answer,
  // and omits volatile last-activity timestamps to avoid runtime_state churn.
  const attention = text.substring(text.indexOf("## Attention"));
  expect(attention).toContain("[answering · In progress · 1/1] asked");
  expect(attention).not.toContain("Waiting for an answer");
  expect(attention).not.toContain("Last activity:");
  e.cleanup();
});
