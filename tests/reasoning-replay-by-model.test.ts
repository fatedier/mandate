import { expect, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import { testStore } from "./helpers/test-store.js";

// Each candidate model gets the history it can take: a step's stored provider
// state goes to the model id that wrote it, the visible step to any other.
// A fallback taking over mid-thread is the case that matters.


// A step stored before the change keeps its reasoning item under the openai
// key; replayed to the same model on the Open Responses package it goes with
// that item's id and encrypted content, as it went before.
test("an older step's reasoning item reaches the Open Responses package with its id", async () => {
  const store = testStore(tempDir("md-replay-old-key-"));
  onCleanup(() => store.db.close());
  const agentStore = new AgentStore(store.db);
  const thread = agentStore.createManagerThread("project-1 notes");
  const DS = "deepseek/deepseek-flash";
  agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Draft the notes" } });
  agentStore.appendMessage({
    threadId: thread.id, role: "assistant", source: "self",
    content: {
      type: "assistant", text: "Looked at the changelog.", writtenBy: { provider: "provider-1", model: DS },
      sdkAssistantMessages: [{ role: "assistant", content: [
        { type: "reasoning", text: "", providerOptions: { openai: { itemId: "rs_old", reasoningEncryptedContent: "enc-old" } } },
        { type: "text", text: "Looked at the changelog." }
      ] }]
    }
  });
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Go on" } });
  const model = createMockLLM([{ text: "Here is the draft.", finishReason: "stop" }], { provider: "openResponses.responses", modelId: DS });
  const { wakeAndWait } = createTestWakeScheduler({
    agentStore,
    llmModel: model,
    llmForThread: () => ({ model, candidates: [{ model, meta: { provider: "openai-compatible", providerName: "provider-1", model: DS, reasoningEffort: "medium" as const } }] }), buildToolScope: MANAGER_SCOPE
  });
  await wakeAndWait(thread.id, "user", ask.id);
  const step = model.calls[0]!.options.prompt.find((m: { role: string }) => m.role === "assistant") as { content: Array<{ type: string; providerOptions?: Record<string, unknown> }> };
  expect(step.content[0]!.providerOptions?.openResponses).toEqual({ itemId: "rs_old", reasoningEncryptedContent: "enc-old" });
});
