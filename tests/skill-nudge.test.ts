import { afterEach, expect, test } from "bun:test";
import { APICallError } from "ai";
import { createSkillNudge, createSkillNudgeSender, finishedWork, isSkillWriteOrReviewCall, SKILL_NUDGE_NOTE, SKILL_NUDGE_PURPOSE, type EndedTurn } from "../src/server/modules/skills/skill-nudge.js";
import { sealKeyOf } from "../src/server/modules/agent/cache-seal/cache-sealer.js";
import { ModelPauses, PAUSE_AFTER_FAILURES } from "../src/server/modules/llm/model-pauses.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { runCleanups } from "./helpers/cleanup.js";

afterEach(() => runCleanups());

const turn = (over: Partial<EndedTurn> = {}): EndedTurn => ({ status: "finished", scope: "manager", duty: false, toolNames: [], workDone: false, ...over });
const tools = (n: number, name = "bash") => Array.from({ length: n }, () => name);

test("a finished piece of work is a manager's or the personal agent's turn that a worker's done report reached, or that made ten tool calls", () => {
  expect(finishedWork(turn({ workDone: true }))).toBe(true);
  expect(finishedWork(turn({ scope: "personal", toolNames: tools(10) }))).toBe(true);
  expect(finishedWork(turn({ toolNames: tools(9) }))).toBe(false);
  // Not one: a duty round, a worker's or a subagent's turn, a turn that did not finish.
  expect(finishedWork(turn({ workDone: true, duty: true }))).toBe(false);
  expect(finishedWork(turn({ workDone: true, scope: "worker" }))).toBe(false);
  expect(finishedWork(turn({ workDone: true, scope: "subagent" }))).toBe(false);
  for (const status of ["error", "canceled", "stuck", "cut_off"] as const) expect(finishedWork(turn({ workDone: true, status }))).toBe(false);
  // Reading a skill via `skill({ action: "read" })` does NOT suppress the nudge.
  expect(isSkillWriteOrReviewCall({ toolName: "skill", args: { action: "read", name: "deploy" } })).toBe(false);
  expect(finishedWork(turn({ toolNames: [...tools(9), "skill"], skillChanged: false }))).toBe(true);
  // Mutating or requesting a review via `skill` DOES suppress the nudge.
  for (const action of ["patch", "rewrite", "revert", "archive", "restore", "move", "review"]) {
    expect(isSkillWriteOrReviewCall({ toolName: "skill", args: { action } })).toBe(true);
  }
  expect(finishedWork(turn({ workDone: true, toolNames: ["skill"], skillChanged: true }))).toBe(false);
  // Legacy tool names in older wakes still suppress it too.
  expect(finishedWork(turn({ toolNames: [...tools(10), "request_skill_review"] }))).toBe(false);
  expect(finishedWork(turn({ workDone: true, toolNames: ["manage_skill"] }))).toBe(false);
});

function nudge(ended: EndedTurn | null, reply: Array<{ toolName: string; args: unknown }>) {
  const sent: Array<{ messages: unknown[]; tools: unknown; system: unknown }> = [];
  const requested: Array<{ threadId: string; wakeId: string; call: unknown }> = [];
  const candidate = { model: {} };
  const job = createSkillNudge({
    endedTurn: () => ended,
    stepPromptFor: async () => ({
      system: "the system", tools: { skill: {}, bash: {} },
      candidates: [candidate], messagesFor: () => [{ role: "user", content: "the work" }, { role: "assistant", content: "Done." }]
    }) as never,
    send: async (input) => {
      sent.push({ messages: input.messages, tools: input.tools, system: input.system });
      return { toolCalls: reply.map((c, i) => ({ toolCallId: `c${i}`, toolName: c.toolName, args: c.args })) };
    },
    requestReview: async (threadId, wakeId, call) => { requested.push({ threadId, wakeId, call }); }
  });
  return { job, sent, requested };
}

test("after a finished piece of work, one call on the thread's own prompt with the note after it; only skill action=review is carried out", async () => {
  const n = nudge(turn({ workDone: true }), [
    { toolName: "bash", args: { command: "ls" } },
    { toolName: "skill", args: { action: "read", name: "release-steps" } },
    { toolName: "skill", args: { action: "patch", name: "release-steps", old_text: "a", new_text: "b", reason: "nope" } },
    { toolName: "skill", args: { action: "review", thread: "wkr_1", focus: "the release steps" } }
  ]);
  await n.job.afterTurn("thr_m", { wakeId: "wake_1", status: "finished" });
  expect(n.sent).toHaveLength(1);
  expect(n.sent[0]!.system).toBe("the system");
  expect(n.sent[0]!.messages).toEqual([
    { role: "user", content: "the work" }, { role: "assistant", content: "Done." },
    { role: "user", content: [{ type: "text", text: SKILL_NUDGE_NOTE }] }
  ]);
  expect(n.requested).toEqual([{
    threadId: "thr_m",
    wakeId: "wake_1",
    call: { toolCallId: "c3", toolName: "skill", args: { action: "review", thread: "wkr_1", focus: "the release steps" } }
  }]);
});

test("a turn that is not a finished piece of work sends nothing", async () => {
  const n = nudge(turn({ toolNames: tools(3) }), []);
  await n.job.afterTurn("thr_m", { wakeId: "wake_1", status: "finished" });
  expect(n.sent).toEqual([]);
  const gone = nudge(null, []);
  await gone.job.afterTurn("thr_x", { wakeId: "wake_2", status: "finished" });
  expect(gone.sent).toEqual([]);
});

test("the note is word for word", () => {
  expect(SKILL_NUDGE_NOTE).toBe('[runtime_context]\nThe work above is finished. Call `skill` (`action: "review"`) only if: (1) this kind of recurring work has no skill yet, (2) the user corrected the method or changed the rules, or (3) a step in an existing skill failed or was clearly slower than a better workaround found here. Do not request a review for routine runs that succeeded as expected or for minor edge-case checks. Otherwise do nothing: no reply is needed.');
});

test("a wake's tool names and calls are read back from its own rows", () => {
  const env = freshStoresEnv("md-skill-nudge-");
  const thread = env.agentStore.createManagerThread("Releases");
  const wake = env.agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  env.agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    wakeId: wake.id,
    content: {
      type: "assistant",
      text: "",
      toolCalls: [
        { toolCallId: "c1", toolName: "skill", args: { action: "read", name: "deploy" } },
        { toolCallId: "c2", toolName: "bash", args: { command: "ls" } }
      ]
    }
  });
  for (const toolName of ["skill", "bash"]) {
    env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "tool", wakeId: wake.id, content: { type: "tool_result", toolCallId: `c-${toolName}`, toolName, result: "ok" } } as never);
  }
  expect(env.agentStore.toolNamesOfWake(thread.id, wake.id)).toEqual(["skill", "bash"]);
  expect(env.agentStore.toolCallsOfWake(thread.id, wake.id)).toEqual([
    { toolName: "skill", args: { action: "read", name: "deploy" } },
    { toolName: "bash", args: { command: "ls" } }
  ]);
  expect(env.agentStore.toolCallsOfWake(thread.id, wake.id).some(isSkillWriteOrReviewCall)).toBe(false);
});

const rateLimitError = () => new APICallError({
  message: "Too Many Requests",
  url: "https://example.test/v1/messages",
  requestBodyValues: {},
  statusCode: 429,
  isRetryable: true
});

const namedCandidate = (providerName: string, model: string, provider = "anthropic"): WakeLlmCandidate => ({
  model: {} as never,
  meta: { provider, providerName, model, reasoningEffort: "high" }
});

function pauseModel(pauses: ModelPauses, ref: string): void {
  for (let i = 0; i < PAUSE_AFTER_FAILURES; i++) {
    pauses.end(ref, pauses.begin(ref), { error: rateLimitError() });
  }
}

test("when the primary model is paused, skill nudge skips it and runs on the free fallback candidate", async () => {
  const now = 1_700_000_000_000;
  const pauses = new ModelPauses({ now: () => now });
  pauseModel(pauses, "gw/primary-model");
  const primary = namedCandidate("gw", "primary-model");
  const fallback = namedCandidate("gw", "fallback-model");
  const builtFor: string[] = [];
  const sent: Array<{ model: string | undefined; candidateIndex: number; skipped: unknown }> = [];
  const requested: unknown[] = [];

  const job = createSkillNudge({
    modelPauses: pauses,
    endedTurn: () => turn({ workDone: true }),
    stepPromptFor: async () => ({
      system: "sys",
      tools: { skill: {} },
      candidates: [primary, fallback],
      messagesFor: (candidate: WakeLlmCandidate) => {
        builtFor.push(candidate.meta?.model ?? "");
        return [{ role: "user", content: `for ${candidate.meta?.model}` }];
      }
    }) as never,
    send: async (input) => {
      sent.push({ model: input.candidate.meta?.model, candidateIndex: input.at.candidateIndex, skipped: input.at.skipped });
      return { toolCalls: [{ toolCallId: "c1", toolName: "skill", args: { action: "review", focus: "deploy" } }] };
    },
    requestReview: async (_threadId, _wakeId, call) => { requested.push(call); }
  });

  await job.afterTurn("thr_m", { wakeId: "wake_1", status: "finished" });
  expect(builtFor).toEqual(["fallback-model"]);
  expect(sent).toEqual([{
    model: "fallback-model",
    candidateIndex: 1,
    skipped: [{ model: "gw/primary-model", until: new Date(pauses.blockedUntil("gw/primary-model")!).toISOString() }]
  }]);
  expect(requested).toEqual([{ toolCallId: "c1", toolName: "skill", args: { action: "review", focus: "deploy" } }]);
});

test("a transient failure on an unpaused primary feeds ModelPauses without retrying or paying a cold fallback", async () => {
  const now = 1_700_000_000_000;
  const pauses = new ModelPauses({ now: () => now });
  const primary = namedCandidate("gw", "primary-model");
  const fallback = namedCandidate("gw", "fallback-model");
  const attempted: string[] = [];

  const job = createSkillNudge({
    modelPauses: pauses,
    endedTurn: () => turn({ workDone: true }),
    stepPromptFor: async () => ({
      system: "sys",
      tools: { skill: {} },
      candidates: [primary, fallback],
      messagesFor: () => [{ role: "user", content: "work" }]
    }) as never,
    send: async (input) => {
      attempted.push(input.candidate.meta?.model ?? "");
      throw rateLimitError();
    },
    requestReview: async () => {}
  });

  // PAUSE_AFTER_FAILURES nudge failures on primary pause it without ever retrying or calling fallback.
  for (let i = 0; i < PAUSE_AFTER_FAILURES; i++) {
    await expect(job.afterTurn("thr_m", { wakeId: `wake_${i}`, status: "finished" })).rejects.toThrow("Too Many Requests");
  }
  expect(attempted).toEqual(Array.from({ length: PAUSE_AFTER_FAILURES }, () => "primary-model"));
  expect(pauses.blockedUntil("gw/primary-model")).not.toBeNull();
});

test("when every candidate is paused, skill nudge still tries the first candidate", async () => {
  const now = 1_700_000_000_000;
  const pauses = new ModelPauses({ now: () => now });
  pauseModel(pauses, "gw/primary-model");
  pauseModel(pauses, "gw/fallback-model");
  const primary = namedCandidate("gw", "primary-model");
  const fallback = namedCandidate("gw", "fallback-model");
  const attempted: string[] = [];

  const job = createSkillNudge({
    modelPauses: pauses,
    endedTurn: () => turn({ workDone: true }),
    stepPromptFor: async () => ({
      system: "sys",
      tools: { skill: {} },
      candidates: [primary, fallback],
      messagesFor: () => [{ role: "user", content: "work" }]
    }) as never,
    send: async (input) => {
      attempted.push(input.candidate.meta?.model ?? "");
      return { toolCalls: [] };
    },
    requestReview: async () => {}
  });

  await job.afterTurn("thr_m", { wakeId: "wake_1", status: "finished" });
  expect(attempted).toEqual(["primary-model"]);
});

test("createSkillNudgeSender records fallback and pausedSkipped attempt metadata in Activity", async () => {
  const started: Array<{ purpose: string; metadata: Record<string, unknown> }> = [];
  const finished: Array<{ status: string }> = [];
  const recorder = {
    startCall: (input: { purpose: string; metadata?: Record<string, unknown> }) => {
      started.push({ purpose: input.purpose, metadata: input.metadata ?? {} });
      return `call_${started.length}`;
    },
    finishCall: (_id: string | null, input: { status: string }) => {
      finished.push({ status: input.status });
    }
  };
  const stopUsage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
  const makeModel = () => createScriptedStreamLLM([[
    { type: "stream-start", warnings: [] },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: stopUsage }
  ]]);

  const send = createSkillNudgeSender({
    recorderFor: () => recorder as never,
    threadScope: () => "manager",
    now: () => 1_700_000_000_000
  });

  await send({
    threadId: "thr_m",
    candidate: { model: makeModel(), meta: { provider: "anthropic", providerName: "gw", model: "primary-model", reasoningEffort: "high" } },
    at: { candidateIndex: 0, attempt: 1, hasNext: true },
    system: "sys",
    tools: {},
    messages: [{ role: "user", content: "hi" }]
  });
  await send({
    threadId: "thr_m",
    candidate: { model: makeModel(), meta: { provider: "anthropic", providerName: "gw", model: "fallback-model", reasoningEffort: "high" } },
    at: { candidateIndex: 1, attempt: 1, hasNext: false, skipped: [{ model: "gw/primary-model", until: "2026-12-01T00:00:00.000Z" }] },
    system: "sys",
    tools: {},
    messages: [{ role: "user", content: "hi" }]
  });

  expect(started).toEqual([
    { purpose: SKILL_NUDGE_PURPOSE, metadata: { threadScope: "manager" } },
    {
      purpose: SKILL_NUDGE_PURPOSE,
      metadata: {
        threadScope: "manager",
        fallbackAttempt: true,
        candidateIndex: 1,
        attempt: 1,
        pausedSkipped: [{ model: "gw/primary-model", until: "2026-12-01T00:00:00.000Z" }],
        provider: "anthropic",
        model: "fallback-model",
        reasoningEffort: "high"
      }
    }
  ]);
  expect(finished).toEqual([{ status: "succeeded" }, { status: "succeeded" }]);
});

test("skill nudge skips ACP and notCalled turns before building a step prompt, and pins native nudges to the warm model that ran", async () => {
  const primary = namedCandidate("gw", "primary-model");
  const fallback = namedCandidate("gw", "fallback-model");
  let promptCalls = 0;
  const sentModels: string[] = [];

  const job = createSkillNudge({
    endedTurn: () => turn({ workDone: true }),
    stepPromptFor: async () => {
      promptCalls++;
      return {
        system: "sys",
        tools: { skill: {} },
        candidates: [primary, fallback],
        messagesFor: () => [{ role: "user", content: "work" }]
      } as never;
    },
    send: async (input) => {
      sentModels.push(input.candidate.meta?.model ?? "");
      return { toolCalls: [] };
    },
    requestReview: async () => {}
  });

  // 1. ACP turn: no warm native prompt cache exists, so nudge skips completely.
  expect(finishedWork(turn({ workDone: true, executedBy: { kind: "acp", ref: "agy/gemini-4-neon" } }))).toBe(false);
  await job.afterTurn("thr_p", { wakeId: "w_acp", status: "finished", executedBy: { kind: "acp", ref: "agy/gemini-4-neon" } });
  expect([promptCalls, sentModels]).toEqual([0, []]);

  // 2. No-op notCalled wake: skipped before building a prompt.
  expect(finishedWork(turn({ workDone: true, notCalled: true }))).toBe(false);
  await job.afterTurn("thr_p", { wakeId: "w_noop", status: "finished", notCalled: true });
  expect([promptCalls, sentModels]).toEqual([0, []]);

  // 3. Native fallback ran while primary was paused (and primary is now unpaused):
  //    nudge must stay pinned to the warm fallback candidate, never cold primary.
  await job.afterTurn("thr_p", {
    wakeId: "w_fallback",
    status: "finished",
    executedBy: { kind: "native", ref: "gw/fallback-model", candidateKey: sealKeyOf(fallback) }
  });
  expect([promptCalls, sentModels]).toEqual([1, ["fallback-model"]]);

  // 4. Model switched away so the warm candidate is no longer on the thread: skip instead of hitting a cold model.
  await job.afterTurn("thr_p", {
    wakeId: "w_switched",
    status: "finished",
    executedBy: { kind: "native", ref: "other/cold-model", candidateKey: "other\0cold-model\0high\0on" }
  });
  expect([promptCalls, sentModels]).toEqual([2, ["fallback-model"]]);
});
