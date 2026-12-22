import { afterEach, expect, test } from "bun:test";
import { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import { LearnedSkillStore } from "../src/server/modules/skills/learned-skill-store.js";
import { buildSkillTool } from "../src/server/modules/skills/skill-tool.js";
import { resolveReviewTarget } from "../src/server/modules/skills/review-target.js";
import { projectIdsOfThread } from "../src/server/modules/task-board/work-ran-in.js";
import type { ToolContext } from "../src/server/modules/agent/tool-registry.js";
import { freshStoresEnv, seedProject, seedWorker } from "./helpers/fixtures.js";
import { runCleanups } from "./helpers/cleanup.js";

afterEach(() => runCleanups());

function setup() {
  const env = freshStoresEnv("md-request-review-");
  const project = seedProject(env.projects, { name: "bakery", tmuxSessionName: "md-bk" });
  const learned = new LearnedSkillStore(env.store.db, () => new Set());
  const manager = env.agentStore.createManagerThread("Bakery");
  const otherManager = env.agentStore.createManagerThread("Shop");
  const workerId = seedWorker(env.workers, project, { name: "cert renewal", tmuxWindowName: "md-w1", ownerThreadId: manager.id });
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
  const strangerId = seedWorker(env.workers, project, { name: "someone else", tmuxWindowName: "md-w2", ownerThreadId: otherManager.id });
  const strangerThread = env.agentStore.getOrCreateThread("worker", strangerId);
  for (let i = 0; i < 5; i++) env.agentStore.appendMessage({ threadId: workerThread.id, role: "user", source: "user", content: { type: "text", text: `step ${i}` } });
  for (const threadId of [strangerThread.id, otherManager.id]) env.agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text: "work" } });
  const personal = env.agentStore.getOrCreatePersonalThread();
  let kicked = 0;
  const registry = new SkillRegistry();
  registry.attachLearned({
    store: learned,
    projectName: (id) => env.projects.getById(id)?.name ?? null,
    projectIdByName: () => null,
    projectIdsOfThread: projectIdsOfThread({ workersStore: env.workers }),
    reviewTarget: (requesterThreadId, ref) => resolveReviewTarget({ agentStore: env.agentStore, workersStore: env.workers, store: learned }, requesterThreadId, ref),
    reviewRequested: () => { kicked += 1; }
  });
  const tool = buildSkillTool(registry, "personal");
  const ctxOf = (threadId: string, kind: "manager" | "personal") => ({ threadId, wakeId: "w", scope: { kind } }) as unknown as ToolContext;
  return { env, learned, manager, otherManager, workerId, workerThread, strangerThread, personal, tool, ctxOf, kicked: () => kicked };
}

test("an archived manager thread is reviewed when named by id, not by its old title", async () => {
  const { env, otherManager, personal, tool, ctxOf } = setup();
  env.agentStore.archiveThread(otherManager.id);
  expect(await tool.handler({ action: "review", thread: otherManager.id, focus: "x" }, ctxOf(personal.id, "personal"))).toBe("Requested. The user will be told if a skill is written or changed.");
  expect(await tool.handler({ action: "review", thread: "Shop", focus: "x" }, ctxOf(personal.id, "personal"))).toEqual({ error: "There is no conversation Shop you can ask a review of." });
});

test("a manager names its archived worker by name or id", async () => {
  const { env, manager, workerId, workerThread, learned, tool, ctxOf } = setup();
  env.workers.archive(workerId);
  expect(await tool.handler({ action: "review", thread: "cert renewal", focus: "x" }, ctxOf(manager.id, "manager"))).toBe("Requested. The user will be told if a skill is written or changed.");
  expect(await tool.handler({ action: "review", thread: workerId, focus: "y" }, ctxOf(manager.id, "manager"))).toBe("Requested. The user will be told if a skill is written or changed.");
  expect(learned.nextQueuedReview()?.threadId).toBe(workerThread.id);
});

test("the range starts after the last reviewed point, or covers the last 300 messages", () => {
  const { env, learned, manager, workerThread } = setup();
  const target = (ref: string) => resolveReviewTarget({ agentStore: env.agentStore, workersStore: env.workers, store: learned }, manager.id, ref);
  expect(target(workerThread.id)).toMatchObject({ threadId: workerThread.id, fromSeq: 1, toSeq: 5 });
  learned.setReviewMark(workerThread.id, 3);
  expect(target(workerThread.id)).toMatchObject({ fromSeq: 4, toSeq: 5 });
  learned.setReviewMark(workerThread.id, 5);
  expect(target(workerThread.id)).toMatchObject({ fromSeq: 1, toSeq: 5 });
});
