import { expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import { candidateCallOptions, type WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { openAttemptStreamState, streamModelOnce } from "../src/server/modules/agent/model-stream.js";
import { createMockLLM } from "./helpers/mock-llm.js";
// A wake step's model stream is one function, called the same way wherever it
// runs: what it returns is what the attempt runner returns for the same
// candidate, and the page hears the same reasoning and headings.

const THREAD = "thr_stream";
const WAKE = "wake_stream";
const messages: ModelMessage[] = [{ role: "user", content: "Draft the release notes" }];

async function viaFunction(candidate: WakeLlmCandidate, askSummary = false) {
  const seen = { reasoning: 0, headings: [] as string[], deltas: [] as Array<[string, string]> };
  const state = openAttemptStreamState({
    model: candidate.model, timeout: {}, idleMs: 120_000,
    diagnostics: { startedAt: Date.now(), callId: null, wakeId: WAKE, candidateIndex: 0, attempt: 1, idleTimeoutMs: 120_000 }
  });
  try {
    const { model, ...callOptions } = candidateCallOptions(candidate, THREAD, { askSummary });
    const output = await streamModelOnce(
      { model, system: "You are terse.", messages, callOptions, askSummary },
      state,
      {
        onReasoning: () => { seen.reasoning += 1; },
        onHeading: (heading) => { seen.headings.push(heading); },
        onTextDelta: (delta, total) => { seen.deltas.push([delta, total]); }
      }
    );
    return { output, seen };
  } finally {
    state.idle.cleanup();
  }
}

test("reasoning is heard once, at its first delta, even with no heading; a heading only when it changes", async () => {
  const plain = await viaFunction({ model: createMockLLM([{ text: "ok", reasoning: ["thinking it over", "and a bit more"], finishReason: "stop" }]), meta: {} });
  expect([plain.seen.reasoning, plain.seen.headings]).toEqual([1, []]);
  const titled = await viaFunction({ model: createMockLLM([{ text: "ok", reasoning: ["**Plan**\n\nfirst", "**Plan**\n\nsecond", "**Write**\n\nthird"], finishReason: "stop" }]), meta: {} });
  expect([titled.seen.reasoning, titled.seen.headings]).toEqual([1, ["Plan", "Write"]]);
  expect(titled.seen.deltas.at(-1)).toEqual(["ok", "ok"]);
});
