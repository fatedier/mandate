import { afterEach, describe, expect, test } from "bun:test";
import { toast } from "sonner";
import { SSE_EVENTS, SSE_HEARTBEAT_EVENT } from "../src/shared/api-contracts.js";
import { attachSnapshotSseListeners } from "../src/client/lib/snapshot-sse-listeners.js";
import { useSnapshotStore } from "../src/client/store/snapshot.js";
import { useAgentChatStore } from "../src/client/store/agent-chat.js";
import { useWakeRuntimeStore } from "../src/client/store/wake-runtime.js";
import { useAgentPageStore } from "../src/client/store/agent-page.js";
import { onCleanup } from "./helpers/cleanup.js";
function dispatchJson(source: EventTarget, type: string, data: unknown): void {
  source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
}

test("transport activity includes heartbeats and unhandled events but excludes native errors and stale sources", () => {
  const source = new EventTarget() as EventSource;
  let cancelled = false;
  const activity: Array<number | undefined> = [];
  attachSnapshotSseListeners(source, {
    cancelled: () => cancelled, setConnection() {}, onReconnect() {},
    onActivity: (interval) => activity.push(interval)
  });
  source.dispatchEvent(new Event("open"));
  dispatchJson(source, SSE_HEARTBEAT_EVENT, { intervalMs: 60000 });
  dispatchJson(source, SSE_EVENTS.projectReordered, { ids: [] });
  dispatchJson(source, SSE_EVENTS.error, { message: "polling failed" });
  source.dispatchEvent(new Event("error"));
  expect(activity).toStrictEqual([undefined, 60000, undefined, undefined]);

  const count = activity.length;
  cancelled = true;
  source.dispatchEvent(new Event("open"));
  dispatchJson(source, SSE_HEARTBEAT_EVENT, { intervalMs: 15000 });
  dispatchJson(source, SSE_EVENTS.projectReordered, { ids: [] });
  expect(activity).toHaveLength(count);
  useSnapshotStore.getState().clearBanner();
});

test("a task record rewritten over SSE reaches the page's record rows as mandate:worker-record-updated", () => {
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  const seen: unknown[] = [];
  const listener = (event: Event) => { seen.push((event as CustomEvent).detail); };
  window.addEventListener("mandate:worker-record-updated", listener);
  try {
    dispatchJson(source, SSE_EVENTS.workerRecordUpdated, { workerId: "f-1" });
    expect(seen).toStrictEqual([{ workerId: "f-1" }]);
  } finally {
    window.removeEventListener("mandate:worker-record-updated", listener);
  }
});

// A worker restored, or moved to another thread, changes which canvases are a
// thread's: the Workers tabs that list them read them again.
test("a worker restored or moved over SSE reaches the page as mandate:thread-workers-changed", () => {
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  let heard = 0;
  const listener = () => { heard += 1; };
  window.addEventListener("mandate:thread-workers-changed", listener);
  try {
    dispatchJson(source, SSE_EVENTS.workerOwnerChanged, { id: "f-1", ownerThreadId: "thr_b" });
    expect(heard).toBe(1);
    dispatchJson(source, SSE_EVENTS.workerRestored, { id: "f-2", projectId: "p-1", name: "rollback drill", ownerThreadId: "thr_b" });
    expect(heard).toBe(2);
  } finally {
    window.removeEventListener("mandate:thread-workers-changed", listener);
  }
});

// A compaction asked for by hand fails about a minute after the command, when
// its reader may be typing or on another tab: it is told as a toast. One at a
// turn's gate surfaces through the failed turn and says nothing here.
test("a failed compaction is told when a person asked for it, and only then", () => {
  const shown: string[] = [];
  const original = toast.error;
  toast.error = ((message: unknown) => { shown.push(String(message)); return 0; }) as typeof toast.error;
  onCleanup(() => { toast.error = original; });
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });

  dispatchJson(source, SSE_EVENTS.agentCompressionFailed, { threadId: "thr_a", compressionId: "c1", errorMessage: "upstream overloaded", reason: "before_model_call" });
  dispatchJson(source, SSE_EVENTS.agentCompressionFailed, { threadId: "thr_a", compressionId: "c2", errorMessage: "upstream overloaded", reason: "manual" });
  expect(shown).toStrictEqual(["Couldn't compact: upstream overloaded"]);
});

// What the working line reads per wake: the heading its reasoning reached and
// when its reply last moved.
describe("per-wake marks", () => {
  afterEach(() => {
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
    useWakeRuntimeStore.getState().reset();
  });

  const at = "2026-10-01T09:00:00.000Z";

  /** A source with the listeners on it, and a way to send it an event. */
  function listening() {
    const source = new EventTarget() as EventSource;
    attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
    return { source, send: (event: string, data: unknown) => dispatchJson(source, event, data) };
  }

  test("over SSE: a step's own message ends its heading, so the gap before the next step says Working", () => {
    const { send } = listening();
    const message = (id: string, role: string, wakeId: string | null) =>
      ({ id, threadId: "t1", seq: 2, role, source: role === "assistant" ? "agent" : "user", sourceThreadId: null, wakeId, createdAt: at, content: { type: "text", text: "x" } });
    send("agentReasoningHeading", { threadId: "t1", wakeId: "w1", heading: "Checking the changelog format" });
    send("agentReasoningHeading", { threadId: "t1", wakeId: "w2", heading: "Gathering merged changes" });
    // Not this step's end: a person's message, another wake's step.
    send("agentMessageAppended", { threadId: "t1", message: message("m2", "user", null) });
    send("agentMessageAppended", { threadId: "t1", message: message("m3", "assistant", "w2") });
    expect([useWakeRuntimeStore.getState().headingByWake.get("w1"), useWakeRuntimeStore.getState().headingByWake.has("w2")]).toEqual(["Checking the changelog format", false]);
    // This wake's step ends.
    send("agentMessageAppended", { threadId: "t1", message: message("m4", "assistant", "w1") });
    expect(useWakeRuntimeStore.getState().headingByWake.has("w1")).toBe(false);
  });
});

// Personal agent's page: its own events, and the events that change its built-in data.
test("the page's events reach its store; the events that change its built-ins ask for them again", () => {
  const source = new EventTarget() as EventSource;
  const store = useAgentPageStore.getState();
  const applied: unknown[] = [];
  const kinds: string[] = [];
  useAgentPageStore.setState({
    applyState: (state) => { applied.push(["state", state]); },
    applySource: (event) => { applied.push(["source", event]); },
    onEvent: (kind) => { kinds.push(kind); }
  });
  try {
    attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
    const state = { latest: null, write: null };
    dispatchJson(source, SSE_EVENTS.agentPageUpdated, { state });
    dispatchJson(source, SSE_EVENTS.agentPageSourceChanged, { name: "prom", source: null, data: null });
    dispatchJson(source, SSE_EVENTS.agentPageAnswer, { answer: { id: "pga_1", value: 1, at: "x", read: false } });
    expect(applied).toStrictEqual([["state", state], ["source", { name: "prom", source: null, data: null }]]);
    dispatchJson(source, SSE_EVENTS.personalAgentUpdated, { agent: { threadId: "thr_g", name: "", named: false, unread: false, voiceConfigured: false, lastVisibleSeq: 0, questions: [] } });
    dispatchJson(source, SSE_EVENTS.canvasUpdated, { canvasId: "c-1", workerId: null });
    dispatchJson(source, SSE_EVENTS.managerThreadDeleted, { threadId: "thr_x" });
    // A worker archived with no work item event: the worker lists change too.
    dispatchJson(source, SSE_EVENTS.workerArchived, { id: "wkr_x", projectId: "proj_x" });
    // A project archived takes its workers: no event of theirs.
    dispatchJson(source, SSE_EVENTS.projectArchived, { id: "proj_x" });
    expect(kinds).toStrictEqual(["answers", "questions", "canvases", "work", "work", "work"]);
  } finally {
    useAgentPageStore.setState({ applyState: store.applyState, applySource: store.applySource, onEvent: store.onEvent });
  }
});
