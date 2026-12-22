import { afterEach, expect, test } from "bun:test";
import { newThreadState, useAgentChatStore, type ThreadState } from "../../src/client/store/agent-chat.js";
import type { AgentPendingMonitorDto } from "../../src/shared/api/agents.js";
import { mockFetch } from "../helpers/fetch.js";

// What a thread's agent is still waiting on: every read of the
// thread carries the set, and agentMonitorsChanged sends it whenever it
// changes. Both carry one revision (the server's boot, then a count of
// changes), so the later wins, across a restart too.

afterEach(() => {
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const SCOPE = { type: "worker" as const, workerId: "monitors-f" };
const KEY = "worker:monitors-f";
const PANE_MONITOR: AgentPendingMonitorDto = {
  kind: "pane", id: "mon_pane_1", windowKey: "md-project-1:pr_48", paneId: "%103", paneName: null, stableMs: 45_000,
  timeoutAt: "2026-10-08T13:21:00.000Z", note: "read the review", createdAt: "2026-10-08T12:51:00.000Z"
};
const monitors = () => useAgentChatStore.getState().threadsByScope.get(KEY)!.monitors;

function seedThread(patch: Partial<ThreadState>) {
  useAgentChatStore.setState({ threadsByScope: new Map([[KEY, { ...newThreadState(), threadId: "t1", ...patch }]]) });
}

test("an agentMonitorsChanged event reaches the thread's set", async () => {
  const { attachSnapshotSseListeners } = await import("@/lib/snapshot-sse-listeners");
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  seedThread({ loaded: true, monitors: [], monitorsRevision: null });
  source.dispatchEvent(new MessageEvent("agentMonitorsChanged", { data: JSON.stringify({ threadId: "t1", monitors: [PANE_MONITOR], revision: { boot: 1, seq: 7 } }) }));
  expect(monitors()).toEqual([PANE_MONITOR]);
});

// The same worker's first wake can arrive while the page's first read is on
// its way, made before the thread existed (thread null): the wake still
// binds it, and the page reads it once that read lands.
test("a worker's first wake during the page's first read binds its thread, and the thread is read after", async () => {
  let answerFirst!: () => void;
  const held = new Promise<void>((resolve) => { answerFirst = resolve; });
  const calls = mockFetch(async (_call, index) => {
    if (index === 0) {
      await held;
      return Response.json({ thread: null, messages: [], hasMore: false, monitors: [], monitorsRevision: { boot: 1, seq: 2 } });
    }
    return Response.json({ thread: { id: "t-new" }, messages: [], hasMore: false, monitors: [PANE_MONITOR], monitorsRevision: { boot: 1, seq: 3 } });
  });
  const load = useAgentChatStore.getState().ensureThreadLoaded(SCOPE);
  useAgentChatStore.getState().onWakeStarted("t-new", "w1", "user", "2026-10-08T12:50:00.000Z", "worker", "monitors-f");
  answerFirst();
  await load;
  await Bun.sleep(5);
  const thread = useAgentChatStore.getState().threadsByScope.get(KEY)!;
  expect(thread.threadId).toBe("t-new");
  expect(thread.loaded).toBe(true);
  expect(thread.wakePhase.phase).toBe("thinking");
  expect(monitors()).toEqual([PANE_MONITOR]);
  // The read that found nothing, its first page, then the read on from that
  // page's top.
  expect(calls.map((call) => new URL(call.url, "http://x").search)).toStrictEqual(["?limit=50", "?limit=50", "?since=0"]);
  useAgentChatStore.getState().onMonitorsChanged("t-new", [], { boot: 1, seq: 4 });
  expect(monitors()).toEqual([]);
});

// A worker whose first wake came while the page's event stream was down:
// nothing replays it, so a reconnect reads the worker's conversation again.
test("a reconnect reads a worker that had no thread again, binding the thread its first wake started while the stream was down", async () => {
  seedThread({ threadId: null, loaded: true });
  const calls = mockFetch(() => Response.json({ thread: { id: "t-new" }, messages: [], hasMore: false, monitors: [PANE_MONITOR], monitorsRevision: { boot: 1, seq: 3 } }));
  await useAgentChatStore.getState().refetchIncrementalForOpenScopes();
  await Bun.sleep(5);
  expect(useAgentChatStore.getState().threadsByScope.get(KEY)!.threadId).toBe("t-new");
  expect(monitors()).toEqual([PANE_MONITOR]);
  // Its first page, then the read on from that page's top.
  expect(calls.map((call) => new URL(call.url, "http://x").search)).toStrictEqual(["?limit=50", "?since=0"]);
  useAgentChatStore.getState().onMonitorsChanged("t-new", [], { boot: 1, seq: 4 });
  expect(monitors()).toEqual([]);
});
