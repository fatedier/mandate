import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { createWindowExtractor, windowExtraction } from "../src/server/runtime/agent-memory-hooks.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { createMockLLM } from "./helpers/mock-llm.js";
test("a worker extracts into its project with its task record; a manager lists its projects first; the personal agent lists every project", () => {
  const env = freshStoresEnv("md-memory-hooks-");
  const project1 = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const project4 = seedProject(env.projects, { name: "project-4", tmuxSessionName: "md-project-4" });
  const manager = env.agentStore.createManagerThread("t");
  // The worker is in the older project, so "its projects first" differs from
  // listActive's own order (newest first).
  const workerId = seedWorker(env.workers, project1, { ownerThreadId: manager.id, name: "Row export" });
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
  const deps = { agentStore: env.agentStore, projectsStore: env.projects, workersStore: env.workers };

  expect(windowExtraction(workerThread.id, [], deps)).toStrictEqual({
    messages: [],
    projects: [{ id: project1, name: "project-1" }],
    worker: { workerId, projectId: project1, name: "Row export" }
  });
  expect(env.projects.listActive().map((p) => p.name)).toStrictEqual(["project-4", "project-1"]);
  expect(windowExtraction(manager.id, [], deps)!.projects.map((p) => p.name)).toStrictEqual(["project-1", "project-4"]);
  const personal = env.agentStore.getOrCreateThread("personal", null);
  expect(windowExtraction(personal.id, [], deps)).toStrictEqual({
    messages: [],
    projects: expect.arrayContaining([{ id: project1, name: "project-1" }, { id: project4, name: "project-4" }]),
    worker: null
  });
});

// The archive hooks hand the whole window over before the archive is written,
// so a compression that finishes afterwards must not hand its part over again.
test("an archived thread or an archived worker has no window left to extract", () => {
  const env = freshStoresEnv("md-memory-hooks-closed-");
  const project1 = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const manager = env.agentStore.createManagerThread("t");
  const workerId = seedWorker(env.workers, project1, { ownerThreadId: manager.id, name: "Row export" });
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
  const deps = { agentStore: env.agentStore, projectsStore: env.projects, workersStore: env.workers };

  env.workers.archive(workerId);
  expect(windowExtraction(workerThread.id, [], deps)).toBeNull();
  env.agentStore.archiveThread(manager.id);
  expect(windowExtraction(manager.id, [], deps)).toBeNull();
});

test("an extraction that fails does not hold up the ones after it", async () => {
  const env = freshStoresEnv("md-memory-hooks-queue-fail-");
  const projectId = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const manager = env.agentStore.createManagerThread("t");
  const threads = ["first", "second"].map((name) => {
    const workerId = seedWorker(env.workers, projectId, { ownerThreadId: manager.id, name, tmuxWindowName: name });
    const thread = env.agentStore.getOrCreateThread("worker", workerId);
    const message = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: `Work on ${name}` } });
    return { thread, message };
  });
  const model = createMockLLM([
    { error: new Error("provider down") },
    { text: JSON.stringify({ entries: [{ type: "knowledge", scope: "project", projectId, content: "project-1 builds with make." }] }) }
  ]);
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
  const extractor = createWindowExtractor({
    agentStore: env.agentStore, projectsStore: env.projects, workersStore: env.workers,
    memory, records: new WorkerRecordStore(env.store.db),
    route: () => ({ candidates: [{ model, provider: "openai", supportsReasoning: undefined }], repeatCheck: [] }),
    budgetTokens: () => 50_000,
    sse: { emit: () => {} }
  });
  for (const { thread, message } of threads) extractor.extractWindow(thread.id, "worker_archive", [message]);
  const busy = () => threads.some(({ thread }) => extractor.inFlight(thread.id));
  for (let i = 0; i < 400 && busy(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(busy()).toBe(false);
  expect(memory.listAvailable({ scope: "project", projectId }).map((m) => m.content)).toStrictEqual(["project-1 builds with make."]);
});
