import { expect, test } from "bun:test";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { stub } from "./helpers/typed.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { extractFromWindow, type ExtractionTrigger } from "../src/server/modules/memory/extraction.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
const said = (text: string) => stub<AgentMessage>({ id: `m_${text.length}`, threadId: "thr_1", role: "user", source: "user", seq: 1, createdAt: "2026-10-07T00:00:00.000Z", content: { type: "text", text } });
const projects = [{ id: "proj_project1", name: "project-1" }, { id: "proj_project4", name: "project-4" }];

// Each test's record store, by its memory manager (setup makes both).
const recordsOf = new Map<MemoryManager, WorkerRecordStore>();

function run(memory: MemoryManager, output: unknown, options: {
  messages?: AgentMessage[];
  worker?: { workerId: string; projectId: string; name: string } | null;
  trigger?: ExtractionTrigger;
  projectList?: typeof projects;
} = {}) {
  const model = createMockLLM([{ text: JSON.stringify(output) }]);
  const result = extractFromWindow({
    memory, records: recordsOf.get(memory)!, candidates: [{ model, provider: "openai", supportsReasoning: undefined }], repeatCheck: [],
    trigger: options.trigger ?? "compression", threadId: "thr_1",
    messages: options.messages ?? [said("From now on project-1 commit messages are written in English")],
    projects: options.projectList ?? projects, worker: options.worker ?? null, budgetTokens: 50_000
  });
  return { model, result };
}

function setup() {
  const env = freshStoresEnv("md-window-extract-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
  const records = new WorkerRecordStore(env.store.db);
  recordsOf.set(memory, records);
  // A worker of a real project: its record belongs to it.
  const projectId = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const worker = { workerId: seedWorker(env.workers, projectId, { name: "CSV export", tmuxWindowName: "csv" }), projectId, name: "CSV export" };
  return { env, memory, records, worker };
}

test("a window without the user's words takes its first conversation row as the source, never a context row", async () => {
  const { memory } = setup();
  const context = stub<AgentMessage>({ id: "m_context", threadId: "thr_1", role: "user", source: "runtime-context", seq: 1, createdAt: "2026-09-01T07:00:00.000Z", content: { type: "text", text: "RUNTIME" } });
  const reply = stub<AgentMessage>({ id: "m_reply", threadId: "thr_1", role: "assistant", source: "self", seq: 2, createdAt: "2026-09-01T07:10:00.000Z", content: { type: "assistant", text: "project-4 releases from a script.", toolCalls: [] } });
  const { result } = run(memory, { entries: [{ type: "knowledge", scope: "project", projectId: "proj_project4", content: "project-4 releases from a script." }] }, { messages: [context, reply] });
  await result;
  expect(memory.listAvailable({ scope: "project", projectId: "proj_project4" })[0]?.sourceMessageId).toBe("m_reply");
});

test("a project entry needs a listed project; with one project listed it goes there", async () => {
  const { memory } = setup();
  const unknown = run(memory, { entries: [{ type: "knowledge", scope: "project", projectId: "proj_x", content: "x" }] });
  expect(await unknown.result).toMatchObject({ created: 0, rejected: 1 });
  const single = run(memory, { entries: [{ type: "knowledge", scope: "project", content: "project-1 uses project-2." }] },
    { projectList: [projects[0]!] });
  expect(await single.result).toMatchObject({ created: 1 });
  expect(memory.listAvailable({ scope: "project", projectId: "proj_project1" })).toHaveLength(1);
});

test("a failed extraction does not hold up the same worker's next window", async () => {
  const { memory, worker } = setup();
  const failed = run(memory, { entries: "not a list" }, { worker });
  const next = run(memory, { entries: [], taskRecord: "Done: patch 1." }, { worker, trigger: "worker_archive" });
  await expect(failed.result).rejects.toThrow("did not match schema");
  expect(await next.result).toMatchObject({ taskRecord: "created" });
});

test("null or blank optional projectId and null userQuote do not drop valid user memories", async () => {
  const { memory } = setup();
  const { result } = run(memory, {
    entries: [
      { type: "preference", scope: "user", projectId: "", userQuote: null, memoryId: null, content: "Write concise lowercase commit messages." },
      { type: "knowledge", scope: "user", projectId: null, userQuote: null, content: "Staging deploys require manual approval." },
      { type: "knowledge", scope: "project", projectId: "", userQuote: null, content: "project-1 runs bun tests in CI." }
    ]
  }, { projectList: [projects[0]!] });
  expect(await result).toMatchObject({ created: 3, rejected: 0 });
  expect(memory.listAvailable({ scope: "user", projectId: null })).toHaveLength(2);
  expect(memory.listAvailable({ scope: "project", projectId: "proj_project1" })).toHaveLength(1);
});
