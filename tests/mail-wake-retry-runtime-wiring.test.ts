import { expect, test } from "bun:test";
import { buildAgentRuntime } from "../src/server/runtime/agent-runtime.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { toolContext } from "./helpers/typed.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";

// The runtime, not the senders: mail put in an idle thread's mailbox by a
// sender outside that thread's release, whose wake the database refuses
// (another writer holding it), is left queued and the thread's follow-up is
// tried again — the sender carries on. Before, the throw reached the sender:
// a tool failed after its mail was queued, a reply relay skipped the callers
// after the first, a start-up with queued mail did not start.

function build(env: ReturnType<typeof freshStoresEnv>, workStore = new WorkItemStore(env.store.db)) {
  return testAgentRuntime(env, {
    workStore
  });
}

/** Wakes of the threads named are refused; every retry asked for is recorded. */
function refuseWakes(runtime: ReturnType<typeof buildAgentRuntime>, refused: (threadId: string) => boolean) {
  const retried: string[] = [];
  const scheduler = runtime.wakeScheduler as unknown as {
    wake: WakeScheduler["wake"];
    retryFollowUp: WakeScheduler["retryFollowUp"];
  };
  scheduler.wake = (threadId) => {
    if (refused(threadId)) throw new Error("database is locked");
    return "wk_other";
  };
  scheduler.retryFollowUp = (threadId) => { retried.push(threadId); };
  return retried;
}

test("a thread notice to the personal agent whose wake is refused stays queued and its follow-up is tried again", async () => {
  const env = freshStoresEnv("md-mail-retry-notice-");
  let runtime: ReturnType<typeof buildAgentRuntime> | undefined;
  try {
    runtime = build(env);
    const personal = env.agentStore.getOrCreatePersonalThread();
    const followed = env.agentStore.createManagerThread("Docs overhaul");
    env.agentStore.createWake({ threadId: followed.id, reason: "user", triggerMessageId: null });
    const armed = runtime.handoffs.awaitStop({ personalThreadId: personal.id, threadId: followed.id });
    if (!("handoff" in armed)) throw new Error("expected a wait");
    const retried = refuseWakes(runtime, (threadId) => threadId === personal.id);
    const questions = runtime.scopes.manager.toolDefinitions.find((tool) => tool.name === "questions")!;
    await questions.handler({ action: "ask", question: "Push the branch?", options: [{ label: "Push" }, { label: "Hold it" }] }, toolContext({ threadId: followed.id }));
    expect(env.agentStore.queuedMailboxSources(personal.id)).toEqual(["thread-notice"]);
    expect(retried).toStrictEqual([personal.id]);
  } finally {
    runtime?.dispose();
  }
});

test("a manager's message to its worker whose wake is refused is queued: the tool says so and the worker's follow-up is tried again", async () => {
  const env = freshStoresEnv("md-mail-retry-send-");
  let runtime: ReturnType<typeof buildAgentRuntime> | undefined;
  try {
    runtime = build(env);
    const projectId = seedProject(env.projects, { name: "project-1" });
    const workerId = seedWorker(env.workers, projectId, { name: "evicthook" });
    const manager = env.agentStore.createManagerThread("project-1 cache expiry");
    env.workers.setOwner(workerId, manager.id);
    const worker = env.agentStore.getOrCreateThread("worker", workerId);
    const retried = refuseWakes(runtime, (threadId) => threadId === worker.id);
    const send = runtime.scopes.manager.toolDefinitions.find((tool) => tool.name === "message_worker")!;
    const result = await send.handler({ workerId: workerId, message: "Which hook did you pick?" }, toolContext({ threadId: manager.id }));
    expect(result).toMatchObject({ workerThreadId: worker.id, status: "queued" });
    expect(env.agentStore.queuedMailboxSources(worker.id)).toEqual(["manager"]);
    expect(retried).toStrictEqual([worker.id]);
  } finally {
    runtime?.dispose();
  }
});
