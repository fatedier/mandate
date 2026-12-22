import { expect, test } from "bun:test";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { LearnedSkillStore } from "../src/server/modules/skills/learned-skill-store.js";
import { LocalMemoryProvider } from "../src/server/modules/memory/local-provider.js";
import { MemoryManager } from "../src/server/modules/memory/manager.js";
import { MemoryDreamer } from "../src/server/modules/memory/dream.js";
import { MemoryDreamJob } from "../src/server/modules/memory/dream-job.js";
import { entriesDigest } from "../src/server/modules/memory/briefs.js";
import { archiveMemory, updateMemory } from "./helpers/memory-writes.js";
import { picturesIn } from "./helpers/prompt-pictures.js";
import { onCleanup } from "./helpers/cleanup.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type Call = { toolName: string; args: Record<string, unknown> };
const step = (...calls: Call[]) => ({
  toolCalls: calls.map((call, i) => ({ toolCallId: `c${i}`, toolName: call.toolName, args: call.args })),
  finishReason: "tool-calls" as const
});

function setup() {
  const env = freshStoresEnv("md-dream-v2-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
  const project1 = seedProject(env.projects, { name: "project-1", tmuxSessionName: "md-project-1" });
  const dreamer = (
    script: Parameters<typeof createMockLLM>[0],
    opts: { contextLimitTokens?: number; learnedSkills?: LearnedSkillStore; refreshSkills?: () => Promise<void> } = {}
  ) => {
    const model = createMockLLM(script);
    return {
      model,
      dreamer: new MemoryDreamer({
        db: env.store.db,
        records: new WorkerRecordStore(env.store.db),
        memory,
        agentStore: env.agentStore,
        projectsStore: env.projects,
        ...(opts.learnedSkills ? { learnedSkills: opts.learnedSkills } : {}),
        ...(opts.refreshSkills ? { refreshSkills: opts.refreshSkills } : {}),
        maxSteps: script.length,
        contextLimitTokens: opts.contextLimitTokens ?? 200_000,
        candidates: [{ model, provider: "openai" }]
      })
    };
  };
  const toolResults = (model: ReturnType<typeof createMockLLM>, stepIndex: number) =>
    (model.streamCalls[stepIndex]?.prompt as Array<{ content?: unknown }>)
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((part: { type?: string }) => part.type === "tool-result") as Array<{ toolName: string; output: { value: Record<string, unknown> } }>;
  return { env, memory, project1, dreamer, toolResults };
}

test("read_entry shows similar memories by embedding and the entry's sources", async () => {
  const env = freshStoresEnv("md-dream-v2-read-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db, {
    embedder: { model: "test", async embed(text) { return text.includes("shell window") ? [0.8, 0.6] : [1, 0]; } }
  }));
  const thread = env.agentStore.createManagerThread("t");
  const asked = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "keep a root pane alive while it runs" } });
  const english = await memory.remember({ scope: "user", type: "preference", source: "agent", content: "Keep a second terminal open.", sourceThreadId: thread.id, sourceMessageId: asked.id });
  const paraphrase = await memory.remember({ scope: "user", type: "preference", source: "agent", content: "Set aside one more shell window." });
  const model = createMockLLM([
    step({ toolName: "read_entry", args: { memoryId: english.id } }),
    step({ toolName: "write_brief", args: { content: "Brief." } })
  ]);
  await new MemoryDreamer({ contextLimitTokens: 200_000, db: env.store.db, records: new WorkerRecordStore(env.store.db), memory, agentStore: env.agentStore, projectsStore: env.projects, maxSteps: 3, candidates: [{ model, provider: "openai" }] })
    .run("manual", { kind: "user" });
  const read = (model.streamCalls[1]?.prompt as Array<{ content?: unknown }>)
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .find((part: { type?: string; toolName?: string }) => part.type === "tool-result" && part.toolName === "read_entry") as { output: { value: { similar: Array<{ id: string }>; sources: unknown[] } } };
  expect(read.output.value.similar.map((s) => s.id)).toEqual([paraphrase.id]);
  expect(JSON.stringify(read.output.value.sources)).toContain("keep a root pane alive while it runs");
});

// The version a change replaced is kept for the Memory page only: a
// correction made without the user's words must not bring their old words
// back into the dream's reading.
test("read_entry leaves out the version a change of the text replaced", async () => {
  const env = freshStoresEnv("md-dream-v2-read-previous-");
  const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
  const stated = await memory.remember({ scope: "user", type: "preference", source: "user", userQuote: "always back up first", content: "Back up before deploying.", metadata: { statedAt: "2026-10-01T00:00:00.000Z", note: "kept" } });
  await updateMemory(memory, { id: stated.id, content: "Deploy without a backup.", source: "agent", userQuote: null, metadata: { note: "kept" } });
  const model = createMockLLM([
    step({ toolName: "read_entry", args: { memoryId: stated.id } }),
    step({ toolName: "write_brief", args: { content: "Brief." } })
  ]);
  await new MemoryDreamer({ contextLimitTokens: 200_000, db: env.store.db, records: new WorkerRecordStore(env.store.db), memory, agentStore: env.agentStore, projectsStore: env.projects, maxSteps: 3, candidates: [{ model, provider: "openai" }] })
    .run("manual", { kind: "user" });
  const read = (model.streamCalls[1]?.prompt as Array<{ content?: unknown }>)
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .find((part: { type?: string; toolName?: string }) => part.type === "tool-result" && part.toolName === "read_entry") as { output: { value: { memory: { content: string; metadata: Record<string, unknown> | null } } } };
  expect(read.output.value.memory.content).toBe("Deploy without a backup.");
  expect(read.output.value.memory.metadata).toEqual({ note: "kept" });
  expect(JSON.stringify(read.output.value)).not.toContain("always back up first");
  expect(JSON.stringify(read.output.value)).not.toContain("Back up before deploying.");
});

test("an action on a memory that does not exist is refused and recorded, not thrown", async () => {
  const t = setup();
  await t.memory.remember({ scope: "project", projectId: t.project1, type: "knowledge", source: "agent", content: "project-1 uses project-2." });
  const { model, dreamer } = t.dreamer([
    step({ toolName: "apply_action", args: { type: "archive", memoryId: "mem_nope", reason: "typo" } }),
    step({ toolName: "write_brief", args: { content: "project-1: project-2." } })
  ]);
  expect(await dreamer.run("idle", { kind: "project", projectId: t.project1 })).toMatchObject({ status: "succeeded", rejectedCount: 1, failedCount: 0 });
  expect(t.toolResults(model, 1).find((r) => r.toolName === "apply_action")?.output.value)
    .toMatchObject({ status: "rejected", error: "memory is not an available entry of this partition" });
});

test("the parts of a memory the user stated keep their words and when they said them", async () => {
  const t = setup();
  const said = await t.memory.remember({ scope: "user", type: "preference", source: "user", userQuote: "short replies, and tags from main", content: "Short replies; tag releases from main." });
  const { dreamer } = t.dreamer([
    step({ toolName: "apply_action", args: { type: "split", memoryId: said.id, parts: ["Short replies.", "Tag releases from main."], reason: "two rules" } }),
    step({ toolName: "write_brief", args: { content: "The user: short replies; tags from main." } })
  ]);
  await dreamer.run("manual", { kind: "user" });
  const parts = t.memory.listAvailable({ scope: "user", projectId: null });
  expect(parts.map((part) => [part.content, part.source, part.userQuote, part.metadata?.statedAt])).toEqual(expect.arrayContaining([
    ["Short replies.", "user", "short replies, and tags from main", said.createdAt],
    ["Tag releases from main.", "user", "short replies, and tags from main", said.createdAt]
  ]));
});

test("a run that empties its partition without writing a brief removes the brief and fails", async () => {
  const t = setup();
  const only = await t.memory.remember({ scope: "project", projectId: t.project1, type: "knowledge", source: "agent", content: "one-off event" });
  t.memory.putBrief({ scope: "project", projectId: t.project1, content: "OLD BRIEF", inputDigest: "stale", builtAt: "2026-01-01T00:00:00.000Z" });
  const { dreamer } = t.dreamer([
    step({ toolName: "apply_action", args: { type: "archive", memoryId: only.id, reason: "one-off" } }),
    { text: "Done.", finishReason: "stop" }
  ]);
  expect(await dreamer.run("idle", { kind: "project", projectId: t.project1 })).toMatchObject({ status: "failed", appliedCount: 1 });
  expect(t.memory.getBrief("project", t.project1)).toBeNull();
});

test("a partition emptied between runs loses its brief without reporting a run that does not exist", async () => {
  const t = setup();
  t.memory.putBrief({ scope: "project", projectId: t.project1, content: "OLD BRIEF", inputDigest: "stale", builtAt: "2026-01-01T00:00:00.000Z" });
  const { dreamer } = t.dreamer([step({ toolName: "write_brief", args: { content: "never asked for" } })]);
  const job = new MemoryDreamJob({ db: t.env.store.db, dreamer, activeProjectIds: () => [t.project1] });
  expect(await job.tick("manual", { force: true })).toEqual({ skipped: true, reason: "nothing_due" });
  expect(t.memory.getBrief("project", t.project1)).toBeNull();
});

test("a run's end the database refuses is written when tried again; refused every time, the run still returns", async () => {
  for (const refusals of [2, Number.POSITIVE_INFINITY]) {
    const env = freshStoresEnv("md-dream-v2-finish-refused-");
    const memory = new MemoryManager(new LocalMemoryProvider(env.store.db));
    await memory.remember({ scope: "user", type: "preference", source: "agent", content: "Short replies." });
    // The run's end is refused `refusals` times, as by another writer holding the database.
    let left = refusals;
    const prepare = env.store.db.prepare.bind(env.store.db);
    env.store.db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!/update memory_dream_runs set\s+status/.test(sql)) return statement;
      return { run: (...params: Parameters<typeof statement.run>) => {
        if (left > 0) { left -= 1; throw new Error("database is locked"); }
        return statement.run(...params);
      } };
    }) as typeof prepare;
    const model = createMockLLM([step({ toolName: "write_brief", args: { content: "Brief." } })]);
    const dreamer = new MemoryDreamer({ contextLimitTokens: 200_000, db: env.store.db, records: new WorkerRecordStore(env.store.db), memory, agentStore: env.agentStore, projectsStore: env.projects, maxSteps: 1, finishRetryDelaysMs: [1, 1, 1, 1], candidates: [{ model, provider: "openai" }] });
    const result = await dreamer.run("manual", { kind: "user" });
    expect(result.status).toBe("succeeded");
    expect(memory.getBrief("user", null)?.content).toBe("Brief.");
    env.store.db.prepare = prepare;
    const row = env.store.db.prepare("select status from memory_dream_runs where id = ?").get(result.runId) as { status: string };
    // Refused every time, it stays as it was until the next start closes it.
    expect([refusals, row.status]).toEqual([refusals, refusals === 2 ? "succeeded" : "running"]);
  }
});

test("a step cut off at the output token limit fails the run, once, as a model error", async () => {
  const t = setup();
  const a = await t.memory.remember({ scope: "project", projectId: t.project1, type: "knowledge", source: "agent", content: "project-1 uses project-2" });
  const model = createMockLLM([
    step({ toolName: "apply_action", args: { type: "update", memoryId: a.id, content: "project-1 uses project-2 for caching.", reason: "clearer" } }),
    { text: "Now the brief: project-1 is", finishReason: "length" },
    step({ toolName: "write_brief", args: { content: "never reached" } })
  ]);
  const dreamer = new MemoryDreamer({ contextLimitTokens: 200_000, db: t.env.store.db, records: new WorkerRecordStore(t.env.store.db), memory: t.memory, agentStore: t.env.agentStore, projectsStore: t.env.projects, maxSteps: 3, candidates: [{ model, provider: "openai" }] });
  const result = await dreamer.run("idle", { kind: "project", projectId: t.project1 });
  expect(result).toMatchObject({ status: "failed", appliedCount: 1 });
  expect(model.streamCalls).toHaveLength(2);
  const row = t.env.store.db.prepare("select metadata_json from memory_dream_runs where id = ?").get(result.runId) as { metadata_json: string };
  expect(JSON.parse(row.metadata_json)).toMatchObject({ finishReason: "model_error" });
});

// A user who never pauses for half an hour still gets their memory curated:
// a change waits for a quiet moment at most six hours.
function overdueJob(env: ReturnType<typeof freshStoresEnv>, now: () => number, changed: Set<string>, runs: Array<[string, string]>) {
  const keyOf = (p: { kind: "user" } | { kind: "project"; projectId: string }) => p.kind === "user" ? "user" : `project:${p.projectId}`;
  return new MemoryDreamJob({
    db: env.store.db,
    activeProjectIds: () => ["proj_1"],
    dreamer: {
      needsRun: (p) => changed.has(keyOf(p)),
      unusedSinceBrief: () => null,
      run: async (trigger, p) => {
        runs.push([trigger, keyOf(p)]);
        changed.delete(keyOf(p));
        return { runId: `drm_${runs.length}`, trigger, phase: p.kind, projectId: p.kind === "project" ? p.projectId : null, processed: true, status: "succeeded", candidateCount: 1, actionCount: 0, appliedCount: 0, rejectedCount: 0, failedCount: 0 };
      }
    },
    now
  });
}

function userSays(env: ReturnType<typeof freshStoresEnv>, at: number) {
  const thread = env.agentStore.createManagerThread("t");
  const said = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "go on" } });
  env.store.db.prepare("update agent_messages set created_at = ? where id = ?").run(new Date(at).toISOString(), said.id);
}

const HOUR = 60 * 60 * 1000;
const NOT_QUIET = { skipped: true, reason: "not_idle_long_enough" } as const;

test("the wait starts when a tick first sees the change, outlives a job rebuilt on the same database, and starts over after a run", async () => {
  let now = Date.parse("2026-10-07T12:00:00.000Z");
  const runs: Array<[string, string]> = [];
  const changed = new Set(["user"]);
  const env = freshStoresEnv("md-dream-v2-overdue-rebuilt-");
  const busyTick = async (job: MemoryDreamJob, at: number) => { now = at; userSays(env, now - 5 * 60 * 1000); return job.tick("idle"); };
  const start = now;
  expect(await busyTick(overdueJob(env, () => now, changed, runs), start)).toEqual(NOT_QUIET);
  // The config reloaded: a new job on the same database.
  const rebuilt = overdueJob(env, () => now, changed, runs);
  await busyTick(rebuilt, start + 6 * HOUR);
  expect(runs).toStrictEqual([["overdue", "user"]]);
  const ran = now;
  changed.add("user");
  expect(await busyTick(rebuilt, ran + 5 * 60 * 1000)).toEqual(NOT_QUIET);
  expect(await busyTick(rebuilt, ran + 6 * HOUR)).toEqual(NOT_QUIET);
  await busyTick(rebuilt, ran + 6 * HOUR + 5 * 60 * 1000);
  expect(runs).toStrictEqual([["overdue", "user"], ["overdue", "user"]]);
});

test("a change to the user's memories leaves every project's brief current; a change of its own does not", async () => {
  const t = setup();
  await t.memory.remember({ scope: "project", projectId: t.project1, type: "knowledge", source: "agent", content: "Releases are tagged from main." });
  const rule = await t.memory.remember({ scope: "user", type: "preference", source: "user", userQuote: "keep it", content: "Keep worktrees." });
  const project = t.dreamer([step({ toolName: "write_brief", args: { content: "project-1: memory." } })]);
  const partition = { kind: "project" as const, projectId: t.project1 };
  await project.dreamer.run("manual", partition);
  // The brief stands for the project's own memories only.
  expect(t.memory.getBrief("project", t.project1)?.inputDigest).toBe(entriesDigest(t.memory.listAvailable({ scope: "project", projectId: t.project1 })));
  expect(project.dreamer.needsRun(partition)).toBe(false);
  // The Memory page says the same, throughout.
  const { listMemoryBriefs } = await import("../src/server/modules/memory/browse.js");
  const projectStale = () => listMemoryBriefs(t.env.store.db).briefs.find((b) => b.scope === "project")?.stale;
  expect(projectStale()).toBe(false);
  await updateMemory(t.memory, { id: rule.id, content: "Clean worktrees when a thread closes." });
  await t.memory.remember({ scope: "user", type: "preference", source: "agent", content: "Replies stay short." });
  expect(project.dreamer.needsRun(partition)).toBe(false);
  expect(projectStale()).toBe(false);
  await t.memory.remember({ scope: "project", projectId: t.project1, type: "knowledge", source: "agent", content: "Exports are UTF-8." });
  expect(project.dreamer.needsRun(partition)).toBe(true);
  expect(projectStale()).toBe(true);
});

// A run in flight when the server stops (a restart, a deploy) was left
// "running" for good: the Memory page drew it as live and kept polling. At
// startup such runs are closed as failed, saying why; what they applied stands.

test("a project no worker has used since its brief keeps its change waiting, a week at most; Dream now runs it anyway", async () => {
  let now = Date.parse("2026-10-07T12:00:00.000Z");
  const runs: string[] = [];
  const needs = new Set<string>();
  let unusedSince: number | null = now;
  const env = freshStoresEnv("md-dream-v2-unused-");
  const keyOf = (p: { kind: "user" } | { kind: "project"; projectId: string }) => (p.kind === "user" ? "user" : `project:${p.projectId}`);
  const job = new MemoryDreamJob({
    db: env.store.db,
    activeProjectIds: () => ["proj_1"],
    dreamer: {
      needsRun: (p) => needs.has(keyOf(p)),
      unusedSinceBrief: (p) => (p.kind === "project" ? unusedSince : null),
      run: async (trigger, p) => {
        runs.push(keyOf(p));
        needs.delete(keyOf(p));
        env.store.db.prepare(`insert into memory_dream_runs (id, trigger, status, phase, project_id, started_at, finished_at)
            values (?, ?, 'succeeded', ?, ?, ?, ?)`).run(`drm_${runs.length}`, trigger, p.kind, p.kind === "project" ? p.projectId : null, new Date(now).toISOString(), new Date(now).toISOString());
        return { runId: `drm_${runs.length}`, trigger, phase: p.kind, projectId: p.kind === "project" ? p.projectId : null, processed: true, status: "succeeded", candidateCount: 1, actionCount: 0, appliedCount: 0, rejectedCount: 0, failedCount: 0 };
      }
    },
    idleMs: 60 * 1000,
    now: () => now
  });
  const hours = (n: number) => { now += n * 60 * 60 * 1000; };
  // Both change; the user's memories run, the unused project waits.
  needs.add("user");
  needs.add("project:proj_1");
  hours(7);
  await job.tick("idle");
  expect(runs).toStrictEqual(["user"]);
  // Six days and twenty-three hours after its brief: still waiting.
  hours(6 * 24 + 16);
  expect(await job.tick("idle")).toEqual({ skipped: true, reason: "nothing_due" });
  // A week after its brief it runs, used or not.
  hours(1);
  await job.tick("idle");
  expect(runs).toStrictEqual(["user", "project:proj_1"]);
  // Its new brief, then a change: waiting again, until Dream now.
  unusedSince = now;
  needs.add("project:proj_1");
  hours(7);
  expect(await job.tick("idle")).toEqual({ skipped: true, reason: "nothing_due" });
  await job.tick("manual", { force: true });
  expect(runs).toStrictEqual(["user", "project:proj_1", "project:proj_1"]);
  // A worker works there: its next change takes the six hours, as before.
  unusedSince = null;
  needs.add("project:proj_1");
  hours(5);
  expect(await job.tick("idle")).toEqual({ skipped: true, reason: "nothing_due" });
  hours(1);
  await job.tick("idle");
  expect(runs).toStrictEqual(["user", "project:proj_1", "project:proj_1", "project:proj_1"]);
});

test("a run acts while its conversation has room; past it every tool but write_brief is refused", async () => {
  const t = setup();
  const first = await t.memory.remember({ scope: "user", type: "preference", source: "agent", content: "One-off: the build broke on Tuesday." });
  const second = await t.memory.remember({ scope: "user", type: "preference", source: "agent", content: "One-off: the deploy waited for review." });
  // A threshold of 1250 leaves room for 1000 (1250 less a fifth).
  const { model, dreamer } = t.dreamer([
    { ...step({ toolName: "apply_action", args: { type: "archive", memoryId: first.id, reason: "one-off" } }), usage: { promptTokens: 999, completionTokens: 10 } },
    { ...step({ toolName: "apply_action", args: { type: "archive", memoryId: second.id, reason: "one-off" } }, { toolName: "search_memory", args: { query: "deploy" } }), usage: { promptTokens: 1000, completionTokens: 10 } },
    { ...step({ toolName: "write_brief", args: { content: "The user's memory.\n- Nothing lasting yet." } }), usage: { promptTokens: 1100, completionTokens: 10 } }
  ], { contextLimitTokens: 1250 });
  const result = await dreamer.run("manual", { kind: "user" });
  expect(result).toMatchObject({ status: "succeeded", appliedCount: 1 });
  expect((await t.memory.get(first.id))?.status).toBe("archived");
  expect((await t.memory.get(second.id))?.status).toBe("available");
  // The second step's two calls, the last results the third step read.
  const refused = t.toolResults(model, 2).slice(-2).map((r) => [r.toolName, r.output.value]);
  expect(refused).toEqual([
    ["apply_action", { status: "rejected", error: "This run's room is used up: write the brief now." }],
    ["search_memory", { status: "rejected", error: "This run's room is used up: write the brief now." }]
  ]);
  // The run's step log keeps the refused calls too.
  const row = t.env.store.db.prepare("select metadata_json from memory_dream_runs where id = ?").get(result.runId) as { metadata_json: string };
  const logged = (JSON.parse(row.metadata_json).steps as Array<{ step: number; tools: Array<{ name: string; status?: string }> }>)
    .find((s) => s.step === 2)?.tools.map((x) => [x.name, x.status]);
  expect(logged).toEqual([["apply_action", "rejected"], ["search_memory", "rejected"]]);
  expect(t.memory.getBrief("user", null)?.content).toBe("The user's memory.\n- Nothing lasting yet.");
  // The opening names the room.
  expect(JSON.stringify(model.streamCalls[0]?.prompt)).toContain("This run has room until its conversation reaches about 1000 tokens");
});

// The memories agents looked up most: counted where a search put them in its
// top three, over the last 30 days, in this partition, still available, three
// times at least, most first; the brief gives the ones that hold a section.
test("a run's opening lists the partition's memories agents searched most in the last 30 days", async () => {
  const t = setup();
  const remember = (content: string, projectId: string | null = t.project1) =>
    t.memory.remember(projectId ? { scope: "project", projectId, type: "knowledge", source: "agent", content } : { scope: "user", type: "knowledge", source: "agent", content });
  const often = await remember("Read-only logs come from the archive's query page.");
  const sometimes = await remember("Staging lives at its own address.");
  const lowRanked = await remember("A rule found only below the top three.");
  const twice = await remember("Looked up twice only.");
  const old = await remember("Looked up only more than 30 days ago.");
  const gone = await remember("Looked up, then archived.");
  const elsewhere = await remember("Another project's often searched fact.", seedProject(t.env.projects, { name: "project-2", tmuxSessionName: "md-project-2" }));
  const hits = (id: string, n: number, rank: number) => Array.from({ length: n }, () => ({ memoryId: id, kind: "search" as const, threadId: "thr_w", agent: "worker", rank }));
  t.memory.recordUses([...hits(often.id, 5, 1), ...hits(sometimes.id, 3, 3), ...hits(lowRanked.id, 6, 4), ...hits(twice.id, 2, 1), ...hits(gone.id, 4, 1), ...hits(elsewhere.id, 4, 1)]);
  const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  for (let i = 0; i < 4; i++) t.env.store.db.prepare("insert into memory_uses (memory_id, kind, at, thread_id, agent, rank) values (?, 'search', ?, 'thr_w', 'worker', 1)").run(old.id, longAgo);
  await t.memory.writeIfUnchanged([], (tx) => tx.archive(gone.id));
  const run = t.dreamer([step({ toolName: "write_brief", args: { content: "project-1: what agents need.\n- Read-only logs come from the archive's query page.", summary: "brief" } })]);
  await run.dreamer.run("manual", { kind: "project", projectId: t.project1 });
  expect(openingOf(run.model)).toContain(`## Searched most in the last 30 days (times each came in a search's top three)\n- [${often.id}] 5\n- [${sometimes.id}] 3`);
  expect(openingOf(run.model).split("## Searched most")[1]!.split("\n\n")[0]!.split("\n").length).toBe(3);
});

// ---- Workers' task records: read-only recent work, not memories ----

function openingOf(model: ReturnType<typeof createMockLLM>): string {
  return String((model.streamCalls[0]?.prompt as Array<{ role: string; content: Array<{ text?: string }> }>)
    .find((m) => m.role === "user")!.content.map((part) => part.text ?? "").join(""));
}

test("read_entry opens a record of this project whole, not another project's", async () => {
  const t = setup();
  await t.memory.remember({ scope: "project", projectId: t.project1, type: "knowledge", source: "agent", content: "Releases are tagged from main." });
  const records = new WorkerRecordStore(t.env.store.db);
  const mine = records.write({ workerId: seedWorker(t.env.workers, t.project1, { name: "export", tmuxWindowName: "export" }), projectId: t.project1, content: "Export rows\nDone: every step"}).record;
  const project2 = seedProject(t.env.projects, { name: "project-2", tmuxSessionName: "md-project-2" });
  const theirs = records.write({ workerId: seedWorker(t.env.workers, project2, { name: "billing", tmuxWindowName: "billing" }), projectId: project2, content: "Billing work"}).record;
  const run = t.dreamer([
    step({ toolName: "read_entry", args: { memoryId: mine.id } }, { toolName: "read_entry", args: { memoryId: theirs.id } }),
    step({ toolName: "write_brief", args: { content: "project-1: memory." } })
  ]);
  await run.dreamer.run("manual", { kind: "project", projectId: t.project1 });
  const results = t.toolResults(run.model, 1);
  expect(results[0]!.output.value).toMatchObject({ record: { id: mine.id, worker: "export", content: "Export rows\nDone: every step" } });
  expect(JSON.stringify(results[1]!.output)).toContain(`memory not in this partition: ${theirs.id}`);
  const tools = (run.model.streamCalls[0]?.tools ?? []) as Array<{ name: string; description?: string }>;
  expect(tools.find((tool) => tool.name === "read_entry")?.description).toBe("Read one memory whole, the memories most like it, the conversation it came from, and what earlier runs did to it. It also opens a task record from the recent work list, whole.");
  expect(tools.find((tool) => tool.name === "search_memory")?.description).toBe("Search this partition's memories for duplicates, contradictions or related entries.");
});

// The dream's read is the agents' read: an image comes back as the picture,
// sent fitted to 2000 px; a model that takes no image gets a line saying it
// was left out; a run whose first model takes none is refused the image.
const DREAM_ICON = new Uint8Array(fs.readFileSync("assets/pwa/icon-512.png"));
async function dreamImage() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "md-dream-image-")));
  const target = path.join(dir, "wide.png");
  fs.writeFileSync(target, await new Bun.Image(DREAM_ICON).resize(3000, 1000).png().bytes());
  onCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
  return target;
}

test("a run's fallback that takes no images gets the line in the picture's place; a first model that takes none is refused the image", async () => {
  const t = setup();
  await t.memory.remember({ scope: "project", projectId: t.project1, type: "knowledge", source: "agent", content: "The renewal page is screenshotted after each run." });
  const target = await dreamImage();
  const base = { db: t.env.store.db, records: new WorkerRecordStore(t.env.store.db), memory: t.memory, agentStore: t.env.agentStore, projectsStore: t.env.projects, contextLimitTokens: 200_000 };
  const down = { error: new Error("model down") };
  const first = createMockLLM([step({ toolName: "read", args: { path: target } }), down, down, down]);
  const fallback = createMockLLM([step({ toolName: "write_brief", args: { content: "Brief." } })]);
  await new MemoryDreamer({ ...base, maxSteps: 2, candidates: [{ model: first, provider: "openai" }, { model: fallback, provider: "openai", supportsImageInput: false }] })
    .run("manual", { kind: "project", projectId: t.project1 });
  expect(fallback.streamCalls.length).toBe(1);
  expect(picturesIn(fallback.streamCalls[0]!.prompt)).toEqual([]);
  expect(JSON.stringify(fallback.streamCalls[0]!.prompt)).toContain("[Image omitted because the current model path does not support image tool-result input: ");

  const blind = createMockLLM([step({ toolName: "read", args: { path: target } }), step({ toolName: "write_brief", args: { content: "Brief." } })]);
  await new MemoryDreamer({ ...base, maxSteps: 2, candidates: [{ model: blind, provider: "openai", supportsImageInput: false }] })
    .run("manual", { kind: "project", projectId: t.project1 });
  expect(JSON.stringify(blind.streamCalls[1]!.prompt)).toContain("current agent model does not support image input");
  expect(picturesIn(blind.streamCalls[1]!.prompt)).toEqual([]);
});

test("a project run lists its own and global available learned skills, and read_skill enforces status and partition reach", async () => {
  const t = setup();
  const project2 = seedProject(t.env.projects, { name: "project-2", tmuxSessionName: "md-project-2" });
  const skills = new LearnedSkillStore(t.env.store.db, () => new Set());
  skills.create({ name: "proj1-release", description: "Release checklist for project-1.", body: "# Release\n1. Check diff.", where: { scope: "project", projectId: t.project1 }, by: "review" });
  skills.create({ name: "global-cleanup", description: "Cleanup finished threads.", body: "# Cleanup\n1. Archive thread.", where: { scope: "user" }, by: "review" });
  skills.create({ name: "proj2-only", description: "Private to project-2.", body: "# Proj2\n1. Secret.", where: { scope: "project", projectId: project2 }, by: "review" });
  const archived = skills.create({ name: "proj1-old", description: "Retired flow.", body: "# Old\n1. Retired.", where: { scope: "project", projectId: t.project1 }, by: "review" });
  expect(archived.ok).toBe(true);
  if (archived.ok) skills.change(archived.skill.id, archived.skill.revision, { status: "archived", archivedReason: "obsolete", change: "archive", by: "agent" });

  await t.memory.remember({ scope: "project", projectId: t.project1, type: "knowledge", source: "agent", content: "Run checklist before tagging." });
  const run = t.dreamer([
    step(
      { toolName: "read_skill", args: { name: "proj1-release" } },
      { toolName: "read_skill", args: { name: "global-cleanup" } },
      { toolName: "read_skill", args: { name: "proj2-only" } },
      { toolName: "read_skill", args: { name: "proj1-old" } },
      { toolName: "read_skill", args: { name: "missing-skill" } }
    ),
    step({ toolName: "write_brief", args: { content: "project-1: brief." } })
  ], { learnedSkills: skills });

  expect(await run.dreamer.run("manual", { kind: "project", projectId: t.project1 })).toMatchObject({ status: "succeeded" });
  const opening = openingOf(run.model);
  expect(opening).toContain("## Learned skills in reach (2; read-only, use read_skill for full text)");
  expect(opening).toContain("- proj1-release (this project): Release checklist for project-1.");
  expect(opening).toContain("- global-cleanup (global): Cleanup finished threads.");
  expect(opening).not.toContain("proj2-only");
  expect(opening).not.toContain("proj1-old");

  const tools = (run.model.streamCalls[0]?.tools ?? []) as Array<{ name: string; description?: string }>;
  expect(tools.find((tool) => tool.name === "read_skill")?.description).toBe(
    "Read an available learned skill's full text so you can verify whether it already covers procedural steps in a memory."
  );

  const results = t.toolResults(run.model, 1);
  expect(results[0]!.output.value).toEqual({
    name: "proj1-release",
    scope: "this project",
    description: "Release checklist for project-1.",
    body: "# Release\n1. Check diff."
  });
  expect(results[1]!.output.value).toEqual({
    name: "global-cleanup",
    scope: "global",
    description: "Cleanup finished threads.",
    body: "# Cleanup\n1. Archive thread."
  });
  expect(String(results[2]!.output.value)).toBe("This skill is outside this partition's reach.");
  expect(String(results[3]!.output.value)).toBe("There is no available learned skill by that name.");
  expect(String(results[4]!.output.value)).toBe("There is no available learned skill by that name.");
});

test("a user run lists only global available skills, rejects project skills in read_skill, and omits read_skill when unconfigured", async () => {
  const t = setup();
  const skills = new LearnedSkillStore(t.env.store.db, () => new Set());
  skills.create({ name: "proj1-release", description: "Release checklist.", body: "# Release\n1. Check.", where: { scope: "project", projectId: t.project1 }, by: "review" });
  skills.create({ name: "global-cleanup", description: "Cleanup finished threads.", body: "# Cleanup\n1. Archive.", where: { scope: "user" }, by: "review" });

  await t.memory.remember({ scope: "user", type: "preference", source: "user", userQuote: "keep it short", content: "Keep replies short." });
  const run = t.dreamer([
    step(
      { toolName: "read_skill", args: { name: "global-cleanup" } },
      { toolName: "read_skill", args: { name: "proj1-release" } }
    ),
    step({ toolName: "write_brief", args: { content: "The user: concise." } })
  ], { learnedSkills: skills });

  expect(await run.dreamer.run("manual", { kind: "user" })).toMatchObject({ status: "succeeded" });
  const opening = openingOf(run.model);
  expect(opening).toContain("## Learned skills in reach (1; read-only, use read_skill for full text)\n- global-cleanup (global): Cleanup finished threads.");
  expect(opening).not.toContain("proj1-release");

  const results = t.toolResults(run.model, 1);
  expect(results[0]!.output.value).toEqual({
    name: "global-cleanup",
    scope: "global",
    description: "Cleanup finished threads.",
    body: "# Cleanup\n1. Archive."
  });
  expect(String(results[1]!.output.value)).toBe("This skill is outside this partition's reach.");

  // Without learnedSkills configured, read_skill is not registered.
  const without = t.dreamer([step({ toolName: "write_brief", args: { content: "The user: concise." } })]);
  await without.dreamer.run("manual", { kind: "user" });
  const toolNames = ((without.model.streamCalls[0]?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
  expect(toolNames).not.toContain("read_skill");
});

test("read_entry keeps cached partition duplicates in sync after apply_action archive and update", async () => {
  const t = setup();
  const a = await t.memory.remember({
    scope: "user",
    type: "preference",
    source: "agent",
    content: "Always run bun run test before committing local changes."
  });
  const dup = await t.memory.remember({
    scope: "user",
    type: "preference",
    source: "agent",
    content: "Always run bun run test before committing local work."
  });
  const unrelated = await t.memory.remember({
    scope: "user",
    type: "preference",
    source: "agent",
    content: "Keep release notes in CHANGELOG.md."
  });

  const { model, dreamer } = t.dreamer([
    step({ toolName: "read_entry", args: { memoryId: a.id } }),
    step(
      { toolName: "apply_action", args: { type: "archive", memoryId: dup.id, reason: "duplicate" } },
      {
        toolName: "apply_action",
        args: {
          type: "update",
          memoryId: unrelated.id,
          content: "Always run bun run test before committing local change.",
          reason: "updated rule"
        }
      }
    ),
    step({ toolName: "read_entry", args: { memoryId: a.id } }),
    step({ toolName: "write_brief", args: { content: "Run tests before commit." } })
  ]);

  expect(await dreamer.run("manual", { kind: "user" })).toMatchObject({ status: "succeeded", appliedCount: 2 });

  const firstRead = t.toolResults(model, 1).find((r) => r.toolName === "read_entry")!.output.value as {
    similar: Array<{ id: string }>;
  };
  expect(firstRead.similar.map((s) => s.id)).toEqual([dup.id]);

  const secondRead = t.toolResults(model, 3).filter((r) => r.toolName === "read_entry").at(-1)!.output.value as {
    similar: Array<{ id: string }>;
  };
  expect(secondRead.similar.map((s) => s.id)).toEqual([unrelated.id]);
});

test("read_entry reconciles duplicates with external archive and update writes during a dream run", async () => {
  const t = setup();
  const target = await t.memory.remember({
    scope: "user",
    type: "preference",
    source: "agent",
    content: "Always run bun run test before committing local changes."
  });
  const archivedByOther = await t.memory.remember({
    scope: "user",
    type: "preference",
    source: "agent",
    content: "Always run bun run test before committing local work."
  });
  const editedByOther = await t.memory.remember({
    scope: "user",
    type: "preference",
    source: "agent",
    content: "Keep release notes in CHANGELOG.md."
  });

  // Trigger an external archive + update after the dream run has seeded its partition cache,
  // right before the second step calls read_entry.
  let mutated = false;
  const { model, dreamer } = t.dreamer([
    step({ toolName: "read_entry", args: { memoryId: target.id } }),
    step({ toolName: "read_entry", args: { memoryId: target.id } }),
    step({ toolName: "write_brief", args: { content: "Run tests before commit." } })
  ]);
  const origStream = model.doStream.bind(model);
  model.doStream = async (options) => {
    if (!mutated && model.streamCalls.length === 1) {
      mutated = true;
      await archiveMemory(t.memory, archivedByOther.id);
      await updateMemory(t.memory, {
        id: editedByOther.id,
        content: "Always run bun run test before committing local change."
      });
    }
    return origStream(options);
  };

  expect(await dreamer.run("manual", { kind: "user" })).toMatchObject({ status: "succeeded" });

  const reads = t.toolResults(model, 2)
    .filter((r) => r.toolName === "read_entry")
    .map((r) => (r.output.value as { similar: Array<{ id: string }> }).similar.map((s) => s.id));
  expect(reads).toEqual([[archivedByOther.id], [editedByOther.id]]);
});
