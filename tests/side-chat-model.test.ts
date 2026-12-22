import { expect, test } from "bun:test";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";

const FIRST = { candidateIndex: 0, attempt: 1, hasNext: false };

test("a side call is timed on the clock it is given", async () => {
  const { createMockLLM } = await import("./helpers/mock-llm.js");
  const { sideChatModelCall } = await import("../src/server/modules/side-chat/side-chat-model.js");
  const finished: number[] = [];
  const times = [1_000, 1_250];
  const call = sideChatModelCall(() => times.shift() ?? 9_999);
  const model = createMockLLM([{ text: "Hi.", finishReason: "stop" }]);
  const timed = {
    model, meta: { provider: "mock", model: "mock-1" },
    llmCallRecorder: { startCall: () => "c1", finishCall: (_id: string, input: { latencyMs?: number }) => { finished.push(input.latencyMs ?? -1); } }
  } as unknown as WakeLlmCandidate;
  const prompt = { tools: {}, system: "SYSTEM", systemContent: "SYSTEM" } as never;
  const reply = await call({ candidate: timed, prompt, messages: [{ role: "user", content: "Hi?" }], threadId: "thr_g", signal: new AbortController().signal, at: FIRST });
  expect(reply.text).toBe("Hi.");
  expect(finished).toEqual([250]);
});
