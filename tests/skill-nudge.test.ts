import { afterEach, expect, test } from "bun:test";
import { APICallError } from "ai";
import { createSkillNudge, finishedWork, isSkillWriteOrReviewCall, type EndedTurn } from "../src/server/modules/skills/skill-nudge.js";
import { sealKeyOf } from "../src/server/modules/agent/cache-seal/cache-sealer.js";
import { ModelPauses, PAUSE_AFTER_FAILURES } from "../src/server/modules/llm/model-pauses.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { runCleanups } from "./helpers/cleanup.js";

afterEach(() => runCleanups());

const turn = (over: Partial<EndedTurn> = {}): EndedTurn => ({ status: "finished", scope: "personal", duty: false, toolNames: [], workDone: false, ...over });
const tools = (n: number, name = "bash") => Array.from({ length: n }, () => name);

test("a finished piece of work is a personal agent's turn that a worker's done report reached, or that made ten tool calls", () => {
  expect(finishedWork(turn({ workDone: true }))).toBe(true);
  expect(finishedWork(turn({ scope: "personal", toolNames: tools(10) }))).toBe(true);
  expect(finishedWork(turn({ toolNames: tools(9) }))).toBe(false);
  // Not one: a manager turn (read-only skill access), a duty round, a worker's or a subagent's turn, a turn that did not finish.
  expect(finishedWork(turn({ workDone: true, scope: "manager" }))).toBe(false);
  expect(finishedWork(turn({ toolNames: tools(10), scope: "manager" }))).toBe(false);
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
