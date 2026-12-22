import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Config } from "../src/server/config.js";
import { DEFAULT_CONFIG } from "../src/server/config/defaults.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import type { AgentScope } from "../src/server/modules/agent/tool-scope.js";
import { HandoffStore } from "../src/server/modules/personal/handoff-store.js";
import { threadStatusSnapshot } from "../src/server/modules/personal/thread-status.js";
import type { JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { ToolReviewGate } from "../src/server/modules/tool-review/gate.js";
import { ToolReviewStreaks } from "../src/server/modules/tool-review/streak-store.js";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";

// The review holds a call back; held back again and again, the thread can
// only move on with the user's word, so after three in a row it is marked as
// needing them. A call the review lets through, or the user's own message,
// ends the run.

let env: StoresEnv;
let root: string;
beforeEach(() => {
  env = freshStoresEnv("md-tool-review-streak-");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "md-streak-")));
});
afterEach(() => {
  env.cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});

const HOLD = '{"hold": true, "reason": "Deletes the shared build."}';
const ALLOW = '{"hold": false, "reason": "The user asked for it."}';
const rm = (id: string) => ({ toolCallId: id, toolName: "bash", args: { command: "rm -rf /srv/build" } });

function setup(answers: string[], extra: Partial<ConstructorParameters<typeof ToolReviewGate>[0]> = {}) {
  const model = createMockLLM(answers.map((text) => ({ text, finishReason: "stop" as const })), { mode: "stream" });
  const recorder = new AgentLlmCallRecorder({ store: env.store, provider: "gw", model: "m", baseURL: "", apiMode: "streamText" });
  const secondLook = { kind: "chat", model, provider: "openai-compatible", supportsReasoning: false, recorder } as JudgementCandidate;
  const streaks = new ToolReviewStreaks({ db: env.store.db, agentStore: env.agentStore, workers: env.workers });
  const scope: AgentScope = { kind: "manager", managerDir: path.join(root, "notes"), projectWorkingDirs: [] };
  const config: Config = { ...DEFAULT_CONFIG, agent: { ...DEFAULT_CONFIG.agent, toolReviewEnabled: true } };
  const gate = new ToolReviewGate({
    config: () => config,
    available: () => true,
    agentStore: env.agentStore,
    workers: env.workers,
    projects: env.projects,
    handoffs: new HandoffStore(env.store.db),
    scopeOf: () => scope,
    models: () => ({ screen: [], secondLook: [secondLook], own: null }),
    paneFacts: async () => null,
    scratch: [],
    streaks,
    ...extra
  });
  const snapshot = () => threadStatusSnapshot({
    agentStore: env.agentStore,
    workersStore: env.workers,
    projectsStore: env.projects,
    workStore: new WorkItemStore(env.store.db),
    planStore: new PlanStore(env.store.db),
    managerThreads: new ManagerThreadService({ agentStore: env.agentStore }),
    isBusy: () => false,
    waitKind: () => null,
    heldBack: (threadId) => streaks.mark(threadId),
    agentQuestions: () => []
  });
  let n = 0;
  const step = (threadId: string) => gate.reviewStep(threadId, "wake-1", [rm(`c${n++}`)]);
  return { gate, streaks, snapshot, step };
}

test("a subagent's holds count for the conversation it works for, its allowed call ends that run, and each review tells the status", async () => {
  const parent = env.agentStore.createManagerThread("Release");
  const subagent = env.agentStore.createSubagentThread("task-1");
  let changed = 0;
  const s = setup([HOLD, HOLD, HOLD, ALLOW], {
    parentThreadOf: (threadId) => (threadId === subagent.id ? parent.id : null),
    onStreakChanged: () => { changed += 1; }
  });
  for (let i = 0; i < 3; i += 1) await s.step(subagent.id);
  expect(s.streaks.mark(parent.id)).toStrictEqual({ times: 3, reason: "Deletes the shared build." });
  expect(changed).toBe(3);
  await s.step(subagent.id);
  expect(s.streaks.mark(parent.id)).toBeNull();
  expect(changed).toBe(4);
});

test("a worker moved to another manager keeps its run until the user answers or a call goes through", async () => {
  const s = setup([HOLD, HOLD, HOLD, HOLD]);
  const first = env.agentStore.createManagerThread("Release");
  const second = env.agentStore.createManagerThread("Cleanup");
  env.agentStore.appendMessage({ threadId: first.id, role: "user", source: "user", content: { type: "text", text: "Clean up the old builds." } });
  const projectId = seedProject(env.projects, { name: "shop", workingDir: path.join(root, "shop") });
  const workerId = seedWorker(env.workers, projectId, { name: "cleanup", tmuxWindowName: "cleanup" });
  env.workers.setOwner(workerId, first.id);
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  for (let i = 0; i < 3; i += 1) await s.step(worker.id);
  env.workers.setOwner(workerId, second.id);
  await s.step(worker.id);
  expect(s.streaks.mark(worker.id)).toEqual({ times: 4, reason: "Deletes the shared build." });
  expect(s.snapshot().threads).toContainEqual({ threadId: second.id, state: "needs_you" });
});
