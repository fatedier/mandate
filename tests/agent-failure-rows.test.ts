import { expect, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { prepareAiSdkMessages } from "../src/server/modules/agent/wake-message-adapter.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import { allMessages } from "./helpers/thread-messages.js";
import { testStore } from "./helpers/test-store.js";

// A failed turn is a row in its thread's log, where it stopped: the page reads
// it like any message. Only people see it.

function fresh() {
  const store = testStore(tempDir("md-failure-rows-"));
  onCleanup(() => store.db.close());
  return { store, agentStore: new AgentStore(store.db) };
}

async function runWake(agentStore: AgentStore, turns: Parameters<typeof createMockLLM>[0]) {
  const thread = agentStore.getOrCreateThread("worker", `wkr-${Math.random().toString(36).slice(2)}`);
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "go" } });
  const events: Array<{ name: string; data: any }> = [];
  const { wakeAndWait } = createTestWakeScheduler({
    agentStore,
    llmModel: createMockLLM(turns),
    sse: { emit: (name, data) => events.push({ name, data }) }
  });
  const wakeId = await wakeAndWait(thread.id, "user", ask.id);
  return { thread, wakeId, events };
}

test("only people see it: not the model, not compression's window, not search", async () => {
  const { store, agentStore } = fresh();
  const { thread } = await runWake(agentStore, [{ error: "zzquokka unavailable" }]);
  // The fixture holds: the thread has its failure row.
  expect(allMessages(agentStore, thread.id).some((m) => m.content.type === "wake_failure")).toBe(true);
  const active = agentStore.getActiveMessages(thread.id);
  expect(active.some((m) => m.content.type === "wake_failure")).toBe(false);
  const all = allMessages(agentStore, thread.id);
  const forModel = JSON.stringify(prepareAiSdkMessages(all, { includeImages: false }));
  expect(forModel).not.toContain("wake_failure");
  // Search, on a manager thread (a plain scope for the search filters): the
  // same word in a user message is found, in a failure row it is not.
  const manager = agentStore.createManagerThread("m");
  agentStore.appendMessage({ threadId: manager.id, role: "system", source: "wake-failure", wakeId: null, content: { type: "wake_failure", status: "error", message: "zzquokka unavailable", stepCount: 1 } });
  agentStore.appendMessage({ threadId: manager.id, role: "user", source: "user", content: { type: "text", text: "zzquokka mentioned by the user" } });
  const history = new AgentHistoryStore(store.db);
  const found = history.search({ callerThreadId: manager.id, query: "zzquokka", includeOwnThread: true });
  expect(found.threads).toHaveLength(1);
  expect(JSON.stringify(found.threads)).toContain("mentioned by the user");
});
