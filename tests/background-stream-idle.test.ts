import { expect, jest, test } from "bun:test";
import { runAgentCompressionLlm, runAgentCompressionOnStepPrompt } from "../src/server/runtime/agent-compression-llm.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { fakeClock } from "./helpers/fake-clock.js";
import { pacedModel } from "./helpers/paced-model.js";
// Every model call gives up on a stream gone quiet for 2 minutes, one logic
// for all: memory extraction and a compaction's summary, which before had
// only their 8 minutes in all, as an agent's step and a dream step. Any part,
// or a provider delta the SDK holds back, starts the window over.

const history = [{ role: "user" as const, content: "Summarize the 3.22 release notes thread." }];
/** What is waiting on promises run (a call reaches its model's stream), then
 *  the fake clock moved on and what that let run, run. */
async function moveOn(ms: number) {
  for (let i = 0; i < 100; i++) await Promise.resolve();
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 100; i++) await Promise.resolve();
}
/** The work, run on the fake clock: moved on 10 ms at a time until it
 *  settles. */
async function onTheClock<T>(work: Promise<T>): Promise<T> {
  let finished = false;
  work.then(() => { finished = true; }, () => { finished = true; });
  for (let turns = 0; turns < 6000 && !finished; turns++) {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    jest.advanceTimersByTime(10);
  }
  if (!finished) throw new Error("still waiting after a minute on the clock");
  return work;
}
const compaction = (model: unknown, streamIdleTimeoutMs?: number) =>
  runAgentCompressionLlm({ model: model as never, provider: "openai-compatible", system: "Summarize.", messages: history, ...(streamIdleTimeoutMs ? { streamIdleTimeoutMs } : {}) });

test("a compaction on the step's prompt, on the Open Responses package, lives on the provider's deltas the SDK holds back", async () => {
  fakeClock();
  const model = pacedModel({ gaps: Array.from({ length: 10 }, () => 30), text: "the gist", as: "raw", openResponses: true });
  const candidate: WakeLlmCandidate = { model: model as never, meta: { provider: "openai-compatible", providerName: "provider-1", model: "deepseek/deepseek-v4-flash" } };
  const result = await onTheClock(runAgentCompressionOnStepPrompt({ candidate, threadId: "thr_a", prompt: { tools: {}, system: "Summarize." }, messages: history, llmTimeout: { totalMs: 5_000, chunkMs: 50 }, streamIdleTimeoutMs: 200 }));
  expect(result.text).toBe("the gist");
});

// The guard is cleaned up on every path, a call the SDK refuses before it
// streams included. The SDK leaves a timer of its own after any call, so each
// is counted against the same call made without the guard.
async function timersLeftBy(call: () => Promise<unknown>): Promise<number> {
  jest.clearAllTimers();
  await call().catch(() => {});
  for (let i = 0; i < 5; i++) await moveOn(0);
  return jest.getTimerCount();
}

test("a compaction cut for going quiet leaves no idle timer behind", async () => {
  fakeClock();
  const sdkOwn = await timersLeftBy(() => compaction(pacedModel({ gaps: [], text: "the gist" }), 1_000));
  jest.clearAllTimers();
  let out = "pending";
  void compaction(pacedModel({ gaps: [Infinity], text: "the gist" }), 1_000).then(() => { out = "resolved"; }, () => { out = "rejected"; });
  for (let i = 0; i < 50 && out === "pending"; i++) await moveOn(500);
  expect(out).toBe("rejected");
  for (let i = 0; i < 5; i++) await moveOn(0);
  expect(jest.getTimerCount()).toBe(sdkOwn);
});
