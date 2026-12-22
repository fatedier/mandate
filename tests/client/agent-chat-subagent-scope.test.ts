import { afterEach, expect, test } from "bun:test";
import { newThreadState, scopeFromKey, scopeKey, useAgentChatStore, type AgentChatScope } from "@/store/agent-chat";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { agentMessage } from "../helpers/typed.js";
// A subagent's conversation is read on the page as a chat scope of its own,
// so its live events land in it (the store drops events for a thread it has
// not loaded), and nothing is ever sent to it.

afterEach(() => { useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() }); });
const state = () => useAgentChatStore.getState();
const step = (threadId: string, id: string, seq: number) => agentMessage({
  id, threadId, seq, role: "assistant", source: "self", wakeId: "w_child",
  content: { type: "assistant", text: "", toolCalls: [{ toolCallId: `call-${id}`, toolName: "read", args: { path: "/repo/CHANGELOG.md" } }] }
});
const page = (threadId: string, messages = [step(threadId, "m1", 1)]) =>
  ({ thread: { id: threadId }, messages, hasMore: false, contextUsage: null, activeWake: null, readAt: null });

test("its key reads back as its scope, so a reconnect reads it again from where it stood", async () => {
  expect(scopeFromKey("subagent:thr_child_s2")).toEqual({ type: "subagent", threadId: "thr_child_s2" });
  useAgentChatStore.setState({ threadsByScope: new Map([["subagent:thr_child_s2", {
    ...newThreadState(), threadId: "thr_child_s2", loaded: true, messages: [step("thr_child_s2", "m4", 4)]
  }]]) });
  const calls = mockFetch(() => jsonResponse(page("thr_child_s2", [])));
  await state().refetchIncrementalForOpenScopes();
  expect(calls.map((c) => c.url)).toStrictEqual(["/api/agents/threads/thr_child_s2?limit=50&since=4"]);
});

test("nothing is sent to it: a send fails at once, with no request and no pending message; nor is a question skipped there", async () => {
  const scope: AgentChatScope = { type: "subagent", threadId: "thr_child_s3" };
  const calls = mockFetch(() => jsonResponse({}));
  expect(await state().sendMessage(scope, "Hello")).toBe("failed");
  expect(await state().skipQuestion(scope, "q1")).toBe("A subagent's conversation is read only.");
  expect(calls).toHaveLength(0);
  expect(state().threadsByScope.get(scopeKey(scope))?.pendingUserMessages.size ?? 0).toBe(0);
});
