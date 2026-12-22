import { expect, test } from "bun:test";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { conversationScopeOf, subagentParentOf } from "../src/server/modules/agent/subagent-threads.js";
import { newId } from "../src/server/platform/ids.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";

function setup() {
  const env = freshStoresEnv("md-subagent-threads-");
  const tasks = new BackgroundTaskStore(env.store.db);
  const subagentOf = (parentThreadId: string) => {
    const taskId = newId("task");
    const child = env.agentStore.createSubagentThread(taskId);
    tasks.create({ id: taskId, parentThreadId, childThreadId: child.id, type: "general", title: "Notes", task: "Find the notes." });
    return child;
  };
  return { ...env, tasks, subagentOf, deps: { agentStore: env.agentStore, backgroundTasks: tasks } };
}

test("a thread's calls follow its own scope; a subagent's follow the thread that started it, and none when that is gone", () => {
  const s = setup();
  const projectId = seedProject(s.projects);
  const worker = s.agentStore.getOrCreateThread("worker", seedWorker(s.workers, projectId));
  const manager = s.agentStore.createManagerThread("Release 0.72");
  const personal = s.agentStore.getOrCreatePersonalThread();
  for (const [thread, scope] of [[worker, "worker"], [manager, "manager"], [personal, "personal"]] as const) {
    expect(conversationScopeOf(s.deps, thread.id)).toBe(scope);
    expect(subagentParentOf(s.deps, thread.id)).toBeNull();
    const child = s.subagentOf(thread.id);
    expect(subagentParentOf(s.deps, child.id)?.id).toBe(thread.id);
    expect(conversationScopeOf(s.deps, child.id)).toBe(scope);
  }
  expect(conversationScopeOf(s.deps, "thr_gone")).toBeUndefined();
  const orphan = s.agentStore.createSubagentThread("task_without_row");
  expect(subagentParentOf(s.deps, orphan.id)).toBeNull();
  expect(conversationScopeOf(s.deps, orphan.id)).toBeUndefined();
  const ofDeleted = s.subagentOf("thr_deleted");
  expect(conversationScopeOf(s.deps, ofDeleted.id)).toBeUndefined();
  // No nesting: a subagent's thread is no one's parent.
  const nested = s.subagentOf(s.subagentOf(manager.id).id);
  expect(subagentParentOf(s.deps, nested.id)).toBeNull();
  expect(conversationScopeOf(s.deps, nested.id)).toBeUndefined();
});
