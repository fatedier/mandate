import { expect, test } from "bun:test";
import { buildPersonalThreadsTool } from "../src/server/modules/personal/personal-tools.js";
import type { ThreadArchiveInput, ThreadArchiveResult } from "../src/server/modules/agent/thread-archive.js";
import { type HandoffService } from "../src/server/modules/personal/handoff-service.js";
import { MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "../src/server/modules/agent/wake-message-adapter.js";
import type { AgentStore } from "../src/server/modules/agent/agent-store.js";
import type { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import type { WorkItemStore } from "../src/server/modules/agent/work-item-store.js";
import type { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import type { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { stub, toolContext } from "./helpers/typed.js";

function baseThreadDeps() {
  return {
    agentStore: stub<AgentStore>(),
    workersStore: stub<WorkersStore>(),
    workStore: stub<WorkItemStore>(),
    projectsStore: stub<ProjectsStore>(),
    planStore: stub<PlanStore>()
  };
}

function tools(sent: Record<string, unknown> = { id: "hof_t" }) {
  const calls: Array<[string, unknown]> = [];
  const handoffs = stub<HandoffService>({
    sendToWorker: (input: unknown) => { calls.push(["sendToWorker", input]); return { id: "hof_f" } as never; },
    sendToThread: (input: unknown) => { calls.push(["sendToThread", input]); return sent as never; },
    asksNow: (threadId: string | undefined) => threadId === "thr_1",
    awaitStop: (input: { threadId?: string }) => {
      calls.push(["awaitStop", input]);
      if (input.threadId === "thr_stopped") return { stopped: "stopped" as const };
      if (input.threadId === "thr_gone") throw new Error("thread not found: thr_gone");
      return { handoff: { id: "hof_w" } as never };
    }
  });
  const list = [buildPersonalThreadsTool({ ...baseThreadDeps(), handoffs })];
  const byName = new Map(list.map((tool) => [tool.name, tool]));
  return { calls, byName };
}
const ctx = (wakeId = "w1") => toolContext({ threadId: "g1", wakeId });

test("the note leads the result: a long message the handoff carries cannot push it past what the model is shown", async () => {
  const text = "x".repeat(20_000);
  const t = tools({ id: "hof_t", text });
  const result = await t.byName.get("threads")!.handler({ action: "send", threadId: "thr_2", text, answers: "Which menu should the order form show?" }, ctx());
  expect(JSON.stringify(result).slice(0, MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS)).toContain("Sent without `answers`: that thread has no open question to answer.");
});

const THREAD = { id: "thr_1", title: "project-1 cache expiry", named: true, createdAt: "", lastActivityAt: "", lastVisibleSeq: 0, seenSeq: 0, running: false, failed: false, stopReason: null, questions: [], archivedAt: "2026-09-13T00:00:00.000Z", duty: null, longLived: false, labels: [], projects: [] };

function archiveTool(answer: (input: ThreadArchiveInput) => ThreadArchiveResult) {
  const asked: ThreadArchiveInput[] = [];
  const tool = buildPersonalThreadsTool({ ...baseThreadDeps(), threadArchive: { archive: async (input) => { asked.push(input); return answer(input); } } });
  return { tool, asked, call: (args: Record<string, unknown>) => tool.handler({ action: "archive", ...args } as never, ctx()) };
}

test("threads (archive) passes on a refusal with what was found in each worker, and the user's word confirms those workers and no others", async () => {
  const found = [{ id: "wkr_2", name: "Docs", findings: ["3 uncommitted files in the worktree.", "2 commits are not in main."] }];
  const t = archiveTool((input) => input.confirmed?.includes("wkr_2")
    ? { ok: true, thread: THREAD, workers: [{ id: "wkr_2", name: "Docs" }], cleanupFailures: [] }
    : { ok: false, status: 409, error: "Archiving would lose work in: Docs.", workers: found, archived: [], cleanupFailures: [] });
  expect(await t.call({ threadId: "thr_1", confirmedByUser: true })).toEqual({ error: "Archiving would lose work in: Docs.", workers: found });
  expect(await t.call({ threadId: "thr_1", confirmedByUser: false })).toEqual({ error: "Archiving would lose work in: Docs.", workers: found });
  expect(await t.call({ threadId: "thr_1", confirmedByUser: true })).toEqual({ ok: true, threadId: "thr_1", archivedWorkers: ["Docs"] });
  expect(t.asked.map((input) => input.confirmed)).toStrictEqual([[], [], ["wkr_2"]]);
  await t.call({ threadId: "thr_1", confirmedByUser: true });
  expect(t.asked.at(-1)!.confirmed).toEqual([]);
});

test("threads (archive) says which workers had gone when a later one stopped it, and when there is no such thread", async () => {
  const left = [{ kind: "branch" as const, branch: "evict-hook", error: "not fully merged" }];
  const late = archiveTool(() => ({
    ok: false, status: 409, error: "Archiving would lose work in: Docs.",
    workers: [{ id: "wkr_2", name: "Docs", findings: ["1 uncommitted file in the worktree."] }],
    archived: [{ id: "wkr_1", name: "EvictHook" }],
    cleanupFailures: left
  }));
  expect(await late.call({ threadId: "thr_1" })).toEqual({
    error: "Archiving would lose work in: Docs.",
    workers: [{ id: "wkr_2", name: "Docs", findings: ["1 uncommitted file in the worktree."] }],
    archivedWorkers: ["EvictHook"],
    cleanupFailures: left
  });
  const gone = archiveTool(() => ({ ok: false, status: 404, error: "thread not found" }));
  expect(await gone.call({ threadId: "thr_gone" })).toEqual({ error: "thread not found" });
});

test("threads (archive) forwards verified branch tips for forceDeleteBranches only alongside confirmedByUser: true", async () => {
  const found = [{
    id: "wkr_2",
    name: "Docs",
    findings: ['Branch "fix-docs" has 2 commits not in master.'],
    dirtyFiles: 0,
    unmergedCommits: 2,
    branch: "fix-docs",
    branchTip: "t1"
  }];
  const t = archiveTool((input) => input.confirmed?.includes("wkr_2")
    ? { ok: true, thread: THREAD, workers: [{ id: "wkr_2", name: "Docs" }], cleanupFailures: [] }
    : { ok: false, status: 409, error: "Archiving would lose work in: Docs.", workers: found, archived: [], cleanupFailures: [] });

  await t.call({ threadId: "thr_1", forceDeleteBranches: true });
  await t.call({ threadId: "thr_1", confirmedByUser: true, forceDeleteBranches: true });

  expect(t.asked).toStrictEqual([
    { threadId: "thr_1", confirmed: [] },
    { threadId: "thr_1", confirmed: ["wkr_2"], forceDeleteBranches: { wkr_2: { branch: "fix-docs", tip: "t1" } } }
  ]);
});

// A task named with the send links the thread it went to, a new one included.
test("threads (send) with a task links the thread, a new one included", async () => {
  const linked: Array<[string, string, unknown]> = [];
  const taskBoard = {
    detail: (id: string) => (id === "tsk_live" ? { id, deletedAt: null } : id === "tsk_gone" ? { id, deletedAt: "2026-11-01T00:00:00.000Z" } : null),
    link: (taskId: string, threadId: string, opts: unknown) => { linked.push([taskId, threadId, opts]); return true; }
  };
  const sentWith: Array<{ taskId?: string }> = [];
  const handoffs = stub<HandoffService>({
    sendToThread: (input: { threadId?: string; newThreadTitle?: string; taskId?: string }) => { sentWith.push(input); return { id: "hof_t", threadId: input.threadId ?? "thr_new", newThreadTitle: input.newThreadTitle ?? null } as never; },
    asksNow: () => false
  });
  const send = buildPersonalThreadsTool({ ...baseThreadDeps(), handoffs, taskBoard: taskBoard as never });
  await send.handler({ action: "send", threadId: "thr_1", text: "Count the loaves sold", taskId: "tsk_live" }, ctx());
  await send.handler({ action: "send", newThreadTitle: "Research loaf pricing", text: "Compare four bakeries", taskId: "tsk_live" }, ctx());
  await send.handler({ action: "send", threadId: "thr_1", text: "No task here", taskId: "" }, ctx());
  expect(linked).toStrictEqual([["tsk_live", "thr_1", { newThread: false }], ["tsk_live", "thr_new", { newThread: true }]]);
  expect(sentWith.map((input) => input.taskId)).toEqual(["tsk_live", "tsk_live", undefined]);
});
