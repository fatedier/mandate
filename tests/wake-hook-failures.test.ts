import { expect, test } from "bun:test";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { freshAgentEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { stub } from "./helpers/typed.js";
import type { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import { getLogLevel, setLogLevel } from "../src/server/platform/logger.js";

// The hooks that run after a wake used to fail into `.catch(() => {})`. The
// release hook is the one that starts whatever was queued behind the wake — a
// user message, mailbox, task or pane monitor wake — so a failure there left
// the agent idle with no trace. A failed hook must still never fail the wake.

const STUB_DISPATCHER = stub<ToolDispatcher>({ registry: stub<ToolRegistry>({ tools: {} }), async dispatch() { return { result: {} }; } });

async function wakeWithHooks(hooks: Pick<
  Parameters<typeof createTestWakeScheduler>[0],
  "postWakeHook" | "afterWakeReleasedHook"
>) {
  const env = freshAgentEnv("md-wake-hooks-");
  const logged: string[] = [];
  const originalError = console.error;
  const oldLevel = getLogLevel();
  setLogLevel("error");
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    const thread = env.agentStore.getOrCreateThread("worker", "wkr-hooks");
    const trigger = env.agentStore.appendMessage({
      threadId: thread.id, role: "user", source: "user",
      content: { type: "text", text: "hi" }
    });
    const llm = createMockLLM([{ text: "done", finishReason: "stop" }]);
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildSystemPrompt: () => "system",
      toolDispatcherForThread: () => STUB_DISPATCHER,
      llmModel: llm,
      // No retries here: a hook that always fails would keep trying after the test.
      releaseRetryDelaysMs: [],
      ...hooks
    });
    const wakeId = await wakeAndWait(thread.id, "user", trigger.id);
    // The hook rejections are caught in later microtasks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { wakeId, status: env.agentStore.getWakeById(wakeId)?.status, logged };
  } finally {
    console.error = originalError;
    setLogLevel(oldLevel);
  }
}

test("a rejected hook after a wake is logged, naming the hook and the wake", async () => {
  const r = await wakeWithHooks({
    postWakeHook: () => Promise.reject(new Error("post boom")),
    afterWakeReleasedHook: () => Promise.reject(new Error("release boom"))
  });
  expect(r.status).toBe("finished");
  expect(r.logged).toContain(`[mandate] agent wake ${r.wakeId} post-wake hook: post boom`);
  expect(r.logged).toContain(`[mandate] agent wake ${r.wakeId} queued follow-up wake: release boom`);
});

test("a post-wake hook that throws synchronously is logged and does not fail the wake", async () => {
  const r = await wakeWithHooks({
    postWakeHook: () => { throw new Error("sync boom"); }
  });
  expect(r.status).toBe("finished");
  expect(r.logged).toContain(`[mandate] agent wake ${r.wakeId} post-wake hook: sync boom`);
});
