import { expect, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import { testStore } from "./helpers/test-store.js";
import type { PostWakeInfo } from "../src/server/modules/agent/wake-loop.js";

// A wake whose prompt would end on the model's own last reply has nothing to
// answer: a sweep that shows the manager what it was last shown, say. Some
// providers refuse such a request outright (a final assistant turn is read as
// a prefill), others answer the same thing again. Neither is worth a call.

function scene(
  seal: { notCalled: string[] } = { notCalled: [] },
  last: { endTurn?: false; toolCalls?: Array<{ toolCallId: string; toolName: string; args: Record<string, unknown> }> } = {}
) {
  const store = testStore(tempDir("md-wake-nothing-new-"));
  onCleanup(() => store.db.close());
  const agentStore = new AgentStore(store.db);
  const thread = agentStore.createManagerThread("Importer rewrite");
  // Its first wake has long been: the system message is in already.
  agentStore.ensureSystemMessage(thread.id, "stub system prompt");
  agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Port the reader" } });
  agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "The worker is on it.", ...last } });
  const llm = createMockLLM([{ text: "Still on it.", finishReason: "stop" }]);
  const recorder = new AgentLlmCallRecorder({
    store,
    providerName: "provider-1", provider: "openai-compatible", api: "chat", model: "test-model", baseURL: "http://x", apiMode: "streamText"
  });
  const heard: PostWakeInfo[] = [];
  const { wakeAndWait } = createTestWakeScheduler({
    agentStore, llmModel: llm, buildToolScope: MANAGER_SCOPE, llmCallRecorder: recorder,
    postWakeHook: (_threadId, info) => { heard.push(info); },
    cacheSeal: {
      shortMarksFor: () => false,
      noteCallStarted: () => {},
      noteStepSucceeded: () => {},
      noteStepFailed: () => {},
      noteStepNotCalled: (threadId) => { seal.notCalled.push(threadId); }
    }
  });
  const callRows = () => (store.db.prepare("select count(*) as n from llm_calls").get() as { n: number }).n;
  return { store, agentStore, thread, llm, wakeAndWait, callRows, heard };
}

test("a reply whose tool call has no result yet is gone on with: a Retry after its result could not be written", async () => {
  // The database refused the result's write (another writer held it): the
  // call is dropped from the request, its words stay, and the turn is not over.
  const { agentStore, thread, llm, wakeAndWait } = scene(undefined, { toolCalls: [{ toolCallId: "call-1", toolName: "read_plan", args: {} }] });
  const wakeId = await wakeAndWait(thread.id, "user", null);
  expect(llm.callsMade).toBe(1);
  expect(agentStore.getWakeById(wakeId)?.stepCount).toBe(1);
});
