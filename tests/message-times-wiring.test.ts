import { expect, test } from "bun:test";
import { type AgentMessage } from "../src/server/modules/agent/agent-store.js";
import { buildLocalCompressionMessages } from "../src/server/runtime/agent-compression-controller.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
// The times a wake's prompt carries, and the line that tells each agent of
// them: wired through the scheduler, the compaction sent on its own, and the
// runtime's system prompts.


let env: StoresEnv | null = null;

test("a compaction sent on its own reads the same times", () => {
  const message: AgentMessage = {
    id: "msg-1", threadId: "thread-1", seq: 1, role: "user", source: "user", sourceThreadId: null, wakeId: null,
    content: { type: "text", text: "Draft the notes" }, createdAt: "2026-10-23T13:45:00.000Z"
  };
  const sent = buildLocalCompressionMessages([message], { compactPrompt: "Summarize.", includeImages: false, timeZone: "Asia/Singapore" });
  expect(sent[0]).toEqual({ role: "user", content: "[Fri 2026-10-23 21:45 +08:00]\nDraft the notes" });
});

test("The personal agent's digest writes its times in the runtime's zone", async () => {
  env = freshStoresEnv("md-message-times-digest-");
  const runtime = testAgentRuntime(env, { timeZone: "Asia/Kathmandu" });
  try {
    const target = env.agentStore.createManagerThread("Docs overhaul");
    env.agentStore.createWake({ threadId: target.id, reason: "user", triggerMessageId: null });
    const personal = env.agentStore.getOrCreatePersonalThread();
    runtime.handoffs.awaitStop({ personalThreadId: personal.id, threadId: target.id });
    const digest = (await runtime.scopes.personal.buildRuntimeContext!(personal.id)) ?? "";
    expect(digest).toMatch(/- thread Docs overhaul · since [A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2} \+05:45/);
    // Thread lines themselves omit minute-level last-activity timestamps to avoid churn.
    expect(digest).toContain("- Docs overhaul · working");
    expect(digest).not.toContain("last activity");
  } finally {
    runtime.dispose();
  }
});
