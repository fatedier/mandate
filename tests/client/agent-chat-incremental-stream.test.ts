import { afterEach, beforeEach, expect, test } from "bun:test";
import { useAgentChatStore, newThreadState } from "../../src/client/store/agent-chat.js";
import { attachSnapshotSseListeners } from "../../src/client/lib/snapshot-sse-listeners.js";
const original = useAgentChatStore.getState();
beforeEach(() => useAgentChatStore.setState({
  ...original, threadsByScope: new Map(), messageStreams: new Map()
}, true));
afterEach(() => { useAgentChatStore.setState(original, true); });
const state = () => useAgentChatStore.getState();
const patch = (deltaText: string, offset = 0, threadId = "t1", wakeId = "w1") => state().onMessagePatch({ threadId, wakeId, offset, deltaText });
const stream = (threadId = "t1") => state().messageStreams.get(threadId) ?? null;
function load() {
  useAgentChatStore.setState({ threadsByScope: new Map([["manager:t1", { ...newThreadState(), threadId: "t1" }]]) });
}
test("fallback reset, duplicate patch, and missing baseline do not corrupt text", () => {
  load();
  patch("wrong");
  patch("");
  expect(stream()?.totalText).toBe("");
  patch("right");
  patch(" answer", 5);
  patch(" answer", 5);
  expect(stream()?.totalText).toBe("right answer");
  expect(patch("lost", 99)).toBe(false);
  expect(patch("lost", 12, "t1", "other-wake")).toBe(false);
  expect(stream()?.totalText).toBe("right answer");
});

test("EventSource decoding requests resynchronization for a gap and restores from the next snapshot", () => {
  load();
  const source = new EventTarget() as EventSource;
  let reconnects = 0;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection() {}, onReconnect() {}, onStreamDesync: () => { reconnects++; } });
  const emit = (event: string, data: unknown) => source.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
  emit("agentMessagePatch", { threadId: "t1", wakeId: "w1", offset: 8, deltaText: "tail" });
  expect(reconnects).toBe(1);
  emit("agentMessageStreams", { streams: [{ threadId: "t1", wakeId: "w1", totalText: "restored" }] });
  emit("agentMessagePatch", { threadId: "t1", wakeId: "w1", offset: 8, deltaText: " tail" });
  expect(stream()?.totalText).toBe("restored tail");
  source.dispatchEvent(new Event("open"));
  expect(stream()).toBeNull();
});
