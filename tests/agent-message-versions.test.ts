import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { applyRetentionWork, truncateChatToolResults } from "../src/server/platform/db/retention.js";
import type { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { freshAgentEnv } from "./helpers/fixtures.js";

// A conversation's version moves whenever one of its stored messages changes
// after it was written, whoever changed it: what was read of the conversation
// before is then known to be out of date. Appending moves nothing (a reader
// finds new rows by their seq).

function say(agentStore: AgentStore, threadId: string, text: string) {
  return agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text } });
}

test("a change made through a second connection bumps the version the store reads", () => {
  const env = freshAgentEnv("md-versions-conn-");
  const thread = env.agentStore.getOrCreateThread("worker", "wkr-conn");
  const first = say(env.agentStore, thread.id, "one");
  const second = new Database(path.join(env.dir, "mandate.db"));
  try {
    second.prepare("update agent_messages set content = ? where id = ?").run(JSON.stringify({ type: "text", text: "changed elsewhere" }), first.id);
  } finally {
    second.close();
  }
  expect(env.agentStore.messageVersion(thread.id)).toBeGreaterThan(0);
});

test("retention counts the results it shortens, not the version rows the change moves", () => {
  const env = freshAgentEnv("md-versions-counts-");
  const thread = env.agentStore.getOrCreateThread("worker", "wkr-counts");
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "call_1", toolName: "bash", args: {} }] } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "tool", source: "self", content: { type: "tool_result", toolCallId: "call_1", toolName: "bash", result: "line\n".repeat(2000) } });
  const cut = () => truncateChatToolResults(env.store.db, { headChars: 2000, cutoffIso: new Date().toISOString(), maxRows: 100, overCeiling: true });
  expect(cut()).toBe(1);
  expect(env.agentStore.messageVersion(thread.id)).toBe(1);
  expect(cut()).toBe(0);

  const context = env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "runtime-context", content: { type: "text", text: "[runtime_context] old" } });
  const reply = env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "done", sdkAssistantMessages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] } as never });
  expect(applyRetentionWork(env.store.db, { runtimeContextIds: [context.id], llmPayloadIds: [], toolResults: [], replayStateIds: [reply.id], mailboxIds: [], skipMarkerIds: [] }))
    .toMatchObject({ runtimeContextDeleted: 1, replayStateCleared: 1 });
});
