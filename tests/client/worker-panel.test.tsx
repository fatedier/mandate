import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { ThreadPage } from "@/routes/threads/ThreadPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useAgentChatStore } from "@/store/agent-chat";
import { useProjectsStore, type Project } from "@/store/projects";
import { useWorkItemsStore } from "@/store/work-items";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { useCommandsStore } from "@/store/commands";
import type { WorkItemDto } from "@shared/api/work-items";
import { emptyPlan, type WorkerPlanDto } from "@shared/api/plans";
import { workerReportMetadata } from "@shared/worker-report";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mockFetch, withFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleRounds, settleUntil, type Mounted } from "../helpers/mount.js";
import { clientWorker, clientProject, managerThreadDto } from "../helpers/client-builders.js";
import { reducedMotion } from "../helpers/motion.js";
import { resetCanvasTitles } from "@/store/canvas-titles";
import { useReplyTabsStore } from "@/store/reply-tabs";
import type { ReplyTabDto } from "@shared/api-contracts";
import { useClosedTabsStore } from "@/store/closed-tabs";

// The layout at once: how the side moves is split-row.test.tsx's.
beforeEach(() => { reducedMotion(); });

const at = "2026-09-27T00:00:00.000Z";
let view: Mounted | null = null;
let pathname = "";
let search = "";

afterEach(() => {
  // Unmount before the stores the thread page reads are reset under it.
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false });
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
    useProjectsStore.getState().setProjectsState([]);
    useWorkItemsStore.setState({ items: new Map() });
    useWorkerPlansStore.setState({ plans: new Map() });
    useWorkerPanelStore.setState({ byThread: {}, maximized: null, narrow: false, narrowView: "chat" });
    useCommandsStore.setState({ byScope: new Map(), noticeByScope: new Map() });
    useClosedTabsStore.setState({ byPanel: {} });
  });
});

const thread = managerThreadDto("thr_a", { title: "project-1 3.21 release", lastVisibleSeq: 1, seenSeq: 1 });

const project = clientProject("p1", {
  // w3 reported here once, and has since moved to another thread.
  workers: [clientWorker("w1"), clientWorker("w2"), { ...clientWorker("w3"), ownerThreadId: "thr_b" }]
});
const item = (workerId: string): WorkItemDto => ({
  id: `wi-${workerId}`, workerId, projectId: "p1", title: workerId,
  lastActivityAt: at, createdAt: at, updatedAt: at, failedAt: null, failedMessage: null, failedKind: null
});
const donePlan: WorkerPlanDto = {
  ...emptyPlan("w2"),
  steps: [{ id: 1, title: "Tag v3.21", status: "done", note: "pushed", createdAt: at, startedAt: at, blockedAt: null, completedAt: at, updatedAt: at }],
  updatedAt: at
};
/** w1 asks: a question in its plan, and no flag. */
const askingPlan: WorkerPlanDto = { ...emptyPlan("w1"), openQuestions: ["Keep the old flag as an alias?"], updatedAt: at };
const report = {
  id: "m1", threadId: "thr_a", seq: 1, role: "user", source: "worker-report", sourceThreadId: null, wakeId: null, createdAt: at,
  content: {
    type: "text", text: "[Worker report] w2 (w2, project project-1): done — Tagged.",
    metadata: workerReportMetadata({ workerId: "w2", workerName: "w2", projectId: "p1", projectName: "project-1", key: "done", line: "Tagged." })
  }
};

function Where() {
  const location = useLocation();
  pathname = location.pathname;
  search = location.search;
  return null;
}

/** Canvases the server has, by id; their document reads, in order. */
const canvasDocs = new Map<string, Record<string, unknown>>();
const canvasReads: string[] = [];
const canvasDoc = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, title, kind: "report", html: `<p>${title}</p>`, contentRevision: 1,
  scope: "manager", scopeId: null, projectId: null, projectName: null, projectSlug: null,
  workerId: null, workerName: null, workerSlug: null, threadId: "thr_a",
  createdAt: at, updatedAt: "2026-09-27T09:16:00.000Z", ...extra
});
afterEach(() => { canvasDocs.clear(); canvasReads.length = 0; resetCanvasTitles(); });

/** The replies the server keeps open in thr_a's panel. */
let replyTabsServed: ReplyTabDto[] = [];
/** The panel's reply list held unanswered (a page just loaded). */
let replyTabsHeld = false;
const replyTab = (id: string, messageId: string, text: string): ReplyTabDto => ({
  id, threadId: "thr_a", messageId, text, repliedAt: at, createdAt: at
});
afterEach(() => {
  replyTabsServed = [];
  replyTabsHeld = false;
  useReplyTabsStore.setState({ byThread: new Map(), latest: new Map(), applied: new Map() });
});

async function render(url = "/threads/thr_a", transcript: unknown[] = [report], projects: Project[] = [project]) {
  mockFetch(({ url, method, init }) => {
    if (/\/api\/agents\/threads\/thr_a\/reply-tabs$/.test(url)) {
      if (replyTabsHeld) return new Promise<Response>(() => {});
      if (method === "POST") {
        const { messageId, text } = JSON.parse(String(init?.body)) as { messageId: string; text: string };
        replyTabsServed = [...replyTabsServed, replyTab("rtab_new", messageId, text)];
      }
      return Response.json({ tabs: replyTabsServed });
    }
    const titles = /\/api\/canvases\/titles\?ids=([^&]*)/.exec(url);
    if (titles) {
      const ids = decodeURIComponent(titles[1]!).split(",");
      return Response.json({ canvases: ids.flatMap((id) => {
        const doc = canvasDocs.get(id);
        return doc ? [{ id, title: doc.title, kind: doc.kind }] : [];
      }) });
    }
    const doc = /\/api\/canvas\/([A-Za-z0-9_-]+)$/.exec(url);
    if (doc && method === "GET") {
      canvasReads.push(doc[1]!);
      const found = canvasDocs.get(doc[1]!);
      return found ? Response.json({ canvas: found }) : Response.json({ error: "canvas not found" }, { status: 404 });
    }
    if (url.endsWith("/commands")) {
      return method === "GET"
        ? Response.json({ commands: [{ name: "/compact", description: "Summarize earlier messages to free up context", blocked: { running: "A turn is running", compacting: "Already compacting" } }] })
        : Response.json({ taken: true, message: "Nothing to compact yet." });
    }
    if (method !== "GET") return Response.json({ thread });
    if (url.includes("/workers?archived=1")) return Response.json({ workers: [{ workerId: "old", name: "old-worker", projectId: "p1", projectName: "project-1", workerThreadId: "thr-old", archivedAt: at }] });
    // The thread's background tasks: none.
    if (url.endsWith("/tasks")) return Response.json({ tasks: [] });
    if (url.includes("/api/agents/threads/thr-old")) return Response.json({ thread: { id: "thr-old" }, messages: [], hasMore: false });
    if (url.includes("/api/agents/threads/thr_a")) return Response.json({ thread: { id: "thr_a" }, messages: transcript, hasMore: false });
    if (url.includes("/thread")) return Response.json({ thread: null, messages: [], hasMore: false });
    const workerCanvases = /\/api\/workers\/([^/]+)\/canvases$/.exec(url);
    if (workerCanvases) return Response.json({ canvases: [...canvasDocs.values()].filter((doc) => doc.workerId === workerCanvases[1]) });
    if (url.includes("/canvases")) return Response.json({ canvases: [] });
    if (url.includes("/plan")) return Response.json({ plan: url.includes("w2") ? donePlan : askingPlan });
    return Response.json({});
  });
  act(() => {
    useManagerThreadsStore.getState().replaceAll([thread]);
    useProjectsStore.getState().setProjectsState(projects);
    useWorkItemsStore.getState().upsert(item("w1"));
    useWorkerPlansStore.getState().upsert(askingPlan, "fetch");
    useWorkerPlansStore.getState().upsert(donePlan, "fetch");
  });
  view = await mountAsync(
    <MemoryRouter initialEntries={[url]}>
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <Routes><Route path="/threads/:threadId" element={<ThreadPage />} /><Route path="*" element={null} /></Routes>
        <Where />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  return view.host;
}

const click = async (node: Element | null | undefined) => {
  expect(node == null).toBe(false);
  await act(async () => { (node as HTMLElement).click(); await new Promise((r) => setTimeout(r, 0)); });
};
const selectedWorkerTab = (el: HTMLElement) =>
  el.querySelector('[data-slot="worker-panel"] [role="tablist"]:not([aria-label]) [aria-selected="true"]')?.textContent;

test("a worker waiting for an answer opens on Chat; a report card opens its worker on Plan", async () => {
  const el = await render();
  await click(el.querySelector('[data-worker="w1"]'));
  expect(el.querySelector('[data-worker-tab="w1"]')?.getAttribute("aria-selected")).toBe("true");
  expect(selectedWorkerTab(el)).toBe("Chat");
  const open = [...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Open in panel"));
  await click(open);
  expect(el.querySelector('[data-worker-tab="w2"]')?.getAttribute("aria-selected")).toBe("true");
  expect(selectedWorkerTab(el)).toBe("Plan");
  // Closing w1 leaves w2 where it is.
  await click(el.querySelector('[aria-label="Close w1"]'));
  expect(useWorkerPanelStore.getState().get("thr_a")).toMatchObject({ tabs: ["w2"], active: "w2" });
});

test("an archived worker's tab remembers which of its tabs was open", async () => {
  const el = await render();
  await click(el.querySelector('[data-slot="worker-panel"] button[aria-expanded]'));
  await click(el.querySelector('section[aria-label="Archived"] button'));
  const tabIn = (name: string) => [...el.querySelectorAll<HTMLElement>('[data-slot="worker-panel"] [role="tab"]')].find((t) => t.textContent === name);
  await click(tabIn("Chat"));
  // Away to the Workers tab and back: still on its chat.
  await click(el.querySelector('[data-slot="worker-panel"] [role="tablist"][aria-label="Worker tabs"] [role="tab"]'));
  await click(el.querySelector('[data-worker-tab="archived:old"]'));
  expect(tabIn("Chat")?.getAttribute("aria-selected")).toBe("true");
  expect(useWorkerPanelStore.getState().get("thr_a").workerTab["archived:old"]).toBe("chat");
});

test("an archived worker's tab outlives the panel that opened it", async () => {
  const el = await render();
  await click(el.querySelector('[data-slot="worker-panel"] button[aria-expanded]'));
  await click(el.querySelector('section[aria-label="Archived"] button'));
  // Hidden and shown again: the panel is a new one.
  await click(hidePanel(el));
  await click(workersToggle(el));
  expect(el.querySelector('[data-worker-tab="archived:old"]')?.getAttribute("aria-selected")).toBe("true");
  expect(el.querySelector('[data-slot="worker-panel"]')?.textContent).not.toContain("Reopen it from Archived");
  const tabs = [...el.querySelectorAll('[data-slot="worker-panel"] [role="tab"]')].map((t) => t.textContent);
  expect(tabs).toContain("Plan");
  // Reports and designs share the one tab.
  expect(tabs).toContain("Canvases");
});

test("a worker no longer in the thread's archive says so, and its tab can be closed from there", async () => {
  act(() => useWorkerPanelStore.setState({ byThread: { thr_a: { open: true, tabs: ["archived:missing"], active: "archived:missing", workerTab: {} } } }));
  const el = await render();
  const panel = () => el.querySelector('[data-slot="worker-panel"]')!;
  expect(panel().textContent).toContain("It's no longer in this thread's archive.");
  await click([...panel().querySelectorAll('[data-slot="state-message"] button')].find((b) => b.textContent === "Close tab"));
  expect(useWorkerPanelStore.getState().get("thr_a").tabs).toEqual([]);
});

test("an archived tab whose lookup failed says so and can retry — it does not call the worker gone", async () => {
  const el = await render();
  const panel = () => el.querySelector('[data-slot="worker-panel"]')!;
  await withFetch(() => { throw new TypeError("Failed to fetch"); }, async () => {
    await act(async () => {
      useWorkerPanelStore.setState({ byThread: { thr_a: { open: true, tabs: ["archived:old"], active: "archived:old", workerTab: {} } } });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(panel().querySelector('[data-slot="state-message"] h2')?.textContent).toBe("Couldn't load this worker");
    expect(panel().textContent).toContain("Failed to fetch");
    expect(panel().textContent).not.toContain("not found");
  });
  await click([...panel().querySelectorAll("button")].find((b) => b.textContent === "Retry"));
  expect(el.querySelector('[data-worker-tab="archived:old"]')?.textContent).toContain("old-worker");
});

test("an archived tab whose lookup answered with an error does not call the worker gone", async () => {
  const el = await render();
  mockFetch(() => Response.json({ error: "internal" }, { status: 500 }));
  await act(async () => {
    useWorkerPanelStore.setState({ byThread: { thr_a: { open: true, tabs: ["archived:old"], active: "archived:old", workerTab: {} } } });
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(el.querySelector('[data-slot="worker-panel"] [data-slot="state-message"] h2')?.textContent).toBe("Couldn't load this worker");
});

test("a worker's tab in the panel has the worker's menu: archiving there closes the tab and stays in the thread", async () => {
  const el = await render("/threads/thr_a?worker=w1");
  const calls: string[] = [];
  const base = globalThis.fetch;
  mockFetch(({ url, method, init }) => {
    calls.push(`${method} ${url}`);
    if (url.includes("/archive-check")) return Response.json({ dirtyFiles: 0, unmergedCommits: null, branch: null, baseRef: null, findings: [] });
    if (method === "DELETE") return Response.json({ ok: true });
    return base(url, init);
  });
  const panel = () => el.querySelector('[data-slot="worker-panel"]')!;
  const trigger = panel().querySelector<HTMLElement>('[aria-label="Worker actions"]');
  expect(trigger === null).toBe(false);
  await act(async () => {
    trigger!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  // The worker has no page of its own: the panel is where it opens.
  expect(items.map((i) => i.textContent)).not.toContain("Open worker page");
  await act(async () => { items.find((i) => i.textContent === "Archive worker")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Archive")!;
  await act(async () => { confirm.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(calls.some((c) => c.startsWith("DELETE /api/workers/w1"))).toBe(true);
  expect(pathname).toBe("/threads/thr_a");
  expect(el.querySelector('[data-worker-tab="w1"]') === null).toBe(true);
});

const workersToggle = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-slot="panel-toggle"]')!;
/** On wide desktop an open panel owns its own PanelRightClose hide button. */
const hidePanel = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-slot="panel-close"]')!;
// A narrow row: below 720px an even split leaves each side under
// 360px, so the row shows one side at a time — the chat, until the Workers
// toggle or an opened worker brings the panel in. happy-dom lays nothing out:
// the row is told its width, and told again when it "resizes".
let rowWidth = 0;
let resizeRow: (width: number) => Promise<void> = async () => {};
async function renderAt(width: number, url?: string, transcript?: unknown[]) {
  rowWidth = width;
  const proto = window.HTMLElement.prototype;
  // Element's, not HTMLElement's: the own property set here is deleted
  // afterwards, not left to hide a later stub on Element.
  const rect = Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect");
  const Observer = globalThis.ResizeObserver;
  const callbacks = new Set<() => void>();
  Object.defineProperty(proto, "getBoundingClientRect", {
    configurable: true, writable: true,
    value: () => ({ x: 0, y: 0, left: 0, top: 0, width: rowWidth, height: 600, right: rowWidth, bottom: 600, toJSON: () => ({}) }) as DOMRect
  });
  globalThis.ResizeObserver = class {
    #callback: () => void;
    constructor(callback: () => void) { this.#callback = callback; }
    observe() { callbacks.add(this.#callback); }
    unobserve() { callbacks.delete(this.#callback); }
    disconnect() { callbacks.delete(this.#callback); }
  } as unknown as typeof ResizeObserver;
  onCleanup(() => {
    if (rect) Object.defineProperty(proto, "getBoundingClientRect", rect);
    else delete (proto as unknown as Record<string, unknown>).getBoundingClientRect;
    globalThis.ResizeObserver = Observer;
  });
  resizeRow = async (next) => {
    rowWidth = next;
    await act(async () => { for (const callback of callbacks) callback(); });
  };
  return render(url, transcript);
}
const chatShown = (el: HTMLElement) => !el.querySelector('[data-slot="thread-chat"]')!.className.split(/\s+/).includes("hidden");
const panelShown = (el: HTMLElement) => el.querySelector('[data-slot="worker-panel"]') !== null;
const panelClasses = (el: HTMLElement) => el.querySelector('[data-slot="worker-panel"]')!.className.split(/\s+/);
const panelHasRow = (el: HTMLElement) => panelClasses(el).includes("flex-1");

for (const back of ["Esc", "the toggle"] as const) {
  test(`a panel maximized before the row narrowed, sent back to the chat with ${back}, leaves both sides for a wider row`, async () => {
    const el = await renderAt(1000);
    await click(el.querySelector('[aria-label="Maximize panel"]'));
    await resizeRow(596);
    expect([chatShown(el), panelShown(el)]).toEqual([false, true]);
    if (back === "Esc") act(() => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" })); });
    else await click(workersToggle(el));
    expect([chatShown(el), panelShown(el)]).toEqual([true, false]);
    await resizeRow(1000);
    expect([chatShown(el), panelShown(el), panelHasRow(el)]).toEqual([true, true, false]);
  });
}

// The panel's store alone: which workers are open in each thread.
describe("store", () => {
  beforeEach(() => useWorkerPanelStore.setState({ byThread: {}, maximized: null }));

  test("hiding is per thread; opening a worker shows the panel again", () => {
    const s = useWorkerPanelStore.getState();
    s.setOpen("A", false);
    expect(useWorkerPanelStore.getState().get("A").open).toBe(false);
    s.openWorker("A", "f1");
    expect(useWorkerPanelStore.getState().get("A").open).toBe(true);
  });
});

// ---- Reports and canvases as tabs beside the chat ----

const R = "cnv_RelNotes001";
const D = "cnv_DrillRep002";
const P = "cnv_PlanDoc0003";
const linkTo = (id: string, text: string, seq = 2) => ({
  id: `m-${id}`, threadId: "thr_a", seq, role: "assistant", source: "self", sourceThreadId: null, wakeId: "wk", createdAt: at,
  content: { type: "assistant", text }
});
const canvasTab = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-slot="worker-panel"] [data-canvas-tab="${id}"]`);
const chatLink = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-slot="thread-chat"] a[href="/canvas/${id}"]`);
const pointerDown = (node: Element) => node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
const menuItem = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.trim() === name);
const openTabMenu = async (el: HTMLElement) => {
  await act(async () => { pointerDown(el.querySelector('[data-slot="canvas-tab-bar"]:not(.hidden *) button[aria-label="Canvas menu"]')!); });
};

// A canvas republished under a new name: its tab is named as its bar is,
// not as it was first read.
test("a canvas renamed while its tab is open: the tab takes the new name", async () => {
  canvasDocs.set(R, canvasDoc(R, "Release report"));
  const el = await render("/threads/thr_a", [report, linkTo(R, `See [it](/canvas/${R}).`)]);
  await click(chatLink(el, R));
  await settle();
  expect(canvasTab(el, R)!.textContent).toContain("Release report");
  canvasDocs.set(R, canvasDoc(R, "Release notes v2", { contentRevision: 2 }));
  act(() => { window.dispatchEvent(new CustomEvent("mandate:canvas-updated", { detail: { canvasId: R, workerId: null } })); });
  await settle();
  // The canvas view is loaded when first shown: wait for its bar, not a fixed time.
  await settleUntil(() => el.querySelector('[data-slot="canvas-tab-bar"]')?.textContent?.includes("Release notes v2") ?? false, "the canvas tab's bar");
  expect(el.querySelector('[data-slot="canvas-tab-bar"]')!.textContent).toContain("Release notes v2");
  expect(canvasTab(el, R)!.textContent).toContain("Release notes v2");
});

test("a canvas deleted elsewhere says so in its tab, which Close tab closes", async () => {
  canvasDocs.set(R, canvasDoc(R, "Release report"));
  const el = await render();
  act(() => { useWorkerPanelStore.getState().openCanvas("thr_a", R); });
  await settle();
  // The canvas view is loaded when first shown: wait for its bar, not a fixed time.
  await settleUntil(() => el.querySelector('[data-slot="canvas-tab-bar"]')?.textContent?.includes("Release report") ?? false, "the canvas tab's bar");
  expect(el.querySelector('[data-slot="canvas-tab-bar"]')!.textContent).toContain("Release report");
  canvasDocs.delete(R);
  act(() => { window.dispatchEvent(new CustomEvent("mandate:canvas-updated", { detail: { canvasId: R, workerId: null } })); });
  await settle();
  await settle();
  const state = el.querySelector<HTMLElement>('[data-slot="worker-panel"] [data-slot="state-message"]')!;
  expect(state.querySelector("h2")!.textContent).toBe("Canvas not found");
  await click([...state.querySelectorAll("button")].find((b) => b.textContent === "Close tab"));
  expect(canvasTab(el, R) === null).toBe(true);
});

test("Open worker in a canvas tab opens this thread's worker as a tab", async () => {
  canvasDocs.set(D, canvasDoc(D, "Drill report", { scope: "worker", scopeId: "w1", workerId: "w1", workerName: "w1", projectId: "p1", projectName: "project-1", projectSlug: "md-p1", workerSlug: "w1" }));
  const el = await render();
  act(() => { useWorkerPanelStore.getState().openCanvas("thr_a", D); });
  await settle();
  await openTabMenu(el);
  await act(async () => { menuItem("Open worker")!.click(); });
  await settle();
  expect(el.querySelector('[data-worker-tab="w1"]')?.getAttribute("aria-selected")).toBe("true");
  expect(pathname).toBe("/threads/thr_a");
});

test("Open worker in a canvas tab of another thread's worker opens it in that thread, on its canvases", async () => {
  canvasDocs.set(D, canvasDoc(D, "Drill report", { scope: "worker", scopeId: "w3", workerId: "w3", workerName: "w3", projectId: "p1", projectName: "project-1", projectSlug: "md-p1", workerSlug: "w3" }));
  const el = await render();
  act(() => { useWorkerPanelStore.getState().openCanvas("thr_a", D); });
  await settle();
  await openTabMenu(el);
  await act(async () => { menuItem("Open worker")!.click(); });
  await settle();
  expect(pathname + search).toBe("/threads/thr_b?worker=w3&tab=canvases");
});

// A design focused in one canvas tab, then another tab chosen: Esc there is
// not the hidden design's.
test("a design focused in a canvas tab behind another keeps its focus when Esc is pressed elsewhere", async () => {
  const design = {
    index: { title: null, pages: [{ id: "p1", name: "Flows" }], boards: [{ path: "Cart.html", x: 0, y: 0, w: 390, h: 844, title: "Cart", page: "p1", expand: null, interactive: false, radius: 0 }], notes: [], launch: { view: "focused", path: "Cart.html" } },
    artboards: { "Cart.html": "<p>Cart</p>" }
  };
  canvasDocs.set(P, canvasDoc(P, "Checkout", { kind: "design", html: "", design }));
  canvasDocs.set(R, canvasDoc(R, "Release report"));
  const el = await render();
  act(() => { useWorkerPanelStore.getState().openCanvas("thr_a", P); });
  await settleUntil(() => el.querySelectorAll('[data-slot="design-focus"]').length === 1, "the design focuses");
  act(() => { useWorkerPanelStore.getState().openCanvas("thr_a", R); });
  await settle();
  await act(async () => { document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await settle();
  expect(el.querySelectorAll('[data-slot="design-focus"]')).toHaveLength(1);
});

test("a thread's reply tab switched away from and back to is the same view", async () => {
  replyTabsServed = [replyTab("rtab_1", "m9", "A long reply.")];
  act(() => { useWorkerPanelStore.getState().openReply("thr_a", "reply:rtab_1"); });
  const el = await render();
  await settleUntil(() => el.querySelector('[data-slot="reply-tab-view"]') !== null, "the reply shows");
  const view = el.querySelector('[data-slot="reply-tab-view"]')!;
  await click([...el.querySelectorAll('[data-slot="worker-panel-side"] [role="tab"]')].find((t) => t.textContent?.startsWith("Workers")));
  expect(view.isConnected).toBe(true);
  await click(el.querySelector('[data-reply-tab="rtab_1"][role="tab"]'));
  expect(el.querySelector('[data-slot="reply-tab-view"]:not(.hidden)') === view).toBe(true);
});

const rowIdsOf = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[data-slot="worker-panel"] [role="tablist"][aria-label="Worker tabs"] > [role="tab"]')]
  .map((tab) => tab.dataset.workerTab ?? tab.dataset.canvasTab ?? (tab.dataset.replyTab ? `reply:${tab.dataset.replyTab}` : "first"));

test("after a drag, canvases opened while the reply list has not come join the order, so Reopen puts one back after the other", async () => {
  replyTabsHeld = true;
  for (const id of ["cnv_c1", "cnv_c2"]) canvasDocs.set(id, canvasDoc(id, id));
  act(() => {
    useWorkerPanelStore.setState({ byThread: { thr_a: { open: true, tabs: ["w1", "w2"], active: "workers", workerTab: {}, order: ["w2", "w1"] } } });
  });
  const el = await render();
  await settleUntil(() => rowIdsOf(el).length === 3, "the panel's tabs");
  act(() => { useWorkerPanelStore.getState().openCanvas("thr_a", "cnv_c1"); });
  await settleRounds(2);
  act(() => { useWorkerPanelStore.getState().openCanvas("thr_a", "cnv_c2"); });
  await settleUntil(() => rowIdsOf(el).length === 5, "the canvas tabs");
  await click(el.querySelector('[data-canvas-tab="cnv_c2"] [aria-label^="Close"]'));
  await act(async () => {
    el.querySelector<HTMLElement>('[data-slot="worker-panel"] [aria-label="Reopen a closed tab"]')!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  await click(document.querySelector('[data-slot="recently-closed-menu"] [role="menuitem"]'));
  await settleUntil(() => rowIdsOf(el).length === 5, "the canvas is back");
  expect(rowIdsOf(el)).toEqual(["first", "w2", "w1", "cnv_c1", "cnv_c2"]);
});
