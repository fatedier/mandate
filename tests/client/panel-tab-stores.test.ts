import { afterEach, expect, test } from "bun:test";
import { filePathOfTab, fileTabId, orderedIds } from "@/lib/panel-tabs";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useReplyTabsStore } from "@/store/reply-tabs";
import { useThreadTabsStore } from "@/store/thread-tabs";
import type { ReplyTabDto } from "@shared/api-contracts";

// The right panel's tabs: a thread's (Workers first, then workers and
// canvases) and the personal agent's (Page first, then canvases). A canvas is a tab
// as a worker is, remembered with it.

afterEach(() => {
  localStorage.removeItem("mandate.worker-panel.v3");
  localStorage.removeItem("mandate.agent-page.v1");
  useWorkerPanelStore.setState({ byThread: {}, maximized: null, narrow: false, narrowView: "chat" });
  useAgentPageUi.setState({ open: true, maximized: false, ratio: 0.5, narrow: false, narrowView: "chat", tabs: [], active: "page", fileLines: {}, history: false, recent: [], order: undefined, orderAt: undefined, threadSeen: undefined });
  useReplyTabsStore.setState({ byThread: new Map(), latest: new Map(), applied: new Map() });
  useThreadTabsStore.setState({ tabs: null, latest: 0, applied: 0 });
});

const replyTab = (id: string, threadId: string): ReplyTabDto => ({
  id, threadId, messageId: `msg_${id}`, text: "Done.", repliedAt: "2026-10-20T10:05:00.000Z", createdAt: "2026-10-20T10:06:00.000Z"
});

// A server's tab in sight that goes (closed here, or on another device) is
// told to the panel with the tab before it in the row; the panel goes back
// to the tab shown before it instead, while it can.
test("a shown server tab that goes opens the tab shown before it, else the tab before it in the row", () => {
  const agent = useAgentPageUi.getState();
  const active = () => useAgentPageUi.getState().active;
  agent.openCanvas("cnv_a");
  agent.openHistory();
  agent.openReply("reply:rtab_1");
  agent.tabGone("reply:rtab_1", "canvas:cnv_a");
  expect(active()).toBe("history");
  // Nothing shown before it is left: the tab before it in the row.
  useAgentPageUi.setState({ history: false, tabs: [], active: "reply:rtab_2", recent: [] });
  agent.tabGone("reply:rtab_2", "thread:thr_ci");
  expect(active()).toBe("thread:thr_ci");
  // Told late, after another tab was chosen: nothing changes.
  agent.tabGone("reply:rtab_2", "page");
  expect(active()).toBe("thread:thr_ci");

  const panel = useWorkerPanelStore.getState();
  const shown = () => useWorkerPanelStore.getState().get("thr_a").active;
  panel.openWorker("thr_a", "w1");
  panel.openWorker("thr_a", "w2");
  panel.setActive("thr_a", "w1");
  panel.openReply("thr_a", "reply:rtab_3");
  panel.tabGone("thr_a", "reply:rtab_3", "w2");
  expect(shown()).toBe("w1");
  panel.tabGone("thr_a", "reply:rtab_3", "w2");
  expect(shown()).toBe("w1");
});

// A worker's tab remembered under a name the panel no longer has (the
// Canvases tab was "reports") opens on the worker's default instead.
test("a remembered worker tab the panel no longer has is left behind on load", async () => {
  localStorage.setItem("mandate.worker-panel.v3", JSON.stringify({
    state: { byThread: { thr_a: { open: true, tabs: ["w1", "w2"], active: "w1", workerTab: { w1: "reports", w2: "canvases", w3: 7 } } } },
    version: 0
  }));
  await useWorkerPanelStore.persist.rehydrate();
  expect(useWorkerPanelStore.getState().get("thr_a").workerTab).toStrictEqual({ w2: "canvases" });
});

test("a file opens as a tab once, by its path; opened again it moves to the new lines; closing it forgets them", () => {
  expect([fileTabId("/tmp/a.md"), filePathOfTab("file:/tmp/a.md"), filePathOfTab("canvas:cnv_x"), filePathOfTab("file:")]).toEqual(["file:/tmp/a.md", "/tmp/a.md", null, null]);
  const panel = useWorkerPanelStore.getState();
  panel.openWorker("thr_a", "w1");
  panel.openFile("thr_a", { path: "/tmp/expiry.ts", line: 42 });
  panel.setActive("thr_a", "w1");
  panel.openFile("thr_a", { path: "/tmp/expiry.ts", line: 50, end: 60 });
  expect(useWorkerPanelStore.getState().get("thr_a")).toMatchObject({
    tabs: ["w1", "file:/tmp/expiry.ts"], active: "file:/tmp/expiry.ts", fileLines: { "file:/tmp/expiry.ts": { line: 50, end: 60, opened: 2 } }
  });
  panel.openFile("thr_a", { path: "/tmp/expiry.ts" });
  expect(useWorkerPanelStore.getState().get("thr_a").fileLines).toEqual({ "file:/tmp/expiry.ts": { opened: 3 } });
  panel.closeTab("thr_a", "file:/tmp/expiry.ts");
  expect(useWorkerPanelStore.getState().get("thr_a")).toMatchObject({ tabs: ["w1"], fileLines: {} });

  const agent = useAgentPageUi.getState();
  agent.setNarrow(true);
  agent.openFile({ path: "/tmp/report.md", line: 3 });
  agent.openFile({ path: "/tmp/report.md", line: 9 });
  expect(useAgentPageUi.getState()).toMatchObject({ tabs: ["file:/tmp/report.md"], active: "file:/tmp/report.md", narrowView: "side", fileLines: { "file:/tmp/report.md": { line: 9, opened: 2 } } });
  agent.closeTab("file:/tmp/report.md");
  expect(useAgentPageUi.getState()).toMatchObject({ tabs: [], active: "page", fileLines: {} });
});

test("The personal agent's file tabs and their lines are remembered across a reload", async () => {
  useAgentPageUi.getState().openFile({ path: "/tmp/report.md", line: 3 });
  const saved = localStorage.getItem("mandate.agent-page.v1");
  useAgentPageUi.setState({ tabs: [], active: "page", fileLines: {} });
  localStorage.setItem("mandate.agent-page.v1", saved!);
  await useAgentPageUi.persist.rehydrate();
  expect(useAgentPageUi.getState()).toMatchObject({ tabs: ["file:/tmp/report.md"], active: "file:/tmp/report.md", fileLines: { "file:/tmp/report.md": { line: 3, opened: 1 } } });
});

test("a tab closed and opened again later, not by Reopen, comes last in an ordered row", () => {
  useWorkerPanelStore.setState({ byThread: { thr_a: { open: true, tabs: ["w1", "canvas:cnv_c"], active: "w1", workerTab: {}, order: ["canvas:cnv_c", "w1"] } } });
  useWorkerPanelStore.getState().closeTab("thr_a", "canvas:cnv_c");
  useWorkerPanelStore.getState().openCanvas("thr_a", "cnv_c");
  const thread = useWorkerPanelStore.getState().get("thr_a");
  expect(orderedIds(thread.tabs, thread.order)).toEqual(["w1", "canvas:cnv_c"]);

  useAgentPageUi.setState({ tabs: ["tasks", "canvas:cnv_c"], active: "page", history: true, order: ["history", "canvas:cnv_c", "tasks"] });
  useAgentPageUi.getState().closeTab("canvas:cnv_c");
  useAgentPageUi.getState().closeHistory();
  useAgentPageUi.getState().openCanvas("cnv_c");
  useAgentPageUi.getState().openHistory();
  // Drawn: History, Tasks, then the canvas, before the order; the order puts Tasks first.
  expect(orderedIds(["history", "tasks", "canvas:cnv_c"], useAgentPageUi.getState().order)).toEqual(["tasks", "history", "canvas:cnv_c"]);
});

// A close that does not come through the panel's row (a canvas deleted, a
// task deleted) reads the order too: it lists every tab once there is one.
test("in an ordered panel a close from elsewhere opens its left neighbour by the order, a server tab's", () => {
  useReplyTabsStore.setState({ byThread: new Map([["thr_a", [replyTab("r1", "thr_a")]]]), latest: new Map(), applied: new Map() });
  useWorkerPanelStore.setState({ byThread: { thr_a: { open: true, tabs: ["w1", "w2"], active: "w2", workerTab: {}, order: ["w1", "reply:r1", "w2"] } } });
  useWorkerPanelStore.getState().closeTab("thr_a", "w2");
  expect(useWorkerPanelStore.getState().get("thr_a").active).toBe("reply:r1");

  useThreadTabsStore.setState({ tabs: [{ threadId: "thr_x", createdAt: "2026-10-20T10:06:00.000Z" }], latest: 1, applied: 1 });
  useAgentPageUi.setState({ tabs: ["tasks", "canvas:cnv_a"], active: "canvas:cnv_a", recent: [], order: ["tasks", "thread:thr_x", "canvas:cnv_a"] });
  useAgentPageUi.getState().closeTab("canvas:cnv_a");
  expect(useAgentPageUi.getState().active).toBe("thread:thr_x");
});

test("a thread tab made again while this browser was shut is told by the first list after it opens", async () => {
  localStorage.setItem("mandate.agent-page.v1", JSON.stringify({ state: {
    open: true, ratio: 0.5, tabs: ["notes"], active: "page", order: ["thread:thr_x", "notes"], threadSeen: { "thread:thr_x": "2026-10-20T10:06:00.000Z" }
  }, version: 0 }));
  await useAgentPageUi.persist.rehydrate();
  // The first list since the browser opened (none before it).
  useThreadTabsStore.setState({ tabs: [{ threadId: "thr_x", createdAt: "2026-10-22T09:00:00.000Z" }], latest: 1, applied: 1 });
  expect(useAgentPageUi.getState().order).toEqual(["notes"]);
});

test("opening a canvas before any drag places it at the far right after existing reply and thread tabs", () => {
  // Personal agent panel: Page, Tasks, Thread, Reply -> opening a Canvas appends at the far right.
  useThreadTabsStore.setState({ tabs: [{ threadId: "thr_1", createdAt: "2026-10-20T10:05:00.000Z" }], latest: 1, applied: 1 });
  useReplyTabsStore.setState({ byThread: new Map([["thr_personal", [replyTab("r1", "thr_personal")]]]), latest: new Map(), applied: new Map() });
  useAgentPageUi.setState({ tabs: ["tasks"], active: "tasks", order: undefined });
  useAgentPageUi.getState().openCanvas("cnv_right");
  const agentState = useAgentPageUi.getState();
  expect(orderedIds(["tasks", "thread:thr_1", "canvas:cnv_right", "reply:r1"], agentState.order)).toEqual([
    "tasks",
    "thread:thr_1",
    "reply:r1",
    "canvas:cnv_right"
  ]);

  // Thread worker panel: Workers, Tasks, Reply -> opening a Canvas appends at the far right.
  useReplyTabsStore.setState({ byThread: new Map([["thr_a", [replyTab("r2", "thr_a")]]]), latest: new Map(), applied: new Map() });
  useWorkerPanelStore.setState({ byThread: { thr_a: { open: true, tabs: [], active: "workers", workerTab: {} } } });
  useWorkerPanelStore.getState().openCanvas("thr_a", "cnv_thread_right");
  const workerState = useWorkerPanelStore.getState().get("thr_a");
  expect(orderedIds([...workerState.tabs, "reply:r2"], workerState.order)).toEqual([
    "reply:r2",
    "canvas:cnv_thread_right"
  ]);
});
