import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { testStore } from "./helpers/test-store.js";
import { tempDir } from "./helpers/temp.js";
import { onCleanup } from "./helpers/cleanup.js";
import { llmCallDetails } from "./helpers/llm-calls.js";
import { expect, test } from "bun:test";
import { sideChatModelCall } from "../src/server/modules/side-chat/side-chat-model.js";
import { countsAgainstModel } from "../src/server/modules/llm/retry-policy.js";

// A side chat's summary whose provider ended the response with an error, with
// no error of its own in the stream, fails as a turn's step does (and as a
// compaction does): its partial text is not an answer.

function modelEnding(raw: string) {
  return {
    specificationVersion: "v4" as const, provider: "probe.chat", modelId: "probe-1", supportedUrls: {},
    doGenerate: async () => { throw new Error("streams only"); },
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t" });
          controller.enqueue({ type: "text-delta", id: "t", delta: "the gi" });
          controller.enqueue({ type: "text-end", id: "t" });
          controller.enqueue({ type: "finish", finishReason: { unified: raw === "stop" ? "stop" : "other", raw }, usage: { inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
          controller.close();
        }
      })
    })
  };
}

const call = (raw: string) => sideChatModelCall(() => 0)({
  candidate: { model: modelEnding(raw) as never, meta: { provider: "openai-compatible", providerName: "p", model: "probe-1" } },
  prompt: { tools: {}, system: "Sum up." } as never,
  messages: [{ role: "user", content: "sum up" }],
  threadId: "thr_1",
  signal: new AbortController().signal,
  at: { candidateIndex: 0, attempt: 1, hasNext: false }
});

test("a side chat summary the provider ended with an error is a failure that counts against the model", async () => {
  const error = await call("error").catch((e: unknown) => e);
  expect((error as Error).message).toBe("The provider ended the response with an error (finish_reason: error).");
  expect(countsAgainstModel(error)).toBe(true);
  expect((await call("stop")).text).toBe("the gi");
});

test("the failed summary's row keeps what the provider counted", async () => {
  const store = testStore(tempDir("md-side-chat-finish-"));
  onCleanup(() => store.db.close());
  const recorder = new AgentLlmCallRecorder({ store, providerName: "p", provider: "openai-compatible", api: "chat", model: "probe-1", baseURL: "http://x", apiMode: "streamText" });
  await sideChatModelCall(() => 0)({
    candidate: { model: modelEnding("error") as never, llmCallRecorder: recorder, meta: { provider: "openai-compatible", providerName: "p", model: "probe-1" } },
    prompt: { tools: {}, system: "Sum up." } as never,
    messages: [{ role: "user", content: "sum up" }],
    threadId: "thr_1",
    signal: new AbortController().signal,
    at: { candidateIndex: 0, attempt: 1, hasNext: false }
  }).catch(() => null);
  const rows = llmCallDetails(store);
  expect(rows.map((row) => [row.status, row.inputTokens, row.outputTokens])).toEqual([["failed", 3, 1]]);
});
