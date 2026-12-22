import { expect, spyOn, test } from "bun:test";
import { buildAgentRuntime } from "../src/server/runtime/agent-runtime.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import type { PostWakeInfo, WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { workerReportOf } from "../src/shared/worker-report.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { stub, toolContext } from "./helpers/typed.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { waitUntil } from "./helpers/wait.js";
import { workerMessageRequestMetadata } from "../src/shared/worker-message.js";

// After a worker's turn its reply went to whoever asked, then its report to
// its manager, in one go: a write the database refused in the reply skipped
// the report, and neither was tried again. The manager never heard the
// worker had finished.
test("a worker's reply and report reach its manager though the database refuses the first write: each tried again, sent once", async () => {
  const env = freshStoresEnv("md-report-runtime-refused-");
  let runtime: ReturnType<typeof buildAgentRuntime> | undefined;
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const projectId = seedProject(env.projects, { name: "project-1" });
    const workerId = seedWorker(env.workers, projectId, { name: "evicthook" });
    const owner = env.agentStore.createManagerThread("project-2 cache expiry");
    env.workers.setOwner(workerId, owner.id);
    const worker = env.agentStore.getOrCreateThread("worker", workerId);
    const workStore = new WorkItemStore(env.store.db);
    runtime = testAgentRuntime(env, { workStore, stepRetryDelaysMs: [5, 5, 5] });
    (runtime.wakeScheduler as unknown as { wake: () => string }).wake = () => "wk_recorded";
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    // The manager asked; the worker's turn answered and finished its plan.
    env.agentStore.enqueueMailboxMessage({
      threadId: worker.id, role: "user", source: "manager", sourceThreadId: owner.id,
      content: { type: "text", text: "Is the hook wired?", metadata: workerMessageRequestMetadata() }
    });
    const wake = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
    env.agentStore.drainMailboxToMessages(worker.id, wake.id);
    env.agentStore.appendMessage({ threadId: worker.id, role: "assistant", source: "self", wakeId: wake.id, content: { type: "assistant", text: "Wired; tests pass." } });
    new PlanStore(env.store.db).update(workerId, { conclusion: "EvictHook wired", steps: [{ title: "Wire", status: "done", note: "ok" }] });
    env.agentStore.finishWake(wake.id, "finished");
    const real = env.agentStore.enqueueMailboxMessage.bind(env.agentStore);
    let refuse = true;
    env.agentStore.enqueueMailboxMessage = (input) => {
      if (refuse) { refuse = false; throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); }
      return real(input);
    };
    await deps.postWakeHook!(worker.id, stub<PostWakeInfo>({ wakeId: wake.id, status: "finished" }));
    const toOwner = () => (env.store.db.prepare("select source from agent_mailbox where thread_id = ? order by rowid").all(owner.id) as Array<{ source: string }>).map((r) => r.source).sort();
    await waitUntil(() => toOwner().length === 2, { label: "the reply and the report", timeout: 2_000 });
    expect(toOwner()).toEqual(["worker-message", "worker-report"]);
    expect(workStore.getReportedState(workerId)).toBe("done");
  } finally {
    logged.mockRestore();
    runtime?.dispose();
  }
});

// A report tried again after a newer turn of the worker ended would replay
// the older turn's state over the newer one (a failure after a finished plan).
test("a report tried again after a newer turn of its worker ended is dropped: the newer turn reported its own state", async () => {
  const env = freshStoresEnv("md-report-runtime-stale-retry-");
  let runtime: ReturnType<typeof buildAgentRuntime> | undefined;
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const projectId = seedProject(env.projects, { name: "project-1" });
    const workerId = seedWorker(env.workers, projectId, { name: "evicthook" });
    const owner = env.agentStore.createManagerThread("project-2 cache expiry");
    env.workers.setOwner(workerId, owner.id);
    const worker = env.agentStore.getOrCreateThread("worker", workerId);
    const workStore = new WorkItemStore(env.store.db);
    runtime = testAgentRuntime(env, { workStore, stepRetryDelaysMs: [80, 80] });
    (runtime.wakeScheduler as unknown as { wake: () => string }).wake = () => "wk_recorded";
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    const real = env.agentStore.enqueueMailboxMessage.bind(env.agentStore);
    let refuse = true;
    env.agentStore.enqueueMailboxMessage = (input) => {
      if (refuse) { refuse = false; throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); }
      return real(input);
    };
    // Turn 1 fails; its report is refused and waits for a try again.
    const failed = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
    env.agentStore.finishWake(failed.id, "error", "provider 500: overloaded");
    await deps.postWakeHook!(worker.id, stub<PostWakeInfo>({ wakeId: failed.id, status: "error" }));
    // Turn 2 finishes the plan and reports done.
    new PlanStore(env.store.db).update(workerId, { conclusion: "EvictHook wired", steps: [{ title: "Wire", status: "done", note: "ok" }] });
    const finished = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
    env.agentStore.finishWake(finished.id, "finished");
    await deps.postWakeHook!(worker.id, stub<PostWakeInfo>({ wakeId: finished.id, status: "finished" }));
    const reports = () => (env.store.db.prepare("select content from agent_mailbox where source = 'worker-report' order by rowid").all() as Array<{ content: string }>).map((r) => workerReportOf(JSON.parse(r.content))?.key);
    expect(reports()).toStrictEqual(["done"]);
    // The try again reads which turn is the worker's latest, and decides there.
    const reads = spyOn(env.agentStore, "getLatestWakeForThread");
    await waitUntil(() => reads.mock.calls.length > 0, { label: "the report tried again" });
    expect(reports()).toStrictEqual(["done"]);
    expect(workStore.getByWorker(workerId)!.failedMessage).toBeNull();
    expect(workStore.getReportedState(workerId)).toBe("done");
  } finally {
    logged.mockRestore();
    runtime?.dispose();
  }
});


// Through the runtime: a turn's report carries its last reply, unless that
// reply already went up as the answer to the manager's message.
test("the runtime's report of a turn carries its last reply, unless the reply already answered the manager", async () => {
  const env = freshStoresEnv("md-report-runtime-last-reply-");
  let runtime: ReturnType<typeof buildAgentRuntime> | undefined;
  try {
    const projectId = seedProject(env.projects, { name: "project-1" });
    const workerId = seedWorker(env.workers, projectId, { name: "evicthook" });
    const owner = env.agentStore.createManagerThread("project-2 cache expiry");
    env.workers.setOwner(workerId, owner.id);
    const worker = env.agentStore.getOrCreateThread("worker", workerId);
    runtime = testAgentRuntime(env, { workStore: new WorkItemStore(env.store.db) });
    (runtime.wakeScheduler as unknown as { wake: () => string }).wake = () => "wk_recorded";
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    const lastReport = () => JSON.parse((env.store.db.prepare("select content from agent_mailbox where source = 'worker-report' order by rowid desc limit 1").get() as { content: string }).content).text as string;
    const plans = new PlanStore(env.store.db);

    plans.update(workerId, { steps: [{ title: "Wire", status: "done", note: "ok" }] });
    const alone = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
    env.agentStore.appendMessage({ threadId: worker.id, role: "assistant", source: "self", wakeId: alone.id, content: { type: "assistant", text: "Hook wired; tests pass." } });
    env.agentStore.finishWake(alone.id, "finished");
    await deps.postWakeHook!(worker.id, stub<PostWakeInfo>({ wakeId: alone.id, status: "finished" }));
    expect(lastReport().endsWith("\n\nLast reply:\nHook wired; tests pass.")).toBe(true);

    plans.update(workerId, { steps: [{ id: 1, status: "blocked", note: "waits on review" }] });
    env.agentStore.enqueueMailboxMessage({
      threadId: worker.id, role: "user", source: "manager", sourceThreadId: owner.id,
      content: { type: "text", text: "Where is it?", metadata: workerMessageRequestMetadata() }
    });
    const asked = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
    env.agentStore.drainMailboxToMessages(worker.id, asked.id);
    env.agentStore.appendMessage({ threadId: worker.id, role: "assistant", source: "self", wakeId: asked.id, content: { type: "assistant", text: "Blocked on review." } });
    env.agentStore.finishWake(asked.id, "finished");
    await deps.postWakeHook!(worker.id, stub<PostWakeInfo>({ wakeId: asked.id, status: "finished" }));
    expect(lastReport()).toContain(": blocked — ");
    expect(lastReport()).not.toContain("Last reply:");
  } finally {
    runtime?.dispose();
  }
});

// A question the worker reported mid-turn and then cleared told the manager;
// its turn's end is no silent stop.
test("a turn that reported a question mid-turn, then cleared it, is no silent stop", async () => {
  const env = freshStoresEnv("md-report-runtime-silent-asked-");
  let runtime: ReturnType<typeof buildAgentRuntime> | undefined;
  try {
    const projectId = seedProject(env.projects, { name: "project-1" });
    const workerId = seedWorker(env.workers, projectId, { name: "evicthook" });
    const owner = env.agentStore.createManagerThread("project-2 cache expiry");
    env.workers.setOwner(workerId, owner.id);
    const worker = env.agentStore.getOrCreateThread("worker", workerId);
    runtime = testAgentRuntime(env, { workStore: new WorkItemStore(env.store.db), managerSweep: { delayMs: 3_600_000, timers: { setTimeout: () => ({}), clearTimeout: () => {} } as never } });
    (runtime.wakeScheduler as unknown as { wake: () => string }).wake = () => "wk_recorded";
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    const keys = () => (env.store.db.prepare("select content from agent_mailbox where source = 'worker-report' order by rowid").all() as Array<{ content: string }>)
      .map((row) => workerReportOf(JSON.parse(row.content))?.key);
    const update = runtime.scopes.worker.toolDefinitions.find((tool) => tool.name === "update_plan")!;
    const ctx = toolContext({
      threadId: worker.id, wakeId: "w",
      scope: { kind: "worker", worker: { workingDir: null }, project: { workingDir: "/tmp" } },
      worker: env.workers.getById(workerId) ?? undefined
    });
    const turn = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
    await update.handler({ steps: [{ title: "Wire", status: "in_progress" }], openQuestions: ["Keep the old flag?"] }, ctx);
    await update.handler({ steps: [{ id: 1, note: "decided myself" }], openQuestions: [] }, ctx);
    env.agentStore.finishWake(turn.id, "finished");
    await deps.postWakeHook!(worker.id, stub<PostWakeInfo>({ wakeId: turn.id, status: "finished" }));
    expect(keys()).toStrictEqual(["input"]);
    // Its next turn told it nothing: that one is.
    const quiet = env.agentStore.createWake({ threadId: worker.id, reason: "alarm", triggerMessageId: null });
    env.agentStore.finishWake(quiet.id, "finished");
    await deps.postWakeHook!(worker.id, stub<PostWakeInfo>({ wakeId: quiet.id, status: "finished" }));
    expect(keys()).toStrictEqual(["input", "silent"]);
  } finally {
    runtime?.dispose();
  }
});
