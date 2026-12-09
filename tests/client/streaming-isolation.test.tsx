import { Activity, Profiler, act } from "react";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ChatMessageList } from "@/routes/window/chat/ChatMessageList";
import { newThreadState, useAgentChatStore, type AgentMessage, type ThreadState } from "@/store/agent-chat";
import { useWakeRuntimeStore } from "@/store/wake-runtime";
import { WorkingIndicator } from "@/routes/window/chat/WorkingIndicator";
import { slotAnimating } from "../helpers/motion.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle } from "../helpers/mount.js";

const originalChat = useAgentChatStore.getState();

beforeEach(() => {
  useAgentChatStore.setState({
    ...originalChat,
    threadsByScope: new Map(),
    messageStreams: new Map()
  }, true);
  useWakeRuntimeStore.getState().reset();
});

afterEach(() => {
  runCleanups();
  useAgentChatStore.setState(originalChat, true);
  useWakeRuntimeStore.getState().reset();
});

function sampleMessages(threadId: string): AgentMessage[] {
  return [
    {
      id: `${threadId}-u1`,
      threadId,
      seq: 1,
      role: "user",
      source: "user",
      sourceThreadId: null,
      wakeId: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      content: { type: "text", text: "Explain the cache behavior." }
    } as AgentMessage
  ];
}

function makeThread(threadId: string, wakeId: string | null = "w1"): ThreadState {
  return {
    ...newThreadState(),
    threadId,
    loaded: true,
    messages: sampleMessages(threadId),
    oldestSeqLoaded: 1,
    wakePhase: wakeId ? { wakeId, phase: "thinking", startedAt: "2026-12-01T10:00:01.000Z" } : { wakeId: null, phase: "idle" }
  };
}

/** Counts renders of ChatMessageList itself (leaf updates inside
 *  StreamingAssistantMessage / WorkingRow never read thread.wakePhase). */
function trackListReads(thread: ThreadState): { thread: ThreadState; reads: () => number } {
  let count = 0;
  const wakePhase = thread.wakePhase;
  const tracked = { ...thread };
  Object.defineProperty(tracked, "wakePhase", {
    enumerable: true,
    get() {
      count++;
      return wakePhase;
    }
  });
  return { thread: tracked, reads: () => count };
}

test("token deltas after stream start do not re-render ChatMessageList or threadsByScope, while the bubble updates throttled", async () => {
  const threadId = "t-iso-1";
  const { thread: initial, reads } = trackListReads(makeThread(threadId, "w1"));
  useAgentChatStore.setState({
    threadsByScope: new Map([[`manager:${threadId}`, initial]])
  });

  let subtreeCommits = 0;
  const { host } = await mountAsync(
    <Profiler id="list" onRender={() => { subtreeCommits++; }}>
      <ChatMessageList thread={initial} onLoadOlder={async () => {}} onRetryFailed={() => {}} />
    </Profiler>
  );
  await settle();

  // First non-empty token mounts the streaming bubble (1 lifecycle transition).
  await act(async () => {
    useWakeRuntimeStore.getState().touchReplyActivity("w1");
    useAgentChatStore.getState().onMessagePatch({ threadId, wakeId: "w1", offset: 0, deltaText: "First" });
  });
  await settle();
  expect(host.querySelector('[data-slot="streaming-reply"]')?.textContent).toContain("First");
  const readsAfterStart = reads();
  const commitsAfterStart = subtreeCommits;
  const threadsMapRef = useAgentChatStore.getState().threadsByScope;

  // Burst of 30 rapid token deltas + reply-activity touches for the same wake
  // and another background thread: neither ChatMessageList nor threadsByScope moves.
  await act(async () => {
    let offset = 5;
    for (let i = 1; i <= 30; i++) {
      const chunk = ` tok${i}`;
      useWakeRuntimeStore.getState().touchReplyActivity("w1");
      useAgentChatStore.getState().onMessagePatch({ threadId, wakeId: "w1", offset, deltaText: chunk });
      offset += chunk.length;
      useWakeRuntimeStore.getState().touchReplyActivity("w-bg");
      useAgentChatStore.getState().onMessagePatch({
        threadId: "t-background",
        wakeId: "w-bg",
        offset: i === 1 ? 0 : (i - 1) * 2,
        deltaText: "bg"
      });
    }
  });
  // Wait for the trailing 80ms throttle window in StreamingAssistantMessage.
  await settle(120);

  expect(reads()).toBe(readsAfterStart);
  expect(subtreeCommits - commitsAfterStart).toBeLessThanOrEqual(4);
  expect(useAgentChatStore.getState().threadsByScope).toBe(threadsMapRef);
  expect(host.querySelector('[data-slot="streaming-reply"]')?.textContent).toContain("tok30");
  // Working indicator stepped aside while streaming moved, without re-rendering ChatMessageList.
  expect(host.querySelector('[data-slot="working-indicator"]')?.getAttribute("data-state")).toBe("aside");
});

test("streaming bubble pins a following scroller when throttled text lands without re-rendering the list", async () => {
  const threadId = "t-iso-scroll";
  const { thread: initial, reads } = trackListReads(makeThread(threadId, "w1"));
  const { host } = await mountAsync(
    <ChatMessageList thread={initial} onLoadOlder={async () => {}} onRetryFailed={() => {}} />
  );
  await settle();

  const scroller = host.querySelector('[data-slot="transcript-column"]')?.parentElement as HTMLElement;
  let contentHeight = 400;
  Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 300 });
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => contentHeight });
  scroller.scrollTop = 100;

  await act(async () => {
    useAgentChatStore.getState().onMessagePatch({ threadId, wakeId: "w1", offset: 0, deltaText: "Line 1" });
  });
  await settle();
  const readsAfterStart = reads();

  // Content grows during the next throttled chunk; notifyGrowth pins synchronously.
  contentHeight = 650;
  await act(async () => {
    useAgentChatStore.getState().onMessagePatch({ threadId, wakeId: "w1", offset: 6, deltaText: "\nLine 2\nLine 3" });
  });
  await settle(120);

  expect(reads()).toBe(readsAfterStart);
  expect(scroller.scrollTop).toBe(650);
});

test("cancelWake hides the active stream without dropping its patch baseline for in-flight deltas", async () => {
  const scope = { type: "manager" as const, threadId: "t-cancel" };
  const initial = makeThread("t-cancel", "w-cancel");
  useAgentChatStore.setState({
    threadsByScope: new Map([["manager:t-cancel", initial]]),
    messageStreams: new Map([["t-cancel", { wakeId: "w-cancel", totalText: "Halfway" }]])
  });
  const { host } = await mountAsync(
    <ChatMessageList thread={initial} onLoadOlder={async () => {}} onRetryFailed={() => {}} />
  );
  await settle();
  expect(host.querySelector('[data-slot="streaming-reply"]')?.textContent).toContain("Halfway");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
  try {
    await act(async () => {
      await useAgentChatStore.getState().cancelWake(scope);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  await settle();
  expect(host.querySelector('[data-slot="streaming-reply"]') === null).toBe(true);
  expect(useAgentChatStore.getState().threadsByScope.get("manager:t-cancel")?.wakePhase.phase).toBe("idle");

  // In-flight nonzero-offset delta still validates against the preserved baseline
  // (no SSE desync) and keeps the cancelled bubble hidden until wake finish.
  let accepted = false;
  await act(async () => {
    accepted = useAgentChatStore.getState().onMessagePatch({
      threadId: "t-cancel",
      wakeId: "w-cancel",
      offset: 7,
      deltaText: " flushed"
    });
  });
  await settle();
  expect(accepted).toBe(true);
  expect(host.querySelector('[data-slot="streaming-reply"]') === null).toBe(true);
  expect(useAgentChatStore.getState().messageStreams.get("t-cancel")).toEqual({
    wakeId: "w-cancel",
    totalText: "Halfway flushed",
    hidden: true
  });

  await act(async () => {
    useAgentChatStore.getState().onWakeFinished("t-cancel", "w-cancel");
  });
  expect(useAgentChatStore.getState().messageStreams.has("t-cancel")).toBe(false);
});

test("failed cancelWake restores stream visibility while keeping accumulated text", async () => {
  const scope = { type: "manager" as const, threadId: "t-cancel-fail" };
  const initial = makeThread("t-cancel-fail", "w-cf");
  useAgentChatStore.setState({
    threadsByScope: new Map([["manager:t-cancel-fail", initial]]),
    messageStreams: new Map([["t-cancel-fail", { wakeId: "w-cf", totalText: "Still" }]])
  });
  const { host } = await mountAsync(
    <ChatMessageList thread={initial} onLoadOlder={async () => {}} onRetryFailed={() => {}} />
  );
  await settle();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
  try {
    await act(async () => {
      await useAgentChatStore.getState().cancelWake(scope);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  await act(async () => {
    useAgentChatStore.getState().onMessagePatch({
      threadId: "t-cancel-fail",
      wakeId: "w-cf",
      offset: 5,
      deltaText: " running"
    });
  });
  await settle(120);
  expect(host.querySelector('[data-slot="streaming-reply"]')?.textContent).toContain("Still running");
  expect(useAgentChatStore.getState().messageStreams.get("t-cancel-fail")).toEqual({
    wakeId: "w-cf",
    totalText: "Still running"
  });
});

test("restoring a kept Activity page recovers streaming text whose trailing throttle timer was cancelled", async () => {
  const threadId = "t-activity";
  const initial = makeThread(threadId, "w-act");
  useAgentChatStore.setState({
    threadsByScope: new Map([[`manager:${threadId}`, initial]]),
    messageStreams: new Map([[threadId, { wakeId: "w-act", totalText: "one" }]])
  });
  const renderMode = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <ChatMessageList thread={initial} onLoadOlder={async () => {}} onRetryFailed={() => {}} />
    </Activity>
  );
  const view = await mountAsync(renderMode("visible"));
  await settle();
  expect(view.host.querySelector('[data-slot="streaming-reply"]')?.textContent).toContain("one");

  // Leading-edge delta commits "one two"; immediately following delta queues the 80ms trailing timer.
  await act(async () => {
    useAgentChatStore.getState().onMessagePatch({ threadId, wakeId: "w-act", offset: 3, deltaText: " two" });
    useAgentChatStore.getState().onMessagePatch({ threadId, wakeId: "w-act", offset: 7, deltaText: " three" });
  });
  // Hide the Activity before the trailing timer fires, tearing down the effect while keeping state.
  await act(async () => {
    view.rerender(renderMode("hidden"));
  });
  await settle(120);

  // Restore visibility without any new delta: the bubble must catch up to "one two three".
  await act(async () => {
    view.rerender(renderMode("visible"));
  });
  await settle(120);
  expect(view.host.querySelector('[data-slot="streaming-reply"]')?.textContent).toContain("one two three");
});

test("WorkingIndicator keeps data-state=aside during its exit fade even after reply activity is cleared", async () => {
  slotAnimating("shown", (el) => (el.className.includes("animate-out") ? "exit" : "none"));
  useWakeRuntimeStore.setState({ replyActivityByWake: new Map([["w-exit", Date.now()]]) });
  const view = await mountAsync(
    <WorkingIndicator line={{ verb: "Working", since: "2026-12-01T10:00:00.000Z" }} replyingWakeId="w-exit" />
  );
  await settle();
  expect(view.host.querySelector('[data-slot="working-indicator"]')?.getAttribute("data-state")).toBe("aside");

  // Turn ends: line becomes null (starts exit fade) and wake finish clears reply activity.
  await act(async () => {
    view.rerender(<WorkingIndicator line={null} replyingWakeId={null} />);
    useWakeRuntimeStore.getState().clearReplyActivity("w-exit");
  });
  await settle();
  expect(view.host.querySelector('[data-slot="working-indicator"]')?.getAttribute("data-state")).toBe("aside");
});
