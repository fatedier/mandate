import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { LearnedSkillStore } from "../src/server/modules/skills/learned-skill-store.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { createSkillReviewJob, type SkillReviewJobDeps } from "../src/server/modules/skills/skill-review-job.js";
import { projectIdsOfThread } from "../src/server/modules/task-board/work-ran-in.js";
import type { NotifyRequest } from "../src/server/modules/notifications/notification-service.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv, seedProject, seedWorker } from "./helpers/fixtures.js";
import { runCleanups } from "./helpers/cleanup.js";
import { picturesIn } from "./helpers/prompt-pictures.js";

afterEach(() => runCleanups());

type Call = { toolName: string; args: unknown };
let callId = 0;
const step = (calls: Call[]) => ({ toolCalls: calls.map((c) => ({ toolCallId: `c${++callId}`, toolName: c.toolName, args: c.args })), finishReason: "tool-calls" as const });
const finish = (outcome: string, reason: string): Call => ({ toolName: "finish", args: { outcome, reason } });
const readSkill = (name: string, refPath?: string): Call => ({ toolName: "skill", args: { action: "read", name, ...(refPath ? { path: refPath } : {}) } });
const RENEWAL = "1. Stop the till.\n2. Renew.\n3. Start the till.";
const create = (over: Record<string, unknown> = {}): Call => ({ toolName: "skill", args: { action: "create", name: "cert-renewal", description: "Renew the shop's certificates.", body: RENEWAL, scope: "bakery", reason: "The renewal only worked with the till stopped.", ...over } });

function setup(scripted: Parameters<typeof createMockLLM>[0], over: Partial<SkillReviewJobDeps> = {}) {
  const env = freshStoresEnv("md-skill-review-job-");
  const project = seedProject(env.projects, { name: "bakery", tmuxSessionName: "md-bk" });
  const learned = new LearnedSkillStore(env.store.db, () => new Set(["house-style"]), over.now);
  const manager = env.agentStore.createManagerThread("Bakery");
  const workerId = seedWorker(env.workers, project, { name: "cert renewal", tmuxWindowName: "md-w1", ownerThreadId: manager.id });
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);
  for (const text of ["Renew the certificates.", "It failed until the till was stopped.", "Renewed."]) {
    env.agentStore.appendMessage({ threadId: workerThread.id, role: "user", source: "user", content: { type: "text", text } });
  }
  const model = createMockLLM(scripted, { mode: "stream" });
  const sent: NotifyRequest[] = [];
  const job = createSkillReviewJob({
    store: learned,
    agentStore: env.agentStore,
    workersStore: env.workers,
    projectsStore: env.projects,
    backgroundTasks: new BackgroundTaskStore(env.store.db),
    projectIdsOfThread: projectIdsOfThread({ workersStore: env.workers }),
    fileSkillNames: () => new Set(["house-style"]),
    lookupTools: () => [],
    candidates: () => [{ model, provider: "mock", modelName: "mock-1" }],
    notify: (n) => { sent.push(n); },
    ...over
  });
  const request = (focus = "the renewal order that worked") => learned.requestReview({ threadId: workerThread.id, requestedBy: manager.id, focus, fromSeq: 1, toSeq: 3 });
  return { env, project, learned, manager, workerThread, model, sent, job, request };
}

/** A skill's text of exactly `n` characters, in lines. */
const sized = (n: number, mark = "s"): string => {
  const line = `${mark.repeat(99)}\n`;
  return (line.repeat(Math.floor(n / line.length)) + mark.repeat(n % line.length)).slice(0, n);
};
const userSkill = (t: ReturnType<typeof setup>, body: string) => {
  const made = t.learned.create({ name: "cert-renewal", description: "Renew.", body, where: { scope: "user" }, by: "agent" });
  if (!made.ok) throw new Error(made.message);
};

test("a new skill over 7,000 characters is not made in a review; one of 7,000 with references is", async () => {
  const t = setup([step([create({ body: sized(7_001) })]), step([finish("none", "Nothing short enough to keep.")])]);
  t.request();
  await t.job.tick();
  const told = JSON.stringify(t.model.streamCalls[1]!.prompt);
  expect(told).toContain("This skill is not made: at 7,001 characters its body is well past the 6,000 to keep within.");
  expect(told).toContain("`references`");
  expect(told).not.toContain("7,000");
  expect(t.learned.getByName("cert-renewal")).toBeNull();
  expect(t.sent).toHaveLength(0);

  const atLine = setup([
    step([create({ body: sized(7_000), references: [{ path: "errors.md", content: "Retry on 503." }] })]),
    step([finish("created", "Kept the renewal order.")])
  ]);
  atLine.request();
  await atLine.job.tick();
  const created = atLine.learned.getByName("cert-renewal")!;
  expect(created.body.length).toBe(7_000);
  expect(atLine.learned.references(created.id)).toEqual([{ path: "errors.md", content: "Retry on 503." }]);
});

test("a change refused for its length leaves the one already staged on that skill", async () => {
  const t = setup([
    step([readSkill("cert-renewal")]),
    step([{ toolName: "skill", args: { action: "patch", name: "cert-renewal", revision: 1, old_text: "2. Renew.", new_text: "2. Renew with --force.", reason: "The renewal needs --force." } }]),
    step([{ toolName: "skill", args: { action: "rewrite", name: "cert-renewal", revision: 1, body: sized(7_500), reason: "x" } }]),
    step([finish("changed", "Added --force.")])
  ]);
  userSkill(t, RENEWAL);
  t.request();
  await t.job.tick();
  expect(JSON.stringify(t.model.streamCalls[3]!.prompt)).toContain("This change is not made: the skill body would be 7,500 characters");
  expect(t.learned.getByName("cert-renewal")!.body).toBe("1. Stop the till.\n2. Renew with --force.\n3. Start the till.");
});

test("the step limit or a cut-off reply ends the run failed with nothing saved; no output cap is asked for", async () => {
  // Steps: it saves, then never finishes within its 3 steps.
  const t = setup([step([create()]), step([readSkill("house-style")]), step([readSkill("house-style")])], { limits: { steps: 3 } });
  const { id } = t.request();
  await t.job.tick();
  expect(t.learned.review(id)).toMatchObject({ status: "failed", error: "The review used its 3 steps without finishing." });
  expect(t.learned.getByName("cert-renewal")).toBeNull();
  expect(t.learned.reviewMark(t.workerThread.id)).toBeNull();
  // No output cap of its own: a whole skill's rewrite is one tool call.
  expect(t.model.streamCalls[0]!.maxOutputTokens).toBeUndefined();
  const cut = setup([step([create()]), { text: "…", finishReason: "length" }]);
  const second = cut.request();
  await cut.job.tick();
  expect(cut.learned.review(second.id)?.status).toBe("failed");
  expect(cut.learned.getByName("cert-renewal")).toBeNull();
});

test("reviews run one at a time, in the order asked", async () => {
  const t = setup([step([finish("none", "first")]), step([finish("none", "second")])]);
  const other = t.env.agentStore.createManagerThread("Shop");
  t.env.agentStore.appendMessage({ threadId: other.id, role: "user", source: "user", content: { type: "text", text: "work" } });
  const first = t.request();
  const second = t.learned.requestReview({ threadId: other.id, requestedBy: other.id, focus: "x", fromSeq: 1, toSeq: 1 });
  await Promise.all([t.job.tick(), t.job.tick()]);
  expect([t.learned.review(first.id)?.status, t.learned.review(second.id)?.status]).toEqual(["succeeded", "queued"]);
  await t.job.tick();
  expect(t.learned.review(second.id)?.reason).toBe("second");
  // The first run's own start of the next one comes after; it finds none.
  await new Promise((resolve) => setTimeout(resolve, 0));
});


test("read_transcript reads earlier than the range and the subagents' threads, and no other thread", async () => {
  const t = setup([]);
  const tasks = new BackgroundTaskStore(t.env.store.db);
  const child = t.env.agentStore.createSubagentThread("task_probe");
  tasks.create({ id: "task_probe", parentThreadId: t.workerThread.id, childThreadId: child.id, type: "general", title: "check the till", task: "Is the till up?" });
  t.env.agentStore.appendMessage({ threadId: child.id, role: "user", source: "subagent-task", content: { type: "text", text: "Is the till up?" } });
  const stranger = t.env.agentStore.createManagerThread("Elsewhere");
  t.env.agentStore.appendMessage({ threadId: stranger.id, role: "user", source: "user", content: { type: "text", text: "private" } });
  const model = createMockLLM([
    step([{ toolName: "read_transcript", args: { from_seq: 1, to_seq: 2 } }]),
    step([{ toolName: "read_transcript", args: { thread: child.id, from_seq: 1, to_seq: 5 } }]),
    step([{ toolName: "read_transcript", args: { thread: stranger.id, from_seq: 1, to_seq: 5 } }]),
    step([finish("none", "x")])
  ], { mode: "stream" });
  const job = createSkillReviewJob({
    store: t.learned, agentStore: t.env.agentStore, workersStore: t.env.workers, projectsStore: t.env.projects, backgroundTasks: tasks,
    projectIdsOfThread: () => [], fileSkillNames: () => new Set(), lookupTools: () => [],
    candidates: () => [{ model, provider: "mock", modelName: "mock-1" }]
  });
  t.learned.requestReview({ threadId: t.workerThread.id, requestedBy: t.manager.id, focus: "x", fromSeq: 3, toSeq: 3 });
  await job.tick();
  const opening = JSON.stringify(model.streamCalls[0]!.prompt);
  expect(opening).not.toContain("#1 user: Renew the certificates.");
  expect(opening).toContain(`check the till: thread ${child.id}`);
  const last = JSON.stringify(model.streamCalls[3]!.prompt);
  expect(last).toContain("#1 user: Renew the certificates.");
  expect(last).toContain("#1 subagent-task: Is the till up?");
  expect(last).toContain("That thread is not part of this work.");
  expect(last).not.toContain("private");
});

test("a filtered reply with no output and no usage still ends the run, not a retry that saves", async () => {
  const t = setup([
    step([create()]),
    { text: "", finishReason: "content-filter", usage: { promptTokens: 0, completionTokens: 0 } },
    step([finish("created", "x")])
  ]);
  const { id } = t.request();
  await t.job.tick();
  expect(t.learned.review(id)?.status).toBe("failed");
  expect(t.learned.getByName("cert-renewal")).toBeNull();
  expect(t.model.callsMade).toBe(2);
});

test("a review looks the chat history up as the agent that asked for it", async () => {
  const { reviewLookupTools } = await import("../src/server/modules/skills/skill-review-tools.js");
  const { buildChatHistoryTools } = await import("../src/server/modules/agent/tools/chat-history.js");
  let db: import("bun:sqlite").Database | null = null;
  const t = setup([
    step([{ toolName: "chat_history", args: { action: "search", query: "till", timeRange: { preset: "all" } } }]),
    step([finish("none", "Nothing new.")])
  ], { lookupTools: () => reviewLookupTools({ memoryTools: [], historyTools: buildChatHistoryTools({ db: db!, scope: "manager" }) }) });
  db = t.env.store.db;
  t.request();
  await t.job.tick();
  const answer = JSON.stringify(t.model.streamCalls[1]!.prompt);
  expect(answer).toContain("chat_history");
  expect(answer).not.toContain("caller_thread_not_found");
});

// A review's read is the agents' read: an image the work saved reaches the
// review's model as the picture, fitted to 2000 px; a review whose model
// takes no images is refused it in words.
test("a review reads an image the work saved as the picture; one whose model takes no images is told so", async () => {
  const icon = new Uint8Array(fs.readFileSync("assets/pwa/icon-512.png"));
  const shotArgs = { path: "" };
  const t = setup([step([{ toolName: "read", args: shotArgs }]), step([finish("none", "x")])]);
  shotArgs.path = path.join(t.env.dir, "renewal-screen.png");
  fs.writeFileSync(shotArgs.path, await new Bun.Image(icon).resize(3000, 1000).png().bytes());
  t.request();
  await t.job.tick();
  const sent = picturesIn(t.model.streamCalls[1]!.prompt);
  expect(sent.map((p) => p.mediaType)).toEqual(["image/png"]);
  expect(await new Bun.Image(new Uint8Array(sent[0]!.bytes)).metadata()).toMatchObject({ width: 2000, height: 667 });

  const blind = createMockLLM([step([{ toolName: "read", args: shotArgs }]), step([finish("none", "x")])], { mode: "stream" });
  const u = setup([], { candidates: () => [{ model: blind, provider: "mock", modelName: "mock-1", supportsImageInput: false }] });
  u.request();
  await u.job.tick();
  expect(JSON.stringify(blind.streamCalls[1]!.prompt)).toContain("current agent model does not support image input");
  expect(picturesIn(blind.streamCalls[1]!.prompt)).toEqual([]);
});

test("a queued review released 24h after the previous review started is not blocked by its finish time", async () => {
  let clock = new Date("2026-11-20T10:00:00.000Z");
  const now = () => clock;
  const firstScript = createMockLLM([
    step([create()]),
    step([finish("created", "Created.")])
  ], { mode: "stream" });
  const firstModel = {
    ...firstScript,
    doStream(options: Parameters<typeof firstScript.doStream>[0]) {
      // Simulate a 5-minute review run: started at 10:00, finishes at 10:05.
      clock = new Date("2026-11-20T10:05:00.000Z");
      return firstScript.doStream(options);
    }
  };
  const secondModel = createMockLLM([
    step([readSkill("cert-renewal")]),
    step([{ toolName: "skill", args: { action: "patch", name: "cert-renewal", revision: 1, old_text: "2. Renew.", new_text: "2. Renew fast.", reason: "User correction." } }]),
    step([finish("changed", "Applied correction.")])
  ], { mode: "stream" });
  let useSecond = false;
  const t = setup([], {
    now,
    candidates: () => [{ model: useSecond ? secondModel : firstModel, provider: "mock", modelName: "mock-1" }]
  });
  t.request();
  await t.job.tick();
  expect(t.learned.getByName("cert-renewal")!.revision).toBe(1);

  // Queue another review on the same thread later that day.
  clock = new Date("2026-11-20T12:00:00.000Z");
  t.env.agentStore.appendMessage({ threadId: t.workerThread.id, role: "user", source: "user", content: { type: "text", text: "Correct the renewal step." } });
  t.learned.requestReview({ threadId: t.workerThread.id, requestedBy: t.manager.id, focus: "User correction", fromSeq: 4, toSeq: 4 });

  // At 10:01 the next day (24h after start, before 24h after finish): queue releases and skill cooldown is clear.
  clock = new Date("2026-11-21T10:01:00.000Z");
  useSecond = true;
  await t.job.tick();
  expect(JSON.stringify(secondModel.streamCalls[0]!.prompt)).not.toContain("reviewed within 24h");
  expect(t.learned.getByName("cert-renewal")!.body).toBe("1. Stop the till.\n2. Renew fast.\n3. Start the till.");
});
