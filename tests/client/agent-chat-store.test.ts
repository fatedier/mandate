import { afterEach, describe, expect, test } from "bun:test";
import {
  useAgentChatStore, scopeKey, newThreadState, AgentMessage, type AgentChatScope, type ChatThreadScope
} from "../../src/client/store/agent-chat.js";
import type { Mention } from "../../src/shared/mentions.js";
import { mockFetch } from "../helpers/fetch.js";
function reset() {
  useAgentChatStore.setState({
    threadsByScope: new Map(),
    messageStreams: new Map()
  });
}

/** An empty entry for the scope, as a conversation that has been opened. */
function seed(scope: ChatThreadScope) {
  useAgentChatStore.setState((s) => ({
    threadsByScope: new Map(s.threadsByScope).set(scopeKey(scope), newThreadState())
  }));
}

test("agent-chat store: sendMessage binds new threadId and catch-up applies missed messages", async () => {
  reset();
  const scope = { type: "manager" as const, threadId: "mgr-thread" };
  seed(scope);
  mockFetch(({ url, method }) => {
    if (method === "POST") {
      expect(url).toContain("/api/agents/threads/mgr-thread/messages");
      return new Response(JSON.stringify({ threadId: "mgr-thread", messageId: "u1", wakeId: "w1" }),
        { status: 202, headers: { "content-type": "application/json" } });
    }
    expect(url).toContain("/api/agents/threads/mgr-thread?");
    expect(url).toContain("since=0");
    return new Response(JSON.stringify({ thread: { id: "mgr-thread" }, messages: [
      { id: "u1", threadId: "mgr-thread", seq: 1, role: "user", source: "user",
        sourceThreadId: null, wakeId: null, content: { type: "text", text: "hi" }, createdAt: "x" },
      { id: "a1", threadId: "mgr-thread", seq: 2, role: "assistant", source: "self",
        sourceThreadId: null, wakeId: "w1", content: { type: "assistant", text: "hello" }, createdAt: "x" }
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  await useAgentChatStore.getState().sendMessage(scope, "hi");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const t = useAgentChatStore.getState().threadsByScope.get("manager:mgr-thread")!;
  expect(t.threadId).toBe("mgr-thread");
  expect(t.pendingUserMessages.size).toBe(0);
  expect(t.messages.map((m) => m.id)).toEqual(["u1", "a1"]);
  expect(t.wakePhase.phase).toBe("idle");
});

describe("mentions", () => {
  const state = () => useAgentChatStore.getState();
  const scope: AgentChatScope = { type: "manager", threadId: "thr_manager" };
  const M: Mention = { kind: "thread", id: "thr_errors", label: "Parser errors" };

  afterEach(() => useAgentChatStore.setState({ threadsByScope: new Map() }));

  // A message's mentions go with it to the server, and a send that failed
  // keeps them for its retry: the retry is the same message.
  test("a message's mentions go in its body and stay for a retry", async () => {
    useAgentChatStore.setState({ threadsByScope: new Map([[scopeKey(scope), { ...newThreadState(), threadId: "thr_manager", loaded: true }]]) });
    const bodies: Array<Record<string, unknown>> = [];
    let fail = true;
    mockFetch(({ url, init }) => {
      if (url.includes("/messages") && init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        if (fail) { fail = false; return new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json" } }); }
        return new Response(JSON.stringify({ threadId: "thr_manager", messageId: "msg_1", wakeId: null, queued: false }), { status: 202, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    });
    expect(await state().sendMessage(scope, "Follow up on @Parser errors", [], [M])).toBe("failed");
    expect(bodies[0]).toMatchObject({ content: "Follow up on @Parser errors", mentions: [M] });
    const failed = [...state().threadsByScope.get(scopeKey(scope))!.pendingUserMessages.values()][0]!;
    expect(failed.mentions).toEqual([M]);
    await state().retryFailedMessage(scope, failed.localId);
    expect(bodies[1]).toMatchObject({ content: "Follow up on @Parser errors", mentions: [M] });
    // A message without mentions sends no key.
    await state().sendMessage(scope, "plain");
    expect("mentions" in bodies[2]!).toBe(false);
  });
});

describe("page quotes", () => {
  const state = () => useAgentChatStore.getState();
  const scope: AgentChatScope = { type: "personal", threadId: "thr_g" };
  const Q = { path: "index.html", text: "Order #12 waits for your approval" };

  afterEach(() => useAgentChatStore.setState({ threadsByScope: new Map() }));

  test("a message's page quotes go in its body, stay on it while it is on its way, and go again in a retry", async () => {
    useAgentChatStore.setState({ threadsByScope: new Map([[scopeKey(scope), { ...newThreadState(), threadId: "thr_g", loaded: true }]]) });
    const bodies: Array<Record<string, unknown>> = [];
    let fail = true;
    mockFetch(({ url, init }) => {
      if (url.includes("/messages") && init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        if (fail) { fail = false; return new Response(JSON.stringify({ error: "down" }), { status: 503, headers: { "content-type": "application/json" } }); }
        return new Response(JSON.stringify({ threadId: "thr_g", messageId: "msg_1", wakeId: null, queued: false }), { status: 202, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    });
    expect(await state().sendMessage(scope, "", [], undefined, [Q])).toBe("failed");
    expect(bodies[0]).toMatchObject({ content: "", pageQuotes: [Q] });
    const failed = [...state().threadsByScope.get(scopeKey(scope))!.pendingUserMessages.values()][0]!;
    expect(failed.pageQuotes).toEqual([Q]);
    await state().retryFailedMessage(scope, failed.localId);
    expect(bodies[1]).toMatchObject({ content: "", pageQuotes: [Q] });
    // A message quoting nothing sends no key.
    await state().sendMessage(scope, "plain");
    expect("pageQuotes" in bodies[2]!).toBe(false);
  });
});

test("agent-chat store: compression summary append does not clear a newer phase", () => {
  reset();
  useAgentChatStore.setState({
    threadsByScope: new Map().set("worker:f1", { ...newThreadState(), threadId: "t1" })
  });
  useAgentChatStore.getState().onCompressionStarted("t1", "c2", "now");
  let t = useAgentChatStore.getState().threadsByScope.get("worker:f1")!;
  expect(t.compressionPhase?.compressionId).toBe("c2");
  useAgentChatStore.getState().onMessageAppended("t1", {
    id: "s1", threadId: "t1", seq: 10, role: "user", source: "compression",
    sourceThreadId: null, wakeId: null,
    content: {
      type: "summary", summary: "old context",
      replacedRange: [1, 9], replacedCount: 9, compactedCount: 9,
      retained: []
    }, createdAt: "x"
  });
  t = useAgentChatStore.getState().threadsByScope.get("worker:f1")!;
  expect(t.compressionPhase?.compressionId).toBe("c2");
  useAgentChatStore.getState().onCompressionFinished("t1", "c1");
  t = useAgentChatStore.getState().threadsByScope.get("worker:f1")!;
  expect(t.compressionPhase?.compressionId).toBe("c2");
  useAgentChatStore.getState().onCompressionFinished("t1", "c2", {
    inputTokens: 5,
    budgetTokens: 100,
    updatedAt: "y"
  });
  t = useAgentChatStore.getState().threadsByScope.get("worker:f1")!;
  expect(t.compressionPhase).toBe(null);
  expect(t.contextUsage?.inputTokens).toBe(5);
});

test("agent-chat store: onMessageAppended is idempotent by message id", () => {
  reset();
  useAgentChatStore.setState({
    threadsByScope: new Map().set("worker:f1", { ...newThreadState(), threadId: "t1" })
  });
  const msg: AgentMessage = {
    id: "m1", threadId: "t1", seq: 1, role: "assistant", source: "user",
    sourceThreadId: null, wakeId: "w1", content: { type: "assistant", text: "hi" }, createdAt: "x"
  };
  useAgentChatStore.getState().onMessageAppended("t1", msg);
  useAgentChatStore.getState().onMessageAppended("t1", msg);
  const t = useAgentChatStore.getState().threadsByScope.get("worker:f1")!;
  expect(t.messages.length).toBe(1);
});

const typed = (id: string, threadId: string, seq: number): AgentMessage => ({
  id, threadId, seq, role: "user", source: "user", sourceThreadId: null, wakeId: null, content: { type: "text", text: id }, createdAt: "x"
});
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

test("agent-chat store: an older page that carries a deleted message is taken without it, and the next page is asked from where it ended", async () => {
  reset();
  const scope = { type: "manager" as const, threadId: "thr_1" };
  useAgentChatStore.setState({
    threadsByScope: new Map<string, any>().set("manager:thr_1", {
      ...newThreadState(), threadId: "thr_1", loaded: true, hasMoreOlder: true, oldestSeqLoaded: 10, messages: [typed("m10", "thr_1", 10)]
    })
  });
  useAgentChatStore.getState().onMessagesDeleted("thr_1", ["m8"]);
  mockFetch(() => json({ thread: { id: "thr_1" }, messages: [typed("m8", "thr_1", 8), typed("m9", "thr_1", 9)], hasMore: true }));
  await useAgentChatStore.getState().loadOlder(scope);
  const t = useAgentChatStore.getState().threadsByScope.get("manager:thr_1")!;
  expect([t.messages.map((m) => m.id), t.oldestSeqLoaded, t.hasMoreOlder]).toEqual([["m9", "m10"], 8, true]);
});
