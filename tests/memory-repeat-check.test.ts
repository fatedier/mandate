import { expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { stub } from "./helpers/typed.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { type JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import { LocalMemoryProvider, type MemoryEmbedder } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { extractFromWindow } from "../src/server/modules/memory/extraction.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import type { MemoryRememberInput } from "../src/server/modules/memory/types.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { llmCallDetails } from "./helpers/llm-calls.js";
import { archiveMemory, updateMemory } from "./helpers/memory-writes.js";

// Memory repeat check: before extraction stores a memory, a judgement reads it
// beside the stored memories most like it; one that would add nothing is not
// stored. No answer, or no model, and it is stored as before.

let env: StoresEnv | null = null;

// ---- inside extraction ----

const said = (text: string) => stub<AgentMessage>({ id: "m_1", threadId: "thr_1", role: "user", source: "user", seq: 1, createdAt: "2026-10-07T00:00:00.000Z", content: { type: "text", text } });
const projects = [{ id: "proj_alpha", name: "alpha" }, { id: "proj_beta", name: "beta" }];
type Entry = { type: "preference" | "knowledge"; scope: "user" | "project"; projectId?: string; content: string; userQuote?: string };
const knowledge = (content: string, projectId = "proj_alpha"): Entry => ({ type: "knowledge", scope: "project", projectId, content });

function setup(embedder: MemoryEmbedder | null = null) {
  env = freshStoresEnv("md-repeat-check-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db, { embedder }));
  const store = (input: Partial<MemoryRememberInput> & { content: string }) =>
    memory.remember({ scope: "project", projectId: "proj_alpha", type: "knowledge", source: "extraction", ...input });
  return { memory, store };
}

/** A decision model answering through an injected fetch: no network. */
function decisionServer(answer: (state: string) => Record<string, number> | Response | Promise<Record<string, number>>) {
  const states: string[] = [];
  const candidate: JudgementCandidate = {
    kind: "decision", baseURL: "https://gw.example/v1", apiKey: "sk-gw", model: "vendor/judge-1",
    recorder: new AgentLlmCallRecorder({ store: env!.store, provider: "gw", model: "vendor/judge-1", baseURL: "", apiMode: "decisions" }),
    fetch: async (input, init) => {
      const body = await new Request(input, init).json() as { state: string };
      states.push(body.state);
      const reply = await answer(body.state);
      return reply instanceof Response ? reply : Response.json({
        id: "gen-dec-1", model: "vendor/judge-1",
        answers: { status: { type: "choice", choice: "new", confidence: 1, probabilities: reply } },
        usage: { input_tokens: 10, output_tokens: 1 }
      });
    }
  };
  return { candidate, states };
}

function extract(memory: MemoryManager, entries: Entry[], repeatCheck: JudgementCandidate[], messages = [said("Notes on alpha")]) {
  return extractFromWindow({
    memory, records: stub<WorkerRecordStore>(), candidates: [{ model: createMockLLM([{ text: JSON.stringify({ entries }) }]), provider: "openai", supportsReasoning: undefined }],
    repeatCheck, trigger: "compression", threadId: "thr_1", messages, projects, worker: null, budgetTokens: 50_000
  });
}
const contents = (memory: MemoryManager, projectId = "proj_alpha") => memory.listAvailable({ scope: "project", projectId }).map((e) => e.content).sort();
/** The stored memories a state listed. */
const listed = (state: string) => state.split("\n").filter((line) => /^\d+\. /.test(line)).map((line) => line.replace(/^\d+\. /, ""));

// The dream may move, rewrite or archive a memory while the model is asked:
// an answer about memories that changed meanwhile is not acted on.
test("a repeat answer about a stored memory that changed while it was asked stores the entry, and says why", async () => {
  for (const change of ["archive", "move", "rewrite", "archived in the same millisecond"] as const) {
    const { memory, store } = setup();
    const stored = await store({ content: "alpha releases are cut on Fridays." });
    const { candidate } = decisionServer(async () => {
      if (change === "archive") await archiveMemory(memory, stored.id);
      if (change === "move") await updateMemory(memory, { id: stored.id, projectId: "proj_beta" });
      if (change === "rewrite") await updateMemory(memory, { id: stored.id, content: "alpha releases are cut on Thursdays." });
      // Archiving a project archives its memories at the wall clock's time,
      // which can be the time of their last write.
      if (change === "archived in the same millisecond") env!.store.db.prepare("update memory_entries set status = 'archived' where id = ?").run(stored.id);
      return { repeat: 0.95, new: 0.05 };
    });
    const result = await extract(memory, [knowledge("Releases of alpha are cut every Friday.")], [candidate]);
    expect([change, result.created, result.repeats]).toEqual([change, 1, 0]);
    const [row] = llmCallDetails(env!.store, 10).filter((call) => call.purpose === "memory_repeat_check");
    expect((row!.metadata?.judgement as { answer: string; notUsed?: string })).toMatchObject({ answer: "repeat", notUsed: "memory_changed" });
    // An answer not acted on is no use of what it was about.
    expect(env!.store.db.prepare("select count(*) as n from memory_uses").get()).toEqual({ n: 0 });
    env!.cleanup();
    env = null;
  }
});

test("a lookup of the stored memories that fails stores the entry, and the rest of the window with it", async () => {
  const { memory, store } = setup();
  await store({ content: "alpha releases are cut on Fridays." });
  const { candidate, states } = decisionServer(() => ({ repeat: 1 }));
  const search = memory.search.bind(memory);
  let failures = 1;
  memory.search = async (input) => {
    if (failures-- > 0) throw new Error("database is locked");
    return search(input);
  };
  const result = await extract(memory, [knowledge("Releases of alpha are cut every Friday."), knowledge("alpha's staging database is reset nightly.")], [candidate]);
  expect(result).toMatchObject({ created: 1, repeats: 1 });
  expect(contents(memory)).toEqual(["Releases of alpha are cut every Friday.", "alpha releases are cut on Fridays."]);
  expect(states).toHaveLength(1);
});

test("an entry is compared with its own scope's preferences and knowledge: not another project's, not the user's", async () => {
  const { memory, store } = setup();
  await store({ content: "deploy notes: alpha knowledge" });
  await store({ type: "preference", content: "deploy notes: alpha preference" });
  await store({ projectId: "proj_beta", content: "deploy notes: beta knowledge" });
  await store({ scope: "user", projectId: null, type: "preference", content: "deploy notes: the user's preference" });
  const { candidate, states } = decisionServer(() => ({ new: 1 }));
  await extract(memory, [knowledge("deploy notes: alpha, again"), { type: "preference", scope: "user", content: "deploy notes: the user, again" }], [candidate]);
  expect(listed(states[0]!).sort()).toEqual(["deploy notes: alpha knowledge", "deploy notes: alpha preference"]);
  expect(listed(states[1]!)).toEqual(["deploy notes: the user's preference"]);
});
