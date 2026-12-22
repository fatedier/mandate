import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { stopOutcomeFromDecision } from "../src/server/modules/manager-checks/stop/answer.js";
import { judgeManagerStop } from "../src/server/modules/manager-checks/stop/manager-stop-check.js";
let env: StoresEnv | null = null;
/** The reply a judgement is about, as its call keeps it. */
const SUBJECT = { replySeq: 7, replyAt: "2026-07-14T09:05:00.000Z" };

// ---- reading the answer ----

const decisions: { probabilities: Record<string, number>; outcome: string }[] = [
  { probabilities: { decision: 0.5, result: 0.35, nothing: 0.15 }, outcome: "decision" },
  { probabilities: { decision: 0.1, result: 0.85, nothing: 0.05 }, outcome: "result" },
  { probabilities: { decision: 0.4, result: 0.3, nothing: 0.3 }, outcome: "nothing" },
  { probabilities: { nothing: 1 }, outcome: "nothing" }
];
test.each(decisions)("decision probabilities $probabilities give $outcome", ({ probabilities, outcome }) => {
  expect(stopOutcomeFromDecision(probabilities)).toBe(outcome as never);
});

// ---- the context the judge reads ----

test("a judgement skips a paused model, and only reads the record: its own failures pause nothing", async () => {
  env = freshStoresEnv("md-stop-check-paused-");
  const named = (model: string, steps: Parameters<typeof createMockLLM>[0]) => {
    const llm = createMockLLM(steps, { mode: "stream" });
    const rec = new AgentLlmCallRecorder({ store: env!.store, providerName: "gw", provider: "gw", model, baseURL: "", apiMode: "streamText" });
    return { llm, candidate: { kind: "chat" as const, model: llm, provider: "openai-compatible", supportsReasoning: false, recorder: rec } };
  };
  const record = new ModelPauses();
  for (let i = 0; i < 3; i++) record.end("gw/m1", null, { error: new Error("The operation timed out.") });
  const first = named("m1", [{ text: "{\"status\": \"decision\"}", finishReason: "stop" }]);
  const second = named("m2", [{ text: "{\"status\": \"result\"}", finishReason: "stop" }]);
  const judged = await judgeManagerStop([first.candidate, second.candidate], { threadId: "thr_1", context: "CONTEXT", subject: SUBJECT }, { modelPauses: record });
  expect([judged?.answer, first.llm.streamCalls.length]).toEqual(["result", 0]);
  const failing = named("m3", [{ error: "Service Unavailable" }, { error: "Service Unavailable" }, { error: "Service Unavailable" }, { error: "Service Unavailable" }]);
  for (let i = 0; i < 3; i++) await judgeManagerStop([failing.candidate], { threadId: "thr_1", context: "CONTEXT", subject: SUBJECT }, { modelPauses: record });
  expect(record.blockedUntil("gw/m3")).toBe(null);
});
