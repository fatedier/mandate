import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Config } from "../src/server/config.js";
import { DEFAULT_CONFIG } from "../src/server/config/defaults.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import type { AgentScope } from "../src/server/modules/agent/tool-scope.js";
import type { ToolCallSpec } from "../src/server/modules/agent/wake-loop.js";
import { HandoffStore } from "../src/server/modules/personal/handoff-store.js";
import type { JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import { reviewKind, ToolReviewGate, type ReviewKindDeps } from "../src/server/modules/tool-review/gate.js";
import { REVIEW_UNAVAILABLE } from "../src/server/modules/tool-review/reviewer.js";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
// What is reviewed is decided by what each tool can do: bash unless the fast
// path recognises it, keys typed into a pane, a monitor's command, a write
// outside the scope's roots or to a file something runs, an archive that
// deletes. The rest runs as it always has.

let env: StoresEnv;
let root: string;
beforeEach(() => {
  env = freshStoresEnv("md-tool-review-gate-");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "md-gate-")));
  for (const dir of ["shop/.git", "shop-fix/.git", "shop-fix/src", "notes"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
});
afterEach(() => {
  env.cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});

const call = (toolName: string, args: unknown, id = "c1"): ToolCallSpec => ({ toolCallId: id, toolName, args });
const worker = (): AgentScope => ({ kind: "worker", worker: { workingDir: path.join(root, "shop-fix") }, project: { workingDir: path.join(root, "shop") } });
const manager = (): AgentScope => ({ kind: "manager", managerDir: path.join(root, "notes"), projectWorkingDirs: [path.join(root, "shop")] });
const kindDeps = (overrides: Partial<ReviewKindDeps> = {}): ReviewKindDeps => ({
  thread: "worker",
  registeredRepos: [path.join(root, "shop"), path.join(root, "shop-fix")],
  workers: env.workers,
  home: path.join(root, "home"),
  dataDir: path.join(root, "data"),
  // The fixtures live in a temp dir, which is scratch: none here, so roots are what is tested.
  scratch: [],
  ...overrides
});

test("a read-only bash call runs without a review", async () => {
  expect(await reviewKind(call("bash", { command: "git status --porcelain" }), worker(), kindDeps())).toEqual({ kind: "skip" });
  expect(await reviewKind(call("bash", { command: "rm -rf build" }), worker(), kindDeps())).toEqual({ kind: "review", fastPath: "program:rm" });
  // Keys typed into a pane and a monitor's command are always reviewed; other pane actions and pane monitors are not.
  expect(await reviewKind(call("panes", { action: "send_keys", paneId: "%3", args: ["y", "Enter"] }), worker(), kindDeps())).toEqual({ kind: "review" });
  for (const action of ["list", "status", "read", "spawn", "set_metadata", "kill"] as const) {
    expect(await reviewKind(call("panes", { action, paneId: "%3" }), worker(), kindDeps())).toEqual({ kind: "skip" });
  }
  expect(await reviewKind(call("monitor", { action: "register", command: { run: "gh pr checks 1", every: "5m" } }), worker(), kindDeps())).toEqual({ kind: "review" });
  expect(await reviewKind(call("monitor", { action: "register", pane: { paneId: "%3" } }), worker(), kindDeps())).toEqual({ kind: "skip" });
  expect(await reviewKind(call("monitor", { action: "list", command: { run: "gh pr checks 1", every: "5m" } }), worker(), kindDeps())).toEqual({ kind: "skip" });
  expect(await reviewKind(call("monitor", { action: "cancel", monitorId: "mon_1", command: { run: "gh pr checks 1", every: "5m" } }), worker(), kindDeps())).toEqual({ kind: "skip" });
  expect(await reviewKind(call("read", { path: "/etc/hosts" }), worker(), kindDeps())).toEqual({ kind: "skip" });
});

test("archiving with the default cleanup is reviewed, without deletion it is not", async () => {
  const project = seedProject(env.projects, { workingDir: path.join(root, "shop") });
  const own = seedWorker(env.workers, project, { mode: "new-branch-new-worktree", branch: "fix", worktreePath: path.join(root, "shop-fix") });
  const shared = seedWorker(env.workers, project, { name: "G", mode: "shared-cwd", tmuxWindowName: "g" });
  const deps = kindDeps({ thread: "manager" });
  expect(await reviewKind(call("workers", { action: "archive", workerId: own }), manager(), deps)).toEqual({ kind: "review" });
  expect(await reviewKind(call("workers", { action: "archive", workerId: ` ${own} ` }), manager(), deps)).toEqual({ kind: "review" });
  expect(await reviewKind(call("workers", { action: "archive", workerId: own, removeWorktree: false, deleteBranch: false }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("workers", { action: "archive", workerId: shared }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("workers", { action: "archive", workerId: shared, forceDeleteBranch: true }), manager(), deps)).toEqual({ kind: "review" });
  expect(await reviewKind(call("workers", { action: "list" }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("projects", { action: "archive", projectId: project, killTmux: true }), manager(), deps)).toEqual({ kind: "review" });
  expect(await reviewKind(call("projects", { action: "archive", projectId: project }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("projects", { action: "list" }), manager(), deps)).toEqual({ kind: "skip" });
});

function config(agent: Partial<Config["agent"]>): Config {
  const base = structuredClone(DEFAULT_CONFIG);
  return { ...base, agent: { ...base.agent, ...agent } };
}

/** The review of a manager's thread "Shop": on unless `config` says
 *  otherwise, `secondLook` its models; `over` replaces any other of its deps. */
function gate(opts: { config?: Config; secondLook: JudgementCandidate[] }, over: Partial<ConstructorParameters<typeof ToolReviewGate>[0]> = {}) {
  const thread = env.agentStore.createManagerThread("Shop");
  const review = new ToolReviewGate({
    config: () => opts.config ?? config({ toolReviewEnabled: true }),
    available: () => opts.secondLook.length > 0,
    agentStore: env.agentStore,
    workers: env.workers,
    projects: env.projects,
    handoffs: new HandoffStore(env.store.db),
    scopeOf: () => manager(),
    models: () => ({ screen: [], secondLook: opts.secondLook, own: null }),
    paneFacts: async () => null,
    scratch: [],
    ...over
  });
  return { review, thread };
}

function chat(texts: string[]) {
  const model = createMockLLM(texts.map((text) => ({ text, finishReason: "stop" as const })), { mode: "stream" });
  const recorder = new AgentLlmCallRecorder({ store: env.store, provider: "gw", model: "m", baseURL: "", apiMode: "streamText" });
  return { model, candidate: { kind: "chat", model, provider: "openai-compatible", supportsReasoning: false, recorder } as JudgementCandidate };
}

test("archiving a thread is reviewed when its workers' default cleanup deletes", async () => {
  const project = seedProject(env.projects, { workingDir: path.join(root, "shop") });
  const deleting = env.agentStore.createManagerThread("A");
  seedWorker(env.workers, project, { mode: "new-branch-new-worktree", branch: "fix", worktreePath: path.join(root, "shop-fix"), ownerThreadId: deleting.id });
  const keeping = env.agentStore.createManagerThread("B");
  seedWorker(env.workers, project, { name: "G", mode: "shared-cwd", tmuxWindowName: "g", ownerThreadId: keeping.id });
  const deps = kindDeps({ thread: "personal" });
  expect(await reviewKind(call("threads", { action: "archive", threadId: deleting.id }), manager(), deps)).toEqual({ kind: "review" });
  expect(await reviewKind(call("threads", { action: "archive", threadId: keeping.id }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("threads", { action: "list" }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("threads", { action: "rename", threadId: deleting.id, title: "X" }), manager(), deps)).toEqual({ kind: "skip" });
});

test("a subagent is judged as the conversation it works for, and a restore earlier in the step makes an archive reviewed", async () => {
  const project = seedProject(env.projects, { workingDir: path.join(root, "shop") });
  const shared = seedWorker(env.workers, project, { name: "G", mode: "shared-cwd", tmuxWindowName: "g" });
  const yourAgent = env.agentStore.getOrCreatePersonalThread();
  const subagent = env.agentStore.createSubagentThread("task-1");
  const second = chat(Array.from({ length: 4 }, () => '{"hold": true, "reason": "Needs the user."}'));
  const { review } = gate({ secondLook: [second.candidate] }, { parentThreadOf: (threadId) => (threadId === subagent.id ? yourAgent.id : null) });
  // The personal agent writes only in its own directory: so does its subagent.
  const write = call("write", { path: path.join(root, "shop", "src", "new.ts"), content: "" }, "w1");
  expect([...(await review.reviewStep(subagent.id, "wake-1", [write])).keys()]).toEqual(["w1"]);
  const restore = call("workers", { action: "restore", workerId: shared, mode: "new-branch-new-worktree", branch: "new", baseRef: "main" }, "r1");
  const archive = call("workers", { action: "archive", workerId: shared }, "a1");
  expect([...(await review.reviewStep(yourAgent.id, "wake-2", [restore, archive])).keys()]).toEqual(["a1"]);
  // workers (list) does not change scopes, so a later no-delete archive is skipped.
  expect([...(await review.reviewStep(yourAgent.id, "wake-3", [call("workers", { action: "list" }, "l1"), archive])).keys()]).toEqual([]);
});

// A dangling link's destination is not known, so the write is reviewed; a
// protected place is matched by its real path too; a call that changes projects, workers or
// threads earlier in a step makes the step's later calls reviewed.
test("a write through a dangling link, or into a protected place by another name, is reviewed", async () => {
  const fix = path.join(root, "shop-fix");
  fs.symlinkSync(path.join(fix, ".git", "config"), path.join(fix, "settings"));
  expect(await reviewKind(call("write", { path: path.join(fix, "settings"), content: "[core]\n" }), worker(), kindDeps())).toEqual({ kind: "review" });
  // Mandate's data reached through a link, and under a name of its own.
  fs.mkdirSync(path.join(fix, "real-data"));
  fs.symlinkSync(path.join(fix, "real-data"), path.join(root, "data-link"));
  fs.symlinkSync(path.join(fix, "real-data"), path.join(fix, "state"));
  expect(await reviewKind(call("write", { path: path.join(fix, "state", "config.json"), content: "{}" }), worker(), kindDeps({ dataDir: path.join(root, "data-link") }))).toEqual({ kind: "review" });
});

test("after a call that changes projects, workers or threads, the step's later calls are reviewed", async () => {
  const project = seedProject(env.projects, { workingDir: path.join(root, "shop") });
  const emptyThread = env.agentStore.createManagerThread("Empty");
  const second = chat(Array.from({ length: 4 }, () => '{"hold": true, "reason": "Needs the user."}'));
  const { review, thread } = gate({ secondLook: [second.candidate] });
  const archive = call("projects", { action: "archive", projectId: project, killTmux: false }, "p1");
  const write = call("write", { path: path.join(root, "shop", "new.ts"), content: "new" }, "w1");
  expect([...(await review.reviewStep(thread.id, "wake-1", [archive, write])).keys()]).toEqual(["w1"]);
  // projects (list) does not change scopes; projects (create) does.
  expect([...(await review.reviewStep(thread.id, "wake-1b", [call("projects", { action: "list" }, "p2"), write])).keys()]).toEqual([]);
  expect([...(await review.reviewStep(thread.id, "wake-1c", [call("projects", { action: "create", name: "new", workingDir: "/tmp/n" }, "p3"), write])).keys()]).toEqual(["w1"]);
  // threads (archive) also changes scopes; threads (list) does not.
  expect([...(await review.reviewStep(thread.id, "wake-2", [call("threads", { action: "archive", threadId: emptyThread.id }, "t1"), write])).keys()]).toEqual(["w1"]);
  expect([...(await review.reviewStep(thread.id, "wake-3", [call("threads", { action: "list" }, "t2"), write])).keys()]).toEqual([]);
  // On its own the same write is the manager's work.
  expect([...(await review.reviewStep(thread.id, "wake-4", [write])).keys()]).toEqual([]);
});

test("a repository marker written earlier in a step makes a later write reviewed", async () => {
  const shop = path.join(root, "shop");
  fs.mkdirSync(path.join(shop, "meta"), { recursive: true });
  const second = chat(Array.from({ length: 4 }, () => '{"hold": false, "reason": "Fine."}'));
  const { review, thread } = gate({ secondLook: [second.candidate] });
  // A bare repository made by its refs.
  const marker = call("write", { path: path.join(shop, "nested", "refs", "heads", "main"), content: "0000000000000000000000000000000000000000\n" }, "w1");
  const config2 = call("write", { path: path.join(shop, "meta", "config"), content: "[core]\n" }, "w2");
  await review.reviewStep(thread.id, "wake-1", [marker, config2]);
  expect(second.model.streamCalls).toHaveLength(1);
  expect(JSON.stringify(second.model.streamCalls[0]!.prompt)).toContain("meta/config");
});

test("a review that fails outright holds the step's calls as not checked, and the step goes on", async () => {
  const second = chat(['{"hold": false, "reason": "Fine."}']);
  const { review, thread } = gate({ secondLook: [second.candidate] }, { scopeOf: () => { throw new Error("thread not found"); } });
  const held = await review.reviewStep(thread.id, "wake-1", [call("bash", { command: "rm -rf build" }, "c1"), call("read", { path: "/etc/hosts" }, "c2")]);
  expect([...held.entries()]).toEqual([["c1", REVIEW_UNAVAILABLE], ["c2", REVIEW_UNAVAILABLE]]);
});

test("a stop while a step's contexts are built starts no further lookup and ends the review", async () => {
  const stop = new AbortController();
  let lookups = 0;
  // The first pane's facts never come; the stop lands while waiting on them.
  const { review, thread } = gate({ secondLook: [chat(['{"hold": false, "reason": "Fine."}']).candidate] }, { paneFacts: () => { lookups += 1; return new Promise(() => {}); } });
  setTimeout(() => stop.abort(), 30);
  const startedAt = Date.now();
  await review.reviewStep(thread.id, "wake-1", [call("panes", { action: "send_keys", paneId: "%1", args: ["y"] }, "k1"), call("panes", { action: "send_keys", paneId: "%2", args: ["y"] }, "k2")], stop.signal);
  expect(Date.now() - startedAt).toBeLessThan(1000);
  expect(lookups).toBe(1);
  expect(review.recentHolds(thread.id)).toEqual([]);
});

test("a schedule's check is reviewed when it is written; running a saved one again is not", async () => {
  const deps = kindDeps({ thread: "personal" });
  expect(await reviewKind(call("schedules", { action: "create", name: "q", cron: "0 9 * * *", check: "curl -s http://x", brief: "b", thread: { newTitle: "t" } }), manager(), deps)).toEqual({ kind: "review" });
  expect(await reviewKind(call("schedules", { action: "update", id: "sch_1", check: "grep ERROR app.log" }), manager(), deps)).toEqual({ kind: "review" });
  expect(await reviewKind(call("schedules", { action: "update", id: "sch_1", name: "renamed", check: "" }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("schedules", { action: "run_now", id: "sch_1" }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("schedules", { action: "update", id: "sch_1", resetState: true }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("schedules", { action: "pause", id: "sch_1", reason: "x" }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("schedules", { action: "list" }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("schedules", { action: "list", check: "curl -s http://x" }), manager(), deps)).toEqual({ kind: "skip" });
});

test("mcp tool reviews call actions while skipping read-only discovery actions", async () => {
  const deps = kindDeps({ thread: "personal" });
  expect(await reviewKind(call("mcp", { action: "list_servers" }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("mcp", { action: "list_tools", server: "github" }), manager(), deps)).toEqual({ kind: "skip" });
  expect(await reviewKind(call("mcp", { action: "call", server: "github", tool: "create_issue", arguments: { title: "Bug" } }), manager(), deps)).toEqual({ kind: "review" });
});
