import { afterEach, expect, test } from "bun:test";
import { SSE_EVENTS, type ThreadTabDto } from "../../src/shared/api-contracts.js";
import { useThreadTabsStore } from "../../src/client/store/thread-tabs.js";
import { attachSnapshotSseListeners } from "../../src/client/lib/snapshot-sse-listeners.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { runCleanups } from "../helpers/cleanup.js";
import { settleRounds } from "../helpers/mount.js";

// The threads opened beside the personal agent, as the server keeps them: read when
// first asked about, after every change the server reports, after a deleted
// thread and after a reconnect; an answer older than the one shown never
// replaces it.

afterEach(() => {
  runCleanups();
  useThreadTabsStore.setState({ tabs: null, latest: 0, applied: 0 });
});

const tab = (threadId: string): ThreadTabDto => ({ threadId, createdAt: "2026-11-03T12:00:00.000Z" });

/** The server's thread tabs: GET lists, POST adds, DELETE removes. */
function serve(initial: string[] = []) {
  let tabs = initial.map(tab);
  return mockFetch((call) => {
    const parts = new URL(call.url, "http://x").pathname.split("/");
    if (call.method === "POST") {
      const { threadId } = JSON.parse(String(call.init?.body)) as { threadId: string };
      if (threadId === "thr_worker") return jsonResponse({ error: "thread not found" }, 404);
      if (!tabs.some((t) => t.threadId === threadId)) tabs = [...tabs, tab(threadId)];
    }
    if (call.method === "DELETE") tabs = tabs.filter((t) => t.threadId !== decodeURIComponent(parts[5]!));
    return jsonResponse({ tabs });
  });
}

const gets = (calls: FetchCall[]) => calls.filter((c) => c.method === "GET").length;
test("the stream's threadTabsChanged, a deleted thread and a reconnect each read the tabs again", async () => {
  const calls = serve(["thr_release"]);
  await useThreadTabsStore.getState().load();
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection: () => {}, onReconnect: () => {} });
  source.dispatchEvent(new MessageEvent(SSE_EVENTS.threadTabsChanged, { data: JSON.stringify({}) }));
  await settleRounds();
  expect(gets(calls)).toBe(2);
  source.dispatchEvent(new MessageEvent(SSE_EVENTS.managerThreadDeleted, { data: JSON.stringify({ threadId: "thr_release" }) }));
  await settleRounds();
  expect(gets(calls)).toBe(3);
  source.dispatchEvent(new Event("open"));
  await settleRounds();
  expect(gets(calls)).toBe(4);
});
