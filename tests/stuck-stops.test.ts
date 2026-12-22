import { expect, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import type { ToolDispatcher } from "../src/server/modules/agent/wake-loop.js";
import { testStore } from "./helpers/test-store.js";

// Stop 1: the same tool failing the same way. The third failure tells the
// model; the fifth ends the wake `stuck` and tells it why. A worker's
// conversation then waits for someone above it: a person, or its manager.
// The personal agent's and a manager's do not wait at all:
// what happens next wakes them, as it would have.

function fresh() {
  const store = testStore(tempDir("md-stuck-"));
  onCleanup(() => store.db.close());
  return { agentStore: new AgentStore(store.db) };
}
// Every spawn_pane fails the same way; everything else succeeds.
const DISPATCH: ToolDispatcher = {
  registry: { tools: {} },
  dispatch: async (call: { toolName: string }) => call.toolName === "spawn_pane"
    ? { isError: true, error: "can't find window" }
    : { result: "ok" }
};
const spawnTurn = (n: number) => ({ toolCalls: [{ toolCallId: `c${n}`, toolName: "spawn_pane", args: { cwd: "/w" } }], finishReason: "tool-calls" as const });

function scheduler(agentStore: AgentStore, turns: Parameters<typeof createMockLLM>[0], events: Array<{ name: string; data: any }> = []) {
  return createTestWakeScheduler({
    agentStore,
    toolDispatcherForThread: () => DISPATCH,
    llmModel: createMockLLM(turns),
    sse: { emit: (name, data) => events.push({ name, data }) }
  });
}

// The two conversations that follow other agents' work. Stopped for good,
// each was a dead end: the personal agent heard of no thread it followed and
// kept none of the times it had set, and a manager's workers reported to
// nobody. Nobody stands above the personal agent but the user, so it has to be
// able to recover by itself; nor above a side chat, its conversation forked.
for (const who of ["personal", "manager", "side_chat"] as const) {
  test(`the ${who} conversation, stopped for a repeated failing call, is woken by what happens next`, async () => {
    const { agentStore } = fresh();
    const thread = who === "personal" ? agentStore.getOrCreatePersonalThread()
      : who === "side_chat" ? agentStore.createSideChatThread()
      : agentStore.createManagerThread("release");
    const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "go" } });
    const { wakeAndWait } = scheduler(agentStore, [
      ...[1, 2, 3, 4, 5].map(spawnTurn),
      { text: "Looked again: it is done.", finishReason: "stop" },
      { text: "Read the report.", finishReason: "stop" }
    ]);
    const stopped = await wakeAndWait(thread.id, "user", ask.id);
    expect(agentStore.getWakeById(stopped)?.status).toBe("stuck");
    // A time it set for itself.
    const alarm = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "alarm", content: { type: "text", text: "[Mandate alarm fired]" } });
    const looked = await wakeAndWait(thread.id, "alarm", alarm.id);
    expect(agentStore.getWakeById(looked)?.status).toBe("finished");
    // Mail with no message of its own to point at: a thread's notice, a worker's report.
    const told = await wakeAndWait(thread.id, who === "personal" ? "thread-notice" : who === "side_chat" ? "command-result" : "worker-report", null);
    expect(agentStore.getWakeById(told)?.status).toBe("finished");
  });
}

test("a success later in the same step undoes the stop the fifth failure would have made", async () => {
  // Parallel calls: the fifth spawn_pane failure first, then an edit that succeeds.
  // Which one the model listed first must not decide the stop.
  const { agentStore } = fresh();
  const thread = agentStore.getOrCreateThread("worker", "wkr-p");
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "go" } });
  const both = {
    toolCalls: [
      { toolCallId: "c5", toolName: "spawn_pane", args: { cwd: "/w" } },
      { toolCallId: "e5", toolName: "edit", args: { path: "a.ts" } }
    ],
    finishReason: "tool-calls" as const
  };
  const { wakeAndWait } = scheduler(agentStore, [...[1, 2, 3, 4].map(spawnTurn), both, { text: "Edited instead.", finishReason: "stop" }]);
  const wakeId = await wakeAndWait(thread.id, "user", ask.id);
  expect(agentStore.getWakeById(wakeId)?.status).toBe("finished");
});
