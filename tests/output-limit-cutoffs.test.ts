import { expect, test } from "bun:test";
import { tool } from "ai";
import { z } from "zod";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import type { ToolDispatcher } from "../src/server/modules/agent/wake-loop.js";
import { allMessages } from "./helpers/thread-messages.js";
import { testStore } from "./helpers/test-store.js";

// A reply the model wrote up to its output token limit (finish reason
// "length"): a cut tool call is not run and says why, a cut reply is
// continued after a note only the model reads, and a third cut in a row
// ends the turn with a stop line.

type Part = LanguageModelV3StreamPart;

const usage = {
  inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined }
};
const finish = (reason: "stop" | "length" | "tool-calls"): Part => ({ type: "finish", finishReason: { unified: reason, raw: reason }, usage });
const text = (body: string, id = "t"): Part[] => [
  { type: "text-start", id }, { type: "text-delta", id, delta: body }, { type: "text-end", id }
];
const reasoning = (body: string, id = "r"): Part[] => [
  { type: "reasoning-start", id }, { type: "reasoning-delta", id, delta: body }, { type: "reasoning-end", id }
];
const call = (id: string, toolName: string, input: string): Part[] => [
  { type: "tool-input-start", id, toolName },
  { type: "tool-input-delta", id, delta: input },
  { type: "tool-input-end", id },
  { type: "tool-call", toolCallId: id, toolName, input }
];
// A call the provider never finished (the Responses API's, at the limit):
// its input started, no tool-call part.
const startedCall = (id: string, toolName: string, partial: string): Part[] => [
  { type: "tool-input-start", id, toolName },
  { type: "tool-input-delta", id, delta: partial }
];
const step = (...parts: Array<Part | Part[]>): Part[] => [{ type: "stream-start", warnings: [] }, ...parts.flat()];

function fresh() {
  const store = testStore(tempDir("md-cutoff-"));
  onCleanup(() => store.db.close());
  return { agentStore: new AgentStore(store.db) };
}

// Validated by the SDK, as Mandate's own tools are (a zod schema).
const writeTool = tool({ inputSchema: z.object({ path: z.string(), content: z.string() }) });

function run(steps: Part[][]) {
  const { agentStore } = fresh();
  const dispatched: Array<{ toolName: string; args: unknown }> = [];
  const dispatcher: ToolDispatcher = {
    registry: { tools: { write: writeTool } },
    dispatch: async (spec) => {
      dispatched.push({ toolName: spec.toolName, args: spec.args });
      return { result: "ok" };
    }
  };
  const llm = createScriptedStreamLLM(steps);
  const { wakeAndWait } = createTestWakeScheduler({
    agentStore,
    toolDispatcherForThread: () => dispatcher,
    llmModel: llm
  });
  const thread = agentStore.getOrCreateThread("worker", "wkr-cut");
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "go" } });
  return {
    agentStore, llm, dispatched,
    wake: () => wakeAndWait(thread.id, "user", ask.id),
    rows: () => allMessages(agentStore, thread.id).filter((m) => m.role !== "system" || m.source === "wake-failure")
  };
}

test("nor is a complete call whose arguments came as a JSON string (encoded twice)", async () => {
  const encodedTwice = JSON.stringify(JSON.stringify({ path: "a.txt", content: "one" }));
  const t = run([
    step(call("c1", "write", encodedTwice), call("c2", "write", '{"path":"b.txt","content":"tw'), finish("length")),
    step(text("Done."), finish("stop"))
  ]);
  await t.wake();
  expect(t.dispatched).toStrictEqual([{ toolName: "write", args: JSON.parse(encodedTwice) }]);
});

test("a cut reply kept for replay drops the reasoning it ended on, keeping what came before its text", async () => {
  const t = run([
    step(reasoning("Plan it", "r1"), text("Writing the file now."), reasoning("Now the content", "r2"), startedCall("c1", "write", '{"path":"a'), finish("length")),
    step(text("Done."), finish("stop"))
  ]);
  await t.wake();
  const assistant = t.rows().find((m) => m.role === "assistant")!.content as { sdkAssistantMessages?: Array<{ content: Array<{ type: string }> }> };
  expect(assistant.sdkAssistantMessages?.map((m) => m.content.map((part) => part.type))).toEqual([["reasoning", "text"]]);
});
