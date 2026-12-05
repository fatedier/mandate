import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { loadWindowVerdicts } from "../src/server/modules/activity/window-verdicts.js";
import { readFigureReasons } from "../src/server/modules/activity/activity-summary.js";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { WAKE_FAILURE_STATUS_SQL } from "../src/server/modules/agent/agent-store.js";
import { initializeMemorySchema } from "../src/server/modules/memory/schema.js";
import { ScheduleStore } from "../src/server/modules/schedules/schedule-store.js";
import { NotificationStore } from "../src/server/modules/notifications/notification-store.js";
import { createDirectChats } from "../src/server/modules/personal/direct-chats.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { PageStore } from "../src/server/modules/page/page-store.js";
import { VoiceCallStore } from "../src/server/modules/voice/voice-call-store.js";
import { getMandateModules } from "../src/server/modules/registry.js";
import { initializeDatabaseSchema } from "../src/server/platform/db/schema.js";
import { memoryEntryHistory } from "../src/server/modules/memory/browse.js";
import { MemoryDreamer } from "../src/server/modules/memory/dream.js";
import { listMemoryDreamRuns } from "../src/server/modules/memory/dream-runs.js";
import { listActivityFilterOptions } from "../src/server/modules/activity/filter-options.js";
import { createPriceCatalog } from "../src/server/modules/pricing/catalog.js";
import { PricingPass } from "../src/server/modules/pricing/pricing-pass.js";
import type { ProviderConfig } from "../src/server/config/types.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { recentMemoriesFor } from "../src/server/modules/memory/recent-memories.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { plansOf, plansOfAsync } from "./helpers/sql-watch.js";
import { LearnedSkillStore } from "../src/server/modules/skills/learned-skill-store.js";
import { resolveReviewTarget } from "../src/server/modules/skills/review-target.js";

// Mandate never runs ANALYZE, so SQLite plans every query without statistics.
// Each read here is planned the way it must be in that state: through the
// index that answers it, never through a walk of a table that grows.

type Env = ReturnType<typeof freshStoresEnv>;

const noStats = (env: Env) => expect(env.store.db.prepare("select count(*) as n from sqlite_master where name = 'sqlite_stat1'").get()).toEqual({ n: 0 });

test("a turn's last reply is found through its wake, not by walking its thread", () => {
  const env = freshStoresEnv("md-plans-wake-text-");
  noStats(env);
  const thread = env.agentStore.getOrCreateThread("worker", "wkr-plans");
  const wake = env.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", wakeId: wake.id, content: { type: "assistant", text: "done" } });
  const [plan] = plansOf(env.store.db, /from agent_messages/, () => expect(env.agentStore.latestAssistantTextOfWake(thread.id, wake.id)).toBe("done"));
  // Newest first by the turn's own (wake, seq) index: its rows are read
  // from the newest down until one has words, never all of them sorted.
  expect(plan).toContain("idx_agent_messages_wake_seq (wake_id=?)");
  expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
});

// A message deleted from a long conversation (tens of thousands of rows) is
// read and removed by its id: beside a list of ids, `thread_id = ?` is
// planned as a walk of every row of the thread.
test("a deleted message is found by its id, not by walking its thread", () => {
  const env = freshStoresEnv("md-plans-remove-message-");
  noStats(env);
  const thread = env.agentStore.createManagerThread("Long");
  const kept = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "kept" } });
  const gone = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "gone" } });
  const plans = plansOf(env.store.db, /from agent_messages where/, () => env.agentStore.removeMessages(thread.id, [gone.id]));
  for (const plan of plans) {
    expect(plan).toContain("sqlite_autoindex_agent_messages_1 (id=?)");
    expect(plan).not.toContain("idx_agent_messages_thread_seq");
  }
  expect(env.agentStore.getMessageById(gone.id)).toBeNull();
  expect(env.agentStore.getMessageById(kept.id)?.id).toBe(kept.id);
});

// A review request names its conversation by id or by a name the agent
// knows. Workers and threads pile up (archived ones are kept), so each is
// found through an index: a manager's workers through their owner, open
// manager threads through their own index, active workers by name through
// the active ones only.
test("a review request finds the conversation it names through indexes", () => {
  const env = freshStoresEnv("md-plans-review-target-");
  noStats(env);
  const project = seedProject(env.projects, { name: "bakery", tmuxSessionName: "md-bk" });
  const skills = new LearnedSkillStore(env.store.db, () => new Set());
  const manager = env.agentStore.createManagerThread("Bakery");
  const workerId = seedWorker(env.workers, project, { name: "cert renewal", tmuxWindowName: "md-w1", ownerThreadId: manager.id });
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
  for (const threadId of [workerThread.id, manager.id]) env.agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text: "work" } });
  const personal = env.agentStore.getOrCreatePersonalThread();
  const deps = { agentStore: env.agentStore, workersStore: env.workers, store: skills };
  const plans = plansOf(env.store.db, /from (workers|agent_threads)\b/, () => {
    expect(resolveReviewTarget(deps, manager.id, "cert renewal")?.threadId).toBe(workerThread.id);
    expect(resolveReviewTarget(deps, manager.id, workerId)?.threadId).toBe(workerThread.id);
    expect(resolveReviewTarget(deps, personal.id, "cert renewal")?.threadId).toBe(workerThread.id);
    expect(resolveReviewTarget(deps, personal.id, "Bakery")?.threadId).toBe(manager.id);
  });
  expect(plans.length).toBeGreaterThan(0);
  for (const plan of plans) expect(plan).not.toMatch(/SCAN (workers|agent_threads)(?! USING)/);
  const owned = plansOf(env.store.db, /from workers where owner_thread_id/, () => {
    env.workers.listActiveOwnedBy(manager.id);
    env.workers.listArchivedOwnedBy(manager.id);
  });
  for (const plan of owned) expect(plan).toContain("idx_workers_owner");
  const [openManagers] = plansOf(env.store.db, /from agent_threads/, () => env.agentStore.listOpenManagerThreads());
  expect(openManagers).toContain("idx_agent_threads_open_managers");
  expect(openManagers).not.toContain("USE TEMP B-TREE FOR ORDER BY");
});

test("learned skills are listed, made visible, counted and queued through indexes", () => {
  const env = freshStoresEnv("md-plans-learned-");
  noStats(env);
  const skills = new LearnedSkillStore(env.store.db, () => new Set());
  const made = skills.create({ name: "release-steps", description: "x", body: "x", where: { scope: "project", projectId: "proj_one" }, by: "review" });
  if (!made.ok) throw new Error(made.message);
  skills.recordUse(made.skill.id, "thr_w", "worker");
  skills.requestReview({ threadId: "thr_w", requestedBy: "thr_m", focus: "x", fromSeq: 1, toSeq: 2 });
  const plans = [
    ...plansOf(env.store.db, /from learned_skills/, () => skills.list({ where: { scope: "project", projectId: "proj_one" }, status: "available" })),
    ...plansOf(env.store.db, /from learned_skills/, () => skills.visible({ projectIds: ["proj_one"] })),
    ...plansOf(env.store.db, /from learned_skill_uses/, () => skills.usesSince(made.skill.id, "2026-01-01T00:00:00.000Z")),
    ...plansOf(env.store.db, /from skill_review_runs/, () => skills.nextQueuedReview())
  ];
  for (const plan of plans) expect(plan).not.toMatch(/SCAN (learned_skills|learned_skill_uses|skill_review_runs)\b/);
  // A request finds its thread's queued run through the thread, not by walking every queued run.
  const [queuedLookup] = plansOf(env.store.db, /from skill_review_runs where thread_id/, () => skills.requestReview({ threadId: "thr_other", requestedBy: "thr_m", focus: "y", fromSeq: 1, toSeq: 2 }));
  expect(queuedLookup).toContain("idx_skill_review_runs_thread");
  // The available skills of every scope are read through their status, archived ones never walked.
  const [available] = plansOf(env.store.db, /from learned_skills where/, () => skills.list({ status: "available" }));
  expect(available).toContain("idx_learned_skills_status");
  // A skill's history and an action's members are read by their keys, however long the history grows.
  for (let r = 1; r <= 33; r++) skills.change(made.skill.id, r, { body: `b ${r}`, change: "patch", by: "agent" });
  const historyPlans = [
    ...plansOf(env.store.db, /from learned_skill_versions/, () => skills.versions(made.skill.id)),
    ...plansOf(env.store.db, /from learned_skill_versions/, () => skills.history(made.skill.id)),
    ...plansOf(env.store.db, /from learned_skill_versions/, () => skills.ends(made.skill.id)),
    ...plansOf(env.store.db, /from learned_skill_actions/, () => skills.revert(made.skill.id, { by: "agent", reason: "x" }))
  ];
  for (const plan of historyPlans) expect(plan).not.toMatch(/SCAN (learned_skill_versions|learned_skill_actions)\b/);
  // The Memory page's review list reads its newest runs in order through an index.
  const [reviews] = plansOf(env.store.db, /from skill_review_runs order by/, () => skills.recentReviews(50));
  expect(reviews).toContain("idx_skill_review_runs_created");
  expect(reviews).not.toContain("USE TEMP B-TREE");
});

// Archived workers keep their conversations open: a walk that starts from
// every open worker thread reads hundreds of them for the few live workers.
test("the stalled workers are found from the active workers, not from every open worker thread", () => {
  const env = freshStoresEnv("md-plans-stalled-");
  noStats(env);
  const items = new WorkItemStore(env.store.db);
  const plans = [
    ...plansOf(env.store.db, /from workers wk/, () => items.listStalled()),
    ...plansOf(env.store.db, /from workers wk/, () => items.listStalled({ ownerThreadId: "thr_owner" }))
  ];
  for (const plan of plans) expect(plan.split(" | ")[0]).toMatch(/^(SCAN|SEARCH) wk\b/);
});

test("a worker's or a project's thread is found through the open-thread index", () => {
  const env = freshStoresEnv("md-plans-scope-");
  noStats(env);
  env.agentStore.getOrCreateThread("worker", "wkr-scope");
  const [plan] = plansOf(env.store.db, /from agent_threads/, () => expect(env.agentStore.getThreadByScope("worker", "wkr-scope")?.scopeId).toBe("wkr-scope"));
  expect(plan).toContain("idx_agent_threads_scope_active");
});

test("the manager thread the user last wrote in is found through the user's own messages", () => {
  const env = freshStoresEnv("md-plans-latest-manager-");
  const first = env.agentStore.createManagerThread("First");
  env.agentStore.createManagerThread("Second");
  env.agentStore.appendMessage({ threadId: first.id, role: "user", source: "user", content: { type: "text", text: "hello" } });
  const plans = plansOf(env.store.db, /from agent_threads t/, () => expect(env.agentStore.latestOpenManagerThread()?.id).toBe(first.id));
  expect(plans[0]).toContain("idx_agent_messages_person");
});

test("the threads with queued mail are found from the threads, not by walking the mailbox", () => {
  const env = freshStoresEnv("md-plans-queued-mail-");
  const thread = env.agentStore.createManagerThread("Mail");
  env.agentStore.enqueueMailboxMessage({ threadId: thread.id, role: "user", source: "thread-notice", content: { type: "text", text: "a report" }, triggerTurn: true });
  const [plan] = plansOf(env.store.db, /from agent_mailbox|agent_mailbox m/, () => expect(env.agentStore.listThreadIdsWithQueuedMailboxMessages()).toEqual([thread.id]));
  expect(plan).not.toMatch(/SCAN (m|agent_mailbox)\b/);
  expect(plan).toContain("idx_agent_mailbox_thread_status");
});

test("threads with queued mail come in the order of each one's first queued message, ties by that message's id", () => {
  const env = freshStoresEnv("md-plans-queued-order-");
  const a = env.agentStore.createManagerThread("A");
  const b = env.agentStore.createManagerThread("B");
  const mail = env.store.db.prepare(`insert into agent_mailbox (id, thread_id, role, source, content, trigger_turn, status, created_at)
    values (?, ?, 'user', 'thread-notice', '{"type":"text","text":"x"}', 1, 'queued', ?)`);
  const at = "2026-11-02T10:00:00.000Z";
  mail.run("mbx_Z", a.id, at);
  mail.run("mbx_M", b.id, at);
  mail.run("mbx_A", a.id, "2026-11-02T10:00:01.000Z");
  expect(env.agentStore.listThreadIdsWithQueuedMailboxMessages()).toEqual([b.id, a.id]);
  // A thread's first message is the one written first, even at the same
  // time as a later one with a smaller id.
  env.store.db.exec("delete from agent_mailbox");
  mail.run("mbx_Z", a.id, at);
  mail.run("mbx_M", b.id, at);
  mail.run("mbx_A", a.id, at);
  expect(env.agentStore.listThreadIdsWithQueuedMailboxMessages()).toEqual([b.id, a.id]);
});

test("the cache verdicts of a window read the window's calls by time, not every thread call", () => {
  const env = freshStoresEnv("md-plans-verdicts-");
  const [plan] = plansOf(env.store.db, /from llm_calls/, () => loadWindowVerdicts(env.store.db, new Date(Date.now() - 8 * 3600_000).toISOString()));
  expect(plan).toMatch(/created_at>\?/);
  expect(plan).not.toContain("(scope_type=?)");
});

test("a memory's dream actions are looked up by the memory, not by walking every action", async () => {
  const env = freshStoresEnv("md-plans-dream-actions-");
  const provider = new LocalMemoryProvider(env.store.db);
  const entry = await provider.remember({ scope: "user", type: "preference", source: "agent", content: "Replies stay short." });
  const [history] = plansOf(env.store.db, /from memory_dream_actions/, () => memoryEntryHistory(env.store.db, entry.id));
  expect(history).not.toMatch(/SCAN memory_dream_actions\b/);
  const actionsOn = (MemoryDreamer.prototype as unknown as { actionsOn(this: unknown, id: string): unknown }).actionsOn;
  const [dream] = plansOf(env.store.db, /from memory_dream_actions/, () => actionsOn.call({ options: { db: env.store.db } }, entry.id));
  expect(dream).not.toMatch(/SCAN memory_dream_actions\b/);
});

test("a memory's dream actions written in the same millisecond keep the order they were written in", async () => {
  const env = freshStoresEnv("md-plans-dream-order-");
  const provider = new LocalMemoryProvider(env.store.db);
  const kept = await provider.remember({ scope: "user", type: "preference", source: "agent", content: "Replies stay short." });
  const folded = await provider.remember({ scope: "user", type: "preference", source: "agent", content: "Keep replies brief." });
  const at = "2026-11-02T10:00:00.000Z";
  env.store.db.prepare("insert into memory_dream_runs (id, trigger, status, phase, started_at) values ('run_1', 'test', 'succeeded', 'done', ?)").run(at);
  const act = env.store.db.prepare(`insert into memory_dream_actions (id, run_id, action_type, status, memory_id, target_memory_id, reason, created_at)
    values (?, 'run_1', ?, 'applied', ?, ?, ?, ?)`);
  // One batch: the duplicate folded into the kept memory, then the kept one updated.
  act.run("act_z", "merge", folded.id, kept.id, "same rule", at);
  act.run("act_a", "update", kept.id, null, "clearer", at);
  const actionsOn = (MemoryDreamer.prototype as unknown as { actionsOn(this: unknown, id: string): Array<{ actionType: string }> }).actionsOn;
  expect(actionsOn.call({ options: { db: env.store.db } }, kept.id).map((a) => a.actionType)).toEqual(["merge", "update"]);
  const dreamed = memoryEntryHistory(env.store.db, kept.id)!.events.filter((event) => event.at === at).map((event) => event.detail);
  expect(dreamed).toEqual(["same rule", "clearer"]);
});

// Deleting a thread finds a worker's canvases through their scope index.
test("deleting a thread finds a worker's canvases through an index", () => {
  const env = freshStoresEnv("md-plans-canvas-delete-");
  const plan = (env.store.db.prepare("explain query plan select id from canvas_documents where thread_id in ('t1') or (scope = 'worker' and scope_id in ('f1'))").all() as Array<{ detail: string }>).map((row) => row.detail);
  expect(plan.some((detail) => detail.includes("idx_canvas_documents_scope_updated"))).toBe(true);
});

test("the Activity log's filter options are read from indexes, never from the calls table itself", () => {
  const env = freshStoresEnv("md-plans-filter-options-");
  noStats(env);
  const db = env.store.db;
  const now = "2026-11-02T10:00:00.000Z";
  db.prepare(`insert into llm_calls (id, purpose, status, started_at, created_at, updated_at, provider, provider_name, model)
    values ('call_1', 'agent_step', 'finished', ?, ?, ?, 'openai', 'gateway', 'gpt-5.5')`).run(now, now, now);
  const plans = plansOf(db, /from llm_calls/, () => expect(listActivityFilterOptions(db)).toEqual({
    models: [{ provider: "gateway", model: "gpt-5.5" }],
    purposes: ["agent_step"]
  }));
  // The table holds every call's payloads: a read of it is the whole table from disk.
  expect(plans.map((plan) => plan.match(/SCAN llm_calls( USING COVERING INDEX \w+)?/)?.[0] ?? plan))
    .toEqual(["SCAN llm_calls USING COVERING INDEX idx_llm_calls_models", "SCAN llm_calls USING COVERING INDEX idx_llm_calls_purpose_created"]);
  // (provider_name, model, created_at) streams GROUP BY directly off the index.
  expect(plans[0]).not.toContain("TEMP B-TREE FOR GROUP BY");
});

// A provider with few calls is found through the provider index, not by
// walking every call newest first until the page fills (a provider with ten
// calls among two hundred thousand read them all). A busy one keeps the walk
// in time order: through the provider index its calls would all be sorted to
// show twenty.
test("the Logs provider filter reads a rare provider through its index and a busy one in time order", () => {
  const env = freshStoresEnv("md-plans-provider-filter-");
  noStats(env);
  const db = env.store.db;
  const insert = db.prepare(`insert into llm_calls (id, purpose, scope_type, scope_id, provider, provider_name, model, status, started_at, created_at, updated_at)
    values (?, 'agent_wake_step', 'agent_thread', 't', ?, ?, 'model-a', 'succeeded', ?, ?, ?)`);
  db.transaction(() => {
    for (let i = 0; i < 5_000; i++) {
      const at = new Date(Date.parse("2026-10-01T00:00:00.000Z") + i * 1000).toISOString();
      insert.run(`busy_${i}`, "openai", "busy", at, at, at);
    }
    const at = "2026-09-01T00:00:00.000Z";
    insert.run("rare_1", "openai", "rare", at, at, at);
    insert.run("rare_2", "openai", "rare", at, at, at);
  })();
  const rare = plansOf(db, /from llm_calls/, () => expect(env.store.listLlmCallSummaries(20, { provider: "rare" }).map((c) => c.id).sort()).toEqual(["rare_1", "rare_2"]));
  expect(rare.at(-1)).toContain("idx_llm_calls_models");
  const busy = plansOf(db, /order by created_at desc/, () => expect(env.store.listLlmCallSummaries(20, { provider: "busy" })).toHaveLength(20));
  expect(busy.at(-1)).toContain("idx_llm_calls_created");
  expect(busy.at(-1)).not.toContain("TEMP B-TREE");
});

test("re-pricing clears a connection's calls window by window, by rowid, though an index leads with the connection", () => {
  const env = freshStoresEnv("md-plans-reprice-");
  noStats(env);
  const db = env.store.db;
  const url = "https://fill.example.test/v1";
  const connection = (extra: Partial<ProviderConfig> = {}): ProviderConfig =>
    ({ type: "openai-compatible", baseURL: url, apiKey: "", models: [{ id: "m1", input: ["text"] }], ...extra });
  let providers: Record<string, ProviderConfig> = { fill: connection() };
  const catalog = createPriceCatalog({ litellm: null, modelsDev: { date: "2026-10-22", plans: [], providers: [{ id: "fill", name: "Fill", api: url, models: [{ id: "m1", rates: { base: { input: 1, output: 2 } } }] }] } });
  const pass = new PricingPass({ db, data: { catalog: () => catalog }, providers: () => providers, clearWindow: 100, clearBatchesPerTick: 1 });
  const at = "2026-10-21T00:00:00.000Z";
  db.prepare(`insert into llm_calls (id, purpose, provider, model, base_url, provider_name, status, started_at, created_at, updated_at, input_tokens, output_tokens)
    values ('llm_1', 'agent_wake_step', 'openai-compatible', 'm1', ?, 'fill', 'succeeded', ?, ?, ?, 1000, 0)`).run(url, at, at, at);
  pass.tick();
  pass.tick();
  const clears = (change: () => void) => {
    change();
    return plansOf(db, /update llm_calls set cost_source = null/, () => pass.tick());
  };
  // A model's price, then the whole connection's billing.
  const plans = [
    ...clears(() => { providers = { fill: connection({ models: [{ id: "m1", input: ["text"], price: { input: 5, output: 5 } }] }) }; }),
    ...clears(() => { providers = { fill: connection({ billing: "free", models: [{ id: "m1", input: ["text"], price: { input: 5, output: 5 } }] }) }; })
  ];
  expect(plans.length).toBe(2);
  expect(plans.map((plan) => plan.includes("USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)"))).toEqual([true, true]);
});

test("after a price data change, the Unpriced calls are read through their own index, not a walk of every call", () => {
  const env = freshStoresEnv("md-plans-reprice-");
  const db = env.store.db;
  const url = "https://fill.example.test/v1";
  const providers: Record<string, ProviderConfig> = { fill: { type: "openai-compatible", baseURL: url, apiKey: "", models: [{ id: "m1", input: ["text"] }] } };
  const catalogOf = (date: string, ids: string[]) => createPriceCatalog({
    litellm: null,
    modelsDev: { date, plans: [], providers: [{ id: "fill", name: "Fill", api: url, models: ids.map((id) => ({ id, rates: { base: { input: 1, output: 2 } } })) }] }
  });
  let catalog = catalogOf("2026-10-22", ["m1"]);
  const now = Date.UTC(2026, 10, 3);
  const pass = new PricingPass({ db, data: { catalog: () => catalog }, providers: () => providers, now: () => now });
  const insert = db.prepare(`insert into llm_calls (id, purpose, provider, model, base_url, provider_name, status, started_at, created_at, updated_at, input_tokens, output_tokens)
    values (?, 'agent_wake_step', 'openai-compatible', ?, ?, 'fill', 'succeeded', ?, ?, ?, 1000, 0)`);
  for (let i = 0; i < 50; i += 1) {
    const at = new Date(now - (i + 1) * 3_600_000).toISOString();
    insert.run(`llm_${i}`, i % 10 === 0 ? "zz" : "m1", url, at, at, at);
  }
  pass.tick();
  catalog = catalogOf("2026-10-23", ["m1", "zz"]);
  const plans = plansOf(db, /where cost_source = 'unpriced'/, () => pass.tick());
  expect(plans.length).toBeGreaterThan(0);
  for (const plan of plans) {
    expect(plan).toContain("USING INDEX idx_llm_calls_unpriced_recorded");
    expect(plan).not.toMatch(/SCAN llm_calls\b/);
  }
  expect((db.prepare("select count(*) n from llm_calls where cost_source = 'unpriced'").get() as { n: number }).n).toBe(0);
});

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

test("a thread's context figure is read from its last measured turn through an index, not by sorting every turn, in new and existing databases", () => {
  for (const existing of [false, true]) {
    const env = freshStoresEnv("md-plans-context-usage-");
    const db = env.store.db;
    if (existing) {
      // An existing database gets the index at start, after all the others.
      db.exec("drop index idx_agent_wakes_context_usage");
      initializeAgentSchema(db);
    }
    const thread = env.agentStore.getOrCreateThread("worker", "wkr-plans-context");
    const wake = env.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    env.agentStore.updateWakeTokenUsage(wake.id, 42, 42);
    const [plan] = plansOf(db, /from agent_wakes/, () => expect(env.agentStore.getContextUsage(thread.id, 1000).inputTokens).toBe(42));
    expect(plan).toContain("idx_agent_wakes_context_usage (thread_id=?)");
    expect(plan).not.toContain("TEMP B-TREE");
  }
});

test("the Memory page's run list reads its newest runs in order through an index, and only their actions, in new and existing databases", () => {
  for (const existing of [false, true]) {
    const env = freshStoresEnv("md-plans-dream-runs-");
    const db = env.store.db;
    if (existing) {
      db.exec("drop index idx_memory_dream_runs_recent");
      initializeMemorySchema(db);
    }
    db.prepare("insert into memory_dream_runs (id, trigger, status, phase, started_at) values ('run_1', 'test', 'running', 'user', '2026-11-01T10:00:00.000Z')").run();
    const [plan] = plansOf(db, /from memory_dream_runs/, () => expect(listMemoryDreamRuns(db, 20).map((r) => r.id)).toEqual(["run_1"]));
    expect(plan).toContain("SCAN memory_dream_runs USING INDEX idx_memory_dream_runs_recent");
    expect(plan).toContain("SEARCH a USING INDEX idx_memory_dream_actions_run (run_id=?)");
    expect(plan).not.toContain("sqlite_autoindex_memory_dream_runs_1");
    // The actions are counted on their own: a run's row (its step log
    // with it) is never copied into a grouping once per action.
    expect(plan).not.toContain("TEMP B-TREE FOR GROUP BY");
  }
});

test("a plan's state is read through its status index, and a step is placed through ranges of its order, never by walking the plan", () => {
  const env = freshStoresEnv("md-plans-plan-steps-");
  noStats(env);
  const projectId = seedProject(env.projects);
  const workerId = seedWorker(env.workers, projectId);
  const plans = new PlanStore(env.store.db);
  plans.update(workerId, { steps: [{ title: "a" }, { title: "b", status: "done", note: "ok" }, { title: "c" }] });
  const [open] = plansOf(env.store.db, /status in \('pending'/, () => plans.stateOf(workerId));
  expect(open).toContain("idx_worker_plan_steps_status (status=? AND worker_id=?)");
  const placing = plansOf(env.store.db, /from worker_plan_steps (indexed by idx_worker_plan_steps_order\s+)?where worker_id = \? and position|order by position desc limit 2/, () => {
    plans.update(workerId, { steps: [{ title: "d", after: 1 }, { id: 3, after: 1 }, { title: "e" }] });
  });
  for (const plan of placing) {
    expect(plan).toContain("idx_worker_plan_steps_order (worker_id=?");
    expect(plan).not.toContain("SCAN");
  }
});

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

// Every search first asks which stored vectors changed: the embeddings' and
// the memories' indexes answer it, without a memory row read.
test("the vector cache learns which vectors changed from the indexes alone", async () => {
  {
    const env = freshStoresEnv("md-plans-vector-stamps-");
    const projectId = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
    const provider = await memoriesWithBriefs(env, projectId);
    const plans = plansOf(env.store.db, /^(?![\s\S]*vector_blob)[\s\S]*as revision[\s\S]*memory_entries/, () => expect(provider.availableVectors()?.size).toBe(2));
    for (const plan of plans) {
      expect(plan).toContain("USING COVERING INDEX idx_memory_entries_listing");
      expect(plan).toContain("USING COVERING INDEX idx_memory_embeddings_revision");
    }
  }
});

// The vector lane scores every visible memory; the ranking needs each one's
// id and time, from the indexes. Only what it returns is read in full.
test("a search's vector lane ranks from the indexes alone", async () => {
  const env = freshStoresEnv("md-plans-vector-lane-");
  const projectId = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const provider = await memoriesWithBriefs(env, projectId);
  let found: string[] = [];
  const plans = await plansOfAsync(env.store.db, /memory_embeddings me\b/, async () => {
    found = (await provider.search({ query: "rows", maxResults: 5 })).map((r) => r.entry.content);
  });
  expect(found).toContain("Export API is rows-only.");
  for (const plan of plans) {
    expect(plan).toContain("USING COVERING INDEX idx_memory_entries_listing");
    expect(plan).toContain("USING COVERING INDEX idx_memory_embeddings_revision");
  }
});

// What an extraction window is shown as recent: the last two days', no
// tasks. A project's are bounded by time in the index's seek; the user's
// (no project to seek past) are passed over in the index, which holds their
// time and type, before any row is read.
test("the recent memories an extraction is shown are bounded by time in the index", async () => {
  const env = freshStoresEnv("md-plans-recent-memories-");
  const projectId = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const provider = await memoriesWithBriefs(env, projectId);
  const plans = plansOf(env.store.db, /from memory_entries/, () =>
    expect(recentMemoriesFor(new MemoryManager(provider), [{ id: projectId, name: "project-1" }], Date.now()).map((e) => e.content).sort())
      .toEqual(["Export API is rows-only.", "Replies stay short."]));
  expect(plans).toHaveLength(2);
  for (const plan of plans) expect(plan).toContain("USING INDEX idx_memory_entries_listing");
  expect(plans[1]).toContain("updated_at>?");
});

// direct_chats ticks every minute on the server's main thread. Without
// statistics, `distinct thread_id` otherwise walks all historical user rows in
// idx_agent_messages_person, and per-thread reads walk hundreds of historical
// user rows whose told_seq is 0. Both must stay on their time-bounded partial indexes.
test("direct_chats reads recent threads from a covering index and words from idx_agent_messages_person_recent", async () => {
  const env = freshStoresEnv("md-plans-direct-chats-");
  noStats(env);
  const personal = env.agentStore.getOrCreatePersonalThread();
  const thread = env.agentStore.createManagerThread("Release");
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "status?" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "all green" } });
  let posted = 0;
  const direct = createDirectChats({
    db: env.store.db,
    agentStore: env.agentStore,
    isDutyThread: () => false,
    stopOf: () => "stopped",
    verdictOf: () => null,
    now: () => Date.now() + 20 * 60_000,
    post: (personalId) => {
      expect(personalId).toBe(personal.id);
      posted += 1;
      return () => {};
    }
  });
  const plans = await plansOfAsync(env.store.db, /from agent_messages/, () => direct.tick());
  expect(posted).toBe(1);
  const distinctPlan = plans.find((p) => p.includes("idx_agent_messages_human_input_thread"));
  expect(distinctPlan).toBeDefined();
  expect(distinctPlan).toContain("USING COVERING INDEX idx_agent_messages_human_input_thread");
  const wordsPlans = plans.filter((p) => p.includes("idx_agent_messages_person_recent"));
  expect(wordsPlans.length).toBeGreaterThanOrEqual(1);
  for (const plan of wordsPlans) {
    expect(plan).toContain("USING INDEX idx_agent_messages_person_recent (thread_id=? AND created_at>?)");
    expect(plan).not.toContain("idx_agent_messages_thread_seq");
  }
});

// Duty summaries read reportedSeq on every thread list; answering it from
// agent_duty_reports's partial covering index avoids joining agent_messages.
test("ScheduleStore.reportedSeq reads a covering partial index and backfills legacy rows", () => {
  const env = freshStoresEnv("md-plans-duty-reported-");
  noStats(env);
  const thread = env.agentStore.createManagerThread("Nightly watch");
  const m1 = env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "first" } });
  const m2 = env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "second" } });
  const schedules = new ScheduleStore(env.store.db);
  schedules.recordReport(m1.id, thread.id, "sent", "2026-12-01T00:00:00.000Z");
  schedules.recordReport(m2.id, thread.id, "no_report", "2026-12-01T01:00:00.000Z");

  const plans = plansOf(env.store.db, /from agent_duty_reports/, () => {
    expect(schedules.reportedSeq(thread.id)).toBe(m1.seq);
  });
  expect(plans).toHaveLength(1);
  expect(plans[0]).toContain("USING COVERING INDEX idx_agent_duty_reports_sent_seq");
  expect(plans[0]).not.toContain("agent_messages");
});

test("model-filtered llm_calls and open notifications stay on dedicated indexes", () => {
  const env = freshStoresEnv("md-plans-model-notif-");
  noStats(env);
  const modelPlans = plansOf(env.store.db, /from llm_calls/, () => {
    env.store.listLlmCallSummaries(20, { model: "gpt-5.5" });
  });
  expect(modelPlans).toHaveLength(1);
  expect(modelPlans[0]).toContain("USING INDEX idx_llm_calls_model_created (model=?)");
  expect(modelPlans[0]).not.toContain("USE TEMP B-TREE FOR ORDER BY");

  const notifications = new NotificationStore(env.store.db);
  const openPlans = plansOf(env.store.db, /from notifications/, () => {
    expect(notifications.openMatters()).toEqual([]);
  });
  expect(openPlans).toHaveLength(1);
  expect(openPlans[0]).toContain("USING INDEX idx_notifications_open");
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

test("latestReply releases its read snapshot on early exit and TaskBoardService.list memoizes per thread", () => {
  const env = freshStoresEnv("md-plans-reply-memo-");
  const thread = env.agentStore.createManagerThread("Batch");
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "older" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "latest" } });

  // Early exit on row 1 must finalize the statement so concurrent writes on
  // another connection never leave this connection with SQLITE_BUSY_SNAPSHOT.
  expect(env.agentStore.latestReply(thread.id)?.content).toMatchObject({ text: "latest" });
  expect(env.agentStore.latestTurnEnd(thread.id)?.content).toMatchObject({ text: "latest" });
  const peer = new Database(env.store.db.filename);
  try {
    peer.exec("pragma busy_timeout = 5000");
    peer.prepare("update agent_threads set updated_at = ? where id = ?").run("2026-12-01T09:00:00.000Z", thread.id);
  } finally {
    peer.close();
  }
  expect(() => env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "after" } })).not.toThrow();

  // Multiple tasks linked to one thread should read latestReply only once per list().
  let replyCalls = 0;
  const origLatestReply = env.agentStore.latestReply.bind(env.agentStore);
  const countedStore = Object.assign(Object.create(Object.getPrototypeOf(env.agentStore)), env.agentStore, {
    latestReply: (id: string) => {
      replyCalls += 1;
      return origLatestReply(id);
    }
  });
  const board = new TaskBoardService({
    db: env.store.db,
    agentStore: countedStore,
    sse: { emit: () => {} } as never,
    threadDots: () => new Map()
  });
  const t1 = board.create({ title: "Task 1" }, "owner");
  const t2 = board.create({ title: "Task 2" }, "owner");
  const t3 = board.create({ title: "Task 3" }, "owner");
  board.link(t1.id, thread.id);
  board.link(t2.id, thread.id);
  board.link(t3.id, thread.id);
  replyCalls = 0;
  const listed = board.list();
  expect(listed).toHaveLength(3);
  expect(replyCalls).toBe(1);
});

test("askingWorkerIds, listAttention, and due agent_page_sources stay on their partial indexes", () => {
  const env = freshStoresEnv("md-plans-partial-status-");
  noStats(env);
  const project = seedProject(env.projects, { name: "p1", tmuxSessionName: "md-p1" });
  const workerId = seedWorker(env.workers, project, { name: "w1", tmuxWindowName: "md-w1" });

  const plans = new PlanStore(env.store.db);
  plans.update(workerId, { openQuestions: ["Ship now?"] });
  const askingPlans = plansOf(env.store.db, /from worker_plans/, () => {
    expect(plans.askingWorkerIds()).toEqual([workerId]);
  });
  expect(askingPlans).toHaveLength(1);
  expect(askingPlans[0]).toContain("USING INDEX idx_worker_plans_open_questions");
  expect(askingPlans[0]).not.toContain("USE TEMP B-TREE FOR ORDER BY");

  const items = new WorkItemStore(env.store.db);
  items.setFailure(workerId, { at: "2026-12-01T00:01:00.000Z", message: "boom", kind: "error" });
  const failedPlans = plansOf(env.store.db, /from work_items/, () => {
    expect(items.listAttention({ unarchivedOnly: true }).map((i) => i.workerId)).toEqual([workerId]);
  });
  expect(failedPlans).toHaveLength(1);
  expect(failedPlans[0]).toContain("USING INDEX idx_work_items_failed");
  expect(failedPlans[0]).not.toContain("USE TEMP B-TREE FOR ORDER BY");

  const duePlans = plansOf(env.store.db, /from agent_page_sources/, () => {
    env.store.db.prepare(
      "select * from agent_page_sources where paused = 0 and next_run_at <= ? order by next_run_at, position"
    ).all("2026-12-01T00:00:00.000Z");
  });
  expect(duePlans).toHaveLength(1);
  expect(duePlans[0]).toContain("USING INDEX idx_agent_page_sources_due");
  expect(duePlans[0]).not.toContain("USE TEMP B-TREE FOR ORDER BY");
});

test("getLatestWakeForThread, firstUserLine, getSystemMessage, and lastWorkerMessageAtInProject stay on dedicated indexes", () => {
  const env = freshStoresEnv("md-plans-agent-hot-");
  noStats(env);
  const project = seedProject(env.projects, { name: "p2", tmuxSessionName: "md-p2" });
  const workerId = seedWorker(env.workers, project, { name: "w2", tmuxWindowName: "md-w2" });
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
  env.agentStore.ensureSystemMessage(workerThread.id, "You are a worker.");
  env.agentStore.appendMessage({ threadId: workerThread.id, role: "user", source: "voice", content: { type: "text", text: "Spoken line" } });
  const msg = env.agentStore.appendMessage({ threadId: workerThread.id, role: "user", source: "user", content: { type: "text", text: "Hello\nworld" } });
  const w1 = env.agentStore.createWake({ threadId: workerThread.id, reason: "user", triggerMessageId: msg.id });
  const w2 = env.agentStore.createWake({ threadId: workerThread.id, reason: "user", triggerMessageId: msg.id });

  const wakePlans = plansOf(env.store.db, /from agent_wakes/, () => {
    expect(env.agentStore.getLatestWakeForThread(workerThread.id)?.id).toBe(w2.id);
    expect(w1.id).not.toBe(w2.id);
  });
  expect(wakePlans).toHaveLength(1);
  expect(wakePlans[0]).toContain("USING INDEX idx_agent_wakes_thread_rowid (thread_id=?)");
  expect(wakePlans[0]).not.toContain("USE TEMP B-TREE FOR ORDER BY");

  const firstPlans = plansOf(env.store.db, /from agent_messages/, () => {
    expect(env.agentStore.firstUserLine(workerThread.id)).toBe("Hello");
  });
  expect(firstPlans).toHaveLength(1);
  expect(firstPlans[0]).toContain("USING INDEX idx_agent_messages_person (thread_id=? AND seq>?)");

  const sysPlans = plansOf(env.store.db, /from agent_messages/, () => {
    expect(env.agentStore.getSystemMessage(workerThread.id)?.content).toMatchObject({ text: "You are a worker." });
  });
  expect(sysPlans).toHaveLength(1);
  expect(sysPlans[0]).toContain("USING INDEX idx_agent_messages_system (thread_id=?)");

  const projectPlans = plansOf(env.store.db, /from workers wk/, () => {
    expect(env.agentStore.lastWorkerMessageAtInProject(project, "2020-01-01T00:00:00.000Z")).toBe(msg.createdAt);
    expect(env.agentStore.lastWorkerMessageAtInProject(project, null)).toBe(msg.createdAt);
  });
  expect(projectPlans).toHaveLength(2);
  for (const plan of projectPlans) {
    expect(plan).toContain("USING INDEX idx_workers_project_archived (project_id=?)");
    expect(plan).toContain("USING INDEX idx_agent_threads_scope_id (scope=? AND scope_id=?)");
    expect(plan).not.toContain("TEMP B-TREE");
  }
});

test("settleable notifications, wake-failure lookups, history backfill, and WAL synchronous stay fast without stats", () => {
  const env = freshStoresEnv("md-plans-stall-fixes-");
  noStats(env);
  const db = env.store.db;

  // Even on an upgraded DB where idx_agent_messages_wake_seq was created after
  // idx_agent_messages_wake_failure, wake-failure lookups stay on the partial index.
  db.exec("drop index idx_agent_messages_wake_seq; create index idx_agent_messages_wake_seq on agent_messages(wake_id, seq)");
  const wakeFailurePlan = (db.prepare(`explain query plan ${WAKE_FAILURE_STATUS_SQL}`).all("wk_x") as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join(" | ");
  expect(wakeFailurePlan).toContain("USING INDEX idx_agent_messages_wake_failure (wake_id=?)");
  expect(wakeFailurePlan).not.toContain("idx_agent_messages_wake_seq");

  // WAL mode uses synchronous = NORMAL (1) to avoid per-commit fsync stalls.
  expect(db.prepare("pragma synchronous").get()).toEqual({ synchronous: 1 });

  // settleableMatterKeys walks only idx_notifications_settleable with no temp sort.
  const notifications = new NotificationStore(db);
  const settlePlans = plansOf(db, /from notifications/, () => {
    expect(notifications.settleableMatterKeys()).toEqual([]);
  });
  expect(settlePlans).toHaveLength(1);
  expect(settlePlans[0]).toContain("USING INDEX idx_notifications_settleable");
  expect(settlePlans[0]).not.toContain("TEMP B-TREE");

  // History backfill streams in rowid order without a temp B-tree sort.
  const thread = env.agentStore.createManagerThread("History");
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "find me later" } });
  const backfillPlans = plansOf(db, /left join agent_message_search_skipped/, () => {
    new AgentHistoryStore(db).backfill();
  });
  expect(backfillPlans.length).toBeGreaterThanOrEqual(1);
  for (const plan of backfillPlans) {
    expect(plan).toContain("USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)");
    expect(plan).not.toContain("TEMP B-TREE");
  }
});

test("memory_search queries available-only FTS5, keeps triggers and legacy backfill in sync, and skips LIKE when FTS fills the page", async () => {
  const env = freshStoresEnv("md-plans-memory-fts-");
  noStats(env);
  const db = env.store.db;
  const provider = new LocalMemoryProvider(db);
  const first = await provider.remember({ scope: "user", type: "knowledge", source: "agent", content: "deploy alpha release notes" });
  await provider.remember({ scope: "user", type: "knowledge", source: "agent", content: "deploy beta release checklist" });
  const archived = await provider.remember({ scope: "user", type: "knowledge", source: "agent", content: "deploy archived gamma release" });
  await provider.writeIfUnchanged([archived], (tx) => tx.archive(archived.id));

  // Default search uses memory_entries_fts_available, which holds only the 2 available rows.
  expect((db.prepare("select count(*) as n from memory_entries_fts_available where memory_entries_fts_available match 'deploy*'").get() as { n: number }).n).toBe(2);
  const fullPlans = await plansOfAsync(db, /memory_entries_fts/, async () => {
    const res = await provider.search({ query: "deploy", maxResults: 2 });
    expect(res).toHaveLength(2);
    expect(res.every((r) => r.entry.status === "available" && r.reason === "fts")).toBe(true);
  });
  expect(fullPlans).toHaveLength(1);
  expect(fullPlans[0]).toContain("SCAN memory_entries_fts_available VIRTUAL TABLE");

  // Updating content, restoring archived, and deleting all keep memory_entries_fts_available in sync.
  await provider.writeIfUnchanged([first], (tx) => tx.update({ id: first.id, content: "ship alpha release notes" }));
  expect((db.prepare("select count(*) as n from memory_entries_fts_available where memory_entries_fts_available match 'ship*'").get() as { n: number }).n).toBe(1);
  expect((db.prepare("select count(*) as n from memory_entries_fts_available where memory_entries_fts_available match 'deploy*'").get() as { n: number }).n).toBe(1);
  db.prepare("update memory_entries set status = 'available' where id = ?").run(archived.id);
  expect((db.prepare("select count(*) as n from memory_entries_fts_available where memory_entries_fts_available match 'gamma*'").get() as { n: number }).n).toBe(1);
  db.prepare("update memory_entries set status = 'archived' where id = ?").run(archived.id);
  expect((db.prepare("select count(*) as n from memory_entries_fts_available where memory_entries_fts_available match 'gamma*'").get() as { n: number }).n).toBe(0);
  // Restore deploy content on first so 2 available rows match 'deploy' for the LIKE short-circuit check.
  db.prepare("update memory_entries set content = 'deploy alpha release notes' where id = ?").run(first.id);

  // Inspect actual SQL statements fired when FTS fills vs underfills the page.
  const origPrepare = db.prepare.bind(db);
  const captured: string[] = [];
  (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string, ...rest: unknown[]) => {
    captured.push(sql);
    return (origPrepare as (...a: unknown[]) => unknown)(sql, ...rest);
  }) as typeof db.prepare;
  try {
    await provider.search({ query: "deploy", maxResults: 2 });
    expect(captured.filter((s) => /content like/i.test(s))).toHaveLength(0);

    // When FTS underfills (limit = 5, only 2 FTS hits), LIKE still runs as tail fallback.
    captured.length = 0;
    const partial = await provider.search({ query: "deploy", maxResults: 5 });
    expect(partial).toHaveLength(2);
    expect(captured.filter((s) => /content like/i.test(s))).toHaveLength(1);

    // includeArchived still reaches archived entries through the full memory_entries_fts index.
    captured.length = 0;
    const withArchived = await provider.search({ query: "deploy", includeArchived: true, maxResults: 5 });
    expect(withArchived.map((r) => r.entry.id)).toContain(archived.id);
    expect(captured.some((s) => /from memory_entries_fts\b/i.test(s))).toBe(true);
  } finally {
    (db as unknown as { prepare: typeof db.prepare }).prepare = origPrepare;
  }

  // Legacy upgrade: an existing DB without memory_entries_fts_available backfills only available rows on schema init.
  const legacy = new Database(":memory:");
  try {
    initializeMemorySchema(legacy);
    legacy.exec(`
      drop trigger memory_entries_avail_ai;
      drop trigger memory_entries_avail_ad;
      drop trigger memory_entries_avail_au_content;
      drop trigger memory_entries_avail_au_archive;
      drop trigger memory_entries_avail_au_restore;
      drop table memory_entries_fts_available;
    `);
    const ins = legacy.prepare(`
      insert into memory_entries (id, scope, project_id, type, source, content, status, created_at, updated_at)
      values (?, 'user', null, 'knowledge', 'agent', ?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    `);
    ins.run("mem_avail_1", "deploy alpha release notes", "available");
    ins.run("mem_avail_2", "deploy beta release checklist", "available");
    ins.run("mem_arch_1", "deploy archived gamma release", "archived");
    initializeMemorySchema(legacy);
    expect((legacy.prepare("select count(*) as n from memory_entries_fts_available where memory_entries_fts_available match 'deploy*'").get() as { n: number }).n).toBe(2);
    expect((legacy.prepare("select count(*) as n from memory_entries_fts_available where memory_entries_fts_available match 'gamma*'").get() as { n: number }).n).toBe(0);
  } finally {
    legacy.close();
  }
});

test("schema init enforces foreign_keys, registers voice tables, drops redundant indexes, and indexes hot queries", () => {
  const mem = new Database(":memory:");
  try {
    initializeDatabaseSchema(mem, getMandateModules());
    expect((mem.prepare("pragma foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
    expect(mem.prepare("select 1 from sqlite_master where type = 'table' and name = 'voice_calls'").get()).not.toBeNull();
    expect(mem.prepare("select 1 from sqlite_master where type = 'table' and name = 'voice_call_entries'").get()).not.toBeNull();
    for (const gone of ["idx_agent_messages_human_input", "idx_projects_active", "idx_memory_embeddings_legacy_json"]) {
      expect(mem.prepare("select 1 from sqlite_master where type = 'index' and name = ?").get(gone)).toBeNull();
    }

    const planOf = (sql: string, ...args: unknown[]) =>
      (mem.prepare(`explain query plan ${sql}`).all(...(args as never[])) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");

    // memory_uses.mostSearched uses the partial search index instead of full-table scan.
    const provider = new LocalMemoryProvider(mem);
    const usesPlans = plansOf(mem, /from memory_uses u/, () => {
      expect(provider.mostSearched({ scope: "user", projectId: null }, "2026-01-01T00:00:00.000Z", { min: 1, limit: 5 })).toEqual([]);
    });
    expect(usesPlans).toHaveLength(1);
    expect(usesPlans[0]).toContain("idx_memory_uses_search_recent");

    // agent_mailbox retention & startup recovery stay on partial indexes.
    expect(planOf("select id from agent_mailbox where status = 'delivered' and delivered_at < ? limit 10", "2026-01-01T00:00:00.000Z"))
      .toContain("idx_agent_mailbox_delivered");
    expect(planOf("select distinct thread_id from agent_mailbox where source = 'restart-recovery' and status = 'queued'"))
      .toContain("idx_agent_mailbox_queued_source");

    // Startup recovery scans on page writes, skill tidy runs, and voice calls stay indexed.
    const pageStore = new PageStore(mem);
    const pagePlans = plansOf(mem, /from agent_page_writes where status = 'running'/, () => {
      expect(pageStore.markRunningWritesFailed("stopped")).toEqual([]);
    });
    expect(pagePlans[0]).toContain("idx_agent_page_writes_running");

    const skills = new LearnedSkillStore(mem, () => new Set());
    const tidyPlans = plansOf(mem, /skill_tidy_runs[\s\S]*where status = 'running'/, () => {
      expect(skills.closeInterruptedTidies()).toBe(0);
    });
    expect(tidyPlans[0]).toContain("idx_skill_tidy_runs_running");

    const voice = new VoiceCallStore(mem);
    const voicePlans = plansOf(mem, /from voice_calls where status = 'active'/i, () => {
      expect(voice.listActiveCalls()).toEqual([]);
    });
    expect(voicePlans[0]).toContain("idx_voice_calls_active");
  } finally {
    mem.close();
  }
});
