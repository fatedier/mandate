import { expect, test } from "bun:test";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { extractFromWindow, type ExtractionWorker } from "../src/server/modules/memory/extraction.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import type { MemoryRememberInput } from "../src/server/modules/memory/types.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
// Memory merge at write: extraction reads the memories written or changed in
// the last 48 hours in the scopes it may write to, so it does not write them
// again, and rewrites one of them when the window adds to it.

let env: StoresEnv | null = null;

const NOW = Date.parse("2026-10-20T10:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const said = (text: string) => stub<AgentMessage>({ id: "m_1", threadId: "thr_1", role: "user", source: "user", seq: 1, createdAt: hoursAgo(0.5), content: { type: "text", text } });
function setup() {
  env = freshStoresEnv("md-merge-at-write-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
  const project1 = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const project4 = seedProject(env.projects, { name: "project-4", tmuxSessionName: "md-project-4" });
  /** A memory as it was written `age` hours before NOW. */
  const store = async (age: number, input: Partial<MemoryRememberInput> & { content: string }) => {
    const entry = await memory.remember({ scope: "project", projectId: project1, type: "knowledge", source: "extraction", ...input });
    env!.store.db.prepare("update memory_entries set updated_at = ?, created_at = ? where id = ?").run(hoursAgo(age), hoursAgo(age), entry.id);
    return (await memory.get(entry.id))!;
  };
  const projects = [{ id: project1, name: "project-1" }, { id: project4, name: "project-4" }];
  return { memory, project1, project4, projects, store };
}

function extract(t: ReturnType<typeof setup>, opts: {
  worker?: ExtractionWorker | null;
  projects?: Array<{ id: string; name: string }>;
  answer?: unknown;
  messages?: AgentMessage[];
  /** Runs while the model answers, before its answer comes back. */
  meanwhile?: () => Promise<unknown>;
} = {}) {
  const model = createMockLLM([{ text: JSON.stringify(opts.answer ?? { entries: [] }) }]);
  if (opts.meanwhile) {
    const answer = model.doStream.bind(model);
    model.doStream = async (call) => { await opts.meanwhile!(); return answer(call); };
  }
  const result = extractFromWindow({
    memory: t.memory, records: new WorkerRecordStore(env!.store.db), candidates: [{ model, provider: "openai", supportsReasoning: undefined }], repeatCheck: [],
    trigger: "compression", threadId: "thr_1", messages: opts.messages ?? [said("Notes on project-1")],
    projects: opts.projects ?? t.projects, worker: opts.worker ?? null, budgetTokens: 50_000, now: NOW
  });
  return { model, result };
}

// ---- rewriting a listed memory ----

const entry = (projectId: string, content: string, memoryId?: string, extra: Record<string, unknown> = {}) =>
  ({ type: "knowledge", scope: "project", projectId, content, ...(memoryId === undefined ? {} : { memoryId }), ...extra });
// The source is where the memory's words come from: new words of the user
// move it to where they said them; a rewrite without them leaves it.
test("a rewrite with the user's words points the memory at where they said them", async () => {
  const t = setup();
  const theirs = await t.store(3, { scope: "user", projectId: null, type: "preference", source: "user", userQuote: "replies stay short", content: "Replies stay short.", sourceThreadId: "thr_old", sourceMessageId: "m_old" });
  const words = said("From now on replies stay short and in English");
  const quoted = extract(t, { messages: [words], answer: { entries: [{ type: "preference", scope: "user", content: "Replies stay short and in English.", memoryId: theirs.id, userQuote: "replies stay short and in English" }] } });
  expect(await quoted.result).toMatchObject({ updated: 1 });
  expect(await t.memory.get(theirs.id)).toMatchObject({ sourceThreadId: "thr_1", sourceMessageId: words.id });
  const unquoted = extract(t, { answer: { entries: [{ type: "preference", scope: "user", content: "Replies stay short, in English, with no headings.", memoryId: theirs.id }] } });
  expect(await unquoted.result).toMatchObject({ updated: 1 });
  expect(await t.memory.get(theirs.id)).toMatchObject({ sourceThreadId: "thr_1", sourceMessageId: words.id });
});

test("a memory the window rewrites, or sends back unchanged, is noted as said again in this conversation; a new entry is not", async () => {
  const t = setup();
  const grown = await t.store(2, { content: "Exports are CSV." });
  const same = await t.store(3, { content: "Imports are JSON." });
  await extract(t, { answer: { entries: [
    entry(t.project1, "Exports are CSV with a header row.", grown.id),
    entry(t.project1, "Imports are JSON.", same.id),
    entry(t.project1, "Backups run nightly.")
  ] } }).result;
  expect(env!.store.db.prepare("select memory_id, kind, thread_id, agent, rank from memory_uses order by rowid").all()).toEqual([
    { memory_id: grown.id, kind: "restated", thread_id: "thr_1", agent: null, rank: null },
    { memory_id: same.id, kind: "restated", thread_id: "thr_1", agent: null, rank: null }
  ]);
});
