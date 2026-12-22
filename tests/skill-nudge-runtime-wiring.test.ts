import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { waitUntil } from "./helpers/wait.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { configJson } from "./helpers/config-file.js";
import { llmCallDetails } from "./helpers/llm-calls.js";
import type { AgentStore } from "../src/server/modules/agent/agent-store.js";
const claudeConfig = {
  models: {
    default: { model: "claude/claude-sonnet-5-5" },
    providers: { claude: { type: "custom", baseURL: "https://claude.example.test/v1", apiKey: "sk-test", models: [{ id: "claude-sonnet-5-5", input: ["text"], protocol: "messages" }] } }
  }
};

/** A personal thread's turn of ten tool calls, finished: a piece of work the nudge follows. */
function finishedTurn(agentStore: AgentStore) {
  const thread = agentStore.getOrCreatePersonalThread();
  agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Ship it" } });
  const turn = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
  const calls = Array.from({ length: 10 }, (_, i) => ({ toolCallId: `c${i}`, toolName: "bash", args: { command: `step ${i}` } }));
  agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", wakeId: turn.id, content: { type: "assistant", text: "", toolCalls: calls } });
  for (const call of calls) {
    agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "tool", wakeId: turn.id, content: { type: "tool_result", toolCallId: call.toolCallId, toolName: "bash", result: "ok" } } as never);
  }
  agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", wakeId: turn.id, content: { type: "assistant", text: "Shipped.", toolCalls: [] } });
  agentStore.finishWake(turn.id, "finished");
  return { thread, turn };
}

// The nudge reads the thread's cache and writes its own tail for five
// minutes: it never keeps the thread's prompt for the hour, so the seal its
// last step left waiting still goes. (Its attempts fail here: the test
// cannot reach the model; each is recorded all the same.)
test("a nudge after a Claude thread's last step leaves its waiting seal: the seal still goes when due", async () => {
  const env = freshStoresEnv("md-skill-nudge-seal-");
  fs.writeFileSync(path.join(env.dir, "config.json"), configJson(claudeConfig));
  const runtime = testAgentRuntime(env);
  try {
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    const callsOf = (threadId: string, purpose: string) => llmCallDetails(env.store, 50).filter((call) => call.purpose === purpose && call.scopeId === threadId);
    // The step that ended the turn wrote its messages for five minutes, as a
    // Claude step does, and answered nearly 270 s ago: its seal is due in
    // about a second.
    const stepEnded = async (threadId: string) => {
      const prompt = { ...(await runtime.wakeScheduler.stepPromptFor(threadId)), cacheTtlFor: () => "5m" as const };
      const startedAt = Date.now() - 269_000;
      deps.cacheSeal!.noteStepSucceeded(threadId, { prompt, served: prompt.candidates[0]!, startedAt, finishedAt: startedAt + 1000, cacheReadTokens: 0, cacheWriteTokens: 1000 });
    };
    // Without a nudge (a short turn): the seal goes, as for any quiet thread.
    const plain = env.agentStore.createManagerThread("Notes");
    env.agentStore.appendMessage({ threadId: plain.id, role: "user", source: "user", content: { type: "text", text: "Hi" } });
    env.agentStore.appendMessage({ threadId: plain.id, role: "assistant", source: "self", content: { type: "assistant", text: "Hello.", toolCalls: [] } });
    await stepEnded(plain.id);
    await waitUntil(() => callsOf(plain.id, "agent_cache_seal").length > 0, { timeout: 5000, label: "the plain thread's seal" });
    // After a finished piece of work: the nudge, then the seal all the same.
    const { thread, turn } = finishedTurn(env.agentStore);
    await stepEnded(thread.id);
    await deps.postWakeHook!(thread.id, { wakeId: turn.id, status: "finished" });
    await waitUntil(() => callsOf(thread.id, "skill_review_nudge").length > 0, { timeout: 5000, label: "a skill_review_nudge attempt" });
    await waitUntil(() => callsOf(thread.id, "agent_cache_seal").length > 0, { timeout: 5000, label: "the seal after the nudge" });
  } finally {
    runtime.dispose();
    env.cleanup();
  }
}, 20_000);
