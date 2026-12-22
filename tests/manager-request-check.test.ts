import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { waitUntil } from "./helpers/wait.js";
import { freshStoresEnv, seedWorker, seedProject, type StoresEnv } from "./helpers/fixtures.js";
import { AgentUserMessageQueue } from "../src/server/modules/agent/user-message-queue.js";
import { HandoffService } from "../src/server/modules/personal/handoff-service.js";
import { createManagerRequestCheck } from "../src/server/modules/manager-checks/request/manager-request-check.js";
import type { JudgementInput, JudgementNotUsed, JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import type { ManagerRequestCheckOutcome } from "../src/server/modules/manager-checks/request/answer.js";
import type { ThreadStop } from "../src/shared/thread-dot.js";
import { threadNoticeMetadata, type ThreadNotice } from "../src/shared/thread-notice.js";
import { configJson } from "./helpers/config-file.js";
import { llmCallDetails } from "./helpers/llm-calls.js";

// After a manager's turn, while its thread still works, each request the personal
// agent waits on there is judged once against the turn's reply; one judged
// done (or cannot go on) ends alone.

let env: StoresEnv | null = null;

const CANDIDATE = { kind: "decision", baseURL: "https://gw.example/v1", apiKey: "k", model: "m" } as unknown as JudgementCandidate;

function setup(opts: { candidates?: JudgementCandidate[]; ignoreReply?: (threadId: string, replyText: string) => boolean } = {}) {
  env = freshStoresEnv("md-request-check-");
  const stops = new Map<string, ThreadStop>();
  const notices: Array<{ notice: ThreadNotice; lastReply: string | null }> = [];
  const busy = new Set<string>();
  let service!: HandoffService;
  const queue = new AgentUserMessageQueue({
    agentStore: env.agentStore,
    wakeScheduler: { wake: () => "wake-1", isThreadBusy: (id) => busy.has(id) },
    onMessageAppended: (threadId, message) => service.noteAppended(threadId, message)
  });
  service = new HandoffService({
    db: env.store.db, agentStore: env.agentStore, workersStore: env.workers, queue,
    stopOf: (id) => stops.get(id) ?? null,
    notify: (_g, notice, lastReply) => notices.push({ notice, lastReply })
  });
  const personal = env.agentStore.getOrCreatePersonalThread();
  const thread = env.agentStore.createManagerThread("Docs overhaul");
  const projectId = seedProject(env.projects, { name: "m", workingDir: "/tmp/m", tmuxSessionName: "m" });
  const workerId = seedWorker(env.workers, projectId, { name: "release", ownerThreadId: thread.id });
  // What the judge is asked, and what it answers: by the request's words.
  const answers = new Map<string, ManagerRequestCheckOutcome | null | Promise<ManagerRequestCheckOutcome | null>>();
  const asked: string[] = [];
  /** What each judgement was about, and each answer not acted on, by the request's words. */
  const subjects: Array<[string, JudgementInput["subject"]]> = [];
  const notUsed: Array<[string, JudgementNotUsed]> = [];
  const judge = async (_c: readonly JudgementCandidate[], input: JudgementInput) => {
    const request = input.context.split("\n")[1]!;
    asked.push(request);
    subjects.push([request, input.subject]);
    const answer = await (answers.get(request) ?? "working");
    return answer === null ? null : { answer, notUsed: (reason: JudgementNotUsed) => { notUsed.push([request, reason]); } };
  };
  const check = createManagerRequestCheck({
    agentStore: env.agentStore, handoffs: service,
    stopOf: (id) => stops.get(id) ?? null,
    candidates: () => opts.candidates ?? [CANDIDATE],
    ...(opts.ignoreReply ? { ignoreReply: opts.ignoreReply } : {}),
    judge
  });
  const send = (text: string) => service.sendToThread({ personalThreadId: personal.id, threadId: thread.id, text, spoken: false });
  const reply = (text: string) => env!.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text, toolCalls: [] } });
  return { env, service, check, personal, thread, workerId, stops, notices, busy, answers, asked, subjects, notUsed, send, reply };
}

/** The thread's manager asks the user "Deploy now?", and the personal agent is told. */
function askAndTell(s: ReturnType<typeof setup>) {
  s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: "c_q", toolName: "ask_user", result: { asked: true, questionId: "q_1", question: "Deploy now?", options: [] } }
  });
  s.env.agentStore.appendMessage({
    threadId: s.personal.id, role: "user", source: "thread-notice", sourceThreadId: s.thread.id,
    content: { type: "text", text: "[Thread notice] asked", metadata: threadNoticeMetadata({ handoffIds: [], kind: "thread", targetThreadId: s.thread.id, workerId: null, title: "Docs overhaul", stop: "asked", reason: null, question: { id: "q_1", text: "Deploy now?", options: [] } }) }
  });
}

/** A verdict the test hands back when it chooses. */
function held(s: ReturnType<typeof setup>, request: string): (outcome: ManagerRequestCheckOutcome) => void {
  let answer!: (outcome: ManagerRequestCheckOutcome) => void;
  s.answers.set(request, new Promise((resolve) => { answer = resolve; }));
  return (outcome) => answer(outcome);
}

test("cannot ends the wait; but not while the personal agent was told of an open question from that thread", async () => {
  const s = setup();
  const sent = s.send("Deploy to prod");
  askAndTell(s);
  s.reply("Waiting for your go to deploy.");
  s.answers.set("Deploy to prod", "cannot");
  s.check.noteTurnEnded(s.thread.id);
  await s.check.idle();
  expect([s.service.dto(sent.id)!.state, s.notices.length]).toEqual(["delivered", 0]);
  expect(s.notUsed).toStrictEqual([["Deploy to prod", "question_open"]]);

  const t = setup();
  const other = t.send("Deploy to prod");
  t.reply("This needs a decision from the user before it can go on.");
  t.answers.set("Deploy to prod", "cannot");
  t.check.noteTurnEnded(t.thread.id);
  await t.check.idle();
  expect(t.service.dto(other.id)).toMatchObject({ state: "replied", stop: "cannot" });
  expect(t.notUsed).toStrictEqual([]);
});

/** A config whose Decisions route is on, with a decision model. */
const DECISIONS_CONFIG = {
  models: {
    default: { model: "gw/chat-1" },
    providers: { gw: { type: "custom", baseURL: "https://gw.example/v1", apiKey: "sk-test", models: [{ id: "chat-1", input: ["text"] }, { id: "vendor/judge-1", input: ["text"], kind: "decision" }] } }
  },
  agent: { decisionModel: { model: "gw/vendor/judge-1", reasoningEffort: "provider-default" } }
};

test("a request whose delivery is written late is judged once it is", async () => {
  env = freshStoresEnv("md-request-check-late-");
  fs.writeFileSync(path.join(env.dir, "config.json"), configJson(DECISIONS_CONFIG));
  const runtime = testAgentRuntime(env, { stepRetryDelaysMs: [300] });
  try {
    // The database refuses the first write that marks the request delivered.
    const noteAppended = runtime.handoffs.noteAppended.bind(runtime.handoffs);
    let refusals = 1;
    runtime.handoffs.noteAppended = (threadId, message) => {
      if (refusals-- > 0) throw new Error("database is locked");
      noteAppended(threadId, message);
    };
    const personal = env.agentStore.getOrCreatePersonalThread();
    const followed = env.agentStore.createManagerThread("Docs overhaul");
    const sent = runtime.handoffs.sendToThread({ personalThreadId: personal.id, threadId: followed.id, text: "Merge #41", spoken: false });
    const turn = env.agentStore.createWake({ threadId: followed.id, reason: "user", triggerMessageId: null });
    env.agentStore.appendMessage({ threadId: followed.id, role: "assistant", source: "self", wakeId: turn.id, content: { type: "assistant", text: "Merged #41.", toolCalls: [] } });
    runtime.userMessageQueue.submitThreadUserMessage({ threadId: followed.id, content: "Also the API docs.", source: "user" });
    env.agentStore.finishWake(turn.id, "finished");
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    await deps.afterWakeReleasedHook!(followed.id);
    // When the turn ended the request was not yet marked delivered: nothing to judge then.
    expect(runtime.handoffs.dto(sent.id)!.state).toBe("queued");
    await waitUntil(() => llmCallDetails(env!.store, 20).some((call) => call.purpose === "manager_request_check"), { timeout: 3000, label: "a manager_request_check attempt" });
  } finally {
    // The judgement goes on after its first attempt: it ends before the
    // database it records into closes.
    await runtime.managerRequestCheck.idle();
    runtime.dispose();
  }
});

test("an answer that lands after the thread's stop ended its wait, the thread working again, ends nothing more and says why", async () => {
  const s = setup();
  const sent = s.send("Merge #41");
  s.reply("Merged #41.");
  const answer = held(s, "Merge #41");
  s.check.noteTurnEnded(s.thread.id);
  // It stops, and its stop ends the wait; a new message sets it working again.
  s.stops.set(s.thread.id, "stopped");
  s.service.noteSettled(s.thread.id);
  s.stops.delete(s.thread.id);
  answer("done");
  await s.check.idle();
  expect(s.service.dto(sent.id)!.stop).toBe("stopped");
  expect(s.notices.map((n) => n.notice.stop)).toStrictEqual(["stopped"]);
  expect(s.notUsed).toStrictEqual([["Merge #41", "stopped"]]);
});
