import { expect, test } from "bun:test";
import { buildAgentRuntime } from "../src/server/runtime/agent-runtime.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import type { PostWakeInfo, WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { workerReportOf } from "../src/shared/worker-report.js";
import { workerMessageRequestMetadata } from "../src/shared/worker-message.js";
import { freshStoresEnv, NOOP_WAKE, seedWorker, seedProject } from "./helpers/fixtures.js";
import { stub, toolContext } from "./helpers/typed.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { prepareAiSdkMessages } from "../src/server/modules/agent/wake-message-adapter.js";
import { SSE_EVENTS } from "../src/shared/api/sse.js";
import { sentByControl } from "../src/shared/questions.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { buildAgentsTestApp, buildTestScopes, postJson } from "./helpers/test-app.js";

// A worker asks in its plan, someone answers it with a message, and the
// worker acts on the answer without taking the question out. With the
// question still there the worker reads as asking, which outranks done: its
// finished work was never reported and its manager never woken.

const QUESTION = "Push 12fc109 and open the merge request against master?";

const note = (questions: string[]) => [
  "<plan-reminder>",
  "A message just sent to you cleared the open questions in your plan:",
  ...questions.map((q) => `- ${q}`),
  "If one is still unanswered, ask it again with update_plan.",
  "</plan-reminder>"
].join("\n");

function asking(prefix: string) {
  const env = freshStoresEnv(prefix);
  const projectId = seedProject(env.projects, { name: "project-1" });
  const workerId = seedWorker(env.workers, projectId, { name: "evicthook" });
  const owner = env.agentStore.createManagerThread("project-2 cache expiry");
  env.workers.setOwner(workerId, owner.id);
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  const workStore = new WorkItemStore(env.store.db);
  // The questions each plan the page was told of still asks.
  const told: string[][] = [];
  const sse = stub<AgentSseEmitter>({
    emit: (event: string, data: unknown) => {
      if (event === SSE_EVENTS.workerPlanUpdated) told.push((data as { plan: { openQuestions: string[] } }).plan.openQuestions);
    },
    addSink: () => () => {}
  });
  const runtime: ReturnType<typeof buildAgentRuntime> = testAgentRuntime(env, { workStore, sse });
  const woken: Array<[string, string]> = [];
  (runtime.wakeScheduler as unknown as { wake: (threadId: string, reason: string) => string }).wake = (threadId, reason) => {
    woken.push([threadId, reason]);
    return "wk_recorded";
  };
  const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  const plans = new PlanStore(env.store.db);
  const update = runtime.scopes.worker.toolDefinitions.find((tool) => tool.name === "update_plan")!;
  const ctx = toolContext({
    threadId: worker.id, wakeId: "w",
    scope: { kind: "worker", worker: { workingDir: null }, project: { workingDir: "/tmp" } },
    worker: env.workers.getById(workerId) ?? undefined
  });
  const reports = () => (env.store.db
    .prepare("select thread_id, content from agent_mailbox where source = 'worker-report' order by rowid")
    .all() as Array<{ thread_id: string; content: string }>)
    .map((r) => ({ thread: r.thread_id, ...workerReportOf(JSON.parse(r.content)) }));
  const lastMessages = (n: number) => env.agentStore.getActiveMessages(worker.id).slice(-n)
    .map((m) => ({ source: m.source, text: m.content.type === "text" ? m.content.text : "" }));
  /** What the worker's model reads for the newest message. */
  const modelReads = () => {
    const last = env.agentStore.getActiveMessages(worker.id).at(-1)!;
    return (prepareAiSdkMessages([last], { includeImages: false })[0] as { content: string }).content;
  };
  /** The app's routes over this runtime's queue, as the page posts to them. */
  const app = () => buildAgentsTestApp({
    agentStore: env.agentStore, wakeScheduler: NOOP_WAKE, scopes: buildTestScopes(env.workers),
    userMessageQueue: runtime.userMessageQueue
  });
  return { env, workerId, owner, worker, runtime, deps, plans, update, ctx, reports, lastMessages, modelReads, woken, told, app };
}

test("a manager's message clears what the worker's plan asks; the worker reads which after its words, and its finished plan is then reported done", async () => {
  const t = asking("md-questions-manager-");
  try {
    const turn = t.env.agentStore.createWake({ threadId: t.worker.id, reason: "user", triggerMessageId: null });
    await t.update.handler({ steps: [{ title: "Open the MR", status: "in_progress" }], openQuestions: [QUESTION] }, t.ctx);
    t.env.agentStore.finishWake(turn.id, "finished");
    await t.deps.postWakeHook!(t.worker.id, stub<PostWakeInfo>({ wakeId: turn.id, status: "finished" }));
    expect(t.reports().map((r) => r.key)).toEqual(["input"]);

    // The manager answers with message_worker, as a message, not a pick.
    t.env.agentStore.enqueueMailboxMessage({
      threadId: t.worker.id, role: "user", source: "manager", sourceThreadId: t.owner.id,
      content: { type: "text", text: "Confirmed: push it and open the MR.", metadata: workerMessageRequestMetadata() }
    });
    const answered = t.env.agentStore.createWake({ threadId: t.worker.id, reason: "user", triggerMessageId: null });
    await t.deps.preWakeHook!(t.worker.id, { wakeId: answered.id, reason: "user", triggerMessageId: null });
    expect(t.plans.get(t.workerId).openQuestions).toEqual([]);
    expect(t.told.at(-1)).toEqual([]);
    // The note is the message's own, read right after its words.
    expect(t.lastMessages(1)).toEqual([{ source: "manager", text: "Confirmed: push it and open the MR." }]);
    expect(t.modelReads()).toBe(`Confirmed: push it and open the MR.\n\n${note([QUESTION])}`);

    // It does the work and finishes its plan, never touching the question.
    await t.update.handler({ steps: [{ id: 1, status: "done", note: "!12 open, CI green" }], conclusion: "MR !12 open" }, t.ctx);
    t.env.agentStore.finishWake(answered.id, "finished");
    t.woken.length = 0;
    await t.deps.postWakeHook!(t.worker.id, stub<PostWakeInfo>({ wakeId: answered.id, status: "finished" }));
    expect(t.reports().map((r) => r.key)).toEqual(["input", "done"]);
    expect(t.woken).toContainEqual([t.owner.id, "worker-report"]);
  } finally {
    t.runtime.dispose();
  }
});

test("a message the user sends a worker clears them too, typed or relayed by the personal agent, and carries which", async () => {
  for (const relay of [null, { by: "personal" as const, spoken: false, handoffId: "ph_1", name: "Juno" }]) {
    const t = asking(`md-questions-user-${relay ? "relay" : "typed"}-`);
    try {
      await t.update.handler({ steps: [{ title: "Open the MR", status: "in_progress" }], openQuestions: [QUESTION, "Squash on merge?"] }, t.ctx);
      t.runtime.userMessageQueue.submitUserMessage({ scope: "worker", scopeId: t.workerId, content: "Yes to both.", relay });
      expect([relay ? "relayed" : "typed", t.plans.get(t.workerId).openQuestions, t.told.at(-1)]).toEqual([relay ? "relayed" : "typed", [], []]);
      expect(t.lastMessages(1)).toEqual([{ source: "user", text: "Yes to both." }]);
      expect(t.modelReads()).toEndWith(`Yes to both.\n\n${note([QUESTION, "Squash on merge?"])}`);
    } finally {
      t.runtime.dispose();
    }
  }
});

test("a Continue the user presses in a worker's chat answers nothing: the questions stay, and it carries no note", async () => {
  const t = asking("md-questions-continue-");
  try {
    await t.update.handler({ steps: [{ title: "Open the MR", status: "in_progress" }], openQuestions: [QUESTION] }, t.ctx);
    const app = t.app();
    // As the page posts it: to the worker's own route.
    expect((await postJson(app, `/api/agents/workers/${t.workerId}/messages`, { content: "Continue", control: "continue" })).status).toBe(202);
    expect(sentByControl(t.env.agentStore.getActiveMessages(t.worker.id).at(-1)!.content)).toBe(true);
    expect(t.plans.get(t.workerId).openQuestions).toEqual([QUESTION]);
    expect(t.modelReads()).toBe("Continue");
    // What the user types there does answer them.
    expect((await postJson(app, `/api/agents/workers/${t.workerId}/messages`, { content: "Continue" })).status).toBe(202);
    expect(t.plans.get(t.workerId).openQuestions).toEqual([]);
    expect(t.modelReads()).toBe(`Continue\n\n${note([QUESTION])}`);
  } finally {
    t.runtime.dispose();
  }
});

test("a message to a worker and the plan's write go in together or not at all: it never says it cleared questions its plan still asks, nor do they go without it", async () => {
  const t = asking("md-questions-refused-");
  try {
    await t.update.handler({ steps: [{ title: "Open the MR", status: "in_progress" }], openQuestions: [QUESTION] }, t.ctx);
    const before = t.env.agentStore.getActiveMessages(t.worker.id).length;
    // The plan's write is refused, as a busy database refuses one.
    t.env.store.db.exec("create trigger refuse_plan before update on worker_plans begin select raise(abort, 'database is locked'); end");
    expect(() => t.runtime.userMessageQueue.submitUserMessage({ scope: "worker", scopeId: t.workerId, content: "Yes, push it." })).toThrow("database is locked");
    expect(t.env.agentStore.getActiveMessages(t.worker.id).length).toBe(before);
    expect(t.plans.get(t.workerId).openQuestions).toEqual([QUESTION]);
    // Nor does a message whose own write is refused take the questions with it.
    t.env.store.db.exec("drop trigger refuse_plan");
    t.env.store.db.exec("create trigger refuse_message before insert on agent_messages begin select raise(abort, 'database is locked'); end");
    expect(() => t.runtime.userMessageQueue.submitUserMessage({ scope: "worker", scopeId: t.workerId, content: "Yes, push it." })).toThrow("database is locked");
    expect(t.plans.get(t.workerId).openQuestions).toEqual([QUESTION]);
    // Sent again once it can be written, it lands with the plan's write.
    t.env.store.db.exec("drop trigger refuse_message");
    t.runtime.userMessageQueue.submitUserMessage({ scope: "worker", scopeId: t.workerId, content: "Yes, push it." });
    expect(t.plans.get(t.workerId).openQuestions).toEqual([]);
    expect(t.modelReads()).toBe(`Yes, push it.\n\n${note([QUESTION])}`);
  } finally {
    t.runtime.dispose();
  }
});

test("what a worker's own monitor brings it answers nothing: the questions stay, and it carries no note", async () => {
  const t = asking("md-questions-monitor-");
  try {
    await t.update.handler({ steps: [{ title: "Wait for CI", status: "in_progress" }], openQuestions: [QUESTION] }, t.ctx);
    t.env.agentStore.enqueueMailboxMessage({
      threadId: t.worker.id, role: "user", source: "command-monitor", sourceThreadId: null,
      content: { type: "text", text: "[Mandate monitor event] pipeline 2330058: success" }
    });
    const wake = t.env.agentStore.createWake({ threadId: t.worker.id, reason: "user", triggerMessageId: null });
    await t.deps.preWakeHook!(t.worker.id, { wakeId: wake.id, reason: "user", triggerMessageId: null });
    expect(t.plans.get(t.workerId).openQuestions).toEqual([QUESTION]);
    expect(t.modelReads()).not.toContain("<plan-reminder>");
  } finally {
    t.runtime.dispose();
  }
});

test("a message to a worker whose plan asks nothing carries no note", async () => {
  const t = asking("md-questions-none-");
  try {
    await t.update.handler({ steps: [{ title: "Open the MR", status: "in_progress" }] }, t.ctx);
    t.env.agentStore.enqueueMailboxMessage({
      threadId: t.worker.id, role: "user", source: "manager", sourceThreadId: t.owner.id,
      content: { type: "text", text: "Also update the docs.", metadata: workerMessageRequestMetadata() }
    });
    const wake = t.env.agentStore.createWake({ threadId: t.worker.id, reason: "user", triggerMessageId: null });
    await t.deps.preWakeHook!(t.worker.id, { wakeId: wake.id, reason: "user", triggerMessageId: null });
    t.runtime.userMessageQueue.submitUserMessage({ scope: "worker", scopeId: t.workerId, content: "And the changelog." });
    expect(t.env.agentStore.getActiveMessages(t.worker.id).map((m) => JSON.stringify(m.content)).join("")).not.toContain("questionsCleared");
  } finally {
    t.runtime.dispose();
  }
});
