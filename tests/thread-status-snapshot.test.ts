import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";
import { threadStatusSnapshot, type ThreadStatusDeps } from "../src/server/modules/personal/thread-status.js";
import type { WaitKind } from "../src/shared/thread-dot.js";
import { createManagerStopCheck } from "../src/server/modules/manager-checks/stop/manager-stop-check.js";
import { createManagerStopCheckStore } from "../src/server/modules/manager-checks/stop/store.js";

function setup(prefix: string) {
  const e = freshStoresEnv(prefix);
  const projectId = seedProject(e.projects, { name: "project-1" });
  const workStore = new WorkItemStore(e.store.db);
  const planStore = new PlanStore(e.store.db);
  const busy = new Set<string>();
  const watching = new Map<string, WaitKind>();
  const agentQuestions: string[] = [];
  const deps: ThreadStatusDeps = {
    agentStore: e.agentStore,
    workersStore: e.workers,
    projectsStore: e.projects,
    workStore,
    planStore,
    managerThreads: new ManagerThreadService({ agentStore: e.agentStore }),
    isBusy: (id) => busy.has(id),
    waitKind: (id) => watching.get(id) ?? null,
    agentQuestions: () => agentQuestions,
    // The manager stop check's verdicts, as the runtime keeps them; nothing judges here.
    verdictOf: (threadId: string) => managerStopCheck.current(threadId)
  };
  const verdicts = createManagerStopCheckStore(e.store.db);
  const managerStopCheck = createManagerStopCheck({ agentStore: e.agentStore, workersStore: e.workers, store: verdicts, stopOf: () => null, candidates: () => [] });
  /** A manager thread whose latest reply the manager stop check found leaves the user `outcome`. */
  const judged = (title: string, outcome: "decision" | "result", text: string) => {
    const thread = e.agentStore.createManagerThread(title);
    e.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Plan the release" } });
    const reply = e.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text } });
    verdicts.set(thread.id, { replySeq: reply.seq, outcome, judgedAt: "2026-10-22T10:00:00.000Z" });
    return { thread, reply };
  };
  const worker = (name: string, ownerThreadId: string) => {
    const workerId = seedWorker(e.workers, projectId, { name, tmuxWindowName: name });
    e.workers.setOwner(workerId, ownerThreadId);
    return { workerId, thread: e.agentStore.getOrCreateThread("worker", workerId) };
  };
  const failTurn = (threadId: string, status: "error" | "stuck", message: string) => {
    const wake = e.agentStore.createWake({ threadId, reason: "user", triggerMessageId: null });
    e.agentStore.finishWake(wake.id, status, message);
  };
  const ask = (threadId: string, question: string) => e.agentStore.appendMessage({
    threadId, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: `c_${question.length}`, toolName: "ask_user", result: { asked: true, questionId: `q_${question.length}`, question, options: [] } }
  });
  return { ...e, deps, busy, watching, agentQuestions, workStore, planStore, worker, failTurn, ask, judged };
}

test("a failed worker under an idle manager: idle, and no row for it", () => {
  const s = setup("md-snap-worker-failed-");
  const manager = s.agentStore.createManagerThread("Release notes");
  const w = s.worker("changelog", manager.id);
  s.workStore.setFailure(w.workerId, { at: "2026-09-27T12:00:00.000Z", message: "provider 500", kind: "error" });
  const snap = threadStatusSnapshot(s.deps);
  expect(snap.threads[0]!.state).toBe("idle");
  expect(snap.waiting).toEqual([]);
});

// A row opens where it is about with what the snapshot says alone: the
// client's projects list can arrive later, or no longer hold an archived one.
test("a worker's row says where the worker lives; a worker with no thread is listed under its project", () => {
  const s = setup("md-snap-worker-place-");
  const workerId = seedWorker(s.workers, s.projects.listActive()[0]!.id, { name: "loose", tmuxWindowName: "loose-win" });
  s.planStore.update(workerId, { openQuestions: ["Which branch?"], steps: [{ title: "Pick", status: "in_progress" }] });
  expect(threadStatusSnapshot(s.deps).waiting).toEqual([{
    key: `worker:${workerId}:input`, kind: "worker", waiting: "input", threadId: null, threadTitle: null,
    workerId, workerName: "loose", text: "Which branch?",
    place: { projectName: "project-1", projectSlug: "md-p", workerSlug: "loose-win" }
  }]);
});
