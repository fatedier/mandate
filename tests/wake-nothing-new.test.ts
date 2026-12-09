import { expect, spyOn, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import { allMessages } from "./helpers/thread-messages.js";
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

test("a wake with nothing in since the model's last reply calls no model and ends finished, with no step and no call row", async () => {
  const { agentStore, thread, llm, wakeAndWait, callRows } = scene();
  const logged = spyOn(console, "log").mockImplementation(() => {});
  onCleanup(() => logged.mockRestore());
  const before = allMessages(agentStore, thread.id).length;

  const wakeId = await wakeAndWait(thread.id, "sweep", null);

  expect(llm.callsMade).toBe(0);
  expect(callRows()).toBe(0);
  const wake = agentStore.getWakeById(wakeId)!;
  expect([wake.status, wake.stepCount]).toEqual(["finished", 0]);
  expect(allMessages(agentStore, thread.id)).toHaveLength(before);
});

test("something in after the reply is answered as before", async () => {
  const { agentStore, thread, llm, wakeAndWait, callRows } = scene();
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "How far is it?" } });

  const wakeId = await wakeAndWait(thread.id, "user", ask.id);

  expect([llm.callsMade, callRows()]).toEqual([1, 1]);
  const wake = agentStore.getWakeById(wakeId)!;
  expect([wake.status, wake.stepCount]).toEqual(["finished", 1]);
});

test("a seal waiting on the quiet thread is put back when no call is made", async () => {
  // The step's start drops a seal due on its thread, for the call to come;
  // with no call it would be lost, and the thread left unsealed.
  const seal = { notCalled: [] as string[] };
  const { thread, wakeAndWait } = scene(seal);
  const logged = spyOn(console, "log").mockImplementation(() => {});
  onCleanup(() => logged.mockRestore());
  await wakeAndWait(thread.id, "sweep", null);
  expect(seal.notCalled).toStrictEqual([thread.id]);
});

test("the post-wake hook hears which wake made no call", async () => {
  const { agentStore, thread, wakeAndWait, heard } = scene();
  const logged = spyOn(console, "log").mockImplementation(() => {});
  onCleanup(() => logged.mockRestore());
  const quiet = await wakeAndWait(thread.id, "sweep", null);
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "How far is it?" } });
  const answered = await wakeAndWait(thread.id, "user", ask.id);
  expect(heard).toStrictEqual([
    { wakeId: quiet, status: "finished", notCalled: true },
    { wakeId: answered, status: "finished", executedBy: { kind: "native", ref: null, candidateKey: "\0\0\0on" } }
  ]);
});

test("a reply that did not end its turn is gone on with: a Retry after the turn's next request failed", async () => {
  // A Codex commentary reply says the turn goes on (endTurn false); when the
  // request after it fails, Retry adds nothing, and the model must answer.
  const { agentStore, thread, llm, wakeAndWait } = scene(undefined, { endTurn: false });
  const wakeId = await wakeAndWait(thread.id, "user", null);
  expect(llm.callsMade).toBe(1);
  expect(agentStore.getWakeById(wakeId)?.stepCount).toBe(1);
});

test("a reply whose tool call has no result yet is gone on with: a Retry after its result could not be written", async () => {
  // The database refused the result's write (another writer held it): the
  // call is dropped from the request, its words stay, and the turn is not over.
  const { agentStore, thread, llm, wakeAndWait } = scene(undefined, { toolCalls: [{ toolCallId: "call-1", toolName: "read_plan", args: {} }] });
  const wakeId = await wakeAndWait(thread.id, "user", null);
  expect(llm.callsMade).toBe(1);
  expect(agentStore.getWakeById(wakeId)?.stepCount).toBe(1);
});
