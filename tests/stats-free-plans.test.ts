import { expect, test } from "bun:test";
import { readFigureReasons } from "../src/server/modules/activity/activity-summary.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryDreamer } from "../src/server/modules/memory/dream.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv, seedProject } from "./helpers/fixtures.js";
import { plansOf } from "./helpers/sql-watch.js";
// Mandate never runs ANALYZE, so SQLite plans every query without statistics.
// Each read here is planned the way it must be in that state: through the
// index that answers it, never through a walk of a table that grows.

type Env = ReturnType<typeof freshStoresEnv>;

const noStats = (env: Env) => expect(env.store.db.prepare("select count(*) as n from sqlite_master where name = 'sqlite_stat1'").get()).toEqual({ n: 0 });

/** Makes the (thread_id, seq) index unique last, after every other index of
 *  the table, as an upgrade from an older schema can leave it (SQLite weighs
 *  indexes alike in the order they were made). */
function seqIndexMadeLast(env: Env): void {
  env.store.db.exec("drop index idx_agent_messages_thread_seq; create unique index idx_agent_messages_thread_seq on agent_messages(thread_id, seq)");
}

for (const [label, prepare] of [["a new database", (_env: Env) => {}], ["a database whose seq index came last", seqIndexMadeLast]] as const) {
  test(`${label}: what a person last wrote, and a thread's latest summary, are read through their own indexes`, () => {
    const env = freshStoresEnv("md-plans-person-");
    noStats(env);
    prepare(env);
    const agent = env.agentStore;
    const thread = agent.createManagerThread("Release");
    const said = agent.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "ship it" } });
    agent.appendMessage({ threadId: thread.id, role: "user", source: "compression", content: { type: "summary", summary: "before", replacedRange: [1, 1], replacedCount: 1, compactedCount: 1, retained: [] } });
    const later = agent.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "shipping" } });
    const plans = [
      ...plansOf(env.store.db, /from agent_messages/, () => expect(agent.latestPersonMessageSeq(thread.id)).toBe(said.seq)),
      ...plansOf(env.store.db, /from agent_messages/, () => expect(agent.latestPersonMessageBefore(thread.id, later.seq)?.id).toBe(said.id)),
      ...plansOf(env.store.db, /from agent_messages/, () => expect(agent.newestUserStatement(thread.id, () => true).said?.text).toBe("ship it")),
      ...plansOf(env.store.db, /from agent_messages/, () => expect(agent.latestOpenManagerThread()?.id).toBe(thread.id)),
      ...plansOf(env.store.db, /from agent_messages/, () => expect(agent.textsBefore(thread.id, "own", "9999", 5).map((t) => t.text)).toEqual(["ship it"])),
      ...plansOf(env.store.db, /from agent_messages/, () => expect(agent.textsBefore(thread.id, "relayed", "9999", 5)).toEqual([]))
    ];
    for (const plan of plans) expect(plan).toContain("idx_agent_messages_person");
    // A walk back from the newest message reads the thread's own range,
    // newest first, with no sort over the thread.
    const walk = plansOf(env.store.db, /from agent_messages m/, () => agent.forEachNewestFirst(thread.id, () => false, { afterSeq: 0, roles: ["assistant"] }));
    for (const plan of walk) {
      expect(plan).toContain("idx_agent_messages_thread_seq");
      expect(plan).not.toContain("TEMP B-TREE");
    }
    const window = plansOf(env.store.db, /source = 'compression'/, () => agent.getActiveMessages(thread.id));
    for (const plan of window) expect(plan).toContain("idx_agent_messages_compression");
  });
}

/** A user memory and a project memory, with a brief for each of them. */
async function memoriesWithBriefs(env: Env, projectId: string) {
  const provider = new LocalMemoryProvider(env.store.db, { embedder: { model: "test", embed: async () => [1, 0] } });
  await provider.remember({ scope: "user", type: "preference", source: "agent", content: "Replies stay short." });
  await provider.remember({ scope: "project", projectId, type: "knowledge", source: "agent", content: "Export API is rows-only." });
  provider.putBrief({ scope: "user", projectId: null, content: "user brief", inputDigest: "older", builtAt: "2026-10-20T00:00:00.000Z" });
  provider.putBrief({ scope: "project", projectId, content: "project brief", inputDigest: "older", builtAt: "2026-10-20T00:00:00.000Z" });
  return provider;
}

// A tick asks of every partition whether its memories changed since its
// brief and whether any are left: a digest of ids and times, and a yes or
// no. Both come from the index, never from the memories' text.
test("a dream tick learns what changed from the index alone", async () => {
  {
    const env = freshStoresEnv("md-plans-dream-tick-");
    const projectId = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
    const provider = await memoriesWithBriefs(env, projectId);
    const dreamer = new MemoryDreamer({ db: env.store.db, memory: new MemoryManager(provider), agentStore: env.agentStore, records: new WorkerRecordStore(env.store.db), projectsStore: env.projects, contextLimitTokens: 200_000, candidates: [{ model: createMockLLM([]), provider: "openai" }] });
    const plans = plansOf(env.store.db, /from memory_entries/, () => {
      expect(dreamer.needsRun({ kind: "user" })).toBe(true);
      expect(dreamer.needsRun({ kind: "project", projectId })).toBe(true);
      expect(dreamer.unusedSinceBrief({ kind: "project", projectId })).toBe(Date.parse("2026-10-20T00:00:00.000Z"));
    });
    for (const plan of plans) expect(plan).toContain("USING COVERING INDEX idx_memory_entries_listing");
  }
});

test("llm_calls status filters and failure reasons use partial status indexes without temp sorts", () => {
  const env = freshStoresEnv("md-plans-status-partial-");
  noStats(env);
  const failedLogPlans = plansOf(env.store.db, /from llm_calls/, () => {
    env.store.listLlmCallSummaries(20, { status: "failed" });
  });
  expect(failedLogPlans).toHaveLength(1);
  expect(failedLogPlans[0]).toContain("idx_llm_calls_failed");
  expect(failedLogPlans[0]).not.toContain("TEMP B-TREE");

  const runningLogPlans = plansOf(env.store.db, /from llm_calls/, () => {
    env.store.listLlmCallSummaries(20, { status: "running", purpose: "agent_wake_step" });
  });
  expect(runningLogPlans).toHaveLength(1);
  expect(runningLogPlans[0]).toContain("idx_llm_calls_running");
  expect(runningLogPlans[0]).not.toContain("TEMP B-TREE");

  const abortedLogPlans = plansOf(env.store.db, /from llm_calls/, () => {
    env.store.listLlmCallSummaries(20, { status: "aborted" });
  });
  expect(abortedLogPlans).toHaveLength(1);
  expect(abortedLogPlans[0]).toContain("idx_llm_calls_failed");
  expect(abortedLogPlans[0]).not.toContain("TEMP B-TREE");

  const succeededLogPlans = plansOf(env.store.db, /from llm_calls/, () => {
    env.store.listLlmCallSummaries(20, { status: "succeeded" });
  });
  expect(succeededLogPlans).toHaveLength(1);
  expect(succeededLogPlans[0]).toContain("idx_llm_calls_created");
  expect(succeededLogPlans[0]).not.toContain("TEMP B-TREE");

  const reasonPlans = plansOf(env.store.db, /from llm_calls/, () => {
    readFigureReasons(env.store.db, "2026-11-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
  });
  expect(reasonPlans).toHaveLength(1);
  expect(reasonPlans[0]).toContain("idx_llm_calls_failed");
});
