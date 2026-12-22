import { expect, test } from "bun:test";
import { createRetiredThreadGuard } from "../src/server/runtime/retired-threads.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { newId } from "../src/server/platform/ids.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { stub } from "./helpers/typed.js";
import type { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
// An archived worker could go on waking on its own alarms: archiving touched
// neither its worker thread nor the alarms that thread had scheduled. Nothing
// may wake a retired worker's conversation on its own; the user still can.

function setup() {
  const env = freshStoresEnv("md-retired-");
  const projectId = seedProject(env.projects);
  const workerId = seedWorker(env.workers, projectId);
  const otherWorkerId = seedWorker(env.workers, projectId, { name: "G", tmuxWindowName: "g" });
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  const cancelled: string[] = [];
  const stopped: string[] = [];
  const guard = createRetiredThreadGuard({
    agentStore: env.agentStore,
    workersStore: env.workers,
    backgroundTasks: new BackgroundTaskStore(env.store.db),
    cancelThreadWakeSources: (threadId) => cancelled.push(threadId),
    stopBackgroundTasks: (threadId) => stopped.push(threadId)
  });
  return { env, projectId, workerId, otherWorkerId, worker, guard, cancelled, stopped };
}

/** A subagent of `parentThreadId` as the service makes one: its thread in the
 *  subagent scope, made for the task's id, then its task naming that thread. */
function subagentOf(env: ReturnType<typeof freshStoresEnv>, parentThreadId: string) {
  const taskId = newId("task");
  const child = env.agentStore.createSubagentThread(taskId);
  const task = new BackgroundTaskStore(env.store.db).create({ id: taskId, parentThreadId, childThreadId: child.id, type: "general", title: "project-1 retry call sites", task: "Find every call site of retryWake in project-1." });
  return { task, child };
}

// A project archive calls no hook: the first wake refused is where a retired
// worker's subagents stop, whether the wake was the worker's or a subagent's.
test("a refused wake stops the retired conversation's subagents: a subagent's refusal stops its parent's, a worker's its own", () => {
  const { env, workerId, worker, guard, cancelled, stopped } = setup();
  const { child } = subagentOf(env, worker.id);
  env.workers.archive(workerId);
  const { scheduler: wakes } = scheduler(env, guard);
  expect(wakes.wake(child.id, "subagent-task", null)).toBe(null);
  expect(wakes.wake(worker.id, "subagent-result", null)).toBe(null);
  expect(countWakes(env, child.id) + countWakes(env, worker.id)).toBe(0);
  expect(cancelled).toStrictEqual([child.id, worker.id]);
  expect(stopped).toStrictEqual([worker.id, worker.id]);
});

const STUB_DISPATCHER = stub<ToolDispatcher>({ registry: stub<ToolRegistry>({ tools: {} }), async dispatch() { return { result: {} }; } });

function scheduler(env: ReturnType<typeof freshStoresEnv>, guard: ReturnType<typeof createRetiredThreadGuard>, replies = 1) {
  return createTestWakeScheduler({
    agentStore: env.agentStore,
    buildSystemPrompt: () => "system",
    toolDispatcherForThread: () => STUB_DISPATCHER,
    llmModel: createMockLLM(Array.from({ length: replies }, () => ({ text: "done", finishReason: "stop" as const }))),
    isThreadRetired: guard.isThreadRetired,
    onRetiredWakeRefused: guard.onRetiredWakeRefused
  });
}

function countWakes(env: ReturnType<typeof freshStoresEnv>, threadId: string): number {
  return (env.store.db.prepare("select count(*) c from agent_wakes where thread_id = ?").get(threadId) as { c: number }).c;
}

test("an internal wake that borrows the user reason is refused; a person's is not", async () => {
  // Mailbox flushes, task wakes and worker-message replies wake with reason
  // "user" but no triggering message of the user's own.
  const { env, workerId, worker, guard } = setup();
  env.workers.archive(workerId);
  const { scheduler: wakes, waitForWake } = scheduler(env, guard, 2);
  const say = (source: "user" | "voice" | "worker-message" | "manager") => env.agentStore.appendMessage({
    threadId: worker.id, role: "user", source, content: { type: "text", text: `from ${source}` }
  }).id;
  expect(wakes.wake(worker.id, "user", null)).toBe(null);
  expect(wakes.wake(worker.id, "user", say("worker-message"))).toBe(null);
  expect(wakes.wake(worker.id, "user", say("manager"))).toBe(null);
  expect(countWakes(env, worker.id)).toBe(0);

  const voiceWake = wakes.wake(worker.id, "user", say("voice"));
  expect(typeof voiceWake).toBe("string");
  await waitForWake(voiceWake!);
  const chatWake = wakes.wake(worker.id, "user", say("user"));
  expect(typeof chatWake).toBe("string");
  await waitForWake(chatWake!);
  // Allowed means it ran to the end, not merely that a row was created.
  expect([voiceWake, chatWake].map((id) => env.agentStore.getWakeById(id!)?.status)).toEqual(["finished", "finished"]);
});
